// LIVE Elysium proof of the v4 hook scan (read-only: eth_call / eth_simulateV1 from a throwaway address with a state override; nothing is signed or sent).
//   LIVE_ELYSIUM=1 npx vitest run test/v4-hook-live.test.ts
// Optional: FINCH_ELYSIUM_RPC_URL to use another endpoint. The public RPC rate-limits above ~10 req/s, so everything goes through one throttled client.
import { describe, it, expect } from "vitest";
import { ethers } from "ethers";
import { createFetchJson, createRpc } from "../src/v4-hook-io.js";
import { findPoolsByToken, familyIdOf, quoteAssetOf, quoteRouteFor, type PoolCandidate } from "../src/v4-hook-pool.js";
import { execRouteFor, simulateRoundTrip } from "../src/v4-hook-exec.js";
import { scanElysiumHook } from "../src/v4-hook-scan.js";
import { keyMatchesPoolId } from "../src/v4-hook-core.js";
import type { HookScanReport } from "../src/v4-hook-schema.js";

const LIVE = process.env.LIVE_ELYSIUM === "1";
const rpc = createRpc({ url: process.env.FINCH_ELYSIUM_RPC_URL || "https://rpc.elysium.kinetiq.xyz" });
const fetchJson = createFetchJson();

const SIZES = [0.01, 0.1, 1];
/** One HYPE-quoted token per family, chosen 2026-12-03 because both legs quote. boxa-uni (v1) pools have no sell quote until somebody buys. */
const TOKENS: ReadonlyArray<{ family: string; token: string; sellQuoteExpected: boolean }> = [
  { family: "montra", token: "0x8aF841040E08c5614a8C042EF121498E0dd61181", sellQuoteExpected: true },
  { family: "boxa-uni", token: "0x0D0F37a1851d87400b185609bf2948a8028350A3", sellQuoteExpected: false },
  { family: "boxa-uni-v2", token: "0x875e0130b52404c75f594ea8451597dd16c6b6e4", sellQuoteExpected: true },
  { family: "boxa-v4", token: "0xa3C1d6a8648dF3978A38ce1478fbC284c75D95D7", sellQuoteExpected: true },
  { family: "boxa-pairs", token: "0x6bd503be90d07dd4d917F885c007AfEE6e53b403", sellQuoteExpected: true },
  { family: "elyspump", token: "0x949a66AC7d58eC0a64B1414A9471F1083143FdAB", sellQuoteExpected: true },
  { family: "kleos-v4", token: "0xdfa5397CB2D0c2d21Ed654D49E7a5f6E0C18e9ed", sellQuoteExpected: true },
  { family: "kleos-v4b", token: "0x392EA0144A622773eAeE0Fa59141F058ad39Eef3", sellQuoteExpected: true },
  { family: "plain", token: "0xe9c29585eae4b9a55b02a9605aea892b40d972e8", sellQuoteExpected: true },
];

interface Ctx { report: HookScanReport; pool: PoolCandidate }
const cache: Record<string, Promise<Ctx>> = {};

/** One scan per token (shared by all assertions), plus the candidate the scan chose so the same pool can be simulated. */
function contextFor(token: string): Promise<Ctx> {
  cache[token] ??= (async () => {
    const report = await scanElysiumHook({ rpc, fetchJson }, { token, sizes: SIZES });
    if (!report.pool) throw new Error(`pool not resolved for ${token}: ${report.poolUnresolvedReason ?? ""}`);
    const poolId = report.pool.id;
    const pool = (await findPoolsByToken(rpc, token, report.blockNumber)).find((c) => c.id === poolId);
    if (!pool) throw new Error(`candidate ${poolId} not found again`);
    return { report, pool };
  })();
  return cache[token];
}

