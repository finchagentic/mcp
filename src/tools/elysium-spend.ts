// Elysium spend tools, all from the LOCAL EVM wallet (same address on every EVM chain), all default-deny:
//   elysium_buy            HYPE -> a Montra launch token   (Montra LaunchRouter.swapExactIn, native value)
//   elysium_sell           a Montra launch token -> HYPE   (exact approval to the router, then swapExactIn)
//   elysium_launch_token   launch a token through the Montra factory (irreversible, name/symbol fixed forever)
//   elysium_bridge_deposit native HYPE HyperEVM -> Elysium (Inbox.depositEth)
// Safety model (every tool): FINCH_ELYSIUM_ALLOW_SPEND=1 AND the global spend gate (FINCH_ALLOW_SPEND=1, kill-switch,
// per-call and rolling-24h USD caps, single-use quoteId bound to the exact parameters, preview first), a
// cross-checked HYPE/USD price (unpriceable -> refuse), eth_call simulation of the exact calldata before signing,
// and only addresses read from Montra's registry as targets. Never proven with real funds: see docs.

import { ethers } from "ethers";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ToolResult } from "../types.js";
import { getOrCreateWallet } from "../wallet.js";
import { gateSpend, moneyResult } from "../spend-gate.js";
import { slippagePctToBps, minOutFromQuote, priceImpactBps, driftExceeded } from "../launchpad-v4.js";
import { ELYSIUM_CHAIN_ID, MONTRA_API } from "./elysium.js";
import { quickHookScan } from "./elysium-hook-scan.js";
import {
  ELYSIUM_INBOX, HYPEREVM_CHAIN_ID, IFACES, MAX_BUY_FEE_PIPS, MAX_PRICE_IMPACT_BPS, MAX_QUOTE_DRIFT_BPS,
  elysiumCtx, hyperEvmCtx, ethCall, estimateGas, hypeUsdMicros, keyTuple, loadPool, montraContracts, parseUnitsStrict,
  readContract, rpcBigint, rpcCall, sendTx, waitReceipt,
  type ChainCtx, type MontraPool, type Signer,
} from "./elysium-chain.js";

const UINT128_MAX = (1n << 128n) - 1n;
const HYPE_DECIMALS = 18;
const TIERS = [1, 2, 3, 5, 10] as const;
const EXPLORER_TOKEN = "https://montramarkets.xyz/token";

const confirmProps = {
  confirm: { type: "boolean", description: "Set true ONLY after the user approved the preview." },
  quoteId: { type: "string", description: "quoteId from the preview (required with confirm=true; single use)." },
} as const;
const SPEND_NOTE =
  "Default-deny: needs FINCH_ELYSIUM_ALLOW_SPEND=1 and FINCH_ALLOW_SPEND=1 (caps FINCH_MAX_SPEND_USD_PER_CALL / _PER_DAY, kill-switch ~/.finch/spend.OFF). " +
  "Without confirm=true it only returns a preview with a quoteId (nothing is signed); to execute, repeat the SAME call with confirm=true and that quoteId. " +
  "Simulated with eth_call before sending. Not proven with real funds.";

