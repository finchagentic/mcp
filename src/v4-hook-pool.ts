// Pool side of the v4 hook scan: find a token's pools from PoolManager Initialize logs (the key comes from the log and is proven by
// hashing), read slot0 / liquidity, read each family's fee settings from its hook contract, and quote buy/sell through the pool's own quoter.
// All reads are pinned to one block tag so fee, state and quotes describe the same moment.

import { ethers } from "ethers";
import {
  BOXA_POOLS_ABI, BOXA_UNI_ABI, ELYSPUMP_ABI, KLEOS_ABI, KLEOS_ROUTER_QUOTE_ABIS, KNOWN_QUOTE_ASSETS, MONTRA_HOOK_ABI, NATIVE, POOL_MANAGERS,
  QUOTER_ABIS, WHYPE_ELYSIUM, familyByHook, type HookFamily, type PoolManagerEntry,
} from "./data/v4-hook-families.js";
import { bpsToPct, compoundFeePct, costPct, decomposeRoundTrip, isDynamicFee, keyMatchesPoolId, normAddress, type PoolKey } from "./v4-hook-core.js";
import { multicall, RpcError, tryCall, type CallResult, type RpcFn } from "./v4-hook-io.js";
import type { HookScanFees, HookScanPool, HookScanRoundTrip } from "./v4-hook-schema.js";

export const INITIALIZE_TOPIC = ethers.id("Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)");
const POOLS_SLOT = 6n;
const EXTSLOAD = new ethers.Interface(["function extsload(bytes32 slot) view returns (bytes32)"]);
const CODER = ethers.AbiCoder.defaultAbiCoder();
const MAX_STATE_READS = 240;
const STATE_CHUNK = 70;

export interface PoolCandidate { pm: PoolManagerEntry; key: PoolKey; id: string; block: number }
export interface PoolState { initialized: boolean; sqrtPriceX96: bigint; tick: number; protocolFeePips: number; lpFeePips: number; liquidity: bigint; virtualQuoteReserve: bigint }

const pad32 = (a: string): string => ethers.zeroPadValue(a, 32);

// ── discovery ────────────────────────────────────────────────────────────────

interface RawLog { topics: string[]; data: string; blockNumber: string }

function isRangeLimit(e: unknown): boolean {
  return e instanceof RpcError && /limit|range|too many|exceed/i.test(e.message);
}

