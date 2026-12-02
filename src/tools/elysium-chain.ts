// Shared chain plumbing for the Elysium spend tools (elysium-spend.ts): raw JSON-RPC (mockable fetch), contract
// discovery from the Montra registry, a cross-checked HYPE/USD price, pool loading and the legacy-tx send path.
// Only the registry address is hard-coded (as Montra's docs prescribe); the router, lens and factory are read from it.

import { ethers } from "ethers";
import { z } from "zod";
import { setTimeout as sleep } from "node:timers/promises";
import { ELYSIUM_CHAIN_ID, MONTRA_API, rpcUrl } from "./elysium.js";
import { ERC20_ABI, FACTORY_ABI, LENS_ABI, REGISTRY_ABI, ROUTER_ABI } from "./elysium-abi.js";

export const HYPEREVM_CHAIN_ID = 999;
export const DEFAULT_HYPEREVM_RPC = "https://rpc.hyperliquid.xyz/evm";
/** Montra's address book (LaunchpadRegistry) on Elysium. Everything else is read from it. */
export const MONTRA_REGISTRY = "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7";
/** Elysium's Inbox on HyperEVM (https://elysium.kinetiq.xyz/docs/contract-addresses): depositEth() bridges native HYPE. */
export const ELYSIUM_INBOX = "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff";
export const ELYSIUM_EXPLORER = "https://elysium.kinetiq.xyz/explorer";
export const HYPEREVM_EXPLORER = "https://hyperevmscan.io";
export const HYPERLIQUID_INFO = "https://api.hyperliquid.xyz/info";
/** Montra refuses to trade without asking above this total buy fee (an anti-snipe window); we refuse outright. */
export const MAX_BUY_FEE_PIPS = 100_000;
export const MAX_PRICE_IMPACT_BPS = 500;
export const MAX_QUOTE_DRIFT_BPS = 50;
/** Sane HYPE/USD band; outside it we refuse to size a spend from the price. */
export const HYPE_USD_MIN = 1;
export const HYPE_USD_MAX = 5_000;

export interface ChainCtx { name: string; chainId: number; rpc: string; explorer: string }
export const elysiumCtx = (): ChainCtx => ({ name: "Elysium", chainId: ELYSIUM_CHAIN_ID, rpc: rpcUrl(), explorer: ELYSIUM_EXPLORER });
export function hyperEvmCtx(): ChainCtx {
  const u = (process.env.FINCH_HYPEREVM_RPC_URL || "").trim();
  if (u && !/^https?:\/\//i.test(u)) throw new Error("FINCH_HYPEREVM_RPC_URL must be an http(s) URL.");
  return { name: "HyperEVM", chainId: HYPEREVM_CHAIN_ID, rpc: u || DEFAULT_HYPEREVM_RPC, explorer: HYPEREVM_EXPLORER };
}

export const IFACES = {
  registry: new ethers.Interface(REGISTRY_ABI),
  lens: new ethers.Interface(LENS_ABI),
  router: new ethers.Interface(ROUTER_ABI),
  factory: new ethers.Interface(FACTORY_ABI),
  erc20: new ethers.Interface(ERC20_ABI),
};

const RpcEnvelope = z.object({ result: z.unknown().optional(), error: z.object({ message: z.string().optional() }).optional() });
let rpcId = 1;

export async function rpcCall(ctx: ChainCtx, method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(ctx.rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`${ctx.name} RPC HTTP ${res.status}`);
  const j = RpcEnvelope.parse(await res.json());
  if (j.error) throw new Error(`${ctx.name} RPC ${method} failed: ${String(j.error.message ?? "error").slice(0, 200)}`);
  return j.result;
}

const hexString = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]*$/.test(v)) throw new Error(`${what}: RPC returned a malformed value.`);
  return v;
};

export interface CallOpts { from?: string; value?: bigint; overrides?: Record<string, { balance: string }> }
export async function ethCall(ctx: ChainCtx, to: string, data: string, o: CallOpts = {}): Promise<string> {
  const tx = { to, data, ...(o.from ? { from: o.from } : {}), ...(o.value && o.value > 0n ? { value: "0x" + o.value.toString(16) } : {}) };
  return hexString(await rpcCall(ctx, "eth_call", [tx, "latest", ...(o.overrides ? [o.overrides] : [])]), "eth_call");
}
export async function rpcBigint(ctx: ChainCtx, method: string, params: unknown[]): Promise<bigint> {
  return BigInt(hexString(await rpcCall(ctx, method, params), method));
}

