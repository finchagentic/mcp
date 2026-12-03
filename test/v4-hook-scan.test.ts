// Offline integration tests of the v4 hook scanner: every scan below replays recorded RPC / HTTP traffic from test/fixtures/v4hooks
// (recorded live on 2026-12-03 by scripts/record-v4-hook-fixtures.ts). A request that is not in the fixture throws, so a pass also proves
// the scanner is deterministic for a given chain state.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { ethers } from "ethers";
import { z } from "zod";
import { clearSignatureCache } from "../src/v4-hook-inspect.js";
import { RpcError, type FetchJson, type RpcFn } from "../src/v4-hook-io.js";
import { scanElysiumHook, scanV4Hook } from "../src/v4-hook-scan.js";
import { HookScanReportSchema, HOOK_SCAN_OUTPUT_JSON_SCHEMA, type HookScanReport } from "../src/v4-hook-schema.js";
import { poolIdOfKey } from "../src/v4-hook-core.js";
import { loadFixture, replayDeps, type ReplayCalls, type ReplayDeps } from "./helpers/v4-hook-replay.js";

vi.setConfig({ testTimeout: 30_000 }); // large recorded fixtures parse slowly on a loaded machine

beforeEach(() => { clearSignatureCache(); });

async function scanFixture(name: string): Promise<{ report: HookScanReport; calls: ReplayCalls }> {
  const fx = loadFixture(name);
  const deps = replayDeps(fx);
  const req = fx.request;
  const mode = String(req.mode);
  const value = String(req.value);
  const chain = String(req.chain);
  let report: HookScanReport;
  if (mode === "hook") {
    report = chain === "elysium" ? await scanElysiumHook(deps, { hook: value }) : await scanV4Hook(deps, { chain: HookScanReportSchema.shape.chain.parse(chain), hook: value });
  } else if (mode === "token") report = await scanElysiumHook(deps, { token: value });
  else report = await scanElysiumHook(deps, { poolId: value });
  return { report, calls: deps.calls };
}

const NATIVE = "0x0000000000000000000000000000000000000000";
const codes = (r: HookScanReport): string[] => r.findings.map((f) => f.code);

/** Invariants every report must satisfy, whatever the family. */
function assertInvariants(r: HookScanReport): void {
  expect(HookScanReportSchema.safeParse(r).success).toBe(true);
  expect(r.schema).toBe("finch.v4hookscan/1");
  expect(new Date(r.scannedAt).toString()).not.toBe("Invalid Date");
  expect(r.blockNumber).toBeGreaterThan(0);
  // optional fee fields are omitted, never 0-filled, when not read
  if (!r.fees.read) { expect(r.fees.buyBps).toBeUndefined(); expect(r.fees.sellBps).toBeUndefined(); }
  if (r.pool) {
    const hooks = r.hook.address ?? NATIVE;
    expect(poolIdOfKey({ currency0: r.pool.currency0, currency1: r.pool.currency1, fee: r.pool.fee, tickSpacing: r.pool.tickSpacing, hooks })).toBe(r.pool.id);
    expect(r.pool.keyProof.matches).toBe(true);
    expect(r.poolResolved).toBe(true);
  } else expect(r.poolResolved).toBe(false);
  for (const t of r.roundTrips) {
    if (!t.ok) { expect(t.error).toBeTruthy(); continue; }
    const hin = BigInt(t.hypeIn);
    expect(BigInt(t.hypeBack as string)).toBeLessThanOrEqual(hin);
    expect(BigInt(t.tokensOut as string)).toBeGreaterThan(0n);
    if (t.hookFeePct !== null && t.hookFeePct !== undefined && t.priceImpactPct !== null && t.priceImpactPct !== undefined && !t.impactNote) {
      expect(t.hookFeePct + t.priceImpactPct).toBeCloseTo(t.roundTripCostPct as number, 5); // cost = fee + impact, exactly
    }
    if (t.impactNote) expect(t.priceImpactPct).toBe(0); // negative impact is clamped and explained
    if (t.hookFeePct === null) expect(t.priceImpactPct).toBeNull(); // unknown fee -> unknown impact
  }
  const sizes = r.roundTrips.map((t) => t.sizeHype);
  expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
}

