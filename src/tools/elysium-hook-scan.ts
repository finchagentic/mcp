// Uniswap v4 hook scanner tools (read-only, keyless):
//   elysium_hook_scan  Elysium: a token, pool id or hook -> pool key proof, hook permissions, fees read from the hook, owner/admin functions,
//                      and real quoted buy-then-sell round trips (hook fee and price impact shown separately).
//   scan_v4_hook       any supported chain: a hook address -> permissions, code, owner, admin functions (fee sizes are read on Elysium only).
// The scanner itself lives in ../v4-hook-scan.ts (fully injectable RPC/HTTP); this file only validates input, builds the transports
// (throttled `createRpc`, Elysium fallback RPC) and renders the report. Token names and signature names are third-party data:
// the server fences the text output as untrusted (see untrusted.ts) and structuredContent carries already-sanitized strings.

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ToolResult } from "../types.js";
import { CHAINS_TABLE, ELYSIUM_FALLBACK_RPC } from "../data/v4-hook-families.js";
import { RpcError, createFetchJson, createRpc, type RpcFn } from "../v4-hook-io.js";
import { scanElysiumHook, scanV4Hook, parseSizes, type ElysiumScanRequest, type ScanDeps } from "../v4-hook-scan.js";
import { CHAIN_KEYS, HookScanReportSchema, type ChainKey, type HookScanReport } from "../v4-hook-schema.js";
import { parseAddress, rpcUrl } from "./elysium.js";

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const SCAN_DISCLAIMER =
  "Not a safety audit and not financial advice: this reports what the contracts expose and what the pool's own quoter returns at one block. " +
  "Quotes are not guarantees; transfer taxes, fee changes after the quote and upgradeable logic are not visible here.";

export const HOOK_SCAN_TOOLS: Tool[] = [
  {
    name: "elysium_hook_scan",
    description:
      "Scan the Uniswap v4 hook behind a token, pool or hook on Elysium (chain 99901, native HYPE). Give exactly ONE of `token`, `pool_id` or `hook`. " +
      "Permissions are decoded from the hook address bits (which callbacks it has, whether it can take a swap cut or intercept swaps). On the verified launchpad families " +
      "(Montra, Boxa, ElysPump, Kleos) the buy fee, sell fee, platform share and early-buy limit are read from the hook contract. " +
      "It then runs real quoted buy-then-sell round trips through the pool's own quoter at 0.01 / 0.1 / 1 / 10 HYPE (or your `sizes`) and shows the hook fee and the price impact separately, " +
      "plus the hook owner and its admin functions found in the bytecode. Findings carry a level (info/notice/warning/danger) and a code. " +
      "Read-only, no key. Not a safety audit and not financial advice; token names are creator-chosen and untrusted.",
    inputSchema: {
      type: "object",
      properties: {
        token: { type: "string", description: "Token address (0x…, 40 hex chars). The deepest pool of the token is scanned; other pools are listed." },
        pool_id: { type: "string", description: "Uniswap v4 pool id (0x…, 32 bytes = 64 hex chars)." },
        hook: { type: "string", description: "Hook contract address (0x…, 40 hex chars): hook-only scan, no pool, no quotes." },
        sizes: { type: "array", items: { type: "number" }, description: "Round-trip sizes in HYPE, 1-6 values between 0.001 and 1000 (default [0.01, 0.1, 1, 10])." },
      },
    },
  },
  {
    name: "scan_v4_hook",
    description:
      "Scan a Uniswap v4 hook address on Elysium, HyperEVM, Ethereum, Base, Arbitrum, BNB Chain or Robinhood Chain: permissions decoded from the address bits, code size and hash, " +
      "proxy slots, owner, and the admin functions found in the bytecode (selectors resolved to names through public signature databases, verified by hashing). " +
      "Fee sizes (buy/sell fee, platform share) and round trips are read on Elysium only; on the other chains no fee size is decoded. Unknown hooks get the generic address-bit and bytecode facts only. " +
      "Read-only, no key. Not a safety audit and not financial advice; names resolved from public databases are untrusted.",
    inputSchema: {
      type: "object",
      properties: {
        chain: { type: "string", enum: [...CHAIN_KEYS], description: "Chain the hook is deployed on." },
        hook: { type: "string", description: "Hook contract address (0x…, 40 hex chars)." },
      },
      required: ["chain", "hook"],
    },
  },
];

// ── transports ───────────────────────────────────────────────────────────────

/** Primary RPC first; after a transport failure (no JSON-RPC error code) every later request of this instance goes to the fallback. */
function withFallback(primary: RpcFn, fallback: RpcFn): RpcFn {
  let useFallback = false;
  return async (method, params) => {
    if (useFallback) return fallback(method, params);
    try {
      return await primary(method, params);
    } catch (e) {
      if (!(e instanceof RpcError) || e.code !== undefined || e.data !== undefined) throw e;
      useFallback = true;
      return fallback(method, params);
    }
  };
}

