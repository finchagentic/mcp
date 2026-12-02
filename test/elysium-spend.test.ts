// elysium_buy / sell / launch_token / bridge_deposit and elysium_token_risk against a mocked chain.
// No network, no real wallet: the signer is a throwaway key that is never funded, and nothing is ever broadcast.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ethers } from "ethers";
import { z } from "zod";

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "finch-ely-test-"));
process.env.HOME = TMP_HOME;
process.env.FINCH_WALLET_PASSPHRASE = "test-passphrase";

vi.mock("../src/wallet.js", async () => {
  const { ethers: e } = await import("ethers");
  const w = new e.Wallet("0x" + "22".repeat(32));
  return { getOrCreateWallet: async () => w };
});

import { ELYSIUM_SPEND_TOOLS, handleElysiumSpendTool, resetElysiumSpendState } from "../src/tools/elysium-spend.js";
import { handleElysiumRiskTool } from "../src/tools/elysium-risk.js";
import { DEFAULT_ELYSIUM_RPC, MONTRA_API } from "../src/tools/elysium.js";
import { DEFAULT_HYPEREVM_RPC, ELYSIUM_INBOX, HYPERLIQUID_INFO, IFACES, MONTRA_REGISTRY, resetElysiumCaches } from "../src/tools/elysium-chain.js";
import { resetQuotes } from "../src/spend-gate.js";
import { ALL_TOOLS } from "../src/server.js";
import { annotationsFor } from "../src/annotations.js";
import { normalizeMoneyResult } from "../src/money-structure.js";

const WALLET = new ethers.Wallet("0x" + "22".repeat(32)).address;
const TOKEN = ethers.getAddress("0x602d3c9e403f514ee97a1459601d35aef8d79de6");
const HOOK = ethers.getAddress("0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec");
const FACTORY = ethers.getAddress("0x38d3ef3a06d18fa3286fb5deafe611be725fcd15");
const ROUTER = ethers.getAddress("0xc6e9a8e1a99023b67067b8a3605403b8d7b3a157");
const LENS = ethers.getAddress("0xb4c202910c40c3a83f6c55683460790aaec487d4");
const IMPL = ethers.getAddress("0x10b0292fb853966d3039d80bbef98b1a9507f55f");
const coder = ethers.AbiCoder.defaultAbiCoder();
const E18 = 10n ** 18n;

interface World {
  chainId: bigint; hyperChainId: bigint; hl: number | null; montra: number | null; balance: bigint; tokenBalance: bigint; allowance: bigint;
  quoteOut: bigint; sellOut: bigint; quoteIsC0: boolean; quoteAddr: string; hookKnown: boolean; lensReverts: boolean; buyFee: number; sellFee: number; sqrt: bigint;
  receiptOk: boolean; launchEnabled: boolean; launchFee: bigint; code: Record<string, string>;
  sent: Array<{ chain: string; raw: string }>; posted: string[]; calls: string[];
}
let W: World;

const RpcReq = z.object({ method: z.string(), params: z.array(z.unknown()), id: z.number() });
const CallTx = z.object({ to: z.string(), data: z.string(), from: z.string().optional(), value: z.string().optional() });

/** Zero-filled value for an ABI type; tuples become objects keyed by component name so ethers can encode them. */
function zero(t: ethers.ParamType): unknown {
  if (t.baseType === "tuple") return Object.fromEntries((t.components ?? []).map((c) => [c.name, zero(c)]));
  if (t.baseType === "address") return ethers.ZeroAddress;
  if (t.baseType === "bool") return false;
  if (t.baseType === "string") return "";
  if (t.baseType === "bytes" || t.type.startsWith("bytes")) return t.type === "bytes" ? "0x" : ethers.ZeroHash;
  return 0n;
}
function viewResult(w: World): unknown {
  const out = IFACES.lens.getFunction("tokenView")!.outputs![0];
  const v = zero(out) as Record<string, Record<string, unknown> & unknown>;
  const key = w.quoteIsC0 ? [w.quoteAddr, TOKEN] : [TOKEN, w.quoteAddr];
  return {
    ...v,
    key: { currency0: key[0], currency1: key[1], fee: 0x800000, tickSpacing: 200, hooks: HOOK },
    config: { ...(v.config as object), exists: true, quoteIsCurrency0: w.quoteIsC0, stage: 2 },
    sqrtPriceX96: w.sqrt, effectiveTotalFee: BigInt(w.sellFee), buyEffectiveTotalFee: BigInt(w.buyFee),
  };
}