async function getLogsAll(rpc: RpcFn, address: string, topics: Array<string | null>, head: number, budget: { calls: number }): Promise<RawLog[]> {
  const run = async (from: number, to: number): Promise<RawLog[]> => {
    if (budget.calls-- <= 0) throw new RpcError("eth_getLogs: too many sub-ranges", undefined, undefined);
    try {
      const raw = await rpc("eth_getLogs", [{ address, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`, topics }]);
      return Array.isArray(raw) ? raw.map(parseLog) : [];
    } catch (e) {
      if (!isRangeLimit(e) || to - from < 2) throw e;
      const mid = Math.floor((from + to) / 2);
      return [...(await run(from, mid)), ...(await run(mid + 1, to))];
    }
  };
  return run(0, head);
}

function parseLog(v: unknown): RawLog {
  if (typeof v !== "object" || v === null) throw new RpcError("malformed log", undefined, undefined);
  const o = Object.fromEntries(Object.entries(v));
  const topics = Array.isArray(o.topics) ? o.topics.map(String) : [];
  return { topics, data: String(o.data ?? "0x"), blockNumber: String(o.blockNumber ?? "0x0") };
}

function candidateFromLog(pm: PoolManagerEntry, l: RawLog): PoolCandidate | null {
  if (l.topics.length < 4) return null;
  const [fee, tickSpacing, hooks] = CODER.decode(["uint24", "int24", "address", "uint160", "int24"], l.data);
  const key: PoolKey = {
    currency0: normAddress(`0x${l.topics[2].slice(26)}`), currency1: normAddress(`0x${l.topics[3].slice(26)}`),
    fee: Number(fee), tickSpacing: Number(tickSpacing), hooks: normAddress(String(hooks)),
  };
  // the proof: the key decoded from the event must hash to the pool id the event was emitted for
  return keyMatchesPoolId(key, l.topics[1]) ? { pm, key, id: l.topics[1].toLowerCase(), block: parseInt(l.blockNumber, 16) } : null;
}

/** Every v4 pool on the known Elysium PoolManagers that has `token` as currency0 or currency1. */
export async function findPoolsByToken(rpc: RpcFn, token: string, head: number): Promise<PoolCandidate[]> {
  const t = pad32(token);
  const budget = { calls: 80 };
  const jobs = POOL_MANAGERS.flatMap((pm) => [
    getLogsAll(rpc, pm.address, [INITIALIZE_TOPIC, null, null, t], head, budget).then((ls) => ls.map((l) => candidateFromLog(pm, l))),
    getLogsAll(rpc, pm.address, [INITIALIZE_TOPIC, null, t], head, budget).then((ls) => ls.map((l) => candidateFromLog(pm, l))),
  ]);
  const seen = new Map<string, PoolCandidate>();
  for (const list of await Promise.all(jobs)) for (const c of list) if (c) seen.set(c.id, c);
  return [...seen.values()];
}

export async function findPoolById(rpc: RpcFn, poolId: string, head: number): Promise<PoolCandidate | null> {
  const budget = { calls: 40 };
  const lists = await Promise.all(POOL_MANAGERS.map((pm) => getLogsAll(rpc, pm.address, [INITIALIZE_TOPIC, poolId.toLowerCase()], head, budget).then((ls) => ls.map((l) => candidateFromLog(pm, l)))));
  for (const l of lists) for (const c of l) if (c) return c;
  return null;
}

// ── state ────────────────────────────────────────────────────────────────────

const slotOf = (poolId: string): bigint => BigInt(ethers.keccak256(CODER.encode(["bytes32", "uint256"], [poolId, POOLS_SLOT])));

function decodeState(slot0: CallResult, liquidity: CallResult): PoolState | null {
  if (!slot0.ok || !liquidity.ok) return null;
  const s0 = BigInt(slot0.data);
  const sqrtPriceX96 = s0 & ((1n << 160n) - 1n);
  let tick = Number((s0 >> 160n) & 0xffffffn);
  if (tick >= 0x800000) tick -= 0x1000000;
  const liq = BigInt(liquidity.data) & ((1n << 128n) - 1n);
  return {
    initialized: sqrtPriceX96 > 0n, sqrtPriceX96, tick,
    protocolFeePips: Number((s0 >> 184n) & 0xffffffn), lpFeePips: Number((s0 >> 208n) & 0xffffffn),
    liquidity: liq, virtualQuoteReserve: sqrtPriceX96 > 0n ? (liq << 96n) / sqrtPriceX96 : 0n,
  };
}

/** slot0 + liquidity of many pools, two extsload reads each, packed into Multicall3 calls. Pools beyond MAX_STATE_READS are not read. */
export async function readPoolStates(rpc: RpcFn, candidates: ReadonlyArray<PoolCandidate>, blockTag: string): Promise<Map<string, PoolState>> {
  const out = new Map<string, PoolState>();
  const list = candidates.slice(0, MAX_STATE_READS);
  const chunks: PoolCandidate[][] = [];
  for (let i = 0; i < list.length; i += STATE_CHUNK) chunks.push(list.slice(i, i + STATE_CHUNK));
  for (const chunk of chunks) {
    const calls = chunk.flatMap((c) => {
      const base = slotOf(c.id);
      return [0n, 3n].map((off) => ({ target: c.pm.address, data: EXTSLOAD.encodeFunctionData("extsload", [ethers.toBeHex(base + off, 32)]) }));
    });
    const res = await multicall(rpc, calls, blockTag);
    chunk.forEach((c, i) => { const st = decodeState(res[2 * i], res[2 * i + 1]); if (st) out.set(c.id, st); });
  }
  return out;
}

// ── quote asset / ranking ────────────────────────────────────────────────────

export interface QuoteAsset { address: string; symbol: string; native: boolean; isHype: boolean; index: 0 | 1 }

export function quoteAssetOf(key: PoolKey, tokenHint?: string): QuoteAsset {
  const known = (a: string): boolean => Object.prototype.hasOwnProperty.call(KNOWN_QUOTE_ASSETS, a.toLowerCase());
  const hype = (a: string): boolean => a === NATIVE || a.toLowerCase() === WHYPE_ELYSIUM.toLowerCase();
  let index: 0 | 1;
  if (tokenHint) index = key.currency0.toLowerCase() === tokenHint.toLowerCase() ? 1 : 0;
  else if (hype(key.currency0)) index = 0;
  else if (hype(key.currency1)) index = 1;
  else if (known(key.currency0)) index = 0;
  else if (known(key.currency1)) index = 1;
  else index = 0;
  const address = index === 0 ? key.currency0 : key.currency1;
  const meta = KNOWN_QUOTE_ASSETS[address.toLowerCase()];
  return { address, symbol: meta?.symbol ?? `${address.slice(0, 6)}…${address.slice(-4)}`, native: address === NATIVE, isHype: meta?.isHype ?? false, index };
}

export function familyIdOf(key: PoolKey): { family: string; launchpad: boolean; entry: HookFamily | undefined } {
  if (key.hooks === NATIVE || BigInt(key.hooks) === 0n) return { family: "plain", launchpad: false, entry: undefined };
  const entry = familyByHook(key.hooks);
  return entry ? { family: entry.id, launchpad: true, entry } : { family: "unknown-hook", launchpad: false, entry: undefined };
}

export function toReportPool(c: PoolCandidate, state: PoolState | undefined, tokenHint: string | undefined, source: string): HookScanPool {
  const { family, launchpad } = familyIdOf(c.key);
  const q = quoteAssetOf(c.key, tokenHint);
  return {
    id: c.id, family, launchpad, poolManager: c.pm.address, currency0: c.key.currency0, currency1: c.key.currency1,
    fee: c.key.fee, feeIsDynamic: isDynamicFee(c.key.fee), tickSpacing: c.key.tickSpacing,
    quoteAsset: { address: q.address, symbol: q.symbol, native: q.native, isHype: q.isHype },
    keyProof: { method: "keccak256(abi.encode(currency0,currency1,fee,tickSpacing,hooks))", matches: true, source },
    state: state
      ? { initialized: state.initialized, sqrtPriceX96: state.sqrtPriceX96.toString(), tick: state.tick, protocolFeePips: state.protocolFeePips, lpFeePips: state.lpFeePips, liquidity: state.liquidity.toString(), virtualQuoteReserve: state.virtualQuoteReserve.toString() }
      : { initialized: false },
  };
}

export interface PoolHints { depthById: Map<string, bigint> }

function cmpBig(a: bigint, b: bigint): number {
  return a === b ? 0 : a > b ? -1 : 1;
}

/** Order: initialised pools, quoted in HYPE (native or WHYPE), API depth hint (HYPE wei, any hint beats none), then on-chain virtual reserve. */
export function rankCandidates(cands: ReadonlyArray<PoolCandidate>, states: ReadonlyMap<string, PoolState>, hints: PoolHints, tokenHint: string): PoolCandidate[] {
  const score = (c: PoolCandidate): { init: bigint; hype: bigint; hint: bigint; vres: bigint } => {
    const st = states.get(c.id);
    return {
      init: st?.initialized ? 1n : 0n, hype: quoteAssetOf(c.key, tokenHint).isHype ? 1n : 0n,
      hint: hints.depthById.get(c.id) ?? -1n, vres: st?.virtualQuoteReserve ?? 0n,
    };
  };
  return [...cands].sort((a, b) => {
    const x = score(a);
    const y = score(b);
    return cmpBig(x.init, y.init) || cmpBig(x.hype, y.hype) || cmpBig(x.hint, y.hint) || cmpBig(x.vres, y.vres);
  });
}

// ── fee settings (read from the hook contract) ───────────────────────────────

const IFACES = {
  montra: new ethers.Interface(MONTRA_HOOK_ABI),
  boxaPools: new ethers.Interface(BOXA_POOLS_ABI),
  boxaUni: new ethers.Interface(BOXA_UNI_ABI),
  elyspump: new ethers.Interface(ELYSPUMP_ABI),
  kleos: new ethers.Interface(KLEOS_ABI),
};

/** The 32-byte words of a return value (flat static structs are returned as consecutive words). */
export function wordsOf(data: string): bigint[] {
  const hex = data.startsWith("0x") ? data.slice(2) : data;
  if (hex.length % 64 !== 0) return [];
  const out: bigint[] = [];
  for (let i = 0; i < hex.length; i += 64) out.push(BigInt(`0x${hex.slice(i, i + 64)}`));
  return out;
}

export interface FeeContext {
  rpc: RpcFn;
  blockTag: string;
  /** Block timestamp (seconds) used to decide whether an early-buy window is still open. */
  blockTimestamp: number;
  pool: PoolCandidate;
  state: PoolState | undefined;
  family: HookFamily | undefined;
  token: string | undefined;
}

const MAX_PIPS = 1_000_000n;
const MAX_BPS = 10_000n;
const bpsFromPips = (p: bigint): number => Number(p) / 100;
const word = (w: bigint[] | null, i: number): bigint | undefined => (w && i < w.length ? w[i] : undefined);

type Getter = readonly [name: string, fn: string, args: readonly unknown[]];

async function readGetters(ctx: FeeContext, iface: ethers.Interface, getters: ReadonlyArray<Getter>): Promise<Map<string, bigint[] | null>> {
  const calls = getters.map(([, fn, args]) => ({ target: ctx.pool.key.hooks, data: iface.encodeFunctionData(fn, [...args]) }));
  const res = await multicall(ctx.rpc, calls, ctx.blockTag);
  return new Map(getters.map(([name], i) => [name, res[i].ok && res[i].data.length > 2 ? wordsOf(res[i].data) : null]));
}

function put(raw: Record<string, string>, name: string, v: bigint | undefined): void {
  if (v !== undefined) raw[name] = v.toString();
}

function pairBps(buyRaw: bigint | undefined, sellRaw: bigint | undefined, unit: "pips" | "bps", notes: string[]): { buyBps?: number; sellBps?: number } {
  const cap = unit === "pips" ? MAX_PIPS : MAX_BPS;
  if (buyRaw === undefined || sellRaw === undefined) return {};
  if (buyRaw > cap || sellRaw > cap) { notes.push(`Fee words read from the hook are above 100% (${buyRaw}/${sellRaw} ${unit}): layout mismatch, fees not used.`); return {}; }
  return unit === "pips" ? { buyBps: bpsFromPips(buyRaw), sellBps: bpsFromPips(sellRaw) } : { buyBps: Number(buyRaw), sellBps: Number(sellRaw) };
}

export async function readFees(ctx: FeeContext): Promise<{ fees: HookScanFees; notes: string[] }> {
  const notes: string[] = [];
  const raw: Record<string, string> = {};
  const poolId = ctx.pool.id;
  const dynamic = isDynamicFee(ctx.pool.key.fee);
  const poolFeePips = ctx.state?.initialized ? ctx.state.lpFeePips : dynamic ? undefined : ctx.pool.key.fee;
  const unavailable = (): HookScanFees => ({ read: false, source: "unavailable", ...(poolFeePips !== undefined ? { poolFeePips } : {}), raw });

  // no hook: only the pool fee applies, and it is fixed
  if (BigInt(ctx.pool.key.hooks) === 0n) {
    if (poolFeePips === undefined) return { fees: unavailable(), notes };
    raw.lpFeePips = String(poolFeePips);
    if (ctx.state && ctx.state.protocolFeePips !== 0) {
      raw.protocolFeePips = String(ctx.state.protocolFeePips);
      notes.push("The PoolManager reports a non-zero protocol fee for this pool; it is not included in the fee shown.");
      return { fees: { read: false, source: "pool-slot0", poolFeePips, raw }, notes };
    }
    return { fees: { read: true, source: "pool-slot0", buyBps: poolFeePips / 100, sellBps: poolFeePips / 100, poolFeePips, raw }, notes };
  }
  const layout = ctx.family?.feeLayout ?? null;
  if (layout === null) {
    if (poolFeePips !== undefined) { raw.lpFeePips = String(poolFeePips); return { fees: { read: false, source: "pool-slot0", poolFeePips, raw }, notes }; }
    return { fees: unavailable(), notes };
  }

  try {
    if (layout === "montra") {
      const g = await readGetters(ctx, IFACES.montra, [
        ["currentBuyFeeRate", "currentBuyFeeRate", [poolId]], ["poolConfig", "poolConfig", [poolId]], ["MAX_TOTAL_FEE_PIPS", "MAX_TOTAL_FEE_PIPS", []],
        ["MAX_EARLY_BUY_FEE_PIPS", "MAX_EARLY_BUY_FEE_PIPS", []], ["MAX_EARLY_BUY_FEE_WINDOW", "MAX_EARLY_BUY_FEE_WINDOW", []],
      ]);
      const cfg = g.get("poolConfig") ?? null;
      const buy = word(g.get("currentBuyFeeRate") ?? null, 0);
      const total = word(cfg, 0);
      const exists = word(cfg, 3);
      put(raw, "currentBuyFeeRatePips", buy); put(raw, "totalFeePips", total); put(raw, "lpFeePips", word(cfg, 1)); put(raw, "protocolFeePips", word(cfg, 2));
      put(raw, "feeLocked", word(cfg, 7)); put(raw, "earlyBuyFeeUntil", word(cfg, 8)); put(raw, "earlyBuyFeeStartPips", word(cfg, 19)); put(raw, "earlyBuyFeeWindowSeconds", word(cfg, 20));
      put(raw, "MAX_TOTAL_FEE_PIPS", word(g.get("MAX_TOTAL_FEE_PIPS") ?? null, 0));
      const maxEarlyPips = word(g.get("MAX_EARLY_BUY_FEE_PIPS") ?? null, 0);
      const maxEarlyWindow = word(g.get("MAX_EARLY_BUY_FEE_WINDOW") ?? null, 0);
      put(raw, "MAX_EARLY_BUY_FEE_PIPS", maxEarlyPips); put(raw, "MAX_EARLY_BUY_FEE_WINDOW", maxEarlyWindow);
      if (exists !== 1n) { notes.push("Montra's hook has no registered config for this pool id: fees not read."); return { fees: unavailable(), notes }; }
      const { buyBps, sellBps } = pairBps(buy, total, "pips", notes);
      const until = word(cfg, 8);
      const start = word(cfg, 19);
      const window = word(cfg, 20);
      const protocol = word(cfg, 2);
      return {
        notes,
        fees: {
          read: buyBps !== undefined, source: "hook-contract", ...(buyBps !== undefined ? { buyBps, sellBps } : {}),
          ...(protocol !== undefined && total !== undefined && total > 0n ? { platformShareBps: Math.round(Number((protocol * 10_000n) / total)) } : {}),
          ...(maxEarlyPips !== undefined && maxEarlyWindow !== undefined ? { earlyBuyLimit: { raw: `${maxEarlyPips} pips for ${maxEarlyWindow} s`, unit: "pips (fee ceiling) for seconds after launch", note: "Contract-wide ceiling for the early-buy fee (MAX_EARLY_BUY_FEE_PIPS during MAX_EARLY_BUY_FEE_WINDOW); the pool's own start fee and window are in antiSnipe." } } : {}),
          ...(until !== undefined && start !== undefined && window !== undefined && (start > 0n || window > 0n || until > 0n)
            ? { antiSnipe: { active: until > BigInt(ctx.blockTimestamp), windowSeconds: Number(window), maxFeeBps: bpsFromPips(start), ...(until > 0n ? { endsAt: new Date(Number(until) * 1000).toISOString() } : {}), note: until > BigInt(ctx.blockTimestamp) ? "The early-buy window is open: the buy fee is higher than the base fee until it ends." : "No early-buy window is open for this pool." } }
            : {}),
          ...(poolFeePips !== undefined ? { poolFeePips } : {}), raw,
        },
      };
    }

    if (layout === "boxa-pools") {
      const g = await readGetters(ctx, IFACES.boxaPools, [
        ["pools", "pools", [poolId]], ["TREASURY_BPS", "TREASURY_BPS", []], ["MAX_FEE_PIPS", "MAX_FEE_PIPS", []], ["MIN_FEE_PIPS", "MIN_FEE_PIPS", []], ["ANTI_SNIPE_DURATION", "ANTI_SNIPE_DURATION", []],
      ]);
      const w = g.get("pools") ?? null;
      if (!w || w.length < 10) { notes.push("pools(poolId) did not return the expected words: fees not read."); return { fees: unavailable(), notes }; }
      w.forEach((v, i) => { raw[`pools.word${i}`] = v.toString(); });
      const treasury = word(g.get("TREASURY_BPS") ?? null, 0);
      const duration = word(g.get("ANTI_SNIPE_DURATION") ?? null, 0);
      put(raw, "TREASURY_BPS", treasury); put(raw, "MAX_FEE_PIPS", word(g.get("MAX_FEE_PIPS") ?? null, 0)); put(raw, "MIN_FEE_PIPS", word(g.get("MIN_FEE_PIPS") ?? null, 0)); put(raw, "ANTI_SNIPE_DURATION", duration);
      const { buyBps, sellBps } = pairBps(w[w.length - 2], w[w.length - 1], "pips", notes);
      return {
        notes,
        fees: {
          read: buyBps !== undefined, source: "hook-contract", ...(buyBps !== undefined ? { buyBps, sellBps } : {}),
          ...(treasury !== undefined ? { platformShareBps: Number(treasury) } : {}),
          ...(duration !== undefined ? { antiSnipe: { windowSeconds: Number(duration), note: `Launch anti-snipe window of ${duration} s (ANTI_SNIPE_DURATION). What the hook does inside the window is not decoded.` } } : {}),
          ...(poolFeePips !== undefined ? { poolFeePips } : {}), raw,
        },
      };
    }

    if (layout === "boxa-uni-pools") {
      const g = await readGetters(ctx, IFACES.boxaUni, [
        ["pools", "pools", [poolId]], ["BASE_FEE_PIPS", "BASE_FEE_PIPS", []], ["extraCutBps", "extraCutBps", []], ["MAX_EXTRA_CUT_BPS", "MAX_EXTRA_CUT_BPS", []],
        ["MAX_TOTAL_FEE_PIPS", "MAX_TOTAL_FEE_PIPS", []], ["ANTI_SNIPE_DURATION", "ANTI_SNIPE_DURATION", []],
      ]);
      const w = g.get("pools") ?? null;
      const base = word(g.get("BASE_FEE_PIPS") ?? null, 0);
      if (!w || w.length < 11 || base === undefined) { notes.push("pools(poolId) / BASE_FEE_PIPS did not return the expected values: fees not read."); return { fees: unavailable(), notes }; }
      w.forEach((v, i) => { raw[`pools.word${i}`] = v.toString(); });
      put(raw, "BASE_FEE_PIPS", base); put(raw, "extraCutBps", word(g.get("extraCutBps") ?? null, 0)); put(raw, "MAX_EXTRA_CUT_BPS", word(g.get("MAX_EXTRA_CUT_BPS") ?? null, 0));
      put(raw, "MAX_TOTAL_FEE_PIPS", word(g.get("MAX_TOTAL_FEE_PIPS") ?? null, 0));
      const duration = word(g.get("ANTI_SNIPE_DURATION") ?? null, 0);
      put(raw, "ANTI_SNIPE_DURATION", duration);
      const { buyBps, sellBps } = pairBps(base + w[8], base + w[9], "pips", notes);
      return {
        notes,
        fees: {
          read: buyBps !== undefined, source: "hook-contract", ...(buyBps !== undefined ? { buyBps, sellBps } : {}),
          ...(duration !== undefined ? { antiSnipe: { windowSeconds: Number(duration), note: `Launch anti-snipe window of ${duration} s (ANTI_SNIPE_DURATION). What the hook does inside the window is not decoded.` } } : {}),
          ...(poolFeePips !== undefined ? { poolFeePips } : {}), raw,
        },
      };
    }

    if (layout === "elyspump") {
      const token = ctx.token;
      if (!token) { notes.push("ElysPump fees are keyed by token; no token known for this pool."); return { fees: unavailable(), notes }; }
      const g = await readGetters(ctx, IFACES.elyspump, [
        ["currentBuyFeeBps", "currentBuyFeeBps", [token]], ["launches", "launches", [token]], ["PLATFORM_SHARE_BPS", "PLATFORM_SHARE_BPS", []],
        ["MAX_SNIPE_SECS", "MAX_SNIPE_SECS", []], ["MAX_SNIPE_BPS", "MAX_SNIPE_BPS", []], ["MAX_FEE_BPS", "MAX_FEE_BPS", []], ["LP_FEE", "LP_FEE", []],
      ]);
      const buy = word(g.get("currentBuyFeeBps") ?? null, 0);
      const launch = g.get("launches") ?? null;
      const sell = word(launch, 4);
      const baseBuy = word(launch, 3);
      if (launch) launch.forEach((v, i) => { raw[`launches.word${i}`] = v.toString(); });
      put(raw, "currentBuyFeeBps", buy);
      const platform = word(g.get("PLATFORM_SHARE_BPS") ?? null, 0);
      const secs = word(g.get("MAX_SNIPE_SECS") ?? null, 0);
      const snipeBps = word(g.get("MAX_SNIPE_BPS") ?? null, 0);
      put(raw, "PLATFORM_SHARE_BPS", platform); put(raw, "MAX_SNIPE_SECS", secs); put(raw, "MAX_SNIPE_BPS", snipeBps); put(raw, "MAX_FEE_BPS", word(g.get("MAX_FEE_BPS") ?? null, 0)); put(raw, "LP_FEE", word(g.get("LP_FEE") ?? null, 0));
      const { buyBps, sellBps } = pairBps(buy, sell, "bps", notes);
      return {
        notes,
        fees: {
          read: buyBps !== undefined, source: "hook-contract", ...(buyBps !== undefined ? { buyBps, sellBps } : {}),
          ...(platform !== undefined ? { platformShareBps: Number(platform) } : {}),
          ...(secs !== undefined && snipeBps !== undefined ? { earlyBuyLimit: { raw: `${snipeBps} bps for ${secs} s`, unit: "bps (fee ceiling) for seconds after launch", note: "Contract-wide anti-snipe ceilings (MAX_SNIPE_BPS during MAX_SNIPE_SECS); what a given pool charges now is the buy fee above." } } : {}),
          ...(buy !== undefined && baseBuy !== undefined ? { antiSnipe: { active: buy > baseBuy, ...(snipeBps !== undefined ? { maxFeeBps: Number(snipeBps) } : {}), ...(secs !== undefined ? { windowSeconds: Number(secs) } : {}), note: buy > baseBuy ? "The current buy fee is above the pool's base buy fee: an anti-snipe surcharge is active." : "The current buy fee equals the pool's base buy fee: no anti-snipe surcharge is active." } } : {}),
          ...(poolFeePips !== undefined ? { poolFeePips } : {}), raw,
        },
      };
    }

    // kleos
    const token = ctx.token;
    if (!token) { notes.push("Kleos fees are keyed by token; no token known for this pool."); return { fees: unavailable(), notes }; }
    const g = await readGetters(ctx, IFACES.kleos, [
      ["taxOf", "taxOf", [token]], ["MAX_TAX_BPS", "MAX_TAX_BPS", []], ["MIN_TAX_BPS", "MIN_TAX_BPS", []], ["MAX_PLATFORM_BPS", "MAX_PLATFORM_BPS", []],
    ]);
    const tax = g.get("taxOf") ?? null;
    if (!tax || tax.length < 5) { notes.push("taxOf(token) did not return the expected words: fees not read."); return { fees: unavailable(), notes }; }
    tax.forEach((v, i) => { raw[`taxOf.word${i}`] = v.toString(); });
    put(raw, "MAX_TAX_BPS", word(g.get("MAX_TAX_BPS") ?? null, 0)); put(raw, "MIN_TAX_BPS", word(g.get("MIN_TAX_BPS") ?? null, 0)); put(raw, "MAX_PLATFORM_BPS", word(g.get("MAX_PLATFORM_BPS") ?? null, 0));
    const { buyBps, sellBps } = pairBps(tax[2], tax[3], "bps", notes);
    return {
      notes,
      fees: {
        read: buyBps !== undefined, source: "hook-contract", ...(buyBps !== undefined ? { buyBps, sellBps } : {}),
        ...(tax[4] <= MAX_BPS ? { platformShareBps: Number(tax[4]) } : {}), ...(poolFeePips !== undefined ? { poolFeePips } : {}), raw,
      },
    };
  } catch (e) {
    notes.push(`Fee getters failed (${e instanceof Error ? e.message.slice(0, 100) : "error"}): fees not read from the hook.`);
    return { fees: unavailable(), notes };
  }
}

// ── quotes ───────────────────────────────────────────────────────────────────

const UNEXPECTED_REVERT_BYTES = "0x6190b2b0";
const NOT_ENOUGH_LIQUIDITY = "0x7a5ed734";
const POOL_NOT_INITIALIZED = "0x486aa307";
const ERROR_STRING = "0x08c379a0";

/** Short, factual description of a quoter revert (a V4Quoter wraps the pool revert in UnexpectedRevertBytes). */
export function describeQuoteRevert(data: string): string {
  if (data.length < 10) return "reverted without data";
  const sel = data.slice(0, 10).toLowerCase();
  if (sel === UNEXPECTED_REVERT_BYTES) {
    try {
      const [inner] = CODER.decode(["bytes"], `0x${data.slice(10)}`);
      const innerSel = String(inner).slice(0, 10).toLowerCase();
      if (innerSel === NOT_ENOUGH_LIQUIDITY) return "no liquidity (NotEnoughLiquidity)";
      if (innerSel === POOL_NOT_INITIALIZED) return "pool not initialized";
      return `pool reverted (${innerSel})`;
    } catch { return "reverted (undecodable)"; }
  }
  if (sel === POOL_NOT_INITIALIZED) return "pool not initialized";
  if (sel === NOT_ENOUGH_LIQUIDITY) return "no liquidity (NotEnoughLiquidity)";
  if (sel === ERROR_STRING) {
    try {
      // eslint-disable-next-line no-control-regex
      return `reverted: ${String(CODER.decode(["string"], `0x${data.slice(10)}`)[0]).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80)}`;
    } catch { return "reverted"; }
  }
  return `reverted (${sel})`;
}

export type LegQuote = { ok: true; out: bigint } | { ok: false; error: string };

export interface QuoteRoute {
  quotedBy: string;
  buy(amountInRaw: bigint): Promise<LegQuote>;
  sell(tokensInRaw: bigint): Promise<LegQuote>;
}

const UINT128_MAX = (1n << 128n) - 1n;

async function callQuote(rpc: RpcFn, to: string, data: string, blockTag: string, decode: (hex: string) => bigint): Promise<LegQuote> {
  const r = await tryCall(rpc, to, data, blockTag);
  if (!r.ok) return { ok: false, error: describeQuoteRevert(r.data) };
  try { return { ok: true, out: decode(r.data) }; } catch { return { ok: false, error: "quoter returned an undecodable value" }; }
}

/** The route that quotes this pool with its own quoter, or the reason there is none. */
export function quoteRouteFor(rpc: RpcFn, pool: PoolCandidate, quote: QuoteAsset, token: string, family: HookFamily | undefined, blockTag: string): QuoteRoute | { unavailable: string } {
  const venue = pool.pm.venue;
  if (venue.kind === "v4-quoter") {
    const iface = new ethers.Interface([QUOTER_ABIS[venue.fn]]);
    const keyTuple = [pool.key.currency0, pool.key.currency1, pool.key.fee, pool.key.tickSpacing, pool.key.hooks];
    const leg = (zeroForOne: boolean, amount: bigint): Promise<LegQuote> | LegQuote => {
      if (venue.amountType === "uint128" && amount > UINT128_MAX) return { ok: false, error: "amount exceeds uint128 for this quoter" };
      const data = iface.encodeFunctionData(venue.fn, [[keyTuple, zeroForOne, amount, "0x"]]);
      return callQuote(rpc, venue.quoter, data, blockTag, (hex) => BigInt(iface.decodeFunctionResult(venue.fn, hex)[0]));
    };
    const buyZeroForOne = quote.index === 0;
    return {
      quotedBy: `V4Quoter ${venue.quoter} ${venue.fn} (PoolManager ${pool.pm.address})`,
      buy: async (a) => leg(buyZeroForOne, a),
      sell: async (a) => leg(!buyZeroForOne, a),
    };
  }
  if (!family || (family.id !== "kleos-v4" && family.id !== "kleos-v4b") || !family.router) return { unavailable: "the Kleos PoolManager has no quoter of its own and this hook is not a known Kleos router family" };
  if (!quote.native) return { unavailable: "Kleos routers quote native HYPE pools only" };
  const abi = KLEOS_ROUTER_QUOTE_ABIS[family.id];
  const iface = new ethers.Interface([...abi]);
  const extra = family.id === "kleos-v4b" ? [0] : [];
  const run = (fn: "quoteBuy" | "quoteSell", amount: bigint): Promise<LegQuote> =>
    callQuote(rpc, family.router as string, iface.encodeFunctionData(fn, [token, amount, ...extra]), blockTag, (hex) => BigInt(iface.decodeFunctionResult(fn, hex)[0]));
  return { quotedBy: `Kleos router ${family.router} quoteBuy/quoteSell (${family.id})`, buy: (a) => run("quoteBuy", a), sell: (a) => run("quoteSell", a) };
}

export interface RoundTripInput { sizes: ReadonlyArray<number>; route: QuoteRoute | { unavailable: string }; quote: QuoteAsset; feeRoundTripPct: number | null }

/** Buy quote of `size` HYPE, then sell quote of exactly the tokens the buy quote returns. Sizes run in parallel. */
export async function quoteRoundTrips(i: RoundTripInput): Promise<HookScanRoundTrip[]> {
  return Promise.all(i.sizes.map(async (size): Promise<HookScanRoundTrip> => {
    const hypeIn = ethers.parseEther(String(size));
    const failed = (error: string, quotedBy: string): HookScanRoundTrip => ({ sizeHype: size, ok: false, hypeIn: hypeIn.toString(), quotedBy, error });
    if (!i.quote.isHype) return failed(`the pool's quote asset is ${i.quote.symbol} (${i.quote.address}), not HYPE: sizes are HYPE-denominated and are not quoted`, "none");
    if ("unavailable" in i.route) return failed(i.route.unavailable, "none");
    const route = i.route;
    try {
      const buy = await route.buy(hypeIn);
      if (!buy.ok) return failed(`buy quote: ${buy.error}`, route.quotedBy);
      if (buy.out === 0n) return failed("buy quote returned zero tokens", route.quotedBy);
      const sell = await route.sell(buy.out);
      if (!sell.ok) return { ...failed(`sell quote: ${sell.error}`, route.quotedBy), tokensOut: buy.out.toString() };
      const cost = costPct(hypeIn, sell.out);
      const d = decomposeRoundTrip(cost, i.feeRoundTripPct);
      return {
        sizeHype: size, ok: true, hypeIn: hypeIn.toString(), tokensOut: buy.out.toString(), hypeBack: sell.out.toString(), roundTripCostPct: d.roundTripCostPct,
        hookFeePct: d.hookFeePct, priceImpactPct: d.priceImpactPct, ...(d.impactNote ? { impactNote: d.impactNote } : {}), quotedBy: route.quotedBy,
      };
    } catch (e) {
      return failed(`quote failed: ${e instanceof Error ? e.message.slice(0, 120) : "error"}`, route.quotedBy);
    }
  }));
}

/** Compound fee over a buy then a sell, or null when either leg's fee was not read. */
export function roundTripFeePct(fees: HookScanFees): number | null {
  return fees.buyBps !== undefined && fees.sellBps !== undefined ? compoundFeePct(bpsToPct(fees.buyBps), bpsToPct(fees.sellBps)) : null;
}

/** Buy quote at `size` against the pool's own slot0 price (no fee, no impact). Negative = the quote is below spot. */
export function spotComparison(state: PoolState, quote: QuoteAsset, size: number, buyOut: bigint) {
  const q192 = 1n << 192n;
  const p = state.sqrtPriceX96 * state.sqrtPriceX96;
  const hypeIn = ethers.parseEther(String(size));
  const spot = quote.index === 0 ? (hypeIn * p) / q192 : (hypeIn * q192) / p;
  if (spot <= 0n) return undefined;
  const ratio = Number(((buyOut - spot) * 100_000_000n) / spot) / 1_000_000;
  return {
    buyQuoteVsSpotPct: ratio, spotTokensOut: spot.toString(), quotedTokensOut: buyOut.toString(), sizeHype: size,
    note: "Single-leg comparison: the buy quote against the pool's current slot0 price. The gap is the fee on the buy leg plus price impact; it needs no sell quote.",
  };
}