export const ELYSIUM_SPEND_TOOLS: Tool[] = [
  {
    name: "elysium_buy",
    description:
      "Buy a Montra-launched token on Elysium with native HYPE from the LOCAL wallet (Montra LaunchRouter, a Uniswap v4 pool). HYPE-quoted launches only. " +
      `${SPEND_NOTE} Refuses price impact above 5%, quote drift above 0.5% between preview and execution, buy fees above 10% (anti-snipe windows) and any token that is not a Montra launch.`,
    inputSchema: {
      type: "object",
      properties: {
        token: { type: "string", description: "Token address (0x…). Must be a Montra launch." },
        amount: { type: "string", description: 'HYPE to spend, whole units (e.g. "0.5").' },
        slippagePct: { type: "number", description: "Max slippage in percent. Default 1, hard ceiling 5." },
        ...confirmProps,
      },
      required: ["token", "amount"],
    },
  },
  {
    name: "elysium_sell",
    description:
      "Sell a Montra-launched token for HYPE on Elysium from the LOCAL wallet. Give percent (1-100 of your balance) or amount (token units). HYPE-quoted launches only. " +
      `${SPEND_NOTE} May first send one approval transaction for the exact amount to Montra's router (read from the registry). Same refusals as elysium_buy.`,
    inputSchema: {
      type: "object",
      properties: {
        token: { type: "string", description: "Token address (0x…). Must be a Montra launch." },
        percent: { type: "number", description: "Percent of your balance (1-100). Use this OR amount." },
        amount: { type: "string", description: "Token amount to sell, whole units. Use this OR percent." },
        slippagePct: { type: "number", description: "Max slippage in percent. Default 1, hard ceiling 5." },
        ...confirmProps,
      },
      required: ["token"],
    },
  },
  {
    name: "elysium_launch_token",
    description:
      "Launch a token on Elysium through the Montra factory from the LOCAL wallet: one transaction creates the token, its Uniswap v4 pool and locked liquidity, with an optional first buy. " +
      "IRREVERSIBLE: name, symbol, description and fee tier are fixed forever; no image is attached (this tool does not upload files). Creator fees go to your wallet. " +
      `Pick feeTierPct 1, 2, 3, 5 or 10 (no anti-snipe row). ${SPEND_NOTE} Never retried: if the response is lost, check the wallet before launching again.`,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Token name, 1-64 printable characters." },
        symbol: { type: "string", description: "Symbol, 1-12 letters or digits." },
        description: { type: "string", description: "Optional, up to 500 characters." },
        website: { type: "string", description: "Optional https:// link." },
        twitter: { type: "string", description: "Optional https:// link." },
        telegram: { type: "string", description: "Optional https:// link." },
        feeTierPct: { type: "number", enum: [...TIERS], description: "Pool fee tier in percent." },
        firstBuyHype: { type: "string", description: 'Optional HYPE for your own first buy in the same transaction, whole units (default "0").' },
        ...confirmProps,
      },
      required: ["name", "symbol", "feeTierPct"],
    },
  },
  {
    name: "elysium_bridge_deposit",
    description:
      "Bridge native HYPE from HyperEVM to Elysium (Elysium's Inbox.depositEth, 1:1 as native gas) from the LOCAL wallet; it lands at the same address on Elysium, normally within minutes. " +
      `Withdrawals back to HyperEVM take a challenge period of about a day and are not covered by this tool. ${SPEND_NOTE} Needs HYPE on HyperEVM (RPC: FINCH_HYPEREVM_RPC_URL).`,
    inputSchema: {
      type: "object",
      properties: { amount: { type: "string", description: 'HYPE to bridge, whole units (e.g. "1").' }, ...confirmProps },
      required: ["amount"],
    },
  },
];

// ── Arguments ────────────────────────────────────────────────────────────────
const Num = z.union([z.string(), z.number()]);
const Confirm = { confirm: z.boolean().optional(), quoteId: z.string().optional() };
const TradeCommon = z.object({ token: z.string(), slippagePct: Num.optional(), ...Confirm });
const BuyArgs = z.object({ token: z.string(), amount: Num, slippagePct: Num.optional(), ...Confirm });
const SellArgs = z.object({ token: z.string(), percent: z.number().optional(), amount: Num.optional(), slippagePct: Num.optional(), ...Confirm });
const LaunchArgs = z.object({
  name: z.string(), symbol: z.string(), description: z.string().optional(), website: z.string().optional(),
  twitter: z.string().optional(), telegram: z.string().optional(), feeTierPct: z.number(), firstBuyHype: Num.optional(), ...Confirm,
});
const BridgeArgs = z.object({ amount: Num, ...Confirm });