function rpcReply(chain: "elysium" | "hyper", method: string, params: unknown[]): unknown {
  const first = params[0];
  switch (method) {
    case "eth_chainId": return "0x" + (chain === "elysium" ? W.chainId : W.hyperChainId).toString(16);
    case "eth_getCode": return W.code[String(first).toLowerCase()] ?? "0x6001";
    case "eth_gasPrice": return "0x1dcd6500";
    case "eth_getBalance": return "0x" + W.balance.toString(16);
    case "eth_estimateGas": return "0x30d40";
    case "eth_getTransactionCount": return "0x7";
    case "eth_sendRawTransaction": W.sent.push({ chain, raw: String(first) }); return "0x" + "ab".repeat(32);
    case "eth_getTransactionReceipt": return W.receiptOk ? { status: "0x1", logs: receiptLogs() } : { status: "0x0", logs: [] };
    case "eth_getStorageAt": return "0x" + "0".repeat(64);
    case "eth_call": return ethCallReply(CallTx.parse(first));
    default: throw new Error(`unmocked ${method}`);
  }
}
function receiptLogs(): Array<{ address: string; topics: string[]; data: string }> {
  const ev = IFACES.factory.getEvent("TokenLaunched")!;
  const l = IFACES.factory.encodeEventLog(ev, [TOKEN, WALLET, ethers.id("pool"), 2n, ethers.ZeroAddress, true, 10n ** 27n, 0, WALLET, false, 0n, 0n]);
  return [{ address: FACTORY, topics: [...l.topics], data: l.data }];
}
function ethCallReply(tx: z.infer<typeof CallTx>): string {
  const to = ethers.getAddress(tx.to);
  const sel = tx.data.slice(0, 10);
  const sig = (iface: ethers.Interface, fn: string): string => iface.getFunction(fn)!.selector;
  if (to === MONTRA_REGISTRY) {
    if (sel === sig(IFACES.registry, "get")) {
      const [name] = IFACES.registry.decodeFunctionData("get", tx.data);
      const map: Record<string, string> = { factory: FACTORY, router: ROUTER, lens: LENS };
      return IFACES.registry.encodeFunctionResult("get", [map[ethers.decodeBytes32String(String(name))] ?? ethers.ZeroAddress]);
    }
    if (sel === sig(IFACES.registry, "isKnownHook")) return IFACES.registry.encodeFunctionResult("isKnownHook", [W.hookKnown]);
  }
  if (to === LENS) {
    if (W.lensReverts) throw new Error("execution reverted");
    return IFACES.lens.encodeFunctionResult("tokenView", [viewResult(W)]);
  }
  if (to === ROUTER) {
    if (sel === sig(IFACES.router, "quoteExactIn")) {
      const [, zeroForOne] = IFACES.router.decodeFunctionData("quoteExactIn", tx.data);
      return coder.encode(["uint256"], [zeroForOne === W.quoteIsC0 ? W.quoteOut : W.sellOut]);
    }
    return coder.encode(["uint256"], [W.quoteOut]); // swapExactIn simulation
  }
  if (to === TOKEN) {
    if (sel === sig(IFACES.erc20, "balanceOf")) return coder.encode(["uint256"], [W.tokenBalance]);
    if (sel === sig(IFACES.erc20, "allowance")) return coder.encode(["uint256"], [W.allowance]);
    throw new Error("execution reverted"); // owner() etc.
  }
  if (to === FACTORY) {
    if (sel === sig(IFACES.factory, "configCount")) return coder.encode(["uint256"], [8n]);
    if (sel === sig(IFACES.factory, "launchEnabled")) return coder.encode(["bool"], [W.launchEnabled]);
    if (sel === sig(IFACES.factory, "launchFee")) return coder.encode(["uint256"], [W.launchFee]);
    if (sel === sig(IFACES.factory, "getConfig")) {
      const [id] = IFACES.factory.decodeFunctionData("getConfig", tx.data);
      const tiers = [1, 2, 3, 5, 10];
      const i = Number(id);
      const out = IFACES.factory.getFunction("getConfig")!.outputs![0];
      const base = zero(out) as Record<string, unknown>;
      // rows 0-4: HYPE, tiers 1/2/3/5/10, no anti-snipe; rows 5-7: 3% with an anti-snipe fee (must be skipped)
      const row = i < 5 ? { totalFeePips: tiers[i] * 10_000, earlyBuyFeeStartPips: 0 } : { totalFeePips: 30_000, earlyBuyFeeStartPips: 990_000 };
      return IFACES.factory.encodeFunctionResult("getConfig", [{ ...base, ...row, quote: ethers.ZeroAddress, enabled: true, exists: true }]);
    }
    if (sel === sig(IFACES.factory, "launch")) return IFACES.factory.encodeFunctionResult("launch", [TOKEN, ethers.id("pool")]);
  }
  if (to === ELYSIUM_INBOX) return coder.encode(["uint256"], [1n]);
  if (to === IMPL.toLowerCase() || to === IMPL) throw new Error("execution reverted");
  throw new Error(`unmocked eth_call to ${to} ${sel}`);
}