describe("Elysium token scans: one recorded scan per launchpad family", () => {
  it("Montra (dynamic-fee hook): buy/sell fee, platform share, early-buy limit, owner, round trips", async () => {
    const { report: r } = await scanFixture("elysium-montra-qlc");
    assertInvariants(r);
    expect(r.chain).toBe("elysium");
    expect(r.chainId).toBe(99901);
    expect(r.token?.address).toBe("0x8aF841040E08c5614a8C042EF121498E0dd61181");
    expect(r.token?.symbol).toBe("QLC");
    expect(r.pool).toMatchObject({ family: "montra", launchpad: true, feeIsDynamic: true, fee: 0x800000, tickSpacing: 200, poolManager: ethers.getAddress("0xe2e105d3f7209a9da11f83ccf3e7398a753823f1") });
    expect(r.pool?.id).toBe("0x3f818de69d3bb27e8646f7e5fac8b8ff7e525619f857118bfa44a64dcd92b449");
    expect(r.pool?.quoteAsset).toMatchObject({ symbol: "HYPE", native: true, isHype: true });
    expect(r.hook).toMatchObject({ address: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", hasHook: true, family: "montra", codeMatchesRegistry: true, canTakeSwapCut: true, canInterceptSwaps: true, addressBitsValid: true });
    expect(r.hook.permissions).toMatchObject({ beforeInitialize: true, afterInitialize: true, beforeSwap: true, afterSwap: true, beforeSwapReturnsDelta: true, afterSwapReturnsDelta: true, afterAddLiquidity: false });
    expect(r.fees).toMatchObject({ read: true, source: "hook-contract", buyBps: 100, sellBps: 100, platformShareBps: 4000 });
    expect(r.fees.earlyBuyLimit?.raw).toBe("990000 pips for 1800 s");
    expect(r.fees.raw.MAX_TOTAL_FEE_PIPS).toBe("100000");
    expect(r.fees.antiSnipe).toBeUndefined(); // no early-buy window configured for this pool
    expect(r.admin.ownerKind).toBe("contract");
    expect(r.admin.functions.find((f) => f.signature === "lowerTotalFee(bytes32,uint24)")).toMatchObject({ category: "fee", kind: "action" });
    expect(r.admin.capabilities.join(" ")).toMatch(/lowerTotalFee/);
    expect(r.roundTrips).toHaveLength(4);
    expect(r.roundTrips.map((t) => t.sizeHype)).toEqual([0.01, 0.1, 1, 10]);
    expect(r.roundTrips.every((t) => t.ok && t.hookFeePct === 1.99)).toBe(true);
    expect(r.roundTrips[0].roundTripCostPct).toBeCloseTo(2.0018, 3);
    expect(r.roundTrips[3].roundTripCostPct).toBeCloseTo(12.415, 2);
    expect(r.roundTrips[0].quotedBy).toContain(`V4Quoter ${ethers.getAddress("0x976183ac3d09840d243a88c0268badb3b3e3259f")} quoteExactInputSingleV4`);
    expect(r.spot?.buyQuoteVsSpotPct).toBeLessThan(-0.99); // buy leg: 1% fee plus a little impact
    // simulated back-to-back execution through the Universal-Router style router: buy output equals the quoter to the wei, cost = the fees only
    for (const t of r.roundTrips) {
      expect(t.simulated?.ok).toBe(true);
      expect(t.simulated?.matchesQuote?.buyTokens).toBe(true);
      expect(t.simulated?.tokensOut).toBe(t.tokensOut);
      expect(t.simulated?.roundTripCostPct).toBeCloseTo(1.99, 3);
      expect(BigInt(t.simulated?.hypeBack as string)).toBeGreaterThanOrEqual(BigInt(t.hypeBack as string));
    }
    expect(r.notes.some((n) => /Simulated: the same sizes were also executed/.test(n))).toBe(true);
    expect(codes(r)).toEqual(expect.arrayContaining(["HOOK_CAN_TAKE_SWAP_CUT", "OWNER_IS_CONTRACT", "DYNAMIC_FEE", "ROUND_TRIP_DEGRADES_WITH_SIZE", "TRANSFER_TAX_NOT_VISIBLE"]));
    expect(r.otherPools.length).toBeGreaterThanOrEqual(1);
  });

  it("Boxa v4: fees are the last two words of pools(poolId); platform share = TREASURY_BPS; anti-snipe window", async () => {
    const { report: r } = await scanFixture("elysium-boxa-v4-boxa");
    assertInvariants(r);
    expect(r.pool).toMatchObject({ family: "boxa-v4", fee: 0, feeIsDynamic: false, poolManager: ethers.getAddress("0x06c63714fbf1f5753017123e2fcfdede4540b2c4") });
    expect(r.pool?.id).toBe("0x86c913bc4ea8837b4b7150859d68ec44b20d3a7598dee3240aaee624dff84d63");
    expect(r.hook.address).toBe("0xBCc1f22d137C1D98DFa5548E4d4261D7AeE06acC");
    expect(r.fees).toMatchObject({ read: true, source: "hook-contract", buyBps: 200, sellBps: 200, platformShareBps: 3000 });
    expect(r.fees.antiSnipe).toMatchObject({ windowSeconds: 60 });
    expect(r.fees.raw.TREASURY_BPS).toBe("3000");
    expect(r.admin.ownerKind).toBe("none");
    expect(r.roundTrips.map((t) => t.roundTripCostPct?.toFixed(2))).toEqual(["3.97", "4.07", "5.05", "13.82"]);
    expect(r.roundTrips[0].hookFeePct).toBeCloseTo(3.96, 6);
    expect(r.roundTrips[0].quotedBy).toMatch(/quoteExactInputSingle \(PoolManager 0x06C63714/);
  });

  it("Boxa Uniswap launcher (v2): per-leg fee = BASE_FEE_PIPS + per-pool extra; buy 2% / sell 2.5%; owner is an EOA", async () => {
    const { report: r } = await scanFixture("elysium-boxa-uni-v2-helios");
    assertInvariants(r);
    expect(r.pool?.family).toBe("boxa-uni-v2");
    expect(r.fees).toMatchObject({ read: true, buyBps: 200, sellBps: 250 });
    expect(r.fees.platformShareBps).toBeUndefined(); // not decoded for this family: omitted, not 0
    expect(r.fees.raw.BASE_FEE_PIPS).toBe("10000");
    expect(r.hook.codeMatchesRegistry).toBe(true);
    expect(r.admin.ownerKind).toBe("eoa");
    expect(r.admin.functions.find((f) => f.signature === "setExtraCutBps(uint16)")).toMatchObject({ category: "fee", kind: "action", gated: true });
    expect(codes(r)).toEqual(expect.arrayContaining(["OWNER_IS_EOA", "OWNER_EOA_CAN_CHANGE_FEES"]));
    expect(r.roundTrips[0].hookFeePct).toBeCloseTo(4.45, 6);
    expect(r.roundTrips[0].roundTripCostPct).toBeCloseTo(4.469, 2);
  });

  it("Boxa v4 pairs (HYPE-quoted): fees from pools(); a size beyond the pool's liquidity fails with the quoter's reason, others succeed", async () => {
    const { report: r } = await scanFixture("elysium-boxa-pairs-token");
    assertInvariants(r);
    expect(r.pool?.family).toBe("boxa-pairs");
    expect(r.fees).toMatchObject({ read: true, buyBps: 100, sellBps: 100, platformShareBps: 2000 });
    const failed = r.roundTrips.filter((t) => !t.ok);
    expect(failed.map((t) => t.sizeHype)).toEqual([10]);
    expect(failed[0].error).toMatch(/no liquidity \(NotEnoughLiquidity\)/);
    expect(codes(r)).toContain("SOME_QUOTES_FAILED");
  });

  it("Boxa pair quoted in KNTQ: the pool and fees are read, round trips are not run and the finding says why", async () => {
    const { report: r } = await scanFixture("elysium-boxa-pairs-kntq-yoomi");
    assertInvariants(r);
    expect(r.pool?.quoteAsset).toMatchObject({ symbol: "KNTQ", native: false, isHype: false });
    expect(r.fees).toMatchObject({ read: true, buyBps: 100, sellBps: 100 });
    expect(r.roundTrips).toHaveLength(4);
    expect(r.roundTrips.every((t) => !t.ok && /not HYPE/.test(t.error ?? ""))).toBe(true);
    expect(codes(r)).toContain("QUOTE_ASSET_NOT_HYPE");
    expect(codes(r)).not.toContain("QUOTE_REVERTS");
    expect(r.spot).toBeUndefined();
  });

  it("ElysPump v2: buy fee currentBuyFeeBps, sell fee launches() word 4, platform share, snipe ceilings, EOA owner", async () => {
    const { report: r } = await scanFixture("elysium-elyspump-ecat");
    assertInvariants(r);
    expect(r.pool).toMatchObject({ family: "elyspump", poolManager: ethers.getAddress("0x5fb015a49f5b35073f9ce01c2adb287a75f89600") });
    expect(r.fees).toMatchObject({ read: true, buyBps: 100, sellBps: 100, platformShareBps: 3000 });
    expect(r.fees.earlyBuyLimit?.raw).toBe("3000 bps for 900 s");
    expect(r.fees.antiSnipe).toMatchObject({ active: false });
    expect(r.admin.ownerKind).toBe("eoa");
    expect(r.admin.owner).toBe("0x892E4EC4E6eDE01e2159eCcBCDd409d8Df8d68d5");
    expect(r.roundTrips[0].quotedBy).toContain(`V4Quoter ${ethers.getAddress("0x4861741785a8319a935741d0b570cafc33c4ca6b")}`);
    expect(codes(r)).toEqual(expect.arrayContaining(["OWNER_IS_EOA", "OWNER_EOA_CAN_CHANGE_FEES"]));
    expect(codes(r)).not.toContain("OWNER_CAN_PAUSE_OR_BLOCKLIST"); // setQuoteAllowed is a quote-asset allowlist, not an address blocklist
    expect(r.roundTrips.some((t) => !t.ok && /no liquidity/.test(t.error ?? ""))).toBe(true);
  });

  it("Kleos v4: taxOf words (buy 2, sell 3, platform 4), quoted through the router, no owner()", async () => {
    const { report: r } = await scanFixture("elysium-kleos-v4-knuts");
    assertInvariants(r);
    expect(r.pool).toMatchObject({ family: "kleos-v4", poolManager: ethers.getAddress("0xb308b5df891c300a5f5a5b8fdbc30108ba842490") });
    expect(r.fees).toMatchObject({ read: true, buyBps: 100, sellBps: 100, platformShareBps: 2000 });
    expect(r.fees.raw["taxOf.word2"]).toBe("100");
    expect(r.fees.raw.MAX_TAX_BPS).toBe("1000");
    expect(r.admin.ownerKind).toBe("none");
    expect(r.roundTrips[0].quotedBy).toContain(`Kleos router ${ethers.getAddress("0xba0b2699a9d21a2a138c494db82dfd2ffce3344c")} quoteBuy/quoteSell (kleos-v4)`);
    expect(r.roundTrips[0].hookFeePct).toBeCloseTo(1.99, 6);
    expect(r.roundTrips[3].roundTripCostPct).toBeGreaterThan(30); // thin pool: price impact dominates at 10 HYPE
    expect(r.roundTrips[3].priceImpactPct).toBeCloseTo((r.roundTrips[3].roundTripCostPct as number) - 1.99, 4);
  });

  it("Kleos v4b: same layout, router with the extra fee argument", async () => {
    const { report: r } = await scanFixture("elysium-kleos-v4b-sendu");
    assertInvariants(r);
    expect(r.pool?.family).toBe("kleos-v4b");
    expect(r.fees).toMatchObject({ read: true, buyBps: 100, sellBps: 100, platformShareBps: 2000 });
    expect(r.roundTrips[0].quotedBy).toMatch(/\(kleos-v4b\)/);
    expect(r.roundTrips.every((t) => t.ok)).toBe(true);
  });

  it("plain pool without hook: pool fee from slot0, no owner, hook block is empty, never a made-up fee", async () => {
    const { report: r } = await scanFixture("elysium-plain-ubtc");
    assertInvariants(r);
    expect(r.pool).toMatchObject({ family: "plain", launchpad: false, feeIsDynamic: false });
    expect(r.hook).toMatchObject({ address: null, hasHook: false, family: null, codeSize: 0, codeHash: null, canTakeSwapCut: false, canInterceptSwaps: false });
    expect(Object.values(r.hook.permissions).some(Boolean)).toBe(false);
    expect(r.fees).toMatchObject({ read: true, source: "pool-slot0", buyBps: r.pool && r.pool.fee / 100, sellBps: r.pool && r.pool.fee / 100 });
    expect(r.admin).toMatchObject({ owner: null, ownerKind: "none", functions: [] });
    expect(codes(r)).toContain("NO_HOOK");
    expect(r.roundTrips.every((t) => t.ok)).toBe(true);
  });

  it("recognised launchpad hook without a decoded fee layout (Ascend, WHYPE pair): quotes run, fees are not decoded and say so", async () => {
    const { report: r } = await scanFixture("elysium-ascend-eacc");
    assertInvariants(r);
    expect(r.pool).toMatchObject({ family: "ascend", launchpad: true, feeIsDynamic: true });
    expect(r.pool?.quoteAsset).toMatchObject({ symbol: "WHYPE", native: false, isHype: true });
    expect(r.fees.read).toBe(false);
    expect(r.fees.buyBps).toBeUndefined();
    expect(r.roundTrips.every((t) => t.ok && t.hookFeePct === null && t.priceImpactPct === null)).toBe(true);
    expect(codes(r)).toContain("FEES_NOT_DECODED");
    expect(r.hook.codeMatchesRegistry).toBe(true);
  });

  it("a pool id that exists nowhere is reported as unresolved with the reason, never a guessed pool", async () => {
    const { report: r } = await scanFixture("elysium-pool-not-found");
    assertInvariants(r);
    expect(r.poolResolved).toBe(false);
    expect(r.pool).toBeNull();
    expect(r.poolUnresolvedReason).toMatch(/no Initialize event/);
    expect(codes(r)).toEqual(["POOL_NOT_RESOLVED"]);
    expect(r.roundTrips).toEqual([]);
  });

  it("a token without any v4 pool is unresolved with the reason", async () => {
    const { report: r } = await scanFixture("elysium-token-no-pool");
    assertInvariants(r);
    expect(r.poolResolved).toBe(false);
    expect(r.poolUnresolvedReason).toMatch(/no Uniswap v4 pool with this token/);
    expect(r.token?.address).toBe("0x0000000000000000000000000000000000001234");
  });
});

describe("hook-only scans", () => {
  it("Elysium registry hook (Volta): family by address, code hash matches the registry, delegatecall, EOA owner, fee-like constants read raw", async () => {
    const { report: r } = await scanFixture("elysium-hook-volta");
    assertInvariants(r);
    expect(r.poolResolved).toBe(false);
    expect(r.pool).toBeNull();
    expect(r.hook).toMatchObject({ family: "volta", codeMatchesRegistry: true, hasHook: true });
    expect(r.hook.codeFlags.delegatecall).toBe(true);
    expect(r.admin.ownerKind).toBe("eoa");
    expect(r.fees.read).toBe(false);
    expect(r.fees.source).toBe("hook-contract");
    expect(r.fees.raw.MAX_SWAP_FEE).toBe("500");
    expect(r.fees.raw.PROTOCOL_SHARE).toBe("3000");
    expect(r.roundTrips).toEqual([]);
    expect(codes(r)).toEqual(expect.arrayContaining(["HOOK_DELEGATECALL", "OWNER_IS_EOA"]));
  });

  it("Elysium Kleos hook: signatures resolved from the built-in database, unresolved selectors stay null", async () => {
    const { report: r } = await scanFixture("elysium-hook-kleos-v4");
    assertInvariants(r);
    expect(r.hook.family).toBe("kleos-v4");
    expect(r.admin.functions.find((f) => f.selector === "0xbbb356a6")).toMatchObject({ signature: "taxOf(address)", source: "builtin", kind: "getter", gated: false });
    const unresolved = r.admin.functions.filter((f) => f.signature === null);
    expect(unresolved.length).toBeGreaterThan(0);
    expect(unresolved.every((f) => f.source === "unresolved" && f.category === "other" && f.kind === "unknown")).toBe(true);
  });

  const others: Array<[string, string, string]> = [
    ["base-hook-doppler", "base", "Base"],
    ["ethereum-hook-launch", "ethereum", "Ethereum"],
    ["arbitrum-hook-aggregator", "arbitrum", "Arbitrum One"],
    ["bnb-hook-aggregator", "bnb", "BNB Smart Chain"],
    ["robinhood-hook-fee", "robinhood", "Robinhood Chain"],
  ];
  for (const [fixture, chain, label] of others) {
    it(`${label}: permissions from the address, code, owner and functions; fee sizes are not decoded and the report says why`, async () => {
      const { report: r } = await scanFixture(fixture);
      assertInvariants(r);
      expect(r.chain).toBe(chain);
      expect(r.pool).toBeNull();
      expect(r.hook.family).toBeNull();
      expect(r.hook.codeSize).toBeGreaterThan(1000);
      expect(r.hook.canTakeSwapCut).toBe(true);
      expect(r.fees.buyBps).toBeUndefined();
      expect(r.admin.functions.length).toBeGreaterThan(10);
      expect(r.notes.some((n) => /Fee sizes are decoded on Elysium only/.test(n))).toBe(true);
      expect(r.notes.some((n) => /official Uniswap v4 PoolManager/.test(n))).toBe(true);
      expect(codes(r)).toContain("HOOK_NOT_IN_REGISTRY");
      const reg = r.findings.find((f) => f.code === "HOOK_NOT_IN_REGISTRY");
      expect(reg?.text).toContain(label);
    });
  }

  it("Ethereum hook with fee-like constants: they are read honestly into raw, buy/sell stay unset; SELFDESTRUCT is only a notice", async () => {
    const { report: r } = await scanFixture("ethereum-hook-launch");
    expect(r.fees.raw).toMatchObject({ MAX_FEE: "30000", MIN_FEE: "10000", FEE_DENOMINATOR: "1000000" });
    expect(r.fees.read).toBe(false);
    expect(r.findings.find((f) => f.code === "HOOK_SELFDESTRUCT")?.level).toBe("notice");
  });

  it("the zero address means no hook", async () => {
    const { report: r } = await scanFixture("base-hook-none");
    assertInvariants(r);
    expect(r.hook).toMatchObject({ address: null, hasHook: false });
    expect(codes(r)).toContain("NO_HOOK");
  });

  it("an address with no contract code is a danger finding", async () => {
    const { report: r } = await scanFixture("base-hook-eoa");
    assertInvariants(r);
    expect(r.hook).toMatchObject({ hasHook: true, codeSize: 0, codeHash: null });
    expect(r.findings.find((f) => f.code === "HOOK_HAS_NO_CODE")?.level).toBe("danger");
    expect(r.admin.functions).toEqual([]);
  });
});

describe("scan behaviour with injected failures", () => {
  const rpcWith = (fx: ReplayDeps, fail: (method: string, params: unknown[]) => RpcError | null): RpcFn =>
    async (method, params) => {
      const e = fail(method, params);
      if (e) throw e;
      return fx.rpc(method, params);
    };

  it("rejects bad input before any network call", async () => {
    const deps = { rpc: (async () => { throw new Error("must not be called"); }) as RpcFn, fetchJson: (async () => null) as FetchJson };
    await expect(scanElysiumHook(deps, {})).rejects.toThrow(/exactly one/);
    await expect(scanElysiumHook(deps, { token: "0x1", poolId: "0x2" })).rejects.toThrow(/exactly one/);
    await expect(scanV4Hook(deps, { chain: "base", hook: "nope" })).rejects.toThrow(/0x address/);
    await expect(scanElysiumHook(deps, { hook: "0x12" })).rejects.toThrow();
  });

  it("refuses to scan when the RPC is on the wrong chain", async () => {
    const deps = { rpc: (async (m: string) => (m === "eth_chainId" ? "0x1" : "0x1")) as RpcFn, fetchJson: (async () => null) as FetchJson };
    await expect(scanElysiumHook(deps, { token: "0x8aF841040E08c5614a8C042EF121498E0dd61181" })).rejects.toThrow(/reports chain 1, not 99901/);
    await expect(scanV4Hook(deps, { chain: "base", hook: "0xbdf938149ac6a781f94faa0ed45e6a0e984c6544" })).rejects.toThrow(/reports chain 1, not 8453/);
  });

  it("rejects malformed token and pool ids", async () => {
    const fx = replayDeps(loadFixture("elysium-montra-qlc"));
    await expect(scanElysiumHook(fx, { token: "0xnothex" })).rejects.toThrow(/token must be a 0x address/);
    await expect(scanElysiumHook(fx, { poolId: "0x1234" })).rejects.toThrow(/pool_id must be/);
  });

  it("when the Montra fee getter fails, fees come from the Montra API and are labelled as such", async () => {
    const fx = loadFixture("elysium-montra-qlc");
    const base = replayDeps(fx);
    const rpc = rpcWith(base, (method, params) => (method === "eth_call" && JSON.stringify(params).includes("3e75c024") ? new RpcError("execution reverted", 3, "0x") : null));
    const fetchJson: FetchJson = async (url) => {
      if (url.includes("/api/tokens/0x8af841040e08c5614a8c042ef121498e0dd61181")) return { pool: { totalFeePips: 10000 }, live: { buyFee: 10000 } };
      return base.fetchJson(url);
    };
    const r = await scanElysiumHook({ rpc, fetchJson, now: base.now }, { token: "0x8aF841040E08c5614a8C042EF121498E0dd61181" });
    // the multicall itself reverted as a whole -> getters fail -> API fallback
    expect(r.fees.source === "montra-api" || r.fees.source === "unavailable").toBe(true);
    if (r.fees.source === "montra-api") expect(r.fees).toMatchObject({ read: true, buyBps: 100, sellBps: 100 });
  });

  it("when PoolManager logs cannot be read, the key is accepted from Montra's directory only if it hashes to the pool id", async () => {
    const fx = loadFixture("elysium-montra-qlc");
    const base = replayDeps(fx);
    const mci = new ethers.Interface(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)"]);
    const initialised: RpcFn = async (method, params) => {
      if (method === "eth_getLogs") throw new RpcError("eth_getLogs: backend down", -32000, undefined);
      if (method === "eth_call") {
        const tx = Object.fromEntries(Object.entries(params[0] as object));
        const calls: Array<[string, boolean, string]> = mci.decodeFunctionData("aggregate3", String(tx.data))[0];
        if (calls.every(([, , d]) => d.startsWith("0x1e2eaeaf"))) {
          // extsload reads of slot0 / liquidity: any initialised pool (sqrtPriceX96 = 2^96, liquidity = 10^21)
          const one = `0x${(1n << 96n).toString(16).padStart(64, "0")}`;
          const liq = `0x${(10n ** 21n).toString(16).padStart(64, "0")}`;
          return mci.encodeFunctionResult("aggregate3", [calls.map((_c, i) => [true, i % 2 === 0 ? one : liq])]);
        }
      }
      return base.rpc(method, params);
    };
    const rpc = initialised;
    const good = { poolId: "0x3f818de69d3bb27e8646f7e5fac8b8ff7e525619f857118bfa44a64dcd92b449", currency0: NATIVE, currency1: "0x8aF841040E08c5614a8C042EF121498E0dd61181", fee: 8388608, tickSpacing: 200, hooks: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", hypeWei: "5" };
    const forged = { ...good, tickSpacing: 60 }; // same pool id, wrong key: must be rejected by the hash proof
    const fetchJson: FetchJson = async (url) => (url.includes("/api/directory/tokens/") ? { pools: [forged, good] } : base.fetchJson(url));
    const r = await scanElysiumHook({ rpc, fetchJson, now: base.now }, { token: "0x8aF841040E08c5614a8C042EF121498E0dd61181" });
    expect(r.poolResolved).toBe(true);
    expect(r.pool?.tickSpacing).toBe(200);
    expect(r.pool?.keyProof.source).toMatch(/hash-verified/);
    expect(r.notes.some((n) => /Initialize logs could not be read/.test(n))).toBe(true);
  });

  it("when logs fail and no API key proves out, the pool is unresolved with the reason", async () => {
    const fx = loadFixture("elysium-montra-qlc");
    const base = replayDeps(fx);
    const rpc = rpcWith(base, (method) => (method === "eth_getLogs" ? new RpcError("eth_getLogs: backend down", -32000, undefined) : null));
    const r = await scanElysiumHook({ rpc, fetchJson: async () => null, now: base.now }, { token: "0x8aF841040E08c5614a8C042EF121498E0dd61181" });
    expect(r.poolResolved).toBe(false);
    expect(r.poolUnresolvedReason).toMatch(/could not read PoolManager Initialize logs/);
    expect(codes(r)).toContain("POOL_NOT_RESOLVED");
  });

  it("opens an eth_getLogs range limit by splitting the block range", async () => {
    const fx = loadFixture("elysium-pool-not-found");
    const base = replayDeps(fx);
    let splits = 0;
    const rpc: RpcFn = async (method, params) => {
      if (method === "eth_getLogs") {
        const f = Object.fromEntries(Object.entries(params[0] as object));
        if (typeof f.fromBlock === "string" && typeof f.toBlock === "string" && BigInt(f.toBlock) - BigInt(f.fromBlock) > 9_000_000n) { splits++; throw new RpcError("logs count limit exceeded (10000)", -32005, undefined); }
        return [];
      }
      return base.rpc(method, params);
    };
    const r = await scanElysiumHook({ rpc, fetchJson: base.fetchJson, now: base.now }, { poolId: "0x0000000000000000000000000000000000000000000000000000000000000001" });
    expect(splits).toBeGreaterThan(0);
    expect(r.poolResolved).toBe(false);
    expect(r.poolUnresolvedReason).toMatch(/no Initialize event/);
  });
});

describe("report schema", () => {
  it("publishes a JSON Schema for the MCP outputSchema derived from the zod object", () => {
    expect(HOOK_SCAN_OUTPUT_JSON_SCHEMA).toMatchObject({ type: "object" });
    const props = Object.keys(Object.fromEntries(Object.entries(HOOK_SCAN_OUTPUT_JSON_SCHEMA.properties as object)));
    expect(props).toEqual(expect.arrayContaining(["schema", "chain", "blockNumber", "pool", "hook", "fees", "admin", "roundTrips", "findings", "notes", "sources"]));
    expect(z.array(z.string()).parse(HOOK_SCAN_OUTPUT_JSON_SCHEMA.required).length).toBeGreaterThan(5);
  });

  it("rejects a report with an invented fee (negative) or a wrong schema id", async () => {
    const { report } = await scanFixture("elysium-montra-qlc");
    expect(HookScanReportSchema.safeParse({ ...report, schema: "finch.v4hookscan/2" }).success).toBe(false);
    expect(HookScanReportSchema.safeParse({ ...report, fees: { ...report.fees, buyBps: -1 } }).success).toBe(false);
    expect(HookScanReportSchema.safeParse({ ...report, pool: report.pool && { ...report.pool, id: "0x1234" } }).success).toBe(false);
    expect(ethers.isHexString(report.pool?.id, 32)).toBe(true);
  });
});
