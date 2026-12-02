// Elysium (Kinetiq's Hyperliquid L2, chain 99901) — read-only tools.
//   elysium_status  chain head + gas (Elysium RPC) and platform totals (Montra public API)
//   elysium_tokens  list / search tokens on Elysium
//   elysium_token   one token: price, pool terms, holder concentration
//   elysium_wallet  a wallet's HYPE balance and token holdings
// Data sources are keyless and public: the Elysium RPC (override: FINCH_ELYSIUM_RPC_URL, e.g. an Alchemy endpoint) and the
// Montra indexer API (https://api.montramarkets.xyz, read-only). Nothing here signs, sends or needs a wallet.
// Token names/symbols/descriptions are chosen by whoever launched the token, so the server fences all output as untrusted
// (see untrusted.ts). Anyone can launch a token with any symbol: always verify the address.
// External JSON is validated with the zod schemas below; unexpected field shapes degrade to "n/a" instead of throwing.

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ToolResult } from "../types.js";
import { cachedFetch } from "../_http-cache.js";

export const ELYSIUM_CHAIN_ID = 99901;
export const DEFAULT_ELYSIUM_RPC = "https://rpc.elysium.kinetiq.xyz";
export const MONTRA_API = "https://api.montramarkets.xyz";
export const ELYSIUM_DISCLAIMER =
  "Not financial advice. Prices come from a third-party indexer; any token can carry any name or symbol, so verify the address.";

const TTL_MS = 15_000;
const EVM = /^0x[0-9a-fA-F]{40}$/;
const SORTS = ["trending", "new", "old", "mcap", "volume", "holders", "progress", "graduated"] as const;
const STAGES = ["new", "graduating", "graduated"] as const;

export const ELYSIUM_TOOLS: Tool[] = [
  {
    name: "elysium_status",
    description:
      "Elysium (Kinetiq's Hyperliquid L2, chain 99901, HYPE gas, 100 ms blocks) health and activity: latest block, gas price, indexer lag, and platform totals " +
      "(tokens launched, holders, swaps, volume, fees; overall and last 24h). Read-only, no key or wallet needed.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "elysium_tokens",
    description:
      "List or search tokens on Elysium. Without `search`: Montra launchpad tokens ranked by `sort` (trending default), optionally filtered by `stage`. " +
      "With `search` (2-64 chars: name, symbol or 0x address): any token on Elysium, deepest HYPE liquidity first; several tokens can share a symbol, so check the address. " +
      "Read-only. Names and symbols are set by token creators and are untrusted.",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Name, symbol or address (2-64 chars). Searches every token on Elysium, not only Montra launches." },
        sort: { type: "string", enum: [...SORTS], description: "Ranking for the Montra list (ignored with `search`). Default trending." },
        stage: { type: "string", enum: [...STAGES], description: "Montra graduation stage filter (ignored with `search`)." },
        limit: { type: "number", description: "Rows to return, 1-25 (default 10)." },
      },
    },
  },
  {
    name: "elysium_token",
    description:
      "One token on Elysium by address: price, market cap, 24h volume, holders and swaps; for Montra launches also the pool terms (fee, creator-fee recipient, liquidity sealed or not), " +
      "graduation progress and holder concentration (top-10, pool and creator share). Tokens that are not Montra launches get their pools and what the directory knows, " +
      "without Montra's no-owner/no-mint guarantees. Read-only. Not a safety audit.",
    inputSchema: {
      type: "object",
      properties: { address: { type: "string", description: "Token address (0x…, 40 hex chars)." } },
      required: ["address"],
    },
  },
  {
    name: "elysium_wallet",
    description:
      "A wallet on Elysium: native HYPE balance and the Montra-indexed tokens it holds, with balance and USD value. Read-only. " +
      "Holdings only cover tokens the Montra indexer follows.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Wallet address (0x…, 40 hex chars)." },
        limit: { type: "number", description: "Holdings to return, 1-50 (default 20)." },
      },
      required: ["address"],
    },
  },
];

// ---------------------------------------------------------------- response schemas (lenient: every field optional)

const Str = z.string().optional().catch(undefined);
const Bool = z.boolean().optional().catch(undefined);
const Val = z.union([z.string(), z.number()]).nullable().optional().catch(undefined);
type Scalar = z.infer<typeof Val>;