function install(): void {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    W.calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url === HYPERLIQUID_INFO) return W.hl === null ? new Response("down", { status: 500 }) : new Response(JSON.stringify({ HYPE: String(W.hl) }));
    if (url === `${MONTRA_API}/api/tokens?limit=1`) return W.montra === null ? new Response("down", { status: 500 }) : new Response(JSON.stringify({ tokens: [{ quote: { native: true, usd: W.montra } }] }));
    if (url === `${MONTRA_API}/api/metadata`) { W.posted.push(String(init?.body)); return new Response(JSON.stringify({ id: "x", uri: "ipfs://bafytest" })); }
    if (url.startsWith(MONTRA_API)) return new Response("not found", { status: 404 });
    if (url === DEFAULT_ELYSIUM_RPC || url === DEFAULT_HYPEREVM_RPC) {
      const req = RpcReq.parse(JSON.parse(String(init?.body)));
      try { return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: rpcReply(url === DEFAULT_ELYSIUM_RPC ? "elysium" : "hyper", req.method, req.params) })); }
      catch (e) { return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { message: e instanceof Error ? e.message : "error" } })); }
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
}

const ledgerFile = path.join(TMP_HOME, ".finch", "spend-ledger.json");
const ledger = (): Array<{ state: string; tool: string; txHash?: string }> => (fs.existsSync(ledgerFile) ? z.object({ entries: z.array(z.object({ state: z.string(), tool: z.string(), txHash: z.string().optional() })) }).parse(JSON.parse(fs.readFileSync(ledgerFile, "utf8"))).entries : []);
const text = (r: { content: Array<{ text: string }> }): string => r.content.map((c) => c.text).join("\n");
const sc = (r: { structuredContent?: Record<string, unknown> }): Record<string, unknown> => r.structuredContent ?? {};

