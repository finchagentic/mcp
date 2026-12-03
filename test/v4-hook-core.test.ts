import { describe, it, expect } from "vitest";
import {
  ALL_HOOK_MASK, HOOK_PERMISSION_BITS, buildFindings, categoriseFunction, compoundFeePct, costPct, decodeHookAddress, decomposeRoundTrip, describeCapabilities,
  functionKind, isDynamicFee, keyMatchesPoolId, normAddress, poolIdOfKey, scanRuntimeCode, selectorOf, type FindingInput,
} from "../src/v4-hook-core.js";
import { BUILTIN_BY_SELECTOR } from "../src/data/v4-hook-signatures.js";
import { HOOK_FAMILIES } from "../src/data/v4-hook-families.js";
import { emptyPermissions } from "../src/v4-hook-core.js";
import type { HookFunction, HookScanAdmin, HookScanFees, HookScanHook, HookScanPool, HookScanRoundTrip } from "../src/v4-hook-schema.js";
import { parseSizes, sanitizeText } from "../src/v4-hook-scan.js";

const NATIVE = "0x0000000000000000000000000000000000000000";

describe("hook permission bits (v4-core Hooks.sol)", () => {
  it("has the 14 documented bits, 13 .. 0, each once", () => {
    expect(HOOK_PERMISSION_BITS).toHaveLength(14);
    expect(HOOK_PERMISSION_BITS.map(([, b]) => b)).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
    expect(ALL_HOOK_MASK).toBe(0x3fff);
  });

  // golden vectors: real hooks read on Elysium, bits recomputed by hand from the low 14 bits of the address
  const vectors: Array<[string, string, number, string[]]> = [
    ["Montra 0x...38ec", "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", 0x38ec,
      ["beforeInitialize", "afterInitialize", "beforeAddLiquidity", "beforeSwap", "afterSwap", "beforeDonate", "beforeSwapReturnsDelta", "afterSwapReturnsDelta"]],
    ["Kleos v4 0x...20cc (the ...cc pattern)", "0x0c835e6A51717a514144d95c7F0a1C640179E0Cc", 0x20cc,
      ["beforeInitialize", "beforeSwap", "afterSwap", "beforeSwapReturnsDelta", "afterSwapReturnsDelta"]],
    ["Boxa v4 0x...2acc (the ...acc pattern)", "0xBCc1f22d137C1D98DFa5548E4d4261D7AeE06acC", 0x2acc,
      ["beforeInitialize", "beforeAddLiquidity", "beforeRemoveLiquidity", "beforeSwap", "afterSwap", "beforeSwapReturnsDelta", "afterSwapReturnsDelta"]],
    ["Kleos v4b 0x...2acc... (eacc)", "0xD5068e7f4e2D70d5eFbaC6fD28A8407252E1EAcC", 0x2acc,
      ["beforeInitialize", "beforeAddLiquidity", "beforeRemoveLiquidity", "beforeSwap", "afterSwap", "beforeSwapReturnsDelta", "afterSwapReturnsDelta"]],
    ["Boxa uni 0x...2acc", "0x00C002CDAe688F39a90CF2AD74C59421C9502aCC", 0x2acc,
      ["beforeInitialize", "beforeAddLiquidity", "beforeRemoveLiquidity", "beforeSwap", "afterSwap", "beforeSwapReturnsDelta", "afterSwapReturnsDelta"]],
  ];
  for (const [label, addr, bits, active] of vectors) {
    it(`decodes ${label}`, () => {
      const d = decodeHookAddress(addr, false);
      expect(d.bits).toBe(bits);
      expect(d.active).toEqual(active);
      expect(d.canTakeSwapCut).toBe(true);
      expect(d.canInterceptSwaps).toBe(true);
      expect(d.addressBitsValid).toBe(true);
    });
  }

  it("treats every permission independently and reports exactly the set bits", () => {
    for (const [name, bit] of HOOK_PERMISSION_BITS) {
      const addr = `0x${(1n << BigInt(bit)).toString(16).padStart(40, "0")}`;
      const d = decodeHookAddress(addr, true);
      expect(d.active).toEqual([name]);
      expect(d.permissions[name]).toBe(true);
      expect(Object.values(d.permissions).filter(Boolean)).toHaveLength(1);
    }
  });

  it("ignores address bits above the low 14", () => {
    const d = decodeHookAddress("0xffffffffffffffffffffffffffffffffffffc000", true);
    expect(d.bits).toBe(0);
    expect(d.active).toEqual([]);
    expect(d.canTakeSwapCut).toBe(false);
    expect(d.canInterceptSwaps).toBe(false);
  });

  it("flags the swap-cut bits separately from plain swap interception", () => {
    const beforeAfter = decodeHookAddress("0x00000000000000000000000000000000000000c0", false); // beforeSwap + afterSwap only
    expect(beforeAfter.canInterceptSwaps).toBe(true);
    expect(beforeAfter.canTakeSwapCut).toBe(false);
    const liquidityOnly = decodeHookAddress("0x0000000000000000000000000000000000002c00", false); // beforeAddLiquidity+beforeRemoveLiquidity+afterAddLiquidity... bits 13,11,10
    expect(liquidityOnly.canInterceptSwaps).toBe(false);
  });

  it("applies Hooks.isValidHookAddress: delta bits need their base bit, flagless hooks need a dynamic fee", () => {
    expect(decodeHookAddress("0x0000000000000000000000000000000000000004", false).addressBitsValid).toBe(false); // afterSwapReturnsDelta without afterSwap
    expect(decodeHookAddress("0x0000000000000000000000000000000000000008", true).addressBitsValid).toBe(false); // beforeSwapReturnsDelta without beforeSwap
    expect(decodeHookAddress("0x0000000000000000000000000000000000000002", true).addressBitsValid).toBe(false); // afterAddLiquidityReturnsDelta alone
    expect(decodeHookAddress("0x0000000000000000000000000000000000000001", true).addressBitsValid).toBe(false);
    expect(decodeHookAddress("0x0000000000000000000000000000000000000044", false).addressBitsValid).toBe(true); // afterSwap + afterSwapReturnsDelta
    expect(decodeHookAddress("0x0000000000000000000000000000000000003fff", false).addressBitsValid).toBe(true);
    expect(decodeHookAddress("0x1111111111111111111111111111111111110000", false).addressBitsValid).toBe(false); // no flags, static fee
    expect(decodeHookAddress("0x1111111111111111111111111111111111110000", true).addressBitsValid).toBe(true); // no flags but dynamic fee
  });

  it("rejects malformed addresses", () => {
    expect(() => decodeHookAddress("0x1234")).toThrow(/0x address/);
    expect(() => decodeHookAddress("not an address")).toThrow();
  });

  it("registry hooks all carry valid address bits and a swap-cut bit when they are launchpad fee hooks", () => {
    for (const f of HOOK_FAMILIES) {
      const d = decodeHookAddress(f.hook, true);
      expect(d.addressBitsValid, f.id).toBe(true);
      expect(d.canTakeSwapCut, f.id).toBe(true);
    }
  });

  it("emptyPermissions is all false", () => {
    expect(Object.values(emptyPermissions()).some(Boolean)).toBe(false);
  });
});