/** One contract read, decoded: returns the whole Result for the function. */
export async function readContract(ctx: ChainCtx, iface: ethers.Interface, to: string, fn: string, args: unknown[]): Promise<ethers.Result> {
  return iface.decodeFunctionResult(fn, await ethCall(ctx, to, iface.encodeFunctionData(fn, args)));
}

// ── Montra contract discovery ────────────────────────────────────────────────
export interface MontraContracts { registry: string; factory: string; router: string; lens: string }
let contractsCache: { at: number; c: MontraContracts } | null = null;
export function resetElysiumCaches(): void { contractsCache = null; priceCache = null; }

export async function montraContracts(): Promise<MontraContracts> {
  if (contractsCache && Date.now() - contractsCache.at < 300_000) return contractsCache.c;
  const ctx = elysiumCtx();
  const code = hexString(await rpcCall(ctx, "eth_getCode", [MONTRA_REGISTRY, "latest"]), "eth_getCode");
  if (code === "0x") throw new Error("Montra registry has no code on this RPC; is FINCH_ELYSIUM_RPC_URL on chain 99901?");
  const chainId = await rpcBigint(ctx, "eth_chainId", []);
  if (chainId !== BigInt(ELYSIUM_CHAIN_ID)) throw new Error(`RPC reports chain ${chainId}, not ${ELYSIUM_CHAIN_ID}; refusing to build a transaction.`);
  const get = async (name: string): Promise<string> => {
    const r = await readContract(ctx, IFACES.registry, MONTRA_REGISTRY, "get", [ethers.encodeBytes32String(name)]);
    const a = ethers.getAddress(String(r[0]));
    if (a === ethers.ZeroAddress) throw new Error(`Montra registry has no "${name}" address set.`);
    return a;
  };
  const [factory, router, lens] = await Promise.all([get("factory"), get("router"), get("lens")]);
  const c = { registry: MONTRA_REGISTRY, factory, router, lens };
  contractsCache = { at: Date.now(), c };
  return c;
}

// ── HYPE/USD: Hyperliquid mid, cross-checked against Montra's own quote price ─
let priceCache: { at: number; px: number } | null = null;
const HlMids = z.record(z.string(), z.string());
const MontraPriceCard = z.object({ tokens: z.array(z.object({ quote: z.object({ native: z.boolean().optional(), usd: z.number().nullable().optional() }).optional() })) });

export async function hypeUsd(): Promise<number> {
  if (priceCache && Date.now() - priceCache.at < 30_000) return priceCache.px;
  const [hl, montra] = await Promise.all([
    fetch(HYPERLIQUID_INFO, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "allMids" }), signal: AbortSignal.timeout(10_000) })
      .then(async (r) => (r.ok ? Number(HlMids.parse(await r.json()).HYPE) : NaN)).catch(() => NaN),
    fetch(`${MONTRA_API}/api/tokens?limit=1`, { signal: AbortSignal.timeout(10_000) })
      .then(async (r) => (r.ok ? MontraPriceCard.parse(await r.json()).tokens[0]?.quote?.usd ?? NaN : NaN)).catch(() => NaN),
  ]);
  const ok = [hl, montra].filter((p) => Number.isFinite(p) && p >= HYPE_USD_MIN && p <= HYPE_USD_MAX);
  if (ok.length === 0) throw new Error(`Could not price HYPE in USD from Hyperliquid or Montra (sane band $${HYPE_USD_MIN}..$${HYPE_USD_MAX}); refusing to size a spend (caps cannot be enforced).`);
  if (ok.length === 2 && Math.abs(ok[0] - ok[1]) / Math.min(ok[0], ok[1]) > 0.15) {
    throw new Error(`HYPE/USD sources disagree (Hyperliquid ${ok[0]}, Montra ${ok[1]}); refusing to size a spend.`);
  }
  priceCache = { at: Date.now(), px: ok[0] };
  return ok[0];
}

// ── A Montra pool ────────────────────────────────────────────────────────────
export interface PoolKey { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string }
export interface MontraPool {
  token: string; key: PoolKey; quoteIsCurrency0: boolean; sqrtPriceX96: bigint;
  /** fee pips a sale pays / a buy pays now (anti-snipe aware) */
  sellFeePips: number; buyFeePips: number; stage: number;
}
export const keyTuple = (k: PoolKey): [string, string, number, number, string] => [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks];