describe.skipIf(!LIVE)("v4 hook scan, live Elysium", () => {
  describe.each(TOKENS)("$family $token", ({ family, token, sellQuoteExpected }) => {
    it("(a) resolves the pool with a proven key and the expected family", { timeout: 180_000 }, async () => {
      const { report, pool } = await contextFor(token);
      expect(report.pool?.family).toBe(family);
      expect(report.pool?.keyProof.matches).toBe(true);
      expect(keyMatchesPoolId(pool.key, pool.id)).toBe(true);
      expect(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "address", "uint24", "int24", "address"], [pool.key.currency0, pool.key.currency1, pool.key.fee, pool.key.tickSpacing, pool.key.hooks]))).toBe(pool.id);
      expect(report.pool?.quoteAsset.native).toBe(true);
    });

    it("(b) buy then sell quote never returns more HYPE than was put in", { timeout: 180_000 }, async () => {
      const { report } = await contextFor(token);
      expect(report.roundTrips.map((r) => r.sizeHype)).toEqual(SIZES);
      for (const r of report.roundTrips) {
        // every size must at least quote the buy leg; the sell leg may legitimately fail only where nobody has bought yet
        expect(r.tokensOut, `buy quote ${r.sizeHype}: ${r.error}`).toBeDefined();
        if (!sellQuoteExpected && !r.ok) { expect(r.error).toMatch(/sell quote/); continue; }
        expect(r.ok, `size ${r.sizeHype}: ${r.error}`).toBe(true);
        expect(BigInt(r.hypeBack ?? "0")).toBeLessThanOrEqual(BigInt(r.hypeIn));
      }
      if (sellQuoteExpected) expect(report.roundTrips.every((r) => r.ok)).toBe(true);
    });

    it("(c) roundTripCostPct = hookFeePct + priceImpactPct (impact clamped at 0)", { timeout: 180_000 }, async () => {
      const { report } = await contextFor(token);
      for (const r of report.roundTrips.filter((x) => x.ok)) {
        expect(r.roundTripCostPct).toBeDefined();
        expect(r.priceImpactPct === null || r.priceImpactPct === undefined || r.priceImpactPct >= 0).toBe(true);
        if (r.hookFeePct === null || r.hookFeePct === undefined || r.priceImpactPct === null || r.priceImpactPct === undefined) continue;
        if (r.impactNote) {
          expect(r.priceImpactPct).toBe(0);
          expect(r.roundTripCostPct as number).toBeLessThanOrEqual(r.hookFeePct + 1e-9);
        } else {
          expect(r.hookFeePct + r.priceImpactPct).toBeCloseTo(r.roundTripCostPct as number, 4);
        }
      }
    });

    it("(d) simulated router buy equals the quoter to the wei; the sequential round trip lands in [quoted back, hypeIn]", { timeout: 300_000 }, async () => {
      const { report, pool } = await contextFor(token);
      const tag = `0x${report.blockNumber.toString(16)}`;
      const quote = quoteAssetOf(pool.key, token);
      const fam = familyIdOf(pool.key).entry;
      const route = execRouteFor(pool, fam);
      expect(route, "an execution route exists for this pool").not.toBeNull();
      const quoter = quoteRouteFor(rpc, pool, quote, token, fam, tag);
      if ("unavailable" in quoter || route === null) throw new Error("no quoter or route");
      for (const size of SIZES) {
        const hypeIn = ethers.parseEther(String(size));
        const buyQuote = await quoter.buy(hypeIn);
        expect(buyQuote.ok, `buy quote at ${size}`).toBe(true);
        if (!buyQuote.ok) continue;
        const sim = await simulateRoundTrip(rpc, { route, pool, token, hypeIn, blockTag: tag });
        expect(sim.ok, `simulation at ${size}: ${sim.error}`).toBe(true);
        expect(sim.tokensOut).toBe(buyQuote.out);
        expect(sim.hypeBack as bigint).toBeLessThanOrEqual(hypeIn);
        expect(sim.hypeBack as bigint).toBeGreaterThan(0n);
        const sellQuote = await quoter.sell(buyQuote.out);
        if (sellQuote.ok) expect(sim.hypeBack as bigint).toBeGreaterThanOrEqual(sellQuote.out);
        else expect(sellQuoteExpected, `sell quote at ${size}: ${sellQuote.error}`).toBe(false);
        // selling less than was bought through the same state also works and returns no more than the full sell
        if (size === 0.1) {
          const half = await simulateRoundTrip(rpc, { route, pool, token, hypeIn, blockTag: tag, soldTokens: (sim.tokensOut as bigint) / 2n });
          expect(half.ok, `half sell: ${half.error}`).toBe(true);
          expect(half.hypeBack as bigint).toBeLessThan(sim.hypeBack as bigint);
        }
      }
    });
  });
});