beforeEach(() => {
  for (const k of ["FINCH_ELYSIUM_ALLOW_SPEND", "FINCH_ALLOW_SPEND", "FINCH_SPEND_DISABLED", "FINCH_MAX_SPEND_USD_PER_CALL", "FINCH_MAX_SPEND_USD_PER_DAY", "FINCH_ELYSIUM_RPC_URL", "FINCH_HYPEREVM_RPC_URL"]) delete process.env[k];
  fs.rmSync(path.join(TMP_HOME, ".finch", "spend-ledger.json"), { force: true });
  resetQuotes(); resetElysiumCaches(); resetElysiumSpendState();
  W = {
    chainId: 99901n, hyperChainId: 999n, hl: 66, montra: 66, balance: 10n * E18, tokenBalance: 1_000_000n * E18, allowance: 0n,
    // price: 2,000,000 tokens per HYPE. A 0.5 HYPE buy at spot is 1,000,000 tokens; 3% fee leaves 970,000. A 500,000 token sale is 0.25 HYPE at spot, 0.2425 after fee.
    quoteOut: 970_000n * E18, sellOut: 2425n * 10n ** 14n, quoteIsC0: true, quoteAddr: ethers.ZeroAddress, hookKnown: true, lensReverts: false,
    buyFee: 30_000, sellFee: 30_000, sqrt: isqrt(2_000_000n << 192n), receiptOk: true, launchEnabled: true, launchFee: 0n, code: {}, sent: [], posted: [], calls: [],
  };
  install();
});
afterEach(() => { vi.unstubAllGlobals(); });
const enable = (): void => { process.env.FINCH_ELYSIUM_ALLOW_SPEND = "1"; process.env.FINCH_ALLOW_SPEND = "1"; };
const buy = (extra: Record<string, unknown> = {}) => handleElysiumSpendTool("elysium_buy", { token: TOKEN, amount: "0.5", ...extra });
async function buyConfirmed(extra: Record<string, unknown> = {}) {
  const p = await buy(extra);
  return buy({ ...extra, confirm: true, quoteId: sc(p).quoteId });
}
const Swap = ethers.Interface.from(["function swapExactIn(((address,address,uint24,int24,address),bool,uint128,uint128,address,uint256) s) payable returns (uint256)"]);
function isqrt(n: bigint): bigint {
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
}