describe("pool key proof", () => {
  // real pools on Elysium: the id is keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks))
  const qlc = { currency0: NATIVE, currency1: "0x8aF841040E08c5614a8C042EF121498E0dd61181", fee: 8388608, tickSpacing: 200, hooks: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC" };
  const qlcId = "0x3f818de69d3bb27e8646f7e5fac8b8ff7e525619f857118bfa44a64dcd92b449";
  const boxa = { currency0: NATIVE, currency1: "0xa3C1d6a8648dF3978A38ce1478fbC284c75D95D7", fee: 0, tickSpacing: 200, hooks: "0xBCc1f22d137C1D98DFa5548E4d4261D7AeE06acC" };
  const boxaId = "0x86c913bc4ea8837b4b7150859d68ec44b20d3a7598dee3240aaee624dff84d63";
  const montraKntq = { currency0: "0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327", currency1: "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0", fee: 8388608, tickSpacing: 200, hooks: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC" };
  const montraKntqId = "0x3e373dfe40db272433dca58527abac38dbd7acb0b6c92090c202a1eac7272a1d";

  it("reproduces the pool ids of real pools (dynamic-fee Montra, Boxa v4, token/KNTQ pair)", () => {
    expect(poolIdOfKey(qlc)).toBe(qlcId);
    expect(poolIdOfKey(boxa)).toBe(boxaId);
    expect(poolIdOfKey(montraKntq)).toBe(montraKntqId);
  });

  it("accepts any address case and rejects any single changed field", () => {
    expect(keyMatchesPoolId({ ...qlc, hooks: qlc.hooks.toLowerCase(), currency1: qlc.currency1.toLowerCase() }, qlcId.toUpperCase().replace("0X", "0x"))).toBe(true);
    expect(keyMatchesPoolId({ ...qlc, tickSpacing: 60 }, qlcId)).toBe(false);
    expect(keyMatchesPoolId({ ...qlc, fee: 3000 }, qlcId)).toBe(false);
    expect(keyMatchesPoolId({ ...qlc, hooks: NATIVE }, qlcId)).toBe(false);
    expect(keyMatchesPoolId({ ...qlc, currency1: boxa.currency1 }, qlcId)).toBe(false);
    expect(keyMatchesPoolId(boxa, qlcId)).toBe(false);
  });

  it("handles negative tick spacing and normalises mixed-case input with a wrong checksum", () => {
    const id = poolIdOfKey({ ...boxa, tickSpacing: -10 });
    expect(id).toMatch(/^0x[0-9a-f]{64}$/);
    expect(id).not.toBe(boxaId);
    expect(normAddress("0xA3C1D6A8648DF3978A38CE1478FBC284C75D95D7")).toBe("0xa3C1d6a8648dF3978A38ce1478fbC284c75D95D7");
  });

  it("knows the dynamic-fee flag", () => {
    expect(isDynamicFee(0x800000)).toBe(true);
    expect(isDynamicFee(8388608)).toBe(true);
    expect(isDynamicFee(10000)).toBe(false);
    expect(isDynamicFee(0)).toBe(false);
  });
});

/** Hand-assembled runtime code: PUSH4 sel DUP2 EQ PUSH2 dest JUMPI per selector, like solc's dispatcher. */
const eq = (sel: string, dest = "0010"): string => `63${sel}811461${dest}57`;
const hexOf = (...parts: string[]): string => `0x${parts.join("")}`;

describe("dispatcher selector extraction", () => {
  it("reads PUSH4 + EQ (and the final PUSH4 + SUB) compares, in code order", () => {
    const code = hexOf("6080604052", "3560e01c", eq("aabbccdd"), eq("11223344"), "63deadbeef03610020" + "57");
    const r = scanRuntimeCode(code);
    expect(r.selectors).toEqual(["0xaabbccdd", "0x11223344", "0xdeadbeef"]);
    expect(r.embeddedSelectors).toEqual([]);
  });

  it("ignores PUSH4 constants that never reach a compare (masks, error selectors) and 0xffffffff", () => {
    const code = hexOf("63ffffffff16", "6308c379a0600052", eq("0badc0de"), "63ffffffff1416" + "57");
    const r = scanRuntimeCode(code);
    expect(r.selectors).toEqual(["0x0badc0de"]);
  });

  it("does not read PUSH data as opcodes (a PUSH32 full of 63 xx xx xx xx 14 is data)", () => {
    const data = "6311223344146311223344148114f4ff".padEnd(64, "0");
    const code = hexOf("7f" + data, eq("55667788"));
    const r = scanRuntimeCode(code);
    expect(r.selectors).toEqual(["0x55667788"]);
    expect(r.flags).toEqual({ delegatecall: false, selfdestruct: false, create: false, callcode: false });
  });

  it("flags DELEGATECALL, SELFDESTRUCT, CREATE/CREATE2 and CALLCODE only as real opcodes", () => {
    expect(scanRuntimeCode(hexOf("6000f4")).flags.delegatecall).toBe(true);
    expect(scanRuntimeCode(hexOf("6000ff")).flags.selfdestruct).toBe(true);
    expect(scanRuntimeCode(hexOf("6000f0")).flags.create).toBe(true);
    expect(scanRuntimeCode(hexOf("6000f5")).flags.create).toBe(true);
    expect(scanRuntimeCode(hexOf("6000f2")).flags.callcode).toBe(true);
    // 0xf4 / 0xff only as PUSH1 data
    const noOps = scanRuntimeCode(hexOf("60f4", "60ff", "60f0"));
    expect(noOps.flags).toEqual({ delegatecall: false, selfdestruct: false, create: false, callcode: false });
  });

  it("splits a second, distant dispatcher (an embedded contract) off the hook's own selectors", () => {
    const filler = "5b".repeat(6000);
    const code = hexOf(eq("00000001"), eq("00000002"), filler, eq("0000aaaa"), eq("0000bbbb"));
    const r = scanRuntimeCode(code);
    expect(r.selectors).toEqual(["0x00000001", "0x00000002"]);
    expect(r.embeddedSelectors).toEqual(["0x0000aaaa", "0x0000bbbb"]);
  });

  it("deduplicates a selector compared twice", () => {
    expect(scanRuntimeCode(hexOf(eq("abcdef01"), eq("abcdef01"))).selectors).toEqual(["0xabcdef01"]);
  });

  it("rejects non-hex or odd-length bytecode and accepts empty code", () => {
    expect(() => scanRuntimeCode("0x123")).toThrow(/even number/);
    expect(() => scanRuntimeCode("6000")).toThrow();
    expect(scanRuntimeCode("0x").selectors).toEqual([]);
  });

  it("selectorOf matches known selectors and every built-in signature hashes to its key", () => {
    expect(selectorOf("owner()")).toBe("0x8da5cb5b");
    expect(selectorOf("transferOwnership(address)")).toBe("0xf2fde38b");
    expect(selectorOf("currentBuyFeeRate(bytes32)")).toBe("0x3e75c024");
    for (const [sel, sig] of BUILTIN_BY_SELECTOR) expect(selectorOf(sig)).toBe(sel);
  });
});

describe("function categories and kinds", () => {
  const cases: Array<[string, string, HookFunction["kind"]]> = [
    ["owner()", "ownership", "getter"],
    ["transferOwnership(address)", "ownership", "action"],
    ["renounceOwnership()", "ownership", "action"],
    ["acceptCreator(bytes32)", "ownership", "action"],
    ["setExtraCutBps(uint16)", "fee", "action"],
    ["lowerTotalFee(bytes32,uint24)", "fee", "action"],
    ["setPlatformRecipient(address)", "fee", "action"],
    ["MAX_TAX_BPS()", "fee", "getter"],
    ["currentBuyFeeBps(address)", "fee", "getter"],
    ["pause()", "pause", "action"],
    ["setPaused(bool)", "pause", "action"],
    ["addBlackList(address)", "blocklist", "action"],
    ["setWhitelist(address,bool)", "blocklist", "action"],
    ["setExempt(address,bool)", "blocklist", "action"],
    ["upgradeTo(address)", "upgrade", "action"],
    ["upgradeToAndCall(address,bytes)", "upgrade", "action"],
    ["initialize()", "upgrade", "action"],
    ["withdraw(uint256)", "withdraw", "action"],
    ["sweep(bytes32)", "withdraw", "action"],
    ["claimProtocolFees()", "withdraw", "action"],
    ["collectProtocol(address)", "withdraw", "action"],
    ["setMaxWallet(uint256)", "limits", "action"],
    ["MAX_SNIPE_SECS()", "limits", "getter"],
    ["poolManager()", "other", "getter"],
    ["beforeSwap(address,(address,address,uint24,int24,address),(bool,int256,uint160),bytes)", "other", "callback"],
    ["unlockCallback(bytes)", "other", "callback"],
    ["afterDonate(address,(address,address,uint24,int24,address),uint256,uint256,bytes)", "other", "callback"],
    ["quoteAllowed(address)", "other", "getter"],
    ["setQuoteAllowed(address,bool)", "other", "action"],
  ];
  for (const [sig, cat, kind] of cases) {
    it(`${sig.split("(")[0]} -> ${cat}/${kind}`, () => {
      expect(categoriseFunction(sig)).toBe(cat);
      expect(functionKind(sig)).toBe(kind);
    });
  }

  it("unresolved selectors are other/unknown, never guessed", () => {
    expect(categoriseFunction(null)).toBe("other");
    expect(functionKind(null)).toBe("unknown");
  });
});

const fn = (signature: string, category: HookFunction["category"], kind: HookFunction["kind"], gated: HookFunction["gated"] = "unknown"): HookFunction => ({
  selector: selectorOf(signature), signature, source: "builtin", category, kind, gated,
});

describe("capabilities", () => {
  it("only come from state-changing functions that were found, one sentence per category", () => {
    const caps = describeCapabilities([
      fn("setExtraCutBps(uint16)", "fee", "action"), fn("lowerTotalFee(bytes32,uint24)", "fee", "action"), fn("owner()", "ownership", "getter"),
      fn("pause()", "pause", "action"), fn("MAX_FEE_PIPS()", "fee", "getter"),
    ]);
    expect(caps).toHaveLength(2);
    expect(caps[0]).toMatch(/fee settings.*setExtraCutBps, lowerTotalFee/);
    expect(caps[1]).toMatch(/pause.*pause/);
    expect(caps.join(" ")).not.toMatch(/owner\)/);
  });

  it("is empty when there are only getters or nothing", () => {
    expect(describeCapabilities([])).toEqual([]);
    expect(describeCapabilities([fn("owner()", "ownership", "getter")])).toEqual([]);
  });
});

describe("fee maths", () => {
  it("compounds buy and sell fees: 1 - (1-b)(1-s)", () => {
    expect(compoundFeePct(2, 2)).toBeCloseTo(3.96, 6);
    expect(compoundFeePct(1, 1)).toBeCloseTo(1.99, 6);
    expect(compoundFeePct(0, 0)).toBe(0);
    expect(compoundFeePct(1, 1.5)).toBeCloseTo(2.485, 6);
    expect(compoundFeePct(10, 10)).toBeCloseTo(19, 6);
  });

  it("computes cost from raw amounts in bigint without losing 18-decimal precision", () => {
    expect(costPct(10_000_000_000_000_000n, 9_800_000_000_000_000n)).toBe(2);
    expect(costPct(10n ** 18n, 968_463_731_314_284_577n)).toBe(3.153627);
    expect(costPct(100n, 100n)).toBe(0);
    expect(costPct(100n, 120n)).toBe(-20); // a gain is reported as it is, never clamped
    expect(() => costPct(0n, 0n)).toThrow();
  });

  it("splits cost into fee and price impact", () => {
    const d = decomposeRoundTrip(3.5, 2);
    expect(d).toEqual({ roundTripCostPct: 3.5, hookFeePct: 2, priceImpactPct: 1.5 });
  });

  it("zero fee: all of the cost is price impact", () => {
    expect(decomposeRoundTrip(0.065, 0)).toEqual({ roundTripCostPct: 0.065, hookFeePct: 0, priceImpactPct: 0.065 });
  });

  it("unknown fee: impact is null, never guessed", () => {
    expect(decomposeRoundTrip(5, null)).toEqual({ roundTripCostPct: 5, hookFeePct: null, priceImpactPct: null });
  });

  it("negative impact is clamped to 0 and explained", () => {
    const d = decomposeRoundTrip(3.554, 3.5676);
    expect(d.priceImpactPct).toBe(0);
    expect(d.impactNote).toMatch(/below the fees read/);
    const big = decomposeRoundTrip(1, 4);
    expect(big.priceImpactPct).toBe(0);
    expect(big.impactNote).toMatch(/does not match what the quoter charged/);
  });

  it("cost exactly equal to the fee has zero impact and no note", () => {
    const d = decomposeRoundTrip(1.99, 1.99);
    expect(d.priceImpactPct).toBe(0);
    expect(d.impactNote).toBeUndefined();
  });
});

// ── findings ───────────────────────────────────────────────────────────────────

const hookWith = (over: Partial<HookScanHook> = {}): HookScanHook => ({
  address: "0x0c835e6A51717a514144d95c7F0a1C640179E0Cc", hasHook: true, family: "kleos-v4", codeMatchesRegistry: true, codeSize: 13791, codeHash: `0x${"ab".repeat(32)}`,
  permissions: decodeHookAddress("0x0c835e6A51717a514144d95c7F0a1C640179E0Cc").permissions, active: [], canTakeSwapCut: true, canInterceptSwaps: true, addressBitsValid: true,
  codeFlags: { delegatecall: false, selfdestruct: false, create: false, callcode: false }, ...over,
});
const adminWith = (over: Partial<HookScanAdmin> = {}): HookScanAdmin => ({ owner: null, ownerKind: "none", proxy: { isProxy: false }, functions: [], capabilities: [], ...over });
const poolWith = (over: Partial<HookScanPool> = {}): HookScanPool => ({
  id: `0x${"11".repeat(32)}`, family: "kleos-v4", launchpad: true, poolManager: NATIVE, currency0: NATIVE, currency1: NATIVE, fee: 0, feeIsDynamic: false, tickSpacing: 200,
  quoteAsset: { address: NATIVE, symbol: "HYPE", native: true, isHype: true }, keyProof: { method: "keccak256(abi.encode(currency0,currency1,fee,tickSpacing,hooks))", matches: true, source: "test" },
  state: { initialized: true }, ...over,
});
const feesWith = (over: Partial<HookScanFees> = {}): HookScanFees => ({ read: true, source: "hook-contract", buyBps: 100, sellBps: 100, raw: {}, ...over });
const rt = (size: number, cost: number, fee: number | null, over: Partial<HookScanRoundTrip> = {}): HookScanRoundTrip => ({
  sizeHype: size, ok: true, hypeIn: "1", tokensOut: "1", hypeBack: "1", roundTripCostPct: cost, hookFeePct: fee, priceImpactPct: fee === null ? null : Math.max(0, cost - fee), quotedBy: "t", ...over,
});
const input = (over: Partial<FindingInput> = {}): FindingInput => ({
  hook: hookWith(), pool: poolWith(), fees: feesWith(), admin: adminWith(), roundTrips: [rt(0.01, 1.99, 1.99), rt(10, 2.5, 1.99)], familyKnown: true, hookOnly: false,
  chainName: "Elysium", feesReadableOnChain: true, otherPoolCount: 0, ...over,
});
const codes = (i: FindingInput): string[] => buildFindings(i).map((f) => f.code);

describe("findings (rule based, factual, no advice)", () => {
  it("a verified hook with ordinary fees yields only informational/notice findings", () => {
    const f = buildFindings(input());
    expect(f.every((x) => x.level === "info" || x.level === "notice")).toBe(true);
    expect(f.map((x) => x.code)).toContain("HOOK_CAN_TAKE_SWAP_CUT");
    expect(f.map((x) => x.code)).toContain("TRANSFER_TAX_NOT_VISIBLE");
  });

  it("never gives buy/sell advice", () => {
    const all = buildFindings(input({ fees: feesWith({ buyBps: 3000, sellBps: 6000 }), admin: adminWith({ owner: NATIVE, ownerKind: "eoa" }) }));
    for (const x of all) expect(x.text).not.toMatch(/\b(you should|do not buy|don't buy|avoid buying|safe to|recommend)\b/i);
  });

  it("flags fees above 5% per leg as warning and 25%+ as danger", () => {
    const warn = buildFindings(input({ fees: feesWith({ buyBps: 600, sellBps: 100 }) }));
    expect(warn.find((x) => x.code === "BUY_FEE_HIGH")?.level).toBe("warning");
    expect(warn.find((x) => x.code === "SELL_FEE_HIGH")).toBeUndefined();
    expect(buildFindings(input({ fees: feesWith({ buyBps: 500, sellBps: 500 }) })).some((x) => x.code === "BUY_FEE_HIGH")).toBe(false); // exactly 5% is not above
    const danger = buildFindings(input({ fees: feesWith({ buyBps: 100, sellBps: 2500 }) }));
    expect(danger.find((x) => x.code === "SELL_FEE_HIGH")?.level).toBe("danger");
  });

  it("flags a sell fee higher than the buy fee (notice for small gaps, warning when high and doubled)", () => {
    expect(buildFindings(input({ fees: feesWith({ buyBps: 100, sellBps: 250 }) })).find((x) => x.code === "SELL_FEE_ABOVE_BUY_FEE")?.level).toBe("notice");
    expect(buildFindings(input({ fees: feesWith({ buyBps: 100, sellBps: 199 }) })).some((x) => x.code === "SELL_FEE_ABOVE_BUY_FEE")).toBe(false);
    expect(buildFindings(input({ fees: feesWith({ buyBps: 200, sellBps: 900 }) })).find((x) => x.code === "SELL_FEE_ABOVE_BUY_FEE")?.level).toBe("warning");
  });

  it("owner is an EOA with fee-changing functions: warning with the function names", () => {
    const admin = adminWith({ owner: "0x892E4EC4E6eDE01e2159eCcBCDd409d8Df8d68d5", ownerKind: "eoa", functions: [fn("setExtraCutBps(uint16)", "fee", "action", true)] });
    const f = buildFindings(input({ admin }));
    expect(f.find((x) => x.code === "OWNER_IS_EOA")?.level).toBe("notice");
    const w = f.find((x) => x.code === "OWNER_EOA_CAN_CHANGE_FEES");
    expect(w?.level).toBe("warning");
    expect(w?.text).toContain("setExtraCutBps");
    expect(w?.text).toMatch(/refused for all of them/);
  });

  it("owner can pause / blocklist", () => {
    const admin = adminWith({ owner: NATIVE, ownerKind: "eoa", functions: [fn("pause()", "pause", "action"), fn("addBlackList(address)", "blocklist", "action")] });
    const w = buildFindings(input({ admin })).find((x) => x.code === "OWNER_CAN_PAUSE_OR_BLOCKLIST");
    expect(w?.level).toBe("warning");
    expect(w?.text).toContain("pause");
  });

  it("contract owner, renounced owner and no owner() are informational", () => {
    expect(buildFindings(input({ admin: adminWith({ owner: NATIVE, ownerKind: "contract" }) })).find((x) => x.code === "OWNER_IS_CONTRACT")?.level).toBe("info");
    expect(buildFindings(input({ admin: adminWith({ owner: NATIVE, ownerKind: "renounced" }) })).find((x) => x.code === "OWNER_RENOUNCED")?.level).toBe("info");
    expect(codes(input({ admin: adminWith({ ownerKind: "none" }) }))).toContain("NO_OWNER_FUNCTION");
  });

  it("upgradeable hook proxies are a warning; delegatecall a notice", () => {
    const f = buildFindings(input({ admin: adminWith({ proxy: { isProxy: true, implementation: NATIVE, kind: "EIP-1967 proxy" } }), hook: hookWith({ codeFlags: { delegatecall: true, selfdestruct: false, create: false, callcode: false } }) }));
    expect(f.find((x) => x.code === "HOOK_UPGRADEABLE")?.level).toBe("warning");
    expect(f.find((x) => x.code === "HOOK_DELEGATECALL")?.level).toBe("notice");
  });

  it("unknown hook: only generic findings, says fee sizes were not decoded and why on other chains", () => {
    const f = buildFindings(input({ familyKnown: false, hook: hookWith({ family: null, codeMatchesRegistry: null }), fees: feesWith({ read: false, buyBps: undefined, sellBps: undefined, source: "pool-slot0" }), roundTrips: [], hookOnly: true, chainName: "Base", feesReadableOnChain: false, pool: null }));
    const reg = f.find((x) => x.code === "HOOK_NOT_IN_REGISTRY");
    expect(reg?.level).toBe("notice");
    expect(reg?.text).toMatch(/only read on Elysium/);
  });

  it("registry hook whose code hash changed is a warning", () => {
    expect(buildFindings(input({ hook: hookWith({ codeMatchesRegistry: false }) })).find((x) => x.code === "HOOK_CODE_CHANGED")?.level).toBe("warning");
  });

  it("invalid address bits are a warning", () => {
    expect(buildFindings(input({ hook: hookWith({ addressBitsValid: false }) })).find((x) => x.code === "ADDRESS_BITS_INVALID")?.level).toBe("warning");
  });

  it("no hook: says only the pool fee applies", () => {
    const f = buildFindings(input({ hook: hookWith({ address: null, hasHook: false, family: null, canTakeSwapCut: false, canInterceptSwaps: false }), fees: feesWith({ poolFeePips: 3000 }), familyKnown: false }));
    expect(f.find((x) => x.code === "NO_HOOK")?.text).toMatch(/0\.30%/);
    expect(f.some((x) => x.code === "HOOK_NOT_IN_REGISTRY")).toBe(false);
  });

  it("high static pool fee and the dynamic-fee flag", () => {
    expect(codes(input({ pool: poolWith({ fee: 200000 }) }))).toContain("POOL_FEE_HIGH");
    expect(codes(input({ pool: poolWith({ fee: 0x800000, feeIsDynamic: true }) }))).toContain("DYNAMIC_FEE");
    expect(codes(input({ pool: poolWith({ fee: 0x800000, feeIsDynamic: true }) }))).not.toContain("POOL_FEE_HIGH");
  });

  it("round trip far worse at 10 HYPE than at 0.01: notice from 2pp, warning from 5pp", () => {
    expect(buildFindings(input({ roundTrips: [rt(0.01, 2, 2), rt(10, 4.5, 2)] })).find((x) => x.code === "ROUND_TRIP_DEGRADES_WITH_SIZE")?.level).toBe("notice");
    expect(buildFindings(input({ roundTrips: [rt(0.01, 2, 2), rt(10, 12.5, 2)] })).find((x) => x.code === "ROUND_TRIP_DEGRADES_WITH_SIZE")?.level).toBe("warning");
    expect(codes(input({ roundTrips: [rt(0.01, 2, 2), rt(10, 3.9, 2)] }))).not.toContain("ROUND_TRIP_DEGRADES_WITH_SIZE");
  });

  it("danger when even the smallest size loses 20% or more", () => {
    expect(buildFindings(input({ roundTrips: [rt(0.01, 36.8, 36), rt(10, 95, 36)] })).find((x) => x.code === "ROUND_TRIP_LOSS_HIGH")?.level).toBe("danger");
  });

  it("cost the read fees do not explain at the smallest size is a warning", () => {
    const w = buildFindings(input({ roundTrips: [rt(0.01, 7, 2), rt(10, 8, 2)] })).find((x) => x.code === "COST_ABOVE_READ_FEES");
    expect(w?.level).toBe("warning");
    expect(w?.text).toMatch(/5\.00% is unexplained/);
    expect(codes(input({ roundTrips: [rt(0.01, 2.5, 2)] }))).not.toContain("COST_ABOVE_READ_FEES");
  });

  it("no liquidity vs quote reverts vs some sizes failing vs non-HYPE quote asset", () => {
    const fail = (size: number, error: string): HookScanRoundTrip => ({ sizeHype: size, ok: false, hypeIn: "1", quotedBy: "t", error });
    expect(buildFindings(input({ roundTrips: [fail(0.01, "sell quote: no liquidity (NotEnoughLiquidity)"), fail(10, "buy quote: no liquidity (NotEnoughLiquidity)")] })).find((x) => x.code === "NO_LIQUIDITY")?.level).toBe("warning");
    expect(codes(input({ roundTrips: [fail(0.01, "buy quote: reverted without data"), fail(10, "buy quote: reverted (0xdeadbeef)")] }))).toContain("QUOTE_REVERTS");
    const some = buildFindings(input({ roundTrips: [rt(0.01, 2, 2), fail(10, "sell quote: no liquidity (NotEnoughLiquidity)")] }));
    expect(some.find((x) => x.code === "SOME_QUOTES_FAILED")?.level).toBe("notice");
    const kntq = buildFindings(input({ roundTrips: [fail(0.01, "the pool's quote asset is KNTQ (0xe45a...), not HYPE: sizes are HYPE-denominated and are not quoted")] }));
    expect(kntq.find((x) => x.code === "QUOTE_ASSET_NOT_HYPE")?.level).toBe("info");
    expect(kntq.some((x) => x.code === "QUOTE_REVERTS")).toBe(false);
  });

  it("when every quote failed but the simulated back-to-back execution worked, the finding says the quoter cannot see the post-buy state", () => {
    const failSim = (size: number): HookScanRoundTrip => ({ sizeHype: size, ok: false, hypeIn: "1", tokensOut: "5", quotedBy: "t", error: "sell quote: no liquidity (NotEnoughLiquidity)", simulated: { ok: true, tokensOut: "5", hypeBack: "1", roundTripCostPct: 2, via: "sim" } });
    const f = buildFindings(input({ roundTrips: [failSim(0.01), failSim(1)] }));
    expect(f.find((x) => x.code === "QUOTE_FAILED_SIMULATION_OK")?.level).toBe("notice");
    expect(f.some((x) => x.code === "NO_LIQUIDITY")).toBe(false);
  });

  it("a simulated round trip that loses more than the read fees explain is a warning (e.g. a transfer tax the quoter cannot see)", () => {
    const sim = (cost: number): Partial<HookScanRoundTrip> => ({ simulated: { ok: true, tokensOut: "1", hypeBack: "1", roundTripCostPct: cost, via: "sim" } });
    const w = buildFindings(input({ roundTrips: [rt(0.01, 2, 2, sim(9)), rt(10, 3, 2, sim(9))] })).find((x) => x.code === "SIMULATED_COST_ABOVE_READ_FEES");
    expect(w?.level).toBe("warning");
    expect(w?.text).toMatch(/7\.00% went somewhere else/);
    expect(codes(input({ roundTrips: [rt(0.01, 2, 2, sim(2.05))] }))).not.toContain("SIMULATED_COST_ABOVE_READ_FEES");
    expect(codes(input({ roundTrips: [rt(0.01, 2, null, sim(9))] }))).not.toContain("SIMULATED_COST_ABOVE_READ_FEES"); // unknown fee: nothing to compare with
  });

  it("an impact note on any round trip becomes a notice", () => {
    expect(codes(input({ roundTrips: [rt(0.01, 1.9, 1.99, { impactNote: "marginally below" }), rt(10, 3, 1.99)] }))).toContain("FEE_READ_MISMATCH");
  });

  it("an open anti-snipe window is reported", () => {
    expect(buildFindings(input({ fees: feesWith({ antiSnipe: { active: true, note: "window open" } }) })).find((x) => x.code === "ANTI_SNIPE_FEE_ACTIVE")?.level).toBe("notice");
  });

  it("a hook address without contract code is a danger: the PoolManager would revert any call into it", () => {
    const f = buildFindings(input({ hook: hookWith({ codeSize: 0, codeHash: null, codeMatchesRegistry: null }), roundTrips: [], hookOnly: true, pool: null, familyKnown: false }));
    expect(f.find((x) => x.code === "HOOK_HAS_NO_CODE")?.level).toBe("danger");
  });
});

describe("input helpers", () => {
  it("parseSizes: default sizes, validation, sorting and deduplication", () => {
    expect(parseSizes(undefined)).toEqual([0.01, 0.1, 1, 10]);
    expect(parseSizes([5, 0.5, 5])).toEqual([0.5, 5]);
    expect(parseSizes(["2", 1])).toEqual([1, 2]);
    expect(() => parseSizes([])).toThrow();
    expect(() => parseSizes([0])).toThrow();
    expect(() => parseSizes([10_000])).toThrow();
    expect(() => parseSizes([1, 2, 3, 4, 5, 6, 7])).toThrow();
    expect(() => parseSizes("1" as unknown)).toThrow();
    expect(() => parseSizes([Number.NaN])).toThrow();
  });

  it("sanitizeText strips control and bidi characters, collapses whitespace and caps the length", () => {
    expect(sanitizeText("Pe\u202Erp\u0000\n  X", 32)).toBe("Pe rp X");
    expect(sanitizeText("a".repeat(100), 10)).toBe("a".repeat(10));
    expect(sanitizeText("   ", 10)).toBeUndefined();
    expect(sanitizeText(undefined, 10)).toBeUndefined();
    expect(sanitizeText("zero\u200bwidth", 32)).toBe("zero width");
  });
});