function parseArgs<S extends z.ZodType>(schema: S, args: unknown): z.infer<S> {
  const r = schema.safeParse(args ?? {});
  if (!r.success) throw new Error(`Invalid arguments: ${r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  return r.data;
}

// ── Results ──────────────────────────────────────────────────────────────────
const fail = (e: unknown): ToolResult => ({ content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true });
const q = (s: unknown): string => JSON.stringify(String(s)); // chain/user supplied strings are DATA

function refused(text: string, reason: string, chainId: number): ToolResult {
  return { content: [{ type: "text", text: `⛔ NOT EXECUTED — ${text}` }], isError: true, structuredContent: { executed: false, status: "refused", txHash: null, reason, chainId } } as ToolResult;
}

/** Chain-specific opt-in, on top of the global spend gate. */
function chainOptIn(tool: string, chainId: number): ToolResult | null {
  if (process.env.FINCH_ELYSIUM_ALLOW_SPEND === "1") return null;
  return refused(
    `${tool} is disabled: spending on Elysium from the local wallet is default-deny. The human operator must set FINCH_ELYSIUM_ALLOW_SPEND=1 (and FINCH_ALLOW_SPEND=1) in the MCP server config and restart.`,
    "elysium_spend_disabled", chainId,
  );
}

const fmt = (v: bigint, d = 18): string => ethers.formatUnits(v, d);

/** Last previewed minimum output per exact parameter set; a confirmed call may not be worse than it by > MAX_QUOTE_DRIFT_BPS. */
const refQuotes = new Map<string, bigint>();
export function resetElysiumSpendState(): void { refQuotes.clear(); }

// ── Shared: quote, wallet checks, execution ──────────────────────────────────
interface TradeQuote { amountOut: bigint; minOut: bigint; impactBps: number }

async function quoteTrade(pool: MontraPool, side: "buy" | "sell", amountIn: bigint, slippageBps: number): Promise<TradeQuote> {
  const c = await montraContracts();
  const zeroForOne = side === "buy" ? pool.quoteIsCurrency0 : !pool.quoteIsCurrency0;
  let amountOut: bigint;
  try {
    amountOut = BigInt((await readContract(elysiumCtx(), IFACES.router, c.router, "quoteExactIn", [keyTuple(pool.key), zeroForOne, amountIn]))[0]);
  } catch (e) {
    throw new Error(`Could not get an on-chain quote (${e instanceof Error ? e.message.slice(0, 160) : "error"}). The pool may refuse this size; nothing was sent.`);
  }
  if (amountOut <= 0n) throw new Error("The pool returned a zero quote for this size; nothing was sent.");
  const impactBps = priceImpactBps(pool.sqrtPriceX96, zeroForOne, amountIn, amountOut, side === "buy" ? pool.buyFeePips : pool.sellFeePips);
  const minOut = minOutFromQuote(amountOut, slippageBps);
  if (minOut <= 0n) throw new Error("Computed minimum received is zero; amount too small. Nothing was sent.");
  return { amountOut, minOut, impactBps };
}

/** Send, wait, and turn the outcome into the canonical money result. `sending` guards ledger release. */
async function broadcastAndReport(
  ctx: ChainCtx, w: Signer, to: string, data: string, value: bigint, gasPrice: bigint, headline: string, extra: Record<string, unknown>,
  onSending: () => void,
): Promise<{ result: ToolResult; logs: Array<{ address: string; topics: string[]; data: string }>; hash: string }> {
  const gas = await estimateGas(ctx, w.address, to, data, value);
  onSending();
  const hash = await sendTx(ctx, w, to, data, value, gas, gasPrice);
  const rc = await waitReceipt(ctx, hash);
  const link = `${ctx.explorer}/tx/${hash}`;
  const base = { ...extra, explorer: link };
  if (rc.mined && !rc.ok) return { result: moneyResult(`${headline} reverted on-chain.\nTx: ${hash}\n${link}`, { txHash: hash, status: "reverted", chainId: ctx.chainId, extra: base }, true), logs: rc.logs, hash };
  if (!rc.mined) return { result: moneyResult(`⏳ ${headline} broadcast but not yet confirmed (still pending).\nTx: ${hash}\n${link}`, { txHash: hash, status: "pending", chainId: ctx.chainId, extra: { ...base, confirmed: false } }), logs: [], hash };
  return { result: moneyResult(`✅ ${headline} confirmed.\nTx: ${hash}\n${link}`, { txHash: hash, status: "confirmed", chainId: ctx.chainId, extra: { ...base, confirmed: true } }), logs: rc.logs, hash };
}

async function requireBalance(ctx: ChainCtx, addr: string, need: bigint, gasPrice: bigint, gasUnits: bigint, what: string): Promise<void> {
  const bal = await rpcBigint(ctx, "eth_getBalance", [addr, "latest"]);
  const total = need + gasPrice * gasUnits;
  if (bal < total) throw new Error(`Insufficient HYPE on ${ctx.name}: have ${fmt(bal)}, need about ${fmt(total)} (${what} + gas reserve). Nothing was sent.`);
}

const GAS_RESERVE_UNITS = 1_500_000n;

// ── elysium_buy / elysium_sell ───────────────────────────────────────────────
async function trade(side: "buy" | "sell", raw: unknown): Promise<ToolResult> {
  const tool = side === "buy" ? "elysium_buy" : "elysium_sell";
  const off = chainOptIn(tool, ELYSIUM_CHAIN_ID);
  if (off) return off;
  const ctx = elysiumCtx();
  const a = parseArgs(TradeCommon, raw);
  const slippageBps = slippagePctToBps(a.slippagePct);
  const pool = await loadPool(a.token);
  const wallet = await getOrCreateWallet();
  const c = await montraContracts();

  let amountIn: bigint;
  if (side === "buy") {
    const b = parseArgs(BuyArgs, raw);
    amountIn = parseUnitsStrict(b.amount, HYPE_DECIMALS, "amount");
    if (pool.buyFeePips > MAX_BUY_FEE_PIPS) {
      return refused(`this pool charges buys ${(pool.buyFeePips / 10_000).toFixed(2)}% right now (an anti-snipe window); refusing above ${MAX_BUY_FEE_PIPS / 10_000}%. Try again after the window.`, "buy_fee_too_high", ELYSIUM_CHAIN_ID);
    }
  } else {
    const sa = parseArgs(SellArgs, raw);
    const bal = BigInt((await readContract(ctx, IFACES.erc20, pool.token, "balanceOf", [wallet.address]))[0]);
    if (bal === 0n) throw new Error(`The local wallet ${wallet.address} holds none of this token.`);
    const hasPct = sa.percent !== undefined;
    const hasAmt = sa.amount !== undefined && sa.amount !== "";
    if (hasPct === hasAmt) throw new Error("Provide exactly one of percent or amount.");
    if (hasPct) {
      const p = Number(sa.percent);
      if (!Number.isFinite(p) || p <= 0 || p > 100) throw new Error("percent must be a number in (0, 100].");
      amountIn = p === 100 ? bal : (bal * BigInt(Math.round(p * 100))) / 10_000n;
      if (amountIn <= 0n) throw new Error("percent of balance rounds to zero.");
    } else {
      amountIn = parseUnitsStrict(sa.amount, 18, "amount");
      if (amountIn > bal) throw new Error(`amount exceeds your balance of ${fmt(bal)}.`);
    }
  }
  if (amountIn > UINT128_MAX) throw new Error("amount is too large.");

  const qt = await quoteTrade(pool, side, amountIn, slippageBps);
  const feePips = side === "buy" ? pool.buyFeePips : pool.sellFeePips;
  const detail = [
    `${side === "buy" ? "BUY" : "SELL"} on Elysium via Montra LaunchRouter ${c.router}`,
    `Token: ${q(pool.token)} (Montra launch, hook ${pool.key.hooks})`,
    `Wallet: ${wallet.address}`,
    `In:  ${fmt(amountIn)} ${side === "buy" ? "HYPE" : "tokens"}`,
    `Expected out: ${fmt(qt.amountOut)} ${side === "buy" ? "tokens" : "HYPE"}`,
    `Min received (slippage ${slippageBps / 100}%): ${fmt(qt.minOut)} ${side === "buy" ? "tokens" : "HYPE"}`,
    `Pool fee ${(feePips / 10_000).toFixed(2)}% · price impact ${(qt.impactBps / 100).toFixed(2)}% (limit ${MAX_PRICE_IMPACT_BPS / 100}%)`,
    ...(side === "sell" ? ["May first send one approval for exactly this amount to the router."] : []),
  ].join("\n");
  if (qt.impactBps > MAX_PRICE_IMPACT_BPS) {
    return refused(`price impact ${(qt.impactBps / 100).toFixed(2)}% exceeds the ${MAX_PRICE_IMPACT_BPS / 100}% limit. Reduce the amount.\n${detail}`, "price_impact", ELYSIUM_CHAIN_ID);
  }

  const refKey = `${side}|${pool.token}|${amountIn}|${slippageBps}`;
  const prevMin = refQuotes.get(refKey);
  if (a.confirm === true && prevMin !== undefined && driftExceeded(prevMin, qt.minOut)) {
    refQuotes.delete(refKey);
    throw new Error(`Quote moved: minimum received is now ${fmt(qt.minOut)}, more than ${MAX_QUOTE_DRIFT_BPS / 100}% worse than the previewed ${fmt(prevMin)}. Nothing was sent; request a new preview.`);
  }
  refQuotes.set(refKey, qt.minOut);

  const g = await gateSpend({
    tool, chainId: ELYSIUM_CHAIN_ID,
    params: { side, token: pool.token, amountIn: amountIn.toString(), slippageBps },
    usd: () => hypeUsdMicros(side === "buy" ? amountIn : qt.amountOut),
    wei: side === "buy" ? amountIn : 0n,
    confirm: a.confirm, quoteId: a.quoteId, summary: detail,
  });
  if (!g.ok) {
    // Informational only: runs after the gate has decided, only on the preview, and changes nothing (quoteId, caps, refusals, simulation).
    if (g.result.structuredContent?.status !== "preview") return g.result;
    const hype = Number(fmt(side === "buy" ? amountIn : qt.amountOut));
    return withHookScan(g.result, pool.token, hype >= 0.001 && hype <= 1000 ? hype : 1);
  }

  let sending = false;
  try {
    const gasPrice = await rpcBigint(ctx, "eth_gasPrice", []);
    await requireBalance(ctx, wallet.address, side === "buy" ? amountIn : 0n, gasPrice, GAS_RESERVE_UNITS, side === "buy" ? "amount" : "gas");
    if (side === "sell") {
      const alw = BigInt((await readContract(ctx, IFACES.erc20, pool.token, "allowance", [wallet.address, c.router]))[0]);
      if (alw < amountIn) {
        const data = IFACES.erc20.encodeFunctionData("approve", [c.router, amountIn]);
        sending = true;
        const h = await sendTx(ctx, wallet, pool.token, data, 0n, await estimateGas(ctx, wallet.address, pool.token, data, 0n), gasPrice);
        const r = await waitReceipt(ctx, h);
        if (!r.ok) throw new Error(`Token approval to the router ${r.mined ? "reverted" : "was not confirmed in time"} (${h}). The swap was not sent.`);
      }
    }
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
    const data = IFACES.router.encodeFunctionData("swapExactIn", [[keyTuple(pool.key), side === "buy" ? pool.quoteIsCurrency0 : !pool.quoteIsCurrency0, amountIn, qt.minOut, wallet.address, deadline]]);
    const value = side === "buy" ? amountIn : 0n;
    try { await ethCall(ctx, c.router, data, { from: wallet.address, value }); } catch (e) {
      throw new Error(`Simulation of the swap failed, so nothing was sent: ${e instanceof Error ? e.message.slice(0, 200) : "error"}`);
    }
    const { result, hash } = await broadcastAndReport(
      ctx, wallet, c.router, data, value, gasPrice, side === "buy" ? "Buy" : "Sell",
      { side, token: pool.token, wallet: wallet.address, amountIn: fmt(amountIn), expectedOut: fmt(qt.amountOut), minOut: fmt(qt.minOut), priceImpactBps: qt.impactBps },
      () => { sending = true; },
    );
    g.reservation?.commit(hash);
    refQuotes.delete(refKey);
    return result;
  } catch (e) {
    if (!sending) g.reservation?.release();
    throw e;
  }
}

const HOOK_SCAN_PREVIEW_TIMEOUT_MS = 10_000;

/** Adds a `hook_scan` block (or a `hook_scan_unavailable` note) to a preview result. Never throws and never alters the existing fields. */
async function withHookScan(preview: ToolResult, token: string, sizeHype: number): Promise<ToolResult> {
  let block: Record<string, unknown>;
  let line: string;
  try {
    const r = await quickHookScan({ token, sizes: [sizeHype], simulate: false }, HOOK_SCAN_PREVIEW_TIMEOUT_MS);
    const codes = r.findings.filter((f) => f.level === "danger" || f.level === "warning").map((f) => f.code);
    const buy = r.fees.read ? r.fees.buyBps : undefined;
    const sell = r.fees.read ? r.fees.sellBps : undefined;
    const summary = `${r.hook.hasHook ? `${r.hook.family ?? "unverified"} hook ${r.hook.address}` : "no hook"}; ` +
      `${buy !== undefined && sell !== undefined ? `buy ${(buy / 100).toFixed(2)}% / sell ${(sell / 100).toFixed(2)}%` : "fees not read"}; owner ${r.admin.ownerKind}; ` +
      `${codes.length ? `warning/danger: ${codes.join(", ")}` : "no warning/danger findings"}. Informational (elysium_hook_scan has the detail), not part of the quote.`;
    block = {
      hook_scan: {
        summary, family: r.hook.family, hook: r.hook.address,
        buy_fee_pct: buy === undefined ? null : buy / 100, sell_fee_pct: sell === undefined ? null : sell / 100,
        owner_kind: r.admin.ownerKind, danger_or_warning_codes: codes,
      },
    };
    line = `Hook scan: ${summary}`;
  } catch (e) {
    // eslint-disable-next-line no-control-regex
    const why = (e instanceof Error ? e.message : String(e)).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 120);
    block = { hook_scan_unavailable: `hook scan failed: ${why}` };
    line = `Hook scan unavailable (${why}); this does not affect the quote.`;
  }
  return { ...preview, content: [...preview.content, { type: "text", text: line }], structuredContent: { ...preview.structuredContent, ...block } };
}

// ── elysium_launch_token ─────────────────────────────────────────────────────
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f]/;
function cleanText(v: string | undefined, name: string, min: number, max: number, allowNewline = false): string {
  const s = (v ?? "").trim();
  if (s.length < min || s.length > max) throw new Error(`${name} must be ${min === 0 ? "at most" : `${min}-`}${max} characters.`);
  if ((allowNewline ? CONTROL_EXCEPT_NEWLINE : CONTROL).test(s)) throw new Error(`${name} contains control characters.`);
  return s;
}
function cleanUrl(v: string | undefined, name: string): string {
  const s = (v ?? "").trim();
  if (!s) return "";
  if (s.length > 200 || !/^https:\/\/[^\s<>"']+$/.test(s)) throw new Error(`${name} must be an https:// URL (max 200 chars, no spaces).`);
  return s;
}

interface LaunchRow { id: number; quote: string; fee: number }
/** First enabled HYPE-quoted row with the wanted tier and NO anti-snipe fee. */
async function findRow(tierPct: number): Promise<LaunchRow> {
  const ctx = elysiumCtx();
  const c = await montraContracts();
  const count = Number((await readContract(ctx, IFACES.factory, c.factory, "configCount", []))[0]);
  const want = tierPct * 10_000;
  for (let from = 0; from < Math.min(count, 128); from += 8) {
    const ids = Array.from({ length: Math.min(8, count - from) }, (_, i) => from + i);
    const rows = await Promise.all(ids.map((id) => readContract(ctx, IFACES.factory, c.factory, "getConfig", [id]).then((r) => r[0])));
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.enabled && r.exists && String(r.quote) === ethers.ZeroAddress && Number(r.totalFeePips) === want && BigInt(r.earlyBuyFeeStartPips) === 0n) {
        return { id: ids[i], quote: ethers.ZeroAddress, fee: want };
      }
    }
  }
  throw new Error(`No enabled HYPE-quoted ${tierPct}% launch row without an anti-snipe fee was found on the factory menu.`);
}