describe("registration", () => {
  it("registers the four spend tools as destructive money tools with canonical structured results", () => {
    expect(ELYSIUM_SPEND_TOOLS.map((t) => t.name)).toEqual(["elysium_buy", "elysium_sell", "elysium_launch_token", "elysium_bridge_deposit"]);
    for (const t of ELYSIUM_SPEND_TOOLS) {
      expect(ALL_TOOLS.map((x) => x.name)).toContain(t.name);
      expect(annotationsFor(t.name)).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    const r = normalizeMoneyResult("elysium_bridge_deposit", { content: [{ type: "text", text: "x" }], structuredContent: { executed: true, txHash: "0x" + "ab".repeat(32) } });
    expect(r.structuredContent).toMatchObject({ status: "confirmed", chainId: 999 });
    expect(normalizeMoneyResult("elysium_buy", { content: [{ type: "text", text: "x" }], isError: true, structuredContent: { executed: false, status: "refused" } }).structuredContent).toMatchObject({ chainId: 99901 });
  });
});

describe("default-deny", () => {
  it.each([
    ["elysium_buy", { token: TOKEN, amount: "0.5" }],
    ["elysium_sell", { token: TOKEN, percent: 50 }],
    ["elysium_launch_token", { name: "A", symbol: "A", feeTierPct: 3 }],
    ["elysium_bridge_deposit", { amount: "1" }],
  ])("%s is refused without FINCH_ELYSIUM_ALLOW_SPEND and touches no network", async (name, args) => {
    process.env.FINCH_ALLOW_SPEND = "1"; // the global flag alone is not enough
    const r = await handleElysiumSpendTool(name, args);
    expect(r.isError).toBe(true);
    expect(sc(r)).toMatchObject({ executed: false, status: "refused", reason: "elysium_spend_disabled" });
    expect(W.calls).toHaveLength(0);
  });
  it("the chain flag alone is not enough either: the global gate still refuses", async () => {
    process.env.FINCH_ELYSIUM_ALLOW_SPEND = "1";
    const r = await buy();
    expect(sc(r)).toMatchObject({ executed: false, reason: "spend_disabled" });
    expect(W.sent).toHaveLength(0);
  });
  it("the kill-switch beats both flags", async () => {
    enable(); process.env.FINCH_SPEND_DISABLED = "1";
    expect(sc(await buy())).toMatchObject({ reason: "kill_switch" });
  });
});

describe("elysium_buy", () => {
  it("previews with a quoteId and signs nothing", async () => {
    enable();
    const r = await buy();
    expect(sc(r)).toMatchObject({ executed: false, status: "preview", chainId: 99901 });
    expect(String(sc(r).quoteId)).toMatch(/^q_/);
    expect(text(r)).toContain("Expected out: 970000.0 tokens");
    expect(text(r)).toContain("Min received (slippage 1%): 960300.0 tokens");
    expect(text(r)).toContain("≈ $33.00");
    expect(W.sent).toHaveLength(0);
    expect(ledger()).toHaveLength(0);
  });
  it("confirm=true without a matching quoteId stays a preview", async () => {
    enable();
    const p = await buy();
    const r = await buy({ slippagePct: 2, confirm: true, quoteId: sc(p).quoteId }); // a changed parameter invalidates the id
    expect(sc(r).status).toBe("preview");
    expect(W.sent).toHaveLength(0);
  });
  it("executes exactly once with the right calldata, value, recipient, chain and slippage floor", async () => {
    enable();
    const r = await buyConfirmed();
    expect(sc(r)).toMatchObject({ status: "confirmed", chainId: 99901, executed: true });
    expect(W.sent).toHaveLength(1);
    const tx = ethers.Transaction.from(W.sent[0].raw);
    expect(tx.to).toBe(ROUTER);
    expect(tx.chainId).toBe(99901n);
    expect(tx.value).toBe(E18 / 2n);
    expect(tx.from).toBe(WALLET);
    const [s] = Swap.decodeFunctionData("swapExactIn", tx.data);
    expect(s[1]).toBe(true); // quote is currency0: a buy swaps zeroForOne
    expect(s[2]).toBe(E18 / 2n);
    expect(s[3]).toBe((970_000n * E18 * 99n) / 100n);
    expect(s[4]).toBe(WALLET);
    expect(Number(s[5]) - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(300);
    expect(ledger()).toEqual([expect.objectContaining({ state: "committed", tool: "elysium_buy", txHash: "0x" + "ab".repeat(32) })]);
  });
  it("a single-use quoteId cannot be replayed", async () => {
    enable();
    const p = await buy();
    await buy({ confirm: true, quoteId: sc(p).quoteId });
    const replay = await buy({ confirm: true, quoteId: sc(p).quoteId });
    expect(sc(replay).status).toBe("preview");
    expect(W.sent).toHaveLength(1);
  });
  it("refuses a token that is not a Montra launch", async () => {
    enable(); W.lensReverts = true;
    const r = await buy();
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("not a Montra launch");
    expect(W.sent).toHaveLength(0);
  });
  it("refuses a hook the factory did not announce", async () => {
    enable(); W.hookKnown = false;
    expect(text(await buy())).toContain("not one Montra's factory announced");
  });
  it("refuses non-HYPE-quoted pools", async () => {
    enable(); W.quoteAddr = ethers.getAddress("0x00000000000000000000000000000000000000aa");
    expect(text(await buy())).toContain("not native HYPE");
  });
  it("refuses a buy inside an anti-snipe window (fee above 10%)", async () => {
    enable(); W.buyFee = 990_000;
    const r = await buy();
    expect(sc(r)).toMatchObject({ reason: "buy_fee_too_high" });
    expect(W.sent).toHaveLength(0);
  });
  it("refuses price impact above 5% even with a valid quote", async () => {
    enable(); W.quoteOut = 100_000n * E18; // a tenth of what spot gives for 0.5 HYPE
    expect(sc(await buy())).toMatchObject({ reason: "price_impact" });
  });
  it("refuses when the quote drifted more than 0.5% between preview and confirm", async () => {
    enable();
    const p = await buy();
    W.quoteOut = (970_000n * E18 * 98n) / 100n; // 2% worse
    const r = await buy({ confirm: true, quoteId: sc(p).quoteId });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Quote moved");
    expect(W.sent).toHaveLength(0);
  });
  it("releases the ledger reservation when the wallet cannot cover the spend", async () => {
    enable(); W.balance = E18 / 10n;
    const r = await buyConfirmed();
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Insufficient HYPE");
    expect(W.sent).toHaveLength(0);
    expect(ledger()).toHaveLength(0);
  });
  it("enforces the per-call USD cap before anything else", async () => {
    enable();
    W.quoteOut = 3_880_000n * E18;
    const r = await buy({ amount: "2" }); // 2 HYPE * $66 = $132 > $100 default
    expect(sc(r)).toMatchObject({ reason: "per_call_cap" });
    expect(W.calls.some((c) => c.includes("eth_sendRawTransaction"))).toBe(false);
  });
  it("fails closed when HYPE cannot be priced or the two price sources disagree", async () => {
    enable(); W.hl = null; W.montra = null;
    expect(sc(await buy())).toMatchObject({ reason: "unpriced" });
    resetElysiumCaches(); W.hl = 66; W.montra = 40;
    expect(sc(await buy())).toMatchObject({ reason: "unpriced" });
    resetElysiumCaches(); W.hl = 66; W.montra = null; // one good source is enough
    expect(sc(await buy()).status).toBe("preview");
  });
  it("refuses a simulation failure without sending, and a reverted tx is reported as reverted", async () => {
    enable(); W.receiptOk = false;
    const r = await buyConfirmed();
    expect(sc(r)).toMatchObject({ status: "reverted", chainId: 99901 });
    expect(r.isError).toBe(true);
    expect(W.sent).toHaveLength(1);
  });
  it("refuses an RPC that is not on chain 99901", async () => {
    enable(); W.chainId = 1n;
    const r = await buy();
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("not 99901");
  });
  it.each([{ amount: "0" }, { amount: "-1" }, { amount: "abc" }, { amount: "0.0000000000000000001" }, { slippagePct: 50 }, { token: "0x123" }])("rejects bad input %j before any chain call", async (bad) => {
    enable();
    const r = await buy(bad);
    expect(r.isError).toBe(true);
    expect(W.sent).toHaveLength(0);
  });
});

describe("elysium_sell", () => {
  const sell = (extra: Record<string, unknown> = {}) => handleElysiumSpendTool("elysium_sell", { token: TOKEN, percent: 50, ...extra });
  it("sends an exact approval to the registry's router first, then the swap", async () => {
    enable();
    const p = await sell();
    expect(text(p)).toContain("In:  500000.0 tokens");
    const r = await sell({ confirm: true, quoteId: sc(p).quoteId });
    expect(sc(r)).toMatchObject({ status: "confirmed", chainId: 99901 });
    expect(W.sent).toHaveLength(2);
    const approve = ethers.Transaction.from(W.sent[0].raw);
    expect(approve.to).toBe(TOKEN);
    const [spender, amt] = IFACES.erc20.decodeFunctionData("approve", approve.data);
    expect(spender).toBe(ROUTER);
    expect(amt).toBe(500_000n * E18);
    const swap = ethers.Transaction.from(W.sent[1].raw);
    expect(swap.to).toBe(ROUTER);
    expect(swap.value).toBe(0n);
    const [s] = Swap.decodeFunctionData("swapExactIn", swap.data);
    expect(s[1]).toBe(false); // a sale swaps oneForZero when the quote is currency0
    expect(s[4]).toBe(WALLET);
  });
  it("skips the approval when the allowance already covers the amount", async () => {
    enable(); W.allowance = 10n ** 30n;
    const p = await sell();
    await sell({ confirm: true, quoteId: sc(p).quoteId });
    expect(W.sent).toHaveLength(1);
  });
  it("needs exactly one of percent or amount, and refuses more than the balance", async () => {
    enable();
    expect((await sell({ amount: "1" })).isError).toBe(true);
    expect((await handleElysiumSpendTool("elysium_sell", { token: TOKEN })).isError).toBe(true);
    expect(text(await handleElysiumSpendTool("elysium_sell", { token: TOKEN, amount: "2000000" }))).toContain("exceeds your balance");
    expect(W.sent).toHaveLength(0);
  });
});

describe("elysium_launch_token", () => {
  const launch = (extra: Record<string, unknown> = {}) => handleElysiumSpendTool("elysium_launch_token", { name: "Smoke Test", symbol: "SMOKE", description: "hello", feeTierPct: 3, firstBuyHype: "0.1", ...extra });
  const Launch = IFACES.factory;
  it("previews the chosen row and uploads nothing until confirmed", async () => {
    enable();
    const r = await launch();
    expect(sc(r)).toMatchObject({ status: "preview" });
    expect(text(r)).toContain("fee tier 3% (factory row 2)");
    expect(text(r)).toContain("IRREVERSIBLE");
    expect(W.posted).toHaveLength(0);
    expect(W.sent).toHaveLength(0);
  });
  it("sends one launch with the right params and value, then reports the token from the TokenLaunched event", async () => {
    enable(); W.launchFee = E18 / 100n;
    const p = await launch();
    const r = await launch({ confirm: true, quoteId: sc(p).quoteId });
    expect(sc(r)).toMatchObject({ status: "confirmed", chainId: 99901, token: TOKEN.toLowerCase() });
    expect(text(r)).toContain(`https://montramarkets.xyz/token/${TOKEN.toLowerCase()}`);
    expect(W.posted).toHaveLength(1);
    expect(JSON.parse(W.posted[0])).toMatchObject({ name: "Smoke Test", symbol: "SMOKE" });
    expect(W.sent).toHaveLength(1);
    const tx = ethers.Transaction.from(W.sent[0].raw);
    expect(tx.to).toBe(FACTORY);
    expect(tx.value).toBe(E18 / 100n + E18 / 10n);
    const [params] = Launch.decodeFunctionData("launch", tx.data);
    expect(params.configId).toBe(2n); // 3% row without anti-snipe; the 3% anti-snipe rows (5-7) are skipped
    expect(params.name).toBe("Smoke Test");
    expect(params.metadataURI).toBe("ipfs://bafytest");
    expect(params.feeRecipients).toHaveLength(0);
    expect(params.firstBuyAmount).toBe(E18 / 10n);
    expect(params.supply).toBe(0n);
    expect(params.profile.logo).toBe("");
  });
  it.each([
    { symbol: "BAD SYM" }, { symbol: "" }, { symbol: "X".repeat(13) }, { name: "" }, { name: "a\nb" }, { name: "x".repeat(65) },
    { feeTierPct: 4 }, { website: "http://insecure.example" }, { twitter: "javascript:alert(1)" }, { description: "x".repeat(501) }, { firstBuyHype: "-1" },
  ])("rejects %j before any chain call", async (bad) => {
    enable();
    const r = await launch(bad);
    expect(r.isError).toBe(true);
    expect(W.calls).toHaveLength(0);
  });
  it("refuses when the factory has launches disabled", async () => {
    enable(); W.launchEnabled = false;
    expect(text(await launch())).toContain("disabled");
  });
  it("caps the spend: a first buy worth more than the per-call cap is refused", async () => {
    enable();
    expect(sc(await launch({ firstBuyHype: "5" }))).toMatchObject({ reason: "per_call_cap" });
  });
});

describe("elysium_bridge_deposit", () => {
  it("deposits to the Inbox on HyperEVM (chain 999) with the exact value", async () => {
    enable();
    const p = await handleElysiumSpendTool("elysium_bridge_deposit", { amount: "1" });
    expect(sc(p)).toMatchObject({ status: "preview", chainId: 999 });
    const r = await handleElysiumSpendTool("elysium_bridge_deposit", { amount: "1", confirm: true, quoteId: sc(p).quoteId });
    expect(sc(r)).toMatchObject({ status: "confirmed", chainId: 999 });
    expect(W.sent).toEqual([expect.objectContaining({ chain: "hyper" })]);
    const tx = ethers.Transaction.from(W.sent[0].raw);
    expect(tx.to).toBe(ELYSIUM_INBOX);
    expect(tx.value).toBe(E18);
    expect(tx.chainId).toBe(999n);
    expect(tx.data).toBe(new ethers.Interface(["function depositEth() payable returns (uint256)"]).encodeFunctionData("depositEth"));
  });
  it("refuses a HyperEVM RPC on the wrong chain and an Inbox without code", async () => {
    enable(); W.hyperChainId = 998n;
    expect(text(await handleElysiumSpendTool("elysium_bridge_deposit", { amount: "1" }))).toContain("not on chain 999");
    W.hyperChainId = 999n; W.code[ELYSIUM_INBOX.toLowerCase()] = "0x";
    expect(text(await handleElysiumSpendTool("elysium_bridge_deposit", { amount: "1" }))).toContain("no code");
    expect(W.sent).toHaveLength(0);
  });
});

describe("elysium_token_risk", () => {
  const CLONE = "0x363d3d373d3d3d363d73" + IMPL.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3";
  it("scans a clone's implementation, not the 45-byte clone, for privileged selectors", async () => {
    W.code[TOKEN.toLowerCase()] = CLONE;
    W.code[IMPL.toLowerCase()] = "0x6080604052" + "63" + "40c10f19" + "5b00"; // implementation exposes mint(address,uint256)
    const r = await handleElysiumRiskTool("elysium_token_risk", { address: TOKEN });
    expect(text(r)).toContain("Selectors present: mint(address,uint256) (scanned the implementation");
    W.code[IMPL.toLowerCase()] = "0x6080604052" + "5b00";
    const r2 = await handleElysiumRiskTool("elysium_token_risk", { address: TOKEN });
    expect(text(r2)).toContain("No mint/pause/blacklist selectors found (scanned the implementation");
  });
  it("reports a missing contract as a fail and never turns unknown into a pass", async () => {
    W.code[TOKEN.toLowerCase()] = "0x";
    const r = await handleElysiumRiskTool("elysium_token_risk", { address: TOKEN });
    expect(text(r)).toContain("No contract code");
    expect((sc(r).checks as Array<{ status: string }>)[0].status).toBe("fail");
    W.code[TOKEN.toLowerCase()] = "0x6001";
    W.lensReverts = true;
    const r2 = await handleElysiumRiskTool("elysium_token_risk", { address: TOKEN });
    const launchCheck = (sc(r2).checks as Array<{ label: string; status: string }>).find((c) => c.label === "Montra launch");
    expect(launchCheck?.status).toBe("unknown");
  });
  it("flags an upgradeable proxy", async () => {
    W.code[TOKEN.toLowerCase()] = "0x6001";
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === DEFAULT_ELYSIUM_RPC) {
        const req = RpcReq.parse(JSON.parse(String(init?.body)));
        if (req.method === "eth_getStorageAt") return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: "0x" + "0".repeat(24) + "11".repeat(20) }));
        try { return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: rpcReply("elysium", req.method, req.params) })); }
        catch (e) { return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { message: e instanceof Error ? e.message : "x" } })); }
      }
      return new Response("nf", { status: 404 });
    }));
    const r = await handleElysiumRiskTool("elysium_token_risk", { address: TOKEN });
    expect(text(r)).toContain("[fail] Upgradeable proxy (EIP-1967)");
  });
});
