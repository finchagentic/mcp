// Uniswap v4 hook scanner. Two entry points, both fully injectable (`rpc`, `fetchJson`, `now`) so they run offline from recorded fixtures:
//   scanElysiumHook({ token | poolId | hook, sizes })  Elysium: pool resolution with key proof, fees read from the hook, owner/admin,
//                                                       and real quoted buy-then-sell round trips at 0.01 / 0.1 / 1 / 10 HYPE.
//   scanV4Hook({ chain, hook })                         any supported chain: hook-only (permissions, code, owner, functions, fee-like getters).
// Every figure is read from chain or quoted by the pool's own quoter; fields that could not be read are omitted, never filled with 0.
// The scan is not a safety verdict and gives no buy/sell advice.

import { ethers } from "ethers";
import { z } from "zod";
import { CHAINS_TABLE, POOL_MANAGERS, familyByHook, type HookFamily } from "./data/v4-hook-families.js";
import { buildFindings, costPct, emptyPermissions, keyMatchesPoolId, normAddress } from "./v4-hook-core.js";
import { inspectHook, type InspectedHook } from "./v4-hook-inspect.js";
import { execRouteFor, simulateRoundTrip } from "./v4-hook-exec.js";
import { hexResult, multicall, type FetchJson, type RpcFn } from "./v4-hook-io.js";
import {
  findPoolById, findPoolsByToken, quoteAssetOf, quoteRouteFor, quoteRoundTrips, rankCandidates, readFees, readPoolStates, roundTripFeePct, spotComparison,
  toReportPool, familyIdOf, type PoolCandidate, type PoolState,
} from "./v4-hook-pool.js";
import {
  HOOK_SCAN_SCHEMA_ID, ROUND_TRIP_SIZES, type ChainKey, type HookFunction, type HookScanAdmin, type HookScanFees, type HookScanHook, type HookScanReport, type HookScanRoundTrip,
} from "./v4-hook-schema.js";

export interface ScanDeps {
  rpc: RpcFn;
  fetchJson: FetchJson;
  now?: () => Date;
}

/** `simulate` (default true): also execute each size through the family router in eth_simulateV1 from a funded throwaway address. */
export interface ElysiumScanRequest { token?: string; poolId?: string; hook?: string; sizes?: ReadonlyArray<number>; simulate?: boolean }
export interface HookOnlyRequest { chain: ChainKey; hook: string }

const MONTRA_API = "https://api.montramarkets.xyz";
const DEXSCREENER = "https://api.dexscreener.com/tokens/v1/elysium";
export const MAX_SIZES = 6;
const FEE_LIKE = /(fee|tax|cut|share|bps|pips|rate)/i;
const MAX_FEE_LIKE_READS = 24;
const OTHER_POOLS_LISTED = 10;

// ── input validation ─────────────────────────────────────────────────────────