const MetadataReply = z.object({ uri: z.string().min(1).max(300) });

async function launch(raw: unknown): Promise<ToolResult> {
  const tool = "elysium_launch_token";
  const off = chainOptIn(tool, ELYSIUM_CHAIN_ID);
  if (off) return off;
  const a = parseArgs(LaunchArgs, raw);
  const ctx = elysiumCtx();
  const name = cleanText(a.name, "name", 1, 64);
  const symbol = cleanText(a.symbol, "symbol", 1, 12);
  if (!/^[A-Za-z0-9]+$/.test(symbol)) throw new Error("symbol must be letters and digits only.");
  const description = cleanText(a.description, "description", 0, 500, true);
  const website = cleanUrl(a.website, "website");
  const twitter = cleanUrl(a.twitter, "twitter");
  const telegram = cleanUrl(a.telegram, "telegram");
  if (!(TIERS as readonly number[]).includes(a.feeTierPct)) throw new Error(`feeTierPct must be one of ${TIERS.join(", ")}.`);
  const firstBuy = a.firstBuyHype === undefined || String(a.firstBuyHype).trim() === "" || Number(a.firstBuyHype) === 0 ? 0n : parseUnitsStrict(a.firstBuyHype, HYPE_DECIMALS, "firstBuyHype");

  const c = await montraContracts();
  if ((await readContract(ctx, IFACES.factory, c.factory, "launchEnabled", []))[0] !== true) throw new Error("Montra launches are currently disabled on the factory.");
  const row = await findRow(a.feeTierPct);
  const launchFee = BigInt((await readContract(ctx, IFACES.factory, c.factory, "launchFee", []))[0]);
  const value = launchFee + firstBuy;
  const wallet = await getOrCreateWallet();
  const detail = [
    "LAUNCH TOKEN on Elysium via the Montra factory (IRREVERSIBLE)",
    `Name: ${q(name)} · symbol: ${q(symbol)}`,
    ...(description ? [`Description: ${q(description)}`] : []),
    ...(website || twitter || telegram ? [`Links: ${q([website, twitter, telegram].filter(Boolean).join(" "))}`] : []),
    `Pair HYPE · fee tier ${a.feeTierPct}% (factory row ${row.id}) · supply: the row's own (1B) · whole supply locked in its pool for good`,
    "Name, symbol, description, links, fee tier and the missing image can never be changed. No image is attached (this tool uploads no files).",
    `Creator fees pay your wallet ${wallet.address}`,
    `Launch fee ${fmt(launchFee)} HYPE · your first buy ${fmt(firstBuy)} HYPE (no minimum: nothing can trade ahead of it) · total value sent ${fmt(value)} HYPE`,
  ].join("\n");

  const g = await gateSpend({
    tool, chainId: ELYSIUM_CHAIN_ID,
    params: { name, symbol, description, website, twitter, telegram, tier: a.feeTierPct, firstBuy: firstBuy.toString() },
    usd: () => hypeUsdMicros(value), wei: value, confirm: a.confirm, quoteId: a.quoteId, summary: detail,
  });
  if (!g.ok) return g.result;

  let sending = false;
  try {
    const gasPrice = await rpcBigint(ctx, "eth_gasPrice", []);
    await requireBalance(ctx, wallet.address, value, gasPrice, GAS_RESERVE_UNITS, "launch fee + first buy");
    const res = await fetch(`${MONTRA_API}/api/metadata`, {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({ name, symbol, description, ...(website ? { website } : {}), ...(twitter ? { twitter } : {}), ...(telegram ? { telegram } : {}) }),
    });
    if (!res.ok) throw new Error(`Montra metadata upload failed (HTTP ${res.status}); nothing was sent.`);
    const meta = MetadataReply.parse(await res.json());
    const params = {
      name, symbol, metadataURI: meta.uri,
      profile: { logo: "", description, socials: { telegram, twitter, discord: "", website, extra: "" } },
      configId: row.id, supply: 0n, salt: ethers.hexlify(ethers.randomBytes(32)), feeRecipients: [] as string[], feeShares: [] as number[],
      firstBuyAmount: firstBuy, firstBuyMinOut: 0n, permit: { deadline: 0n, v: 0, r: ethers.ZeroHash, s: ethers.ZeroHash },
    };
    const data = IFACES.factory.encodeFunctionData("launch", [params]);
    try { await ethCall(ctx, c.factory, data, { from: wallet.address, value }); } catch (e) {
      throw new Error(`Simulation of the launch failed, so nothing was sent: ${e instanceof Error ? e.message.slice(0, 200) : "error"}`);
    }
    const { result, logs, hash } = await broadcastAndReport(
      ctx, wallet, c.factory, data, value, gasPrice, "Launch",
      { name, symbol, feeTierPct: a.feeTierPct, configId: row.id, wallet: wallet.address, valueSent: fmt(value), metadataURI: meta.uri },
      () => { sending = true; },
    );
    g.reservation?.commit(hash);
    for (const l of logs) {
      if (l.address.toLowerCase() !== c.factory.toLowerCase()) continue;
      const ev = IFACES.factory.parseLog({ topics: l.topics, data: l.data });
      if (ev?.name === "TokenLaunched") {
        const token = ethers.getAddress(String(ev.args.token)).toLowerCase();
        const sc = result.structuredContent ?? {};
        return { ...result, content: [{ type: "text", text: `${result.content[0]?.text ?? ""}\nToken: ${token}\n${EXPLORER_TOKEN}/${token}` }], structuredContent: { ...sc, token, poolId: String(ev.args.poolId) } };
      }
    }
    return result;
  } catch (e) {
    if (!sending) g.reservation?.release();
    throw e;
  }
}