const PoolSchema = z.object({
  totalFeePips: Val, totalFeeMinPips: Val, protocolFeePips: Val, feeFixed: Bool, liquiditySealed: Bool,
  earlyBuyFeeStartPips: Val, earlyBuyFeeUntil: Val,
});
const TokenCardSchema = z.object({
  address: Str, name: Str, symbol: Str, creator: Str, recipient: Str, recipientKind: Str,
  quote: z.object({ address: Str, symbol: Str }).catch({}),
  supply: Val, burned: Val, price: Val, priceUsd: Val, marketCapUsd: Val, volume24hUsd: Val, volume1hUsd: Val,
  change24hPct: Val, holders: Val, swaps: Val, launchedAt: Val, lastTradeAt: Val, balance: Val, valueUsd: Val,
  montra: Str.nullable().catch(undefined),
  graduation: z.object({ stage: Str, progressBps: Val }).catch({}),
  lpLine: z.object({ progressBps: Val, active: Bool }).catch({}),
  pool: PoolSchema.optional().catch(undefined),
  live: z.object({ buyFee: Val }).optional().catch(undefined),
});
type TokenCard = z.infer<typeof TokenCardSchema>;

const TokenListSchema = z.object({ tokens: z.array(TokenCardSchema).catch([]), total: Val });
const DirTokenSchema = z.object({ address: Str, name: Str, symbol: Str, depthWei: Val, altered: Bool, montra: Bool });
const DirSearchSchema = z.object({ tokens: z.array(DirTokenSchema).catch([]) });
const DirDetailSchema = z.object({
  token: DirTokenSchema.optional(),
  pools: z.array(z.object({ poolId: Str, hooks: Str, dynamicFee: Bool, lpFee: Val, createdBlock: Val })).catch([]),
});
const HoldersSchema = z.object({
  holders: z.array(z.object({ address: Str, pct: Val, isCreator: Bool })).catch([]),
  count: Val, top10Pct: Val, inPoolPct: Val, creatorPct: Val,
});
type Holders = z.infer<typeof HoldersSchema>;
const WalletHoldingsSchema = z.object({ holdings: z.array(TokenCardSchema).catch([]), total: Val });
const HealthSchema = z.object({
  ok: Bool, scannedTo: Val, lag: Val,
  indexer: z.object({ stale: Bool, behind: Bool }).catch({}),
});
type Health = z.infer<typeof HealthSchema>;
const StatsSchema = z.object({
  tokensLaunched: Val, launched24h: Val, holders: Val, swaps: Val, swaps24h: Val,
  volumeUsd: Val, volume24hUsd: Val, feesUsd: Val, fees24hUsd: Val,
});
type Stats = z.infer<typeof StatsSchema>;
const RpcSchema = z.object({
  result: z.unknown().optional(),
  error: z.object({ message: Str }).optional().catch(undefined),
});

// ---------------------------------------------------------------- helpers

// eslint-disable-next-line no-control-regex
const clean = (s: unknown, max = 120): string => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const errMsg = (e: unknown): string => clean(e instanceof Error ? e.message : e, 160);

