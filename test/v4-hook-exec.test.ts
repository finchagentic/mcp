import { describe, expect, it } from "vitest";
import { ethers } from "ethers";
import { z } from "zod";
import { HOOK_FAMILIES, POOL_MANAGERS, familyByHook, type HookFamily, type PoolManagerId } from "../src/data/v4-hook-families.js";
import { SIM_WALLET, execRouteFor, simulateRoundTrip, type ExecRoute } from "../src/v4-hook-exec.js";
import type { PoolCandidate } from "../src/v4-hook-pool.js";
import type { RpcFn } from "../src/v4-hook-io.js";

const NATIVE = "0x0000000000000000000000000000000000000000";
const TOKEN = "0x8aF841040E08c5614a8C042EF121498E0dd61181";
const pm = (id: PoolManagerId) => {
  const e = POOL_MANAGERS.find((p) => p.id === id);
  if (!e) throw new Error(`no pool manager ${id}`);
  return e;
};
const poolOf = (id: PoolManagerId, hooks: string, currency0 = NATIVE): PoolCandidate => ({
  pm: pm(id), key: { currency0, currency1: TOKEN, fee: 0, tickSpacing: 200, hooks }, id: `0x${"11".repeat(32)}`, block: 1,
});
const family = (id: string): HookFamily => {
  const f = HOOK_FAMILIES.find((x) => x.id === id);
  if (!f) throw new Error(`no family ${id}`);
  return f;
};
const w = (v: bigint): string => `0x${v.toString(16).padStart(64, "0")}`;

describe("execRouteFor", () => {
  it("picks the router by PoolManager and family", () => {
    expect(execRouteFor(poolOf("uni", family("montra").hook), family("montra"))).toMatchObject({ kind: "uni-router" });
    expect(execRouteFor(poolOf("uni", NATIVE), undefined)).toMatchObject({ kind: "uni-router" }); // plain pool on the uni PoolManager
    expect(execRouteFor(poolOf("uni", "0x1111111111111111111111111111111111111111"), undefined)).toMatchObject({ kind: "uni-router" }); // any hook on that manager
    expect(execRouteFor(poolOf("elys", family("elyspump").hook), family("elyspump"))).toMatchObject({ kind: "elys-router" });
    expect(execRouteFor(poolOf("boxa", family("boxa-v4").hook), family("boxa-v4"))).toMatchObject({ kind: "boxa-router", router: family("boxa-v4").router });
    expect(execRouteFor(poolOf("boxa", family("boxa-pairs").hook), family("boxa-pairs"))).toMatchObject({ kind: "boxa-router", router: family("boxa-pairs").router });
    expect(execRouteFor(poolOf("kleos", family("kleos-v4").hook), family("kleos-v4"))).toMatchObject({ kind: "kleos-v4" });
    expect(execRouteFor(poolOf("kleos", family("kleos-v4b").hook), family("kleos-v4b"))).toMatchObject({ kind: "kleos-v4b" });
  });
  it("returns null where no router is wired or HYPE is not currency0", () => {
    expect(execRouteFor(poolOf("uni", NATIVE, "0x2222222222222222222222222222222222222222"), undefined)).toBeNull();
    expect(execRouteFor(poolOf("boxa", "0x1111111111111111111111111111111111111111"), undefined)).toBeNull();
    expect(execRouteFor(poolOf("boxa", family("boxa-memepairs").hook), family("boxa-memepairs"))).toBeNull();
    expect(execRouteFor(poolOf("kleos", "0x1111111111111111111111111111111111111111"), undefined)).toBeNull();
    expect(execRouteFor(poolOf("elys", family("elyspump").hook, "0x2222222222222222222222222222222222222222"), family("elyspump"))).toBeNull();
  });
  it("the throwaway sender is not a checksummed real wallet and is lowercase", () => {
    expect(SIM_WALLET).toBe(SIM_WALLET.toLowerCase());
    expect(ethers.isAddress(SIM_WALLET)).toBe(true);
  });
});

const SimBody = z.object({
  blockStateCalls: z.array(z.object({
    stateOverrides: z.record(z.string(), z.object({ balance: z.string() })),
    calls: z.array(z.object({ from: z.string(), to: z.string(), value: z.string().optional(), data: z.string() })),
  })),
});

interface SimStub { rpc: RpcFn; bodies: Array<{ calls: Array<{ from: string; to: string; value?: string; data: string }>; override: Record<string, { balance: string }> }> }

/** Fake eth_simulateV1: phase 1 (2 calls) returns the token balance, phase 2 returns the balances around the sell. */
function stub(o: { tokens: bigint; back: bigint; sellReturn?: bigint; failAt?: { phase: 1 | 2; index: number; data: string }; zero?: boolean }): SimStub {
  const bodies: SimStub["bodies"] = [];
  const rpc: RpcFn = async (method, params) => {
    if (method === "eth_getBlockByNumber") return { timestamp: "0x6000" };
    if (method !== "eth_simulateV1") throw new Error(`unexpected ${method}`);
    const first = SimBody.parse(params[0]).blockStateCalls[0];
    const calls = first.calls;
    bodies.push({ calls, override: first.stateOverrides });
    const phase = calls.length === 2 ? 1 : 2;
    const out = calls.map((c, i) => {
      if (o.failAt && o.failAt.phase === phase && o.failAt.index === i) return { status: "0x0", returnData: o.failAt.data, gasUsed: "0x1", error: { message: "execution reverted" } };
      let returnData = "0x";
      if (phase === 1 && i === 1) returnData = w(o.zero ? 0n : o.tokens);
      if (phase === 2 && i === 1) returnData = w(1000n);
      if (phase === 2 && i === calls.length - 1) returnData = w(1000n + o.back);
      if (phase === 2 && i === calls.length - 2 && o.sellReturn !== undefined) returnData = w(o.sellReturn);
      return { status: "0x1", returnData, gasUsed: "0x5208" };
    });
    return [{ calls: out }];
  };
  return { rpc, bodies };
}
const route = (kind: ExecRoute["kind"]): ExecRoute => ({ kind, router: ethers.getAddress("0x7d812380c241b331d753e8eef1cefdea4e539496") });
const NOT_ENOUGH = `0x6190b2b0${ethers.AbiCoder.defaultAbiCoder().encode(["bytes"], [`0x7a5ed734${"00".repeat(32)}`]).slice(2)}`;