// ── elysium_bridge_deposit ───────────────────────────────────────────────────
async function bridgeDeposit(raw: unknown): Promise<ToolResult> {
  const tool = "elysium_bridge_deposit";
  const off = chainOptIn(tool, HYPEREVM_CHAIN_ID);
  if (off) return off;
  const a = parseArgs(BridgeArgs, raw);
  const ctx = hyperEvmCtx();
  const amount = parseUnitsStrict(a.amount, HYPE_DECIMALS, "amount");
  if ((await rpcBigint(ctx, "eth_chainId", [])) !== BigInt(HYPEREVM_CHAIN_ID)) throw new Error(`The HyperEVM RPC is not on chain ${HYPEREVM_CHAIN_ID}; refusing to build a transaction.`);
  const code = String(await rpcCall(ctx, "eth_getCode", [ELYSIUM_INBOX, "latest"]));
  if (code === "0x") throw new Error("Elysium's Inbox has no code on this HyperEVM RPC; refusing.");
  const wallet = await getOrCreateWallet();
  const data = new ethers.Interface(["function depositEth() payable returns (uint256)"]).encodeFunctionData("depositEth", []);
  const detail = [
    "BRIDGE HYPE HyperEVM -> Elysium (Elysium Inbox.depositEth, 1:1 native gas)",
    `Inbox: ${ELYSIUM_INBOX} (HyperEVM ${HYPEREVM_CHAIN_ID})`,
    `From and to: ${wallet.address} (same address on Elysium; this must be an EOA you control, not a contract)`,
    `Amount: ${fmt(amount)} HYPE`,
    "Withdrawing back to HyperEVM later takes a challenge period of about a day and is not covered by this tool.",
  ].join("\n");
  const g = await gateSpend({
    tool, chainId: HYPEREVM_CHAIN_ID, params: { amount: amount.toString() },
    usd: () => hypeUsdMicros(amount), wei: amount, confirm: a.confirm, quoteId: a.quoteId, summary: detail,
  });
  if (!g.ok) return g.result;

  let sending = false;
  try {
    const gasPrice = await rpcBigint(ctx, "eth_gasPrice", []);
    await requireBalance(ctx, wallet.address, amount, gasPrice, 500_000n, "amount");
    try { await ethCall(ctx, ELYSIUM_INBOX, data, { from: wallet.address, value: amount }); } catch (e) {
      throw new Error(`Simulation of the deposit failed, so nothing was sent: ${e instanceof Error ? e.message.slice(0, 200) : "error"}`);
    }
    const { result, hash } = await broadcastAndReport(
      ctx, wallet, ELYSIUM_INBOX, data, amount, gasPrice, "Deposit",
      { wallet: wallet.address, amount: fmt(amount), destinationChainId: ELYSIUM_CHAIN_ID },
      () => { sending = true; },
    );
    g.reservation?.commit(hash);
    return { ...result, content: [...result.content, { type: "text", text: "It should arrive on Elysium at the same address within minutes: check with elysium_wallet." }] };
  } catch (e) {
    if (!sending) g.reservation?.release();
    throw e;
  }
}

export async function handleElysiumSpendTool(name: string, args: unknown): Promise<ToolResult> {
  try {
    switch (name) {
      case "elysium_buy": return await trade("buy", args);
      case "elysium_sell": return await trade("sell", args);
      case "elysium_launch_token": return await launch(args);
      case "elysium_bridge_deposit": return await bridgeDeposit(args);
      default: return fail(`Unknown tool: ${name}`);
    }
  } catch (e) {
    return fail(e);
  }
}