let elysiumDeps: { url: string; deps: ScanDeps } | null = null;

/** Throttled transports for `chain`. Elysium instances are shared per URL so every scan in the process stays under the public RPC's rate limit. */
function defaultDeps(chain: ChainKey): ScanDeps {
  const entry = CHAINS_TABLE[chain];
  if (chain === "elysium") {
    const url = rpcUrl();
    if (elysiumDeps?.url !== url) {
      const primary = createRpc({ url });
      const rpc = url === ELYSIUM_FALLBACK_RPC ? primary : withFallback(primary, createRpc({ url: ELYSIUM_FALLBACK_RPC }));
      elysiumDeps = { url, deps: { rpc, fetchJson: createFetchJson() } };
    }
    return elysiumDeps.deps;
  }
  const url = (process.env[entry.rpcEnv] ?? "").trim() || entry.defaultRpc;
  if (!/^https?:\/\//i.test(url)) throw new Error(`${entry.rpcEnv} must be an http(s) URL.`);
  return { rpc: createRpc({ url }), fetchJson: createFetchJson() };
}

function isScanDeps(o: Partial<Record<ChainKey, ScanDeps>> | ScanDeps): o is ScanDeps {
  return "rpc" in o && typeof o.rpc === "function";
}

function resolveDeps(chain: ChainKey, override?: Partial<Record<ChainKey, ScanDeps>> | ScanDeps): ScanDeps {
  if (override === undefined) return defaultDeps(chain);
  return isScanDeps(override) ? override : override[chain] ?? defaultDeps(chain);
}

// ── quick scan (used by elysium_token_risk and the elysium_buy/sell previews) ───

export type QuickScan = (req: ElysiumScanRequest, timeoutMs: number) => Promise<HookScanReport>;

const liveQuickScan: QuickScan = async (req, timeoutMs) => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`hook scan timed out after ${timeoutMs / 1000}s`)), timeoutMs);
  });
  try {
    return await Promise.race([scanElysiumHook(defaultDeps("elysium"), req), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

let quickScanImpl: QuickScan = liveQuickScan;
/** Tests inject a stub so the risk tool and the trade previews never touch the network; `null` restores the live scan. */
export function setQuickScanForTests(fn: QuickScan | null): void {
  quickScanImpl = fn ?? liveQuickScan;
}
export const quickHookScan: QuickScan = (req, timeoutMs) => quickScanImpl(req, timeoutMs);

// ── rendering ────────────────────────────────────────────────────────────────

const pct = (n: number | null | undefined, digits = 2): string => (typeof n === "number" ? `${n.toFixed(digits)}%` : "n/a");
const bpsPct = (bps: number | undefined): string => (bps === undefined ? "n/a" : pct(bps / 100));

export function formatHookScan(r: HookScanReport): string {
  const out: string[] = [];
  out.push(`Hook scan · ${r.chain} (chain ${r.chainId}) · block ${r.blockNumber} · ${r.scannedAt}`);
  if (r.token) out.push(`Token: ${r.token.address}${r.token.symbol ? ` · symbol ${JSON.stringify(r.token.symbol)}` : ""}${r.token.name ? ` · name ${JSON.stringify(r.token.name)}` : ""}`);
  if (r.pool) {
    out.push(`Pool: ${r.pool.id} · family ${r.pool.family}${r.pool.launchpad ? " (launchpad)" : ""} · quote asset ${r.pool.quoteAsset.symbol} · fee ${r.pool.feeIsDynamic ? "dynamic" : pct(r.pool.fee / 10_000)}`);
  } else {
    out.push(`Pool: not resolved${r.poolUnresolvedReason ? ` (${r.poolUnresolvedReason})` : ""}`);
  }
  const h = r.hook;
  out.push(h.hasHook
    ? `Hook: ${h.address} · family ${h.family ?? "unknown (not verified by Finch)"}${h.codeMatchesRegistry === true ? " · code hash matches the registry" : h.codeMatchesRegistry === false ? " · CODE HASH DIFFERS from the registry" : ""} · ${h.codeSize} bytes`
    : "Hook: none (the pool has no hook)");
  if (h.hasHook) {
    out.push(`Permissions (from address bits${h.addressBitsValid ? "" : ", bits INVALID for this address"}): ${h.active.length ? h.active.join(", ") : "none"}`);
    out.push(`  can take a swap cut: ${h.canTakeSwapCut ? "yes" : "no"} · can intercept swaps: ${h.canInterceptSwaps ? "yes" : "no"} · code has delegatecall: ${h.codeFlags.delegatecall ? "yes" : "no"}, selfdestruct: ${h.codeFlags.selfdestruct ? "yes" : "no"}`);
  }
  const f = r.fees;
  if (f.read) {
    const parts = [`buy ${bpsPct(f.buyBps)}`, `sell ${bpsPct(f.sellBps)}`];
    if (f.platformShareBps !== undefined) parts.push(`platform share ${bpsPct(f.platformShareBps)}`);
    if (f.creatorShareBps !== undefined) parts.push(`creator share ${bpsPct(f.creatorShareBps)}`);
    if (f.earlyBuyLimit) parts.push(`early-buy limit ${f.earlyBuyLimit.raw} (${f.earlyBuyLimit.unit})`);
    if (f.antiSnipe) parts.push(`anti-snipe: ${f.antiSnipe.note}`);
    out.push(`Fees (${f.source}): ${parts.join(" · ")}`);
  } else {
    const rawCount = Object.keys(f.raw).length;
    out.push(`Fees: not read${rawCount ? ` (${rawCount} fee-like getter value(s) in fees.raw, meaning not decoded)` : ""}`);
  }
  const a = r.admin;
  if (h.hasHook) {
    out.push(`Owner: ${a.owner ?? "none"} (${a.ownerKind})${a.pendingOwner ? ` · pending ${a.pendingOwner}` : ""} · proxy: ${a.proxy.isProxy ? `yes${a.proxy.implementation ? ` → ${a.proxy.implementation}` : ""}` : "no"} · ${a.functions.length} function selector(s) found`);
    for (const c of a.capabilities) out.push(`  - ${c}`);
  }
  if (r.roundTrips.length) {
    out.push("", "Quoted round trips (buy then sell the tokens received, same pre-trade state):", "  size HYPE | cost % | hook fee % | price impact %");
    for (const t of r.roundTrips) {
      out.push(t.ok
        ? `  ${t.sizeHype} | ${pct(t.roundTripCostPct)} | ${pct(t.hookFeePct)} | ${pct(t.priceImpactPct)}${t.simulated?.ok && t.simulated.roundTripCostPct !== undefined ? ` · simulated ${pct(t.simulated.roundTripCostPct)}` : ""}`
        : `  ${t.sizeHype} | quote failed: ${t.error ?? "unknown error"}`);
    }
    const quoter = r.roundTrips.find((t) => t.ok)?.quotedBy;
    if (quoter) out.push(`  quoted by ${quoter}`);
  }
  if (r.spot) out.push(`Spot check at ${r.spot.sizeHype} HYPE: buy quote vs pool price ${pct(r.spot.buyQuoteVsSpotPct)}. ${r.spot.note}`);
  if (r.otherPools.length) out.push(`Other pools of this token (not scanned): ${r.otherPools.map((p) => `${p.id.slice(0, 10)}…${p.id.slice(-6)} ${p.family}/${p.quoteAsset}`).join("; ")}`);
  out.push("", `Findings (${r.findings.length}):`);
  for (const x of r.findings) out.push(`  [${x.level}] ${x.code}: ${x.text}`);
  if (r.notes.length) out.push("", "Notes:", ...r.notes.map((n) => `  - ${n}`));
  out.push("", `Sources: ${r.sources.join("; ")}`, "", SCAN_DISCLAIMER);
  return out.join("\n");
}

// ── handler ──────────────────────────────────────────────────────────────────

const present = (v: unknown): boolean => v !== undefined && v !== null && v !== "";

async function runScan(name: string, a: Record<string, unknown>, override?: Partial<Record<ChainKey, ScanDeps>> | ScanDeps): Promise<HookScanReport> {
  if (name === "elysium_hook_scan") {
    const given = [a.token, a.pool_id, a.hook].filter(present).length;
    if (given !== 1) throw new Error("give exactly one of token, pool_id or hook.");
    const req: ElysiumScanRequest = { sizes: present(a.sizes) ? parseSizes(a.sizes) : undefined };
    if (present(a.token)) req.token = parseAddress(a.token, "token");
    if (present(a.hook)) req.hook = parseAddress(a.hook, "hook");
    if (present(a.pool_id)) {
      const id = String(a.pool_id).trim();
      if (!HEX32.test(id)) throw new Error("pool_id must be a 0x 32-byte pool id (64 hex chars).");
      req.poolId = id.toLowerCase();
    }
    return scanElysiumHook(resolveDeps("elysium", override), req);
  }
  const chain = CHAIN_KEYS.find((k) => k === a.chain);
  if (chain === undefined) throw new Error(`chain must be one of ${CHAIN_KEYS.join(", ")}.`);
  const hook = parseAddress(a.hook, "hook");
  return scanV4Hook(resolveDeps(chain, override), { chain, hook });
}

export async function handleHookScanTool(name: string, args: unknown, depsOverride?: Partial<Record<ChainKey, ScanDeps>> | ScanDeps): Promise<ToolResult> {
  try {
    if (!HOOK_SCAN_TOOLS.some((t) => t.name === name)) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    const a = args !== null && typeof args === "object" && !Array.isArray(args) ? Object.fromEntries(Object.entries(args)) : {};
    const report = HookScanReportSchema.parse(await runScan(name, a, depsOverride));
    return { content: [{ type: "text", text: formatHookScan(report) }], structuredContent: report };
  } catch (e) {
    return { content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
  }
}