/** Round-trip sizes in HYPE: default 0.01, 0.1, 1, 10; at most 6 values, each between 0.001 and 1000. */
export function parseSizes(v: unknown): number[] {
  if (v === undefined || v === null) return [...ROUND_TRIP_SIZES];
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_SIZES) throw new Error(`sizes must be an array of 1-${MAX_SIZES} numbers (HYPE).`);
  const out = v.map((x) => (typeof x === "number" ? x : Number(String(x).trim())));
  for (const n of out) if (!Number.isFinite(n) || n < 0.001 || n > 1000) throw new Error("every size must be a number of HYPE between 0.001 and 1000.");
  return [...new Set(out)].sort((a, b) => a - b);
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
/** Token names/symbols are creator-chosen: strip control and bidi characters, collapse whitespace, cap the length. */
export function sanitizeText(s: unknown, max: number): string | undefined {
  const t = String(s ?? "").replace(CONTROL, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return t === "" ? undefined : t;
}

// ── chain preamble ───────────────────────────────────────────────────────────

interface Pinned { blockNumber: number; blockTag: string; timestamp: number }

async function pinBlock(rpc: RpcFn, expectedChainId: number): Promise<Pinned> {
  const chainId = Number(BigInt(hexResult(await rpc("eth_chainId", []), "eth_chainId")));
  if (chainId !== expectedChainId) throw new Error(`RPC reports chain ${chainId}, not ${expectedChainId}; refusing to scan.`);
  const blockNumber = Number(BigInt(hexResult(await rpc("eth_blockNumber", []), "eth_blockNumber")));
  const blockTag = `0x${blockNumber.toString(16)}`;
  const block = await rpc("eth_getBlockByNumber", [blockTag, false]);
  const ts = typeof block === "object" && block !== null ? Object.fromEntries(Object.entries(block)).timestamp : undefined;
  return { blockNumber, blockTag, timestamp: typeof ts === "string" ? Number(BigInt(ts)) : 0 };
}

// ── reading helpers ──────────────────────────────────────────────────────────

const ERC20 = new ethers.Interface(["function symbol() view returns (string)", "function name() view returns (string)"]);

async function readTokenMeta(rpc: RpcFn, token: string, blockTag: string): Promise<{ symbol?: string; name?: string }> {
  try {
    const res = await multicall(rpc, [{ target: token, data: ERC20.encodeFunctionData("symbol") }, { target: token, data: ERC20.encodeFunctionData("name") }], blockTag);
    const dec = (r: { ok: boolean; data: string }, fn: string, max: number): string | undefined => {
      if (!r.ok) return undefined;
      try { return sanitizeText(ERC20.decodeFunctionResult(fn, r.data)[0], max); } catch { return undefined; }
    };
    return { symbol: dec(res[0], "symbol", 32), name: dec(res[1], "name", 64) };
  } catch { return {}; }
}

/** Zero-argument getters with fee-like names (resolved by signature) read honestly into `raw`; their meaning is not decoded. */
async function readFeeLikeGetters(rpc: RpcFn, hook: string, functions: ReadonlyArray<HookFunction>, blockTag: string): Promise<Record<string, string>> {
  const wanted = functions.filter((f) => f.kind === "getter" && f.signature !== null && f.signature.endsWith("()") && FEE_LIKE.test(f.signature)).slice(0, MAX_FEE_LIKE_READS);
  if (wanted.length === 0) return {};
  try {
    const res = await multicall(rpc, wanted.map((f) => ({ target: hook, data: f.selector })), blockTag);
    const raw: Record<string, string> = {};
    wanted.forEach((f, i) => {
      const r = res[i];
      if (r.ok && r.data.length === 66) raw[(f.signature as string).slice(0, -2)] = BigInt(r.data).toString();
    });
    return raw;
  } catch { return {}; }
}

const MontraCard = z.object({
  pool: z.object({ totalFeePips: z.union([z.string(), z.number()]).optional() }).optional(),
  live: z.object({ buyFee: z.union([z.string(), z.number()]).optional() }).optional(),
});
const MontraDirectory = z.object({
  pools: z.array(z.object({
    poolId: z.string(), hypeWei: z.union([z.string(), z.number()]).nullable().optional(),
    currency0: z.string().optional(), currency1: z.string().optional(), fee: z.number().optional(), tickSpacing: z.number().optional(), hooks: z.string().optional(),
  })).optional(),
});
const DexPairs = z.array(z.object({ pairAddress: z.string(), liquidity: z.object({ quote: z.number().optional() }).optional(), quoteToken: z.object({ symbol: z.string().optional() }).optional() }));

async function safeFetch(fetchJson: FetchJson, url: string): Promise<unknown | null> {
  try { return await fetchJson(url); } catch { return null; }
}

/** Depth hints (HYPE wei) per pool id from Montra's directory and DexScreener; used only to choose among on-chain candidates, never to define a key. */
async function collectHints(fetchJson: FetchJson, token: string, sources: string[]): Promise<Map<string, bigint>> {
  const depth = new Map<string, bigint>();
  const [montra, dex] = await Promise.all([safeFetch(fetchJson, `${MONTRA_API}/api/directory/tokens/${token.toLowerCase()}`), safeFetch(fetchJson, `${DEXSCREENER}/${token.toLowerCase()}`)]);
  const m = MontraDirectory.safeParse(montra);
  if (m.success && m.data.pools?.length) {
    sources.push("Montra directory (pool depth hint)");
    for (const p of m.data.pools) { try { depth.set(p.poolId.toLowerCase(), BigInt(String(p.hypeWei ?? "0").split(".")[0])); } catch { /* ignore malformed depth */ } }
  }
  const d = DexPairs.safeParse(dex);
  if (d.success && d.data.length) {
    sources.push("DexScreener (pool liquidity hint)");
    for (const p of d.data) {
      const q = p.liquidity?.quote;
      if (typeof q === "number" && Number.isFinite(q) && ["HYPE", "WHYPE"].includes(String(p.quoteToken?.symbol).toUpperCase()) && !depth.has(p.pairAddress.toLowerCase())) depth.set(p.pairAddress.toLowerCase(), BigInt(Math.round(q * 1e6)) * 10n ** 12n);
    }
  }
  return depth;
}

/**
 * Fallback when the PoolManager logs cannot be read: pool keys from Montra's directory, each accepted ONLY if the rebuilt key hashes to its
 * pool id, and attached to the PoolManager whose slot0 shows that pool initialised.
 */
async function candidatesFromDirectory(deps: ScanDeps, token: string, blockTag: string): Promise<PoolCandidate[]> {
  const parsed = MontraDirectory.safeParse(await safeFetch(deps.fetchJson, `${MONTRA_API}/api/directory/tokens/${token.toLowerCase()}`));
  if (!parsed.success) return [];
  const out: PoolCandidate[] = [];
  for (const p of parsed.data.pools ?? []) {
    if (p.currency0 === undefined || p.currency1 === undefined || p.fee === undefined || p.tickSpacing === undefined || p.hooks === undefined) continue;
    const key = { currency0: normAddress(p.currency0), currency1: normAddress(p.currency1), fee: p.fee, tickSpacing: p.tickSpacing, hooks: normAddress(p.hooks) };
    if (!keyMatchesPoolId(key, p.poolId)) continue;
    for (const pm of POOL_MANAGERS) {
      const cand: PoolCandidate = { pm, key, id: p.poolId.toLowerCase(), block: 0 };
      if ((await readPoolStates(deps.rpc, [cand], blockTag)).get(cand.id)?.initialized) { out.push(cand); break; }
    }
  }
  return out;
}

async function montraApiFees(fetchJson: FetchJson, token: string): Promise<HookScanFees | null> {
  const parsed = MontraCard.safeParse(await safeFetch(fetchJson, `${MONTRA_API}/api/tokens/${token.toLowerCase()}`));
  if (!parsed.success) return null;
  const total = Number(parsed.data.pool?.totalFeePips);
  const buy = Number(parsed.data.live?.buyFee);
  if (!Number.isFinite(total) || !Number.isFinite(buy)) return null;
  return { read: true, source: "montra-api", buyBps: buy / 100, sellBps: total / 100, raw: { totalFeePips: String(total), liveBuyFeePips: String(buy) } };
}

/** Attaches the simulated back-to-back execution to every size whose buy quote worked; a failed simulation never fails the scan. */
async function withSimulations(
  rpc: RpcFn, trips: HookScanRoundTrip[], pool: PoolCandidate, family: HookFamily | undefined, token: string, native: boolean, blockTag: string,
  notes: string[], sources: string[],
): Promise<HookScanRoundTrip[]> {
  const route = native ? execRouteFor(pool, family) : null;
  if (!route || trips.every((t) => t.tokensOut === undefined)) return trips;
  const out = await Promise.all(trips.map(async (t): Promise<HookScanRoundTrip> => {
    if (t.tokensOut === undefined) return t;
    const via = `${route.kind} ${route.router} in eth_simulateV1 (sender is a funded throwaway address, nothing is sent)`;
    try {
      const sim = await simulateRoundTrip(rpc, { route, pool, token, hypeIn: BigInt(t.hypeIn), blockTag });
      if (!sim.ok || sim.tokensOut === undefined || sim.hypeBack === undefined) return { ...t, simulated: { ok: false, ...(sim.tokensOut !== undefined ? { tokensOut: sim.tokensOut.toString() } : {}), error: sim.error ?? "simulation failed", via: sim.via || via } };
      return {
        ...t,
        simulated: {
          ok: true, tokensOut: sim.tokensOut.toString(), hypeBack: sim.hypeBack.toString(), roundTripCostPct: costPct(BigInt(t.hypeIn), sim.hypeBack),
          matchesQuote: { buyTokens: sim.tokensOut === BigInt(t.tokensOut as string) }, via: sim.via || via,
        },
      };
    } catch (e) {
      return { ...t, simulated: { ok: false, error: `simulation unavailable: ${e instanceof Error ? e.message.slice(0, 100) : "error"}`, via } };
    }
  }));
  if (out.some((t) => t.simulated?.ok)) {
    sources.push(`${route.kind} router ${route.router} (eth_simulateV1 at block ${blockTag})`);
    notes.push("Simulated: the same sizes were also executed through the family's own router in eth_simulateV1 from a funded throwaway address (buy, approve, sell back-to-back). The sell then runs against the price the buy already moved, so a back-to-back round trip costs about the fees only; the quoted round trip above measures instead how far a size moves the price against an unmoved pool (exit cost if the price were back where it started). Both are shown, neither is a guarantee.");
  }
  return out;
}

// ── report assembly ──────────────────────────────────────────────────────────

function noHook(): { hook: HookScanHook; admin: HookScanAdmin } {
  return {
    hook: {
      address: null, hasHook: false, family: null, codeMatchesRegistry: null, codeSize: 0, codeHash: null, permissions: emptyPermissions(), active: [], canTakeSwapCut: false,
      canInterceptSwaps: false, addressBitsValid: true, codeFlags: { delegatecall: false, selfdestruct: false, create: false, callcode: false },
    },
    admin: { owner: null, ownerKind: "none", proxy: { isProxy: false }, functions: [], capabilities: [] },
  };
}

const DISCLAIMER = "Not a safety verdict and not financial advice: this reports what the contracts expose and what the pool's quoter returns right now.";

// ── Elysium: token / pool / hook ─────────────────────────────────────────────

export async function scanElysiumHook(deps: ScanDeps, req: ElysiumScanRequest): Promise<HookScanReport> {
  const given = [req.token, req.poolId, req.hook].filter((x) => x !== undefined && x !== "").length;
  if (given !== 1) throw new Error("give exactly one of token, pool_id or hook.");
  const chain = CHAINS_TABLE.elysium;
  const pinned = await pinBlock(deps.rpc, chain.chainId);
  const scannedAt = (deps.now?.() ?? new Date()).toISOString();
  const sizes = parseSizes(req.sizes);
  const sources: string[] = [`${chain.name} RPC (all reads pinned to block ${pinned.blockNumber})`];
  const notes: string[] = [];

  if (req.hook) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(req.hook)) throw new Error("hook must be a 0x address (40 hex chars).");
    return hookOnlyReport(deps, "elysium", normAddress(req.hook), pinned, scannedAt, sources, notes);
  }

  // 1. candidate pools (the key always comes from the on-chain Initialize event and is proven by hashing)
  let token: string | undefined;
  let candidates: PoolCandidate[] = [];
  let unresolvedReason: string | undefined;
  let keySource = "PoolManager Initialize event";
  try {
    if (req.token) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(req.token)) throw new Error("token must be a 0x address (40 hex chars).");
      token = normAddress(req.token);
      candidates = await findPoolsByToken(deps.rpc, token, pinned.blockNumber);
      if (candidates.length === 0) unresolvedReason = `no Uniswap v4 pool with this token was found on the known Elysium PoolManagers (checked the Initialize events of the 4 known PoolManagers); it may trade only on v3 or elsewhere.`;
    } else {
      if (!/^0x[0-9a-fA-F]{64}$/.test(req.poolId ?? "")) throw new Error("pool_id must be a 0x-prefixed 32-byte hex string.");
      const c = await findPoolById(deps.rpc, req.poolId as string, pinned.blockNumber);
      if (c) candidates = [c]; else unresolvedReason = "no Initialize event for this pool id on the known Elysium PoolManagers: the pool does not exist there, or lives on another PoolManager.";
    }
  } catch (e) {
    if (e instanceof Error && /must be a 0x/.test(e.message)) throw e;
    const why = e instanceof Error ? e.message.slice(0, 120) : "error";
    candidates = token ? await candidatesFromDirectory(deps, token, pinned.blockTag).catch(() => []) : [];
    if (candidates.length) { keySource = "Montra directory key, hash-verified against the pool id"; notes.push(`PoolManager Initialize logs could not be read (${why}); the pool key comes from Montra's directory and was accepted because its hash equals the pool id.`); unresolvedReason = undefined; sources.push("Montra directory (pool keys, hash-verified)"); }
    else unresolvedReason = `could not read PoolManager Initialize logs (${why}); the pool key cannot be proven.`;
  }

  if (candidates.length === 0) {
    const nh = noHook();
    return {
      schema: HOOK_SCAN_SCHEMA_ID, chain: "elysium", chainId: chain.chainId, scannedAt, blockNumber: pinned.blockNumber,
      ...(token ? { token: { address: token, ...(await readTokenMeta(deps.rpc, token, pinned.blockTag)) } } : {}),
      poolResolved: false, poolUnresolvedReason: unresolvedReason, pool: null, otherPools: [], hook: nh.hook,
      fees: { read: false, source: "unavailable", raw: {} }, admin: nh.admin, roundTrips: [],
      findings: [{ level: "warning", code: "POOL_NOT_RESOLVED", text: `The pool could not be resolved: ${unresolvedReason}` }],
      notes: [DISCLAIMER], sources,
    };
  }

  // 2. state, hints, ranking
  const [states, hintDepth] = await Promise.all([
    readPoolStates(deps.rpc, candidates, pinned.blockTag),
    token ? collectHints(deps.fetchJson, token, sources) : Promise.resolve(new Map<string, bigint>()),
  ]);
  const hintToken = token ?? "";
  const ranked = rankCandidates(candidates, states, { depthById: hintDepth }, hintToken);
  const chosen = ranked[0];
  const state: PoolState | undefined = states.get(chosen.id);
  const quote = quoteAssetOf(chosen.key, token);
  const poolToken = token ?? (quote.index === 0 ? chosen.key.currency1 : chosen.key.currency0);
  const { entry: family } = familyIdOf(chosen.key);
  if (candidates.length > 1) notes.push(`${candidates.length} v4 pools hold this token. The scan used the deepest HYPE-quoted one (${hintDepth.has(chosen.id) ? "depth from the Montra directory / DexScreener" : "on-chain in-range liquidity / sqrt price, a depth proxy"}); the others are listed in otherPools.`);
  if (candidates.length > 240) notes.push("Only the first 240 pools were read for state; pools beyond that were not ranked.");
  const others = ranked.slice(1, 1 + OTHER_POOLS_LISTED).map((c) => ({
    id: c.id, hooks: c.key.hooks, family: familyIdOf(c.key).family, quoteAsset: quoteAssetOf(c.key, token).symbol,
    ...(states.get(c.id) ? { virtualQuoteReserve: (states.get(c.id) as PoolState).virtualQuoteReserve.toString() } : {}),
  }));

  // 3. hook inspection, fees, token meta
  const hasHook = BigInt(chosen.key.hooks) !== 0n;
  const dynamic = (chosen.key.fee & 0x800000) !== 0;
  const meta = await readTokenMeta(deps.rpc, poolToken, pinned.blockTag);
  let inspected: InspectedHook | null = null;
  if (hasHook) inspected = await inspectHook({ rpc: deps.rpc, fetchJson: deps.fetchJson, blockTag: pinned.blockTag, hookAddress: chosen.key.hooks, feeIsDynamic: dynamic, poolId: chosen.id });
  const { hook, admin } = inspected ? { hook: inspected.hook, admin: inspected.admin } : noHook();
  if (inspected) { notes.push(...inspected.notes); sources.push(...inspected.sources); }

  const feeRead = await readFees({ rpc: deps.rpc, blockTag: pinned.blockTag, blockTimestamp: pinned.timestamp, pool: chosen, state, family, token: poolToken });
  let fees = feeRead.fees;
  notes.push(...feeRead.notes);
  if (hasHook && !fees.read && family?.id === "montra") {
    const api = await montraApiFees(deps.fetchJson, poolToken);
    if (api) { fees = { ...api, ...(fees.poolFeePips !== undefined ? { poolFeePips: fees.poolFeePips } : {}), raw: { ...fees.raw, ...api.raw } }; sources.push("Montra API (fee fallback: the hook read failed)"); }
  }
  if (hasHook && !family && inspected) {
    const extra = await readFeeLikeGetters(deps.rpc, chosen.key.hooks, admin.functions, pinned.blockTag);
    if (Object.keys(extra).length) { fees = { ...fees, source: fees.source === "unavailable" ? "hook-contract" : fees.source, raw: { ...fees.raw, ...extra } }; notes.push("Fee-like zero-argument getters of this unknown hook were read into fees.raw; their meaning is not decoded, so no buy/sell fee is shown."); }
  }
  if (fees.read) sources.push(fees.source === "hook-contract" ? `${family?.label ?? "hook"} fee getters (eth_call at block ${pinned.blockNumber})` : fees.source === "pool-slot0" ? "PoolManager slot0 (pool LP fee)" : "Montra API");

  // 4. quotes
  const route = quoteRouteFor(deps.rpc, chosen, quote, poolToken, family, pinned.blockTag);
  const quoted = await quoteRoundTrips({ sizes, route, quote, feeRoundTripPct: roundTripFeePct(fees) });
  const roundTrips = req.simulate === false ? quoted : await withSimulations(deps.rpc, quoted, chosen, family, poolToken, quote.native, pinned.blockTag, notes, sources);
  const firstOk = roundTrips.find((r) => r.ok && r.tokensOut !== undefined);
  const spot = state?.initialized && firstOk && firstOk.tokensOut ? spotComparison(state, quote, firstOk.sizeHype, BigInt(firstOk.tokensOut)) : undefined;
  if (roundTrips.some((r) => r.ok)) {
    sources.push(`${roundTrips.find((r) => r.ok)?.quotedBy ?? "quoter"} (eth_call at block ${pinned.blockNumber})`);
    notes.push("Quotes: each size is a buy quote of that many HYPE, then a sell quote of exactly the tokens the buy quote returned, both from the pool's own quoter at the same block. The sell leg is quoted from the same pre-trade state, so it does not see the price move the buy would cause: a real back-to-back round trip can cost less at large sizes, and in a pool nobody has bought from yet the sell quote can fail although a sell after your own buy would work.");
    notes.push("A token's own transfer tax is invisible to the quoter: fee-on-transfer tokens deliver less than the quote. Quotes are not guarantees; a hook can change a fee or an anti-snipe window between the quote and the swap.");
  }
  if (quote.native === false) notes.push(`The pool's quote asset is ${quote.symbol}; round trips are HYPE-denominated and were not run.`);

  const pool = toReportPool(chosen, state, token, keySource);
  const findings = buildFindings({
    hook, pool, fees, admin, roundTrips, familyKnown: family !== undefined, hookOnly: false, chainName: chain.name, feesReadableOnChain: true, otherPoolCount: candidates.length - 1,
  });
  notes.push(DISCLAIMER);
  return {
    schema: HOOK_SCAN_SCHEMA_ID, chain: "elysium", chainId: chain.chainId, scannedAt, blockNumber: pinned.blockNumber,
    token: { address: poolToken, ...(meta.symbol ? { symbol: meta.symbol } : {}), ...(meta.name ? { name: meta.name } : {}) },
    poolResolved: true, pool, otherPools: others, hook, fees, admin, roundTrips, ...(spot ? { spot } : {}), findings, notes, sources,
  };
}