export function rpcUrl(): string {
  const u = (process.env.FINCH_ELYSIUM_RPC_URL || "").trim();
  if (!u) return DEFAULT_ELYSIUM_RPC;
  if (!/^https?:\/\//i.test(u)) throw new Error("FINCH_ELYSIUM_RPC_URL must be an http(s) URL.");
  return u;
}

export function parseAddress(v: unknown, what = "address"): string {
  const a = String(v ?? "").trim();
  if (!EVM.test(a)) throw new Error(`${what} must be a 0x address (40 hex chars).`);
  return a.toLowerCase();
}

export function parseLimit(v: unknown, def: number, max: number): number {
  if (v === undefined || v === null || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1) throw new Error(`limit must be a number between 1 and ${max}.`);
  return Math.min(Math.floor(n), max);
}

/** Raw integer string in `decimals` units -> short human string (no float rounding of the integer part). */
export function fmtUnits(raw: unknown, decimals = 18, frac = 4): string {
  let v: bigint;
  try { v = BigInt(String(raw ?? "0")); } catch { return "?"; }
  const neg = v < 0n;
  if (neg) v = -v;
  const base = 10n ** BigInt(decimals);
  const whole = (v / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const f = (v % base).toString().padStart(decimals, "0").slice(0, frac).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${f ? "." + f : ""}`;
}

const num = (v: Scalar): number => (v === null || v === undefined || v === "" ? NaN : Number(v));
const int = (v: Scalar): string => (Number.isFinite(num(v)) ? num(v).toLocaleString("en-US") : "n/a");
const usd = (v: Scalar): string => {
  const x = num(v);
  if (!Number.isFinite(x)) return "n/a";
  if (x !== 0 && Math.abs(x) < 0.01) return `$${x.toPrecision(3)}`;
  return `$${x.toLocaleString("en-US", { maximumFractionDigits: x >= 100 ? 0 : 2 })}`;
};
const pct = (v: Scalar, d = 2): string => (Number.isFinite(num(v)) ? `${num(v).toFixed(d)}%` : "n/a");
const feePct = (pips: Scalar): string => (Number.isFinite(num(pips)) ? `${(num(pips) / 10_000).toFixed(2)}%` : "n/a");
const bps = (v: Scalar): string => (Number.isFinite(num(v)) ? `${(num(v) / 100).toFixed(1)}%` : "n/a");
const when = (ms: Scalar): string => (Number.isFinite(num(ms)) && num(ms) > 0 ? new Date(num(ms)).toISOString().replace(/\.\d+Z$/, "Z") : "n/a");

async function apiJson<S extends z.ZodType>(path: string, schema: S): Promise<z.infer<S> | null> {
  const r = await cachedFetch(`${MONTRA_API}${path}`, { headers: { accept: "application/json" } }, { ttlMs: TTL_MS });
  const route = path.split("?")[0];
  if (!r.ok) {
    if (r.status === 404 || r.status === 400) return null;
    throw new Error(r.status ? `Montra API ${route} answered HTTP ${r.status}.` : `Montra API unreachable (${clean(r.text, 80)}).`);
  }
  let json: unknown;
  try { json = JSON.parse(r.text); } catch { throw new Error(`Montra API ${route} returned non-JSON.`); }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new Error(`Montra API ${route} returned an unexpected shape.`);
  return parsed.data;
}

async function rpcBig(method: string, params: unknown[] = []): Promise<bigint> {
  const r = await cachedFetch(
    rpcUrl(),
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) },
    { ttlMs: method === "eth_getBalance" ? 5_000 : TTL_MS },
  );
  if (!r.ok) throw new Error(r.status ? `Elysium RPC ${method} answered HTTP ${r.status}.` : `Elysium RPC unreachable (${clean(r.text, 80)}).`);
  let json: unknown;
  try { json = JSON.parse(r.text); } catch { throw new Error(`Elysium RPC ${method} returned non-JSON.`); }
  const j = RpcSchema.parse(json);
  if (j.error) throw new Error(`Elysium RPC ${method}: ${clean(j.error.message, 120)}`);
  if (typeof j.result !== "string" || !/^0x[0-9a-fA-F]+$/.test(j.result)) throw new Error(`Elysium RPC ${method} returned a malformed number.`);
  return BigInt(j.result);
}

// ---------------------------------------------------------------- formatters

export interface StatusParts {
  chainId?: bigint; block?: bigint; gasWei?: bigint; health?: Health | null; stats?: Stats | null; errors: string[]; host: string;
}

export function formatStatus(p: StatusParts): string {
  const L: string[] = [`Elysium (expected chain ${ELYSIUM_CHAIN_ID}) · RPC ${clean(p.host, 80)}`];
  if (p.chainId !== undefined && p.chainId !== BigInt(ELYSIUM_CHAIN_ID)) {
    L.push(`WARNING: RPC reports chain ${p.chainId}, not ${ELYSIUM_CHAIN_ID}. Check FINCH_ELYSIUM_RPC_URL before relying on anything below.`);
  }
  const chain: string[] = [];
  if (p.block !== undefined) chain.push(`block ${p.block.toLocaleString("en-US")}`);
  if (p.gasWei !== undefined) chain.push(`gas ${fmtUnits(p.gasWei, 9, 3)} gwei`);
  if (chain.length) L.push(chain.join(" · "));
  if (p.health) {
    const old = p.health.indexer.stale || p.health.indexer.behind ? " · STALE/BEHIND (figures may be old)" : "";
    L.push(`Montra indexer: ${p.health.ok ? "ok" : "NOT ok"} · scanned to ${int(p.health.scannedTo)} · lag ${int(p.health.lag)} blocks${old}`);
  }
  const s = p.stats;
  if (s) {
    L.push(
      `Platform: ${int(s.tokensLaunched)} tokens launched (${int(s.launched24h)} in 24h) · ${int(s.holders)} holders · ${int(s.swaps)} swaps (${int(s.swaps24h)} in 24h)`,
      `Volume: ${usd(s.volumeUsd)} total · ${usd(s.volume24hUsd)} 24h · fees ${usd(s.feesUsd)} total · ${usd(s.fees24hUsd)} 24h`,
    );
  }
  for (const e of p.errors) L.push(`unavailable: ${e}`);
  L.push("", ELYSIUM_DISCLAIMER);
  return L.join("\n");
}

function tokenLine(t: TokenCard): string {
  const stage = t.graduation.stage ? ` · ${clean(t.graduation.stage, 12)}` : "";
  const official = t.montra === "official" ? " · OFFICIAL MONTRA" : t.montra === "unofficial" ? " · UNOFFICIAL (name imitates MONTRA)" : "";
  return (
    `$${clean(t.symbol, 16)} ${clean(t.name, 40)} — ${clean(t.address, 42)} · price ${usd(t.priceUsd)} · mcap ${usd(t.marketCapUsd)} · ` +
    `vol24h ${usd(t.volume24hUsd)} · ${int(t.holders)} holders${stage}${official}`
  );
}

export function formatMontraList(body: z.infer<typeof TokenListSchema>): string {
  const L = [`Montra tokens on Elysium (${body.tokens.length} shown of ${int(body.total ?? body.tokens.length)}):`];
  body.tokens.forEach((t, i) => L.push(`${i + 1}. ${tokenLine(t)}`));
  if (!body.tokens.length) L.push("(none)");
  L.push("", ELYSIUM_DISCLAIMER);
  return L.join("\n");
}

export function formatDirectorySearch(body: z.infer<typeof DirSearchSchema>): string {
  const L = [`Elysium tokens matching your search (${body.tokens.length}, deepest HYPE liquidity first):`];
  const bySymbol = new Map<string, number>();
  body.tokens.forEach((t, i) => {
    L.push(
      `${i + 1}. $${clean(t.symbol, 16)} ${clean(t.name, 40)} — ${clean(t.address, 42)} · HYPE depth ${fmtUnits(t.depthWei, 18, 2)} · ` +
      `${t.montra ? "Montra launch" : "not a Montra launch"}${t.altered ? " · directory flag altered=true" : ""}`,
    );
    const sym = clean(t.symbol, 16).toUpperCase();
    if (sym) bySymbol.set(sym, (bySymbol.get(sym) ?? 0) + 1);
  });
  if (!body.tokens.length) L.push("(none)");
  const dup = [...bySymbol].filter(([, n]) => n > 1).map(([s, n]) => `${s} ×${n}`);
  if (dup.length) L.push("", `WARNING: several different tokens share a symbol (${dup.join(", ")}). Only the address identifies a token.`);
  L.push("", ELYSIUM_DISCLAIMER);
  return L.join("\n");
}

export function formatMontraToken(t: TokenCard, holders: Holders | null): string {
  const qsym = clean(t.quote.symbol, 12);
  const L: string[] = [`$${clean(t.symbol, 16)} ${clean(t.name, 60)} — ${clean(t.address, 42)} (Montra launch on Elysium)`];
  if (t.montra === "official") L.push("This is the OFFICIAL MONTRA token.");
  if (t.montra === "unofficial") L.push("WARNING: name/symbol imitates MONTRA but this is NOT the official MONTRA token.");
  L.push(
    `Price ${usd(t.priceUsd)} (${clean(t.price, 24)} ${qsym}) · mcap ${usd(t.marketCapUsd)} (fully diluted) · vol24h ${usd(t.volume24hUsd)} · vol1h ${usd(t.volume1hUsd)} · 24h change ${t.change24hPct == null ? "n/a" : pct(t.change24hPct, 1)}`,
    `Holders ${int(t.holders)} · swaps ${int(t.swaps)} · launched ${when(t.launchedAt)} · last trade ${when(t.lastTradeAt)}`,
    `Quote asset ${qsym} (${clean(t.quote.address, 42)}) · supply ${fmtUnits(t.supply, 18, 0)} · burned ${fmtUnits(t.burned, 18, 6)}`,
    `Creator ${clean(t.creator, 42)} · creator fees go to: ${clean(t.recipientKind, 12)}${t.recipient ? ` (${clean(t.recipient, 42)})` : ""}`,
    `Graduation: ${clean(t.graduation.stage, 12)} (${bps(t.graduation.progressBps)} to line) · LP line ${bps(t.lpLine.progressBps)}${t.lpLine.active ? " active" : ""}`,
  );
  const p = t.pool;
  if (p) {
    L.push(
      `Pool fee ${feePct(p.totalFeePips)} (floor ${feePct(p.totalFeeMinPips)}; protocol ${feePct(p.protocolFeePips)}) · fee ${p.feeFixed ? "can no longer be lowered" : "can still be lowered by the creator-side address, never raised"}` +
      ` · outside liquidity ${p.liquiditySealed ? "refused (sealed)" : "allowed"}`,
    );
    if (num(p.earlyBuyFeeStartPips) > 0) L.push(`Anti-snipe fee: starts ${feePct(p.earlyBuyFeeStartPips)}, window until ${when(num(p.earlyBuyFeeUntil) * 1000)}`);
  }
  if (t.live && num(t.live.buyFee) >= 0) L.push(`Buy fee right now: ${feePct(t.live.buyFee)}`);
  if (holders) {
    L.push(`Holder concentration: top-10 ${pct(holders.top10Pct, 1)} · in pool ${pct(holders.inPoolPct, 1)} · creator ${pct(holders.creatorPct, 1)} · ${int(holders.count)} holders listed`);
    holders.holders.slice(0, 5).forEach((h, i) => L.push(`  ${i + 1}. ${clean(h.address, 42)} ${pct(h.pct, 2)}${h.isCreator ? " (creator)" : ""}`));
  }
  L.push("", "Montra's contracts give launched tokens no owner, mint, tax, pause or blacklist; that is the launchpad's claim and says nothing about price or the creator's intent.", ELYSIUM_DISCLAIMER);
  return L.join("\n");
}

export function formatDirectoryToken(d: z.infer<typeof DirDetailSchema>): string {
  const t = d.token;
  const L = [
    `$${clean(t?.symbol, 16)} ${clean(t?.name, 60)} — ${clean(t?.address, 42)}`,
    "Not a Montra launch: Montra's no-owner/no-mint guarantees do NOT apply. Holder data is unavailable; this token's contract was not audited here.",
    `${d.pools.length} pool(s) known${t?.altered ? " · directory flag altered=true (meaning not documented)" : ""} · HYPE depth ${fmtUnits(t?.depthWei, 18, 2)}`,
  ];
  d.pools.slice(0, 10).forEach((p, i) =>
    L.push(`  ${i + 1}. pool ${clean(p.poolId, 66)} · hook ${clean(p.hooks, 42)} · ${p.dynamicFee ? "dynamic fee" : "static fee"} · LP fee ${feePct(p.lpFee)} · created block ${clean(p.createdBlock, 12)}`),
  );
  L.push("", ELYSIUM_DISCLAIMER);
  return L.join("\n");
}

export function formatWallet(address: string, hypeWei: bigint | undefined, body: z.infer<typeof WalletHoldingsSchema>, hypeErr?: string): string {
  const L = [`Wallet ${address} on Elysium`];
  L.push(hypeWei !== undefined ? `HYPE (native gas): ${fmtUnits(hypeWei, 18, 6)}` : `HYPE balance unavailable: ${hypeErr ?? "unknown error"}`);
  const total = Number.isFinite(num(body.total)) ? num(body.total) : body.holdings.length;
  L.push(`Montra-indexed holdings: ${total} token(s)${total > body.holdings.length ? ` (showing ${body.holdings.length})` : ""}`);
  body.holdings.forEach((h, i) =>
    L.push(`${i + 1}. $${clean(h.symbol, 16)} ${clean(h.name, 40)} — ${clean(h.address, 42)} · balance ${fmtUnits(h.balance, 18, 2)} · value ${usd(h.valueUsd)}`),
  );
  L.push("", ELYSIUM_DISCLAIMER);
  return L.join("\n");
}

// ---------------------------------------------------------------- handlers

const fail = (m: string): ToolResult => ({ content: [{ type: "text", text: `Error: ${m}` }], isError: true });
const okText = (text: string): ToolResult => ({ content: [{ type: "text", text }] });

async function settled<T>(label: string, p: Promise<T>, errors: string[]): Promise<T | undefined> {
  try { return await p; } catch (e) { errors.push(`${label}: ${errMsg(e)}`); return undefined; }
}

async function status(): Promise<ToolResult> {
  const host = new URL(rpcUrl()).host;
  const errors: string[] = [];
  const [chainId, block, gasWei, health, stats] = await Promise.all([
    settled("eth_chainId", rpcBig("eth_chainId"), errors),
    settled("eth_blockNumber", rpcBig("eth_blockNumber"), errors),
    settled("eth_gasPrice", rpcBig("eth_gasPrice"), errors),
    settled("indexer health", apiJson("/health", HealthSchema), errors),
    settled("platform stats", apiJson("/api/stats", StatsSchema), errors),
  ]);
  if (chainId === undefined && block === undefined && !health && !stats) return fail(errors.join(" · ") || "no data source reachable.");
  return okText(formatStatus({ chainId, block, gasWei, health, stats, errors, host }));
}

async function tokens(a: Record<string, unknown>): Promise<ToolResult> {
  const limit = parseLimit(a.limit, 10, 25);
  const search = a.search === undefined || a.search === null ? "" : String(a.search).trim();
  if (search) {
    if (search.length < 2 || search.length > 64) return fail("search must be 2-64 characters.");
    const body = await apiJson(`/api/directory/search?q=${encodeURIComponent(search)}&limit=${limit}`, DirSearchSchema);
    return body ? okText(formatDirectorySearch(body)) : fail("search rejected by the indexer (HTTP 400).");
  }
  const sort = a.sort === undefined ? "trending" : String(a.sort);
  if (!(SORTS as readonly string[]).includes(sort)) return fail(`sort must be one of ${SORTS.join(", ")}.`);
  const qs = [`sort=${sort}`, `limit=${limit}`];
  if (a.stage !== undefined) {
    const stage = String(a.stage);
    if (!(STAGES as readonly string[]).includes(stage)) return fail(`stage must be one of ${STAGES.join(", ")}.`);
    qs.push(`stage=${stage}`);
  }
  const body = await apiJson(`/api/tokens?${qs.join("&")}`, TokenListSchema);
  return body ? okText(formatMontraList(body)) : fail("list rejected by the indexer (HTTP 400).");
}

async function token(a: Record<string, unknown>): Promise<ToolResult> {
  const addr = parseAddress(a.address, "address");
  const [card, holders] = await Promise.all([
    apiJson(`/api/tokens/${addr}`, TokenCardSchema),
    apiJson(`/api/tokens/${addr}/holders?limit=5`, HoldersSchema).catch(() => null),
  ]);
  if (card) return okText(formatMontraToken(card, holders));
  const dir = await apiJson(`/api/directory/tokens/${addr}`, DirDetailSchema);
  if (dir?.token) return okText(formatDirectoryToken(dir));
  return fail(`no token ${addr} known to the Montra indexer or the Elysium directory (it may be new, not a token, or on another chain).`);
}

async function wallet(a: Record<string, unknown>): Promise<ToolResult> {
  const addr = parseAddress(a.address, "address");
  const limit = parseLimit(a.limit, 20, 50);
  const errors: string[] = [];
  const [hype, held] = await Promise.all([
    settled("HYPE balance", rpcBig("eth_getBalance", [addr, "latest"]), errors),
    settled("holdings", apiJson(`/api/wallets/${addr}/holdings?limit=${limit}`, WalletHoldingsSchema), errors),
  ]);
  if (hype === undefined && !held) return fail(errors.join(" · "));
  return okText(formatWallet(addr, hype, held ?? { holdings: [], total: 0 }, errors.find((e) => e.startsWith("HYPE balance"))));
}

export async function handleElysiumTool(name: string, args: unknown): Promise<ToolResult> {
  try {
    const a: Record<string, unknown> = args !== null && typeof args === "object" && !Array.isArray(args) ? Object.fromEntries(Object.entries(args)) : {};
    if (name === "elysium_status") return await status();
    if (name === "elysium_tokens") return await tokens(a);
    if (name === "elysium_token") return await token(a);
    if (name === "elysium_wallet") return await wallet(a);
    return fail(`Unknown tool: ${name}`);
  } catch (e) {
    return fail(errMsg(e));
  }
}