/** Load a launched token's pool from the lens and verify the hook is one the factory announced. HYPE-quoted pools only. */
export async function loadPool(tokenIn: string): Promise<MontraPool> {
  if (!ethers.isAddress(tokenIn)) throw new Error("token must be a 0x address.");
  const token = ethers.getAddress(tokenIn);
  const ctx = elysiumCtx();
  const c = await montraContracts();
  let v: ethers.Result;
  try { v = (await readContract(ctx, IFACES.lens, c.lens, "tokenView", [token]))[0]; } catch {
    throw new Error(`Refused: ${JSON.stringify(token)} is not a Montra launch (the lens has no pool for it). These tools only trade Montra launches.`);
  }
  const key: PoolKey = {
    currency0: ethers.getAddress(String(v.key.currency0)), currency1: ethers.getAddress(String(v.key.currency1)),
    fee: Number(v.key.fee), tickSpacing: Number(v.key.tickSpacing), hooks: ethers.getAddress(String(v.key.hooks)),
  };
  const known = await readContract(ctx, IFACES.registry, c.registry, "isKnownHook", [key.hooks]);
  if (known[0] !== true) throw new Error(`Refused: the pool's hook ${key.hooks} is not one Montra's factory announced.`);
  if (!v.config.exists) throw new Error("Refused: the pool is not registered with its hook.");
  const quoteIsCurrency0 = Boolean(v.config.quoteIsCurrency0);
  const quote = quoteIsCurrency0 ? key.currency0 : key.currency1;
  const other = quoteIsCurrency0 ? key.currency1 : key.currency0;
  if (quote !== ethers.ZeroAddress) throw new Error(`Refused: this token is paired with ${quote}, not native HYPE. Only HYPE-quoted Montra pools are supported.`);
  if (other !== token) throw new Error("Refused: the pool key does not contain the requested token.");
  return {
    token, key, quoteIsCurrency0, sqrtPriceX96: BigInt(v.sqrtPriceX96),
    sellFeePips: Number(BigInt(v.effectiveTotalFee)), buyFeePips: Number(BigInt(v.buyEffectiveTotalFee)), stage: Number(v.config.stage),
  };
}

// ── Money maths ──────────────────────────────────────────────────────────────
/** Whole-unit decimal string -> raw bigint (rejects junk, zero, and excess precision). */
export function parseUnitsStrict(v: unknown, decimals: number, name: string): bigint {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`${name} must be a positive decimal number (e.g. "0.5").`);
  let raw: bigint;
  try { raw = ethers.parseUnits(s, decimals); } catch { throw new Error(`${name} has more than ${decimals} decimal places.`); }
  if (raw <= 0n) throw new Error(`${name} must be greater than zero.`);
  return raw;
}
/** USD micros for a raw 18-decimal HYPE amount. */
export async function hypeUsdMicros(rawWei: bigint): Promise<bigint> {
  const px = await hypeUsd();
  return (rawWei * BigInt(Math.round(px * 1e6)) + 5n * 10n ** 17n) / 10n ** 18n;
}

// ── Send path (legacy tx, like launchpad-swap) ───────────────────────────────
export type Signer = ethers.Wallet | ethers.HDNodeWallet;

export async function estimateGas(ctx: ChainCtx, from: string, to: string, data: string, value: bigint): Promise<bigint> {
  const g = await rpcBigint(ctx, "eth_estimateGas", [{ from, to, data, ...(value > 0n ? { value: "0x" + value.toString(16) } : {}) }]);
  return (g * 130n) / 100n;
}

export async function sendTx(ctx: ChainCtx, w: Signer, to: string, data: string, value: bigint, gasLimit: bigint, gasPrice: bigint): Promise<string> {
  const nonce = Number(await rpcBigint(ctx, "eth_getTransactionCount", [w.address, "pending"]));
  const signed = await w.signTransaction({ to, data, value, gasLimit, gasPrice, nonce, chainId: ctx.chainId, type: 0 });
  return hexString(await rpcCall(ctx, "eth_sendRawTransaction", [signed]), "eth_sendRawTransaction");
}

const ReceiptSchema = z.object({ status: z.string().optional(), logs: z.array(z.object({ address: z.string(), topics: z.array(z.string()), data: z.string() })).optional() });
export interface Receipt { mined: boolean; ok: boolean; logs: Array<{ address: string; topics: string[]; data: string }> }
export async function waitReceipt(ctx: ChainCtx, hash: string, timeoutMs = 90_000): Promise<Receipt> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const raw = await rpcCall(ctx, "eth_getTransactionReceipt", [hash]);
      if (raw) {
        const r = ReceiptSchema.parse(raw);
        return { mined: true, ok: r.status !== undefined && parseInt(r.status, 16) === 1, logs: r.logs ?? [] };
      }
    } catch { /* keep polling */ }
    await sleep(1500);
  }
  return { mined: false, ok: false, logs: [] };
}