// ── hook-only (any chain) ────────────────────────────────────────────────────

async function hookOnlyReport(deps: ScanDeps, chainKey: ChainKey, hook: string, pinned: Pinned, scannedAt: string, sources: string[], notes: string[]): Promise<HookScanReport> {
  const chain = CHAINS_TABLE[chainKey];
  const family: HookFamily | undefined = chainKey === "elysium" ? familyByHook(hook) : undefined;
  if (BigInt(hook) === 0n) {
    const nh = noHook();
    return {
      schema: HOOK_SCAN_SCHEMA_ID, chain: chainKey, chainId: chain.chainId, scannedAt, blockNumber: pinned.blockNumber, poolResolved: false,
      poolUnresolvedReason: "hook-only scan: the zero address means no hook.", pool: null, otherPools: [], hook: nh.hook, fees: { read: false, source: "unavailable", raw: {} },
      admin: nh.admin, roundTrips: [], findings: buildFindings({ hook: nh.hook, pool: null, fees: { read: false, source: "unavailable", raw: {} }, admin: nh.admin, roundTrips: [], familyKnown: false, hookOnly: true, chainName: chain.name, feesReadableOnChain: chainKey === "elysium", otherPoolCount: 0 }),
      notes: [DISCLAIMER], sources,
    };
  }
  const inspected = await inspectHook({ rpc: deps.rpc, fetchJson: deps.fetchJson, blockTag: pinned.blockTag, hookAddress: hook, feeIsDynamic: null });
  notes.push(...inspected.notes);
  sources.push(...inspected.sources);
  const raw = await readFeeLikeGetters(deps.rpc, hook, inspected.admin.functions, pinned.blockTag);
  const fees: HookScanFees = Object.keys(raw).length ? { read: false, source: "hook-contract", raw } : { read: false, source: "unavailable", raw: {} };
  if (Object.keys(raw).length) notes.push("Fee-like zero-argument getters were read into fees.raw (constants such as ceilings, shares and base fees); their meaning per pool is not decoded, so no buy/sell fee is shown.");
  if (family) notes.push(`${family.label}: fees are per pool; scan a token or pool id of this family to read its buy fee, sell fee and platform share.`);
  if (chainKey !== "elysium") notes.push(`Fee sizes are decoded on Elysium only (families Finch verified against pool quotes). On ${chain.name} a hook scan reports permissions decoded from the address bits, code size and hash, proxy slots, owner, and the function selectors found in the bytecode.`);
  const official = chain.officialPoolManager;
  if (official) {
    const pmCall = await multicall(deps.rpc, [{ target: hook, data: "0xdc4c90d3" }], pinned.blockTag).catch(() => null);
    const pm = pmCall?.[0]?.ok && pmCall[0].data.length === 66 ? normAddress(`0x${pmCall[0].data.slice(26)}`) : null;
    if (pm) notes.push(pm.toLowerCase() === official.toLowerCase() ? `The hook's poolManager() is the official Uniswap v4 PoolManager on ${chain.name}.` : `The hook's poolManager() is ${pm}, which is not the official Uniswap v4 PoolManager (${official}) on ${chain.name}.`);
  }
  const findings = buildFindings({
    hook: inspected.hook, pool: null, fees, admin: inspected.admin, roundTrips: [], familyKnown: family !== undefined, hookOnly: true, chainName: chain.name,
    feesReadableOnChain: chainKey === "elysium", otherPoolCount: 0,
  });
  notes.push(DISCLAIMER);
  return {
    schema: HOOK_SCAN_SCHEMA_ID, chain: chainKey, chainId: chain.chainId, scannedAt, blockNumber: pinned.blockNumber, poolResolved: false,
    poolUnresolvedReason: "hook-only scan: no pool was given, so no pool key, quote or per-pool fee applies.", pool: null, otherPools: [], hook: inspected.hook, fees, admin: inspected.admin,
    roundTrips: [], findings, notes, sources,
  };
}

export async function scanV4Hook(deps: ScanDeps, req: HookOnlyRequest): Promise<HookScanReport> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(req.hook)) throw new Error("hook must be a 0x address (40 hex chars).");
  const chain = CHAINS_TABLE[req.chain];
  const pinned = await pinBlock(deps.rpc, chain.chainId);
  const scannedAt = (deps.now?.() ?? new Date()).toISOString();
  return hookOnlyReport(deps, req.chain, normAddress(req.hook), pinned, scannedAt, [`${chain.name} RPC (all reads pinned to block ${pinned.blockNumber})`], []);
}
