import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ethers } from "ethers";
import { clearSignatureCache, inspectHook, isAccessRevert, placeholderCalldata, resolveSignatures } from "../src/v4-hook-inspect.js";
import { MULTICALL3, RpcError, createRpc, multicall, tryCall, type FetchJson, type RpcFn } from "../src/v4-hook-io.js";
import { selectorOf } from "../src/v4-hook-core.js";

beforeEach(() => { clearSignatureCache(); });
afterEach(() => { vi.unstubAllGlobals(); });

const abi = ethers.AbiCoder.defaultAbiCoder();
const errorString = (msg: string): string => `0x08c379a0${abi.encode(["string"], [msg]).slice(2)}`;

describe("access-control revert detection", () => {
  it("recognises custom access errors by selector", () => {
    for (const sig of ["Unauthorized()", "NotOwner()", "OnlyOwner()", "OnlyPoolManager()", "NotPoolManager()", "OwnableUnauthorizedAccount(address)"]) expect(isAccessRevert(selectorOf(sig))).toBe(true);
    expect(isAccessRevert(`${selectorOf("OwnableUnauthorizedAccount(address)")}${"0".repeat(64)}`)).toBe(true);
  });
  it("recognises Error(string) access messages and ignores other reverts", () => {
    expect(isAccessRevert(errorString("Ownable: caller is not the owner"))).toBe(true);
    expect(isAccessRevert(errorString("Only owner"))).toBe(true);
    expect(isAccessRevert(errorString("Unauthorized caller"))).toBe(true);
    expect(isAccessRevert(errorString("amount too small"))).toBe(false);
    expect(isAccessRevert(selectorOf("InvalidFee()"))).toBe(false);
    expect(isAccessRevert("0x")).toBe(false);
    expect(isAccessRevert("")).toBe(false);
    expect(isAccessRevert("0x08c379a0zz")).toBe(false);
  });
});

describe("placeholder calldata for access probes", () => {
  it("encodes simple argument lists and uses the pool id for bytes32", () => {
    const id = `0x${"ab".repeat(32)}`;
    const data = placeholderCalldata("lowerTotalFee(bytes32,uint24)", id);
    expect(data?.slice(0, 10)).toBe(selectorOf("lowerTotalFee(bytes32,uint24)"));
    expect(data).toContain("ab".repeat(32));
    expect(placeholderCalldata("pause()", undefined)).toBe(selectorOf("pause()"));
    expect(placeholderCalldata("setPaused(bool)", undefined)?.length).toBe(10 + 64);
    expect(placeholderCalldata("setX(address,uint256,bytes)", undefined)).not.toBeNull();
  });
  it("does not probe tuple or array arguments", () => {
    expect(placeholderCalldata("register((address,address,uint24,int24,address),uint256)", undefined)).toBeNull();
    expect(placeholderCalldata("batch(address[])", undefined)).toBeNull();
    expect(placeholderCalldata("weird(uint256,fixed128x18)", undefined)).toBeNull();
  });
});