describe("simulateRoundTrip", () => {
  const p = poolOf("boxa", family("boxa-v4").hook);
  const base = { pool: p, token: TOKEN, hypeIn: 10n ** 18n, blockTag: "0x10" };

  it("buy then sell back-to-back: reports tokens received and HYPE back from the balance delta", async () => {
    const s = stub({ tokens: 12345n, back: 970n, sellReturn: 970n });
    const r = await simulateRoundTrip(s.rpc, { ...base, route: route("boxa-router") });
    expect(r).toMatchObject({ ok: true, tokensOut: 12345n, hypeBack: 970n });
    expect(s.bodies).toHaveLength(2);
    // phase 1: buy + balanceOf; phase 2: buy, balance, approve, sell, balance
    expect(s.bodies[0].calls).toHaveLength(2);
    expect(s.bodies[1].calls).toHaveLength(5);
    expect(s.bodies[0].calls[0]).toMatchObject({ from: SIM_WALLET, to: route("boxa-router").router, value: `0x${(10n ** 18n).toString(16)}` });
    expect(s.bodies[1].calls[2].to).toBe(TOKEN); // token.approve(router)
    expect(s.bodies[1].calls[3].value).toBeUndefined(); // the sell sends no value
    expect(BigInt(s.bodies[0].override[SIM_WALLET].balance)).toBeGreaterThan(10n ** 18n); // funded for the buy plus headroom
  });

  it("sells exactly the balance it received unless told otherwise", async () => {
    const s = stub({ tokens: 777n, back: 5n, sellReturn: 5n });
    await simulateRoundTrip(s.rpc, { ...base, route: route("boxa-router") });
    const sellData = s.bodies[1].calls[3].data;
    expect(sellData).toContain(w(777n).slice(2));
    const s2 = stub({ tokens: 777n, back: 5n, sellReturn: 5n });
    await simulateRoundTrip(s2.rpc, { ...base, route: route("boxa-router"), soldTokens: 100n });
    expect(s2.bodies[1].calls[3].data).toContain(w(100n).slice(2));
  });

  it("Universal-Router style routes use Permit2 (two approvals), no return value needed", async () => {
    const s = stub({ tokens: 50n, back: 40n });
    const r = await simulateRoundTrip(s.rpc, { route: { kind: "uni-router", router: ethers.getAddress("0x1b341fdd55d56f8e08409a2c25ddfad93eb03c1a") }, pool: poolOf("uni", family("montra").hook), token: TOKEN, hypeIn: 10n ** 18n, blockTag: "0x10" });
    expect(r).toMatchObject({ ok: true, tokensOut: 50n, hypeBack: 40n });
    expect(s.bodies[1].calls).toHaveLength(6);
    expect(s.bodies[1].calls[2].to).toBe(TOKEN);
    expect(s.bodies[1].calls[3].to.toLowerCase()).toBe("0x000000000022d473030f116ddee9f6b43ac78ba3");
    expect(s.bodies[0].calls[0].data.slice(0, 10)).toBe("0x3593564c"); // execute(bytes,bytes[],uint256)
  });

  it("returns the decoded reason when the buy reverts, without throwing", async () => {
    const r = await simulateRoundTrip(stub({ tokens: 1n, back: 1n, failAt: { phase: 1, index: 0, data: NOT_ENOUGH } }).rpc, { ...base, route: route("boxa-router") });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/buy: no liquidity \(NotEnoughLiquidity\)/);
  });

  it("reports a buy that succeeds but delivers nothing", async () => {
    const r = await simulateRoundTrip(stub({ tokens: 0n, back: 0n, zero: true }).rpc, { ...base, route: route("boxa-router") });
    expect(r).toMatchObject({ ok: false, tokensOut: 0n });
    expect(r.error).toMatch(/delivered no tokens/);
  });

  it("reports a failing sell with the tokens the buy delivered", async () => {
    const r = await simulateRoundTrip(stub({ tokens: 9n, back: 1n, sellReturn: 1n, failAt: { phase: 2, index: 3, data: "0x" } }).rpc, { ...base, route: route("boxa-router") });
    expect(r).toMatchObject({ ok: false, tokensOut: 9n });
    expect(r.error).toMatch(/^sell: reverted without data/);
  });

  it("flags a router that returns a payout different from the sender's balance change", async () => {
    const r = await simulateRoundTrip(stub({ tokens: 9n, back: 100n, sellReturn: 99n }).rpc, { ...base, route: route("kleos-v4") });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/router returned 99 but the sender's balance moved by 100/);
  });

  it("transport errors throw", async () => {
    const rpc: RpcFn = async () => { throw new Error("socket closed"); };
    await expect(simulateRoundTrip(rpc, { ...base, route: route("boxa-router") })).rejects.toThrow(/socket closed/);
  });

  it("registry lookups used by the scan agree with the exec routes", () => {
    for (const f of HOOK_FAMILIES) expect(familyByHook(f.hook)?.id).toBe(f.id);
  });
});