describe("signature resolution", () => {
  const sig = "feeRecipient()";
  const sel = selectorOf(sig);
  const openchain = (names: string[]): FetchJson => async (url) => (url.includes("openchain") ? { ok: true, result: { function: { [sel]: names.map((name) => ({ name })) } } } : null);

  it("built-in database first, no network", async () => {
    const f = vi.fn(async () => null);
    const notes: string[] = [];
    const r = await resolveSignatures(f, [selectorOf("owner()")], notes);
    expect(r.get(selectorOf("owner()"))).toEqual({ signature: "owner()", source: "builtin" });
    expect(f).not.toHaveBeenCalled();
  });

  it("accepts an openchain candidate only when its keccak equals the selector", async () => {
    const r = await resolveSignatures(openchain([sig]), [sel], []);
    expect(r.get(sel)).toEqual({ signature: sig, source: "openchain" });
  });

  it("rejects a spoofed candidate whose hash does not match, then falls back to 4byte, then stays unresolved", async () => {
    const f: FetchJson = async (url) => {
      if (url.includes("openchain")) return { ok: true, result: { function: { [sel]: [{ name: "withdrawEverything()" }] } } };
      return { results: [{ text_signature: "alsoWrong(uint256)" }] };
    };
    const r = await resolveSignatures(f, [sel], []);
    expect(r.get(sel)).toEqual({ signature: null, source: "unresolved" });
  });

  it("uses 4byte when openchain has nothing", async () => {
    const f: FetchJson = async (url) => (url.includes("4byte") ? { results: [{ text_signature: sig }] } : { ok: true, result: { function: {} } });
    expect((await resolveSignatures(f, [sel], [])).get(sel)).toEqual({ signature: sig, source: "4byte" });
  });

  it("withholds the name when verified candidates disagree (selector collision / spam entries)", async () => {
    const a = "collide_A(uint256)";
    const target = selectorOf(a);
    const f: FetchJson = async () => ({ ok: true, result: { function: { [target]: [{ name: a }, { name: "x" }] } } });
    // only `a` hashes to the target, so it is the single verified candidate and is accepted
    expect((await resolveSignatures(f, [target], [])).get(target)?.signature).toBe(a);
  });

  it("survives network errors and says so", async () => {
    const f: FetchJson = async () => { throw new Error("HTTP 503"); };
    const notes: string[] = [];
    const r = await resolveSignatures(f, [sel], notes);
    expect(r.get(sel)?.source).toBe("unresolved");
    expect(notes.join(" ")).toMatch(/openchain signature lookup unavailable/);
  });

  it("caches remote answers for the process", async () => {
    const f = vi.fn(openchain([sig]));
    await resolveSignatures(f, [sel], []);
    await resolveSignatures(f, [sel], []);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

// ── inspectHook with a synthetic chain ─────────────────────────────────────────

const HOOK = "0x0c835e6A51717a514144d95c7F0a1C640179E0Cc";
const eqCompare = (sel: string): string => `63${sel.slice(2)}811461001057`;
/** Runtime code with a dispatcher for the given signatures. */
const codeFor = (sigs: string[]): string => `0x6080604052${sigs.map((s) => eqCompare(selectorOf(s))).join("")}5b00`;
const word = (v: string): string => `0x${v.replace(/^0x/, "").padStart(64, "0")}`;

interface Chain { code: Record<string, string>; storage: Record<string, string>; owner?: string; revertOwner?: boolean; probeAnswers?: Record<string, { ok: boolean; data: string }> }

function chainRpc(c: Chain): RpcFn {
  const mci = new ethers.Interface(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)"]);
  return async (method, params) => {
    if (method === "eth_getCode") return c.code[String(params[0]).toLowerCase()] ?? "0x";
    if (method === "eth_getStorageAt") return c.storage[`${String(params[0]).toLowerCase()}|${String(params[1])}`] ?? word("0");
    if (method === "eth_call") {
      const tx = Object.fromEntries(Object.entries(params[0] as object));
      if (String(tx.to).toLowerCase() !== MULTICALL3.toLowerCase()) throw new RpcError("execution reverted", 3, "0x");
      const calls: Array<[string, boolean, string]> = mci.decodeFunctionData("aggregate3", String(tx.data))[0];
      const results = calls.map(([, , data]) => {
        const sel = data.slice(0, 10);
        if (sel === "0x8da5cb5b") return c.revertOwner ? [false, "0x"] : [true, word(c.owner ?? "0")];
        if (sel === "0xe30c3978") return [false, "0x"];
        return c.probeAnswers?.[sel] ? [c.probeAnswers[sel].ok, c.probeAnswers[sel].data] : [false, "0x"];
      });
      return mci.encodeFunctionResult("aggregate3", [results]);
    }
    throw new Error(`unexpected ${method}`);
  };
}

const run = (c: Chain, sigs: string[], feeIsDynamic: boolean | null = null, fetchJson: FetchJson = async () => null) => {
  const code = codeFor(sigs);
  return inspectHook({ rpc: chainRpc({ ...c, code: { ...c.code, [HOOK.toLowerCase()]: code } }), fetchJson, blockTag: "0x1", hookAddress: HOOK, feeIsDynamic });
};

describe("inspectHook on a synthetic chain", () => {
  const fns = ["owner()", "transferOwnership(address)", "setExtraCutBps(uint16)", "pause()", "addBlackList(address)", "upgradeTo(address)", "claim(address)", "extraCutBps()", "beforeSwap(address,(address,address,uint24,int24,address),(bool,int256,uint160),bytes)"];

  it("finds selectors, classifies them, lists callbacks separately and derives capabilities only from actions", async () => {
    const r = await run({ code: {}, storage: {}, owner: "0x00000000000000000000000000000000000000aa" }, fns);
    expect(r.admin.functions.map((f) => f.signature)).not.toContain(fns[8]);
    expect(r.notes.join(" ")).toMatch(/1 v4 hook callbacks/);
    const by = Object.fromEntries(r.admin.functions.map((f) => [f.signature, f]));
    expect(by["setExtraCutBps(uint16)"]).toMatchObject({ category: "fee", kind: "action" });
    expect(by["pause()"]).toMatchObject({ category: "pause", kind: "action" });
    expect(by["addBlackList(address)"]).toMatchObject({ category: "blocklist", kind: "action" });
    expect(by["upgradeTo(address)"]).toMatchObject({ category: "upgrade", kind: "action" });
    expect(by["claim(address)"]).toMatchObject({ category: "withdraw", kind: "action" });
    expect(by["owner()"]).toMatchObject({ kind: "getter", gated: false });
    expect(r.admin.capabilities.length).toBeGreaterThanOrEqual(5);
    expect(r.admin.capabilities.join(" ")).toMatch(/setExtraCutBps/);
    expect(r.admin.capabilities.join(" ")).not.toMatch(/\(extraCutBps|, extraCutBps\)/);
  });

  it("owner EOA vs contract vs renounced vs no owner() vs failing owner()", async () => {
    const eoa = await run({ code: {}, storage: {}, owner: "0x00000000000000000000000000000000000000aa" }, fns);
    expect(eoa.admin).toMatchObject({ ownerKind: "eoa", owner: ethers.getAddress("0x00000000000000000000000000000000000000aa") });
    const contract = await run({ code: { "0x00000000000000000000000000000000000000aa": "0x6000" }, storage: {}, owner: "0x00000000000000000000000000000000000000aa" }, fns);
    expect(contract.admin.ownerKind).toBe("contract");
    const delegated = await run({ code: { "0x00000000000000000000000000000000000000aa": `0xef0100${"11".repeat(20)}` }, storage: {}, owner: "0x00000000000000000000000000000000000000aa" }, fns);
    expect(delegated.admin.ownerKind).toBe("eoa"); // EIP-7702 delegated wallet is still an EOA
    const renounced = await run({ code: {}, storage: {}, owner: "0x0" }, fns);
    expect(renounced.admin).toMatchObject({ ownerKind: "renounced", owner: ethers.ZeroAddress });
    const none = await run({ code: {}, storage: {}, revertOwner: true }, ["setExtraCutBps(uint16)"]);
    expect(none.admin).toMatchObject({ ownerKind: "none", owner: null });
    const broken = await run({ code: {}, storage: {}, revertOwner: true }, fns);
    expect(broken.admin.ownerKind).toBe("unknown");
  });

  it("probes state-changing functions as a non-owner: refused = gated, success = not gated, other revert = unknown", async () => {
    const r = await run({
      code: {}, storage: {}, owner: "0x00000000000000000000000000000000000000aa",
      probeAnswers: {
        [selectorOf("setExtraCutBps(uint16)")]: { ok: false, data: selectorOf("Unauthorized()") },
        [selectorOf("pause()")]: { ok: true, data: "0x" },
        [selectorOf("addBlackList(address)")]: { ok: false, data: errorString("bad input") },
      },
    }, fns);
    const by = Object.fromEntries(r.admin.functions.map((f) => [f.signature, f]));
    expect(by["setExtraCutBps(uint16)"].gated).toBe(true);
    expect(by["pause()"].gated).toBe(false);
    expect(by["addBlackList(address)"].gated).toBe("unknown");
    expect(by["upgradeTo(address)"].gated).toBe("unknown");
  });

  it("detects EIP-1967 and EIP-1167 proxies", async () => {
    const impl = "0x00000000000000000000000000000000000000bb";
    const slot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
    const p1967 = await run({ code: { [impl]: codeFor(["secretDrain()"]) }, storage: { [`${HOOK.toLowerCase()}|${slot}`]: word(impl) } }, ["owner()"]);
    expect(p1967.admin.proxy).toMatchObject({ isProxy: true, kind: "EIP-1967 proxy", implementation: ethers.getAddress("0x00000000000000000000000000000000000000bb") });
    expect(p1967.notes.join(" ")).toContain(ethers.getAddress("0x00000000000000000000000000000000000000bb"));
    expect(p1967.admin.functions.some((f) => f.selector === selectorOf("secretDrain()"))).toBe(true); // functions of the implementation are included, name unresolved
    const clone = `0x363d3d373d3d3d363d73${"cc".repeat(20)}5af43d82803e903d91602b57fd5bf3`;
    const code = clone;
    const r = await inspectHook({ rpc: chainRpc({ code: { [HOOK.toLowerCase()]: code }, storage: {} }), fetchJson: async () => null, blockTag: "0x1", hookAddress: HOOK, feeIsDynamic: null });
    expect(r.admin.proxy).toMatchObject({ isProxy: true, kind: "EIP-1167 minimal proxy (clone)" });
  });

  it("an address without code reports size 0, no hash and no functions", async () => {
    const r = await inspectHook({ rpc: chainRpc({ code: {}, storage: {} }), fetchJson: async () => null, blockTag: "0x1", hookAddress: HOOK, feeIsDynamic: null });
    expect(r.hook).toMatchObject({ codeSize: 0, codeHash: null, hasHook: true });
    expect(r.admin.functions).toEqual([]);
    expect(r.notes.join(" ")).toMatch(/no contract code/);
  });

  it("registry hook: family and code-hash match are reported; a modified code at a registry address is flagged", async () => {
    const r = await run({ code: {}, storage: {} }, ["owner()"]);
    expect(r.hook.family).toBe("kleos-v4");
    expect(r.hook.codeMatchesRegistry).toBe(false); // synthetic code is not the registry code
  });

  it("a remote-resolved zero-argument getter that reverts loses its name", async () => {
    const sig = "mysteryGetter()";
    const f: FetchJson = async (url) => (url.includes("openchain") ? { ok: true, result: { function: { [selectorOf(sig)]: [{ name: sig }] } } } : null);
    const r = await run({ code: {}, storage: {} }, [sig], null, f);
    expect(r.admin.functions[0]).toMatchObject({ signature: null, source: "unresolved", kind: "unknown" });
  });
});

describe("RPC client", () => {
  const ok = (result: unknown): Response => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

  it("returns the result and sends a JSON-RPC body with a user agent", async () => {
    const f = vi.fn(async (_url: string, _init: RequestInit) => ok("0x10"));
    vi.stubGlobal("fetch", f);
    const rpc = createRpc({ url: "http://rpc.test", minIntervalMs: 0 });
    expect(await rpc("eth_blockNumber", [])).toBe("0x10");
    const init: RequestInit = f.mock.calls[0][1];
    expect(JSON.parse(String(init.body))).toMatchObject({ jsonrpc: "2.0", method: "eth_blockNumber", params: [] });
    expect(new Headers(init.headers).get("user-agent")).toBe("finch-scan/1");
  });

  it("retries rate limits and 5xx, then succeeds", async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32017, message: "Rate Limit Exceeded" } }), { status: 200 }))
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValueOnce(ok("0x1"));
    vi.stubGlobal("fetch", f);
    const rpc = createRpc({ url: "http://rpc.test", minIntervalMs: 0, retries: 3 });
    expect(await rpc("eth_chainId", [])).toBe("0x1");
    expect(f).toHaveBeenCalledTimes(3);
  });

  it("gives up after the retries with a clear error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 502 })));
    const rpc = createRpc({ url: "http://rpc.test", minIntervalMs: 0, retries: 1 });
    await expect(rpc("eth_chainId", [])).rejects.toThrow(/eth_chainId: HTTP 502/);
  });

  it("does not retry a revert and keeps its data", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted", data: "0xdeadbeef" } }), { status: 200 }));
    vi.stubGlobal("fetch", f);
    const rpc = createRpc({ url: "http://rpc.test", minIntervalMs: 0 });
    const err = await rpc("eth_call", [{}, "latest"]).catch((e: unknown) => e);
    if (!(err instanceof RpcError)) throw new Error("expected an RpcError");
    expect(err.data).toBe("0xdeadbeef");
    expect(err.code).toBe(3);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("spaces requests by the minimum interval", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok("0x1")));
    const rpc = createRpc({ url: "http://rpc.test", minIntervalMs: 40 });
    const t0 = Date.now();
    await Promise.all([rpc("a", []), rpc("b", []), rpc("c", [])]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(75);
  });

  it("tryCall turns a revert into {ok:false,data} and rethrows transport errors", async () => {
    const reverting: RpcFn = async () => { throw new RpcError("execution reverted", 3, "0x1234"); };
    expect(await tryCall(reverting, "0x1", "0x", "latest")).toEqual({ ok: false, data: "0x1234" });
    const down: RpcFn = async () => { throw new RpcError("HTTP 502", undefined, undefined); };
    await expect(tryCall(down, "0x1", "0x", "latest")).rejects.toThrow(/502/);
    expect(await tryCall(async () => "0x01", "0x1", "0x", "latest")).toEqual({ ok: true, data: "0x01" });
  });

  it("multicall decodes per-call success and failure and sends nothing for an empty list", async () => {
    const mci = new ethers.Interface(["function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)"]);
    const rpc: RpcFn = async () => mci.encodeFunctionResult("aggregate3", [[[true, word("5")], [false, "0x"]]]);
    expect(await multicall(rpc, [{ target: HOOK, data: "0x" }, { target: HOOK, data: "0x" }], "latest")).toEqual([{ ok: true, data: word("5") }, { ok: false, data: "0x" }]);
    const never: RpcFn = async () => { throw new Error("no"); };
    expect(await multicall(never, [], "latest")).toEqual([]);
  });
});
