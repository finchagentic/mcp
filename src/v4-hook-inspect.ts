// Generic inspection of a v4 hook contract on any chain: runtime code (size, hash, risky opcodes, dispatcher selectors),
// permission bits, proxy slots, signature resolution (built-in database, then openchain / 4byte, every candidate verified by
// hashing), owner state and an access probe of the state-changing functions. Nothing here needs a pool; it works for any hook address.

import { ethers } from "ethers";
import { BUILTIN_BY_SELECTOR } from "./data/v4-hook-signatures.js";
import { familyByHook, type HookFamily } from "./data/v4-hook-families.js";
import {
  categoriseFunction, decodeHookAddress, describeCapabilities, functionKind, normAddress, scanRuntimeCode, selectorOf, type CodeScan,
} from "./v4-hook-core.js";
import { hexResult, multicall, RpcError, type FetchJson, type RpcFn } from "./v4-hook-io.js";
import type { HookFunction, HookScanAdmin, HookScanHook, OwnerKind } from "./v4-hook-schema.js";
import { z } from "zod";

const EIP1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const EIP1967_ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
const EIP1967_BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";
const MINIMAL_PROXY = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/;
const EIP7702_PREFIX = "0xef0100";
const OWNER_SELECTOR = "0x8da5cb5b";
const PENDING_OWNER_SELECTOR = "0xe30c3978";
const PROBE_PLACEHOLDER_ADDRESS = "0x000000000000000000000000000000000000dEaD";
/** Upper bound of access probes per scan (each is one entry of a single Multicall3 eth_call). */
const MAX_PROBES = 60;
const OPENCHAIN = "https://api.openchain.xyz/signature-database/v1/lookup";
const FOURBYTE = "https://www.4byte.directory/api/v1/signatures/";
const MAX_FOURBYTE_LOOKUPS = 25;

export interface InspectedHook {
  hook: HookScanHook;
  admin: HookScanAdmin;
  family: HookFamily | undefined;
  scan: CodeScan | null;
  code: string;
  notes: string[];
  sources: string[];
}

export interface InspectInput {
  rpc: RpcFn;
  fetchJson: FetchJson;
  blockTag: string;
  hookAddress: string;
  feeIsDynamic: boolean | null;
  /** Pool id used as the `bytes32` placeholder in access probes, when a pool is known. */
  poolId?: string;
}

const AddressWord = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

function wordToAddress(word: string): string | null {
  const parsed = AddressWord.safeParse(word);
  if (!parsed.success) return null;
  const top = BigInt(`0x${word.slice(2, 26)}`);
  if (top !== 0n) return null;
  return normAddress(`0x${word.slice(26)}`);
}

// ── signature resolution ─────────────────────────────────────────────────────

const OpenchainReply = z.object({
  ok: z.boolean().optional(),
  result: z.object({ function: z.record(z.string(), z.array(z.object({ name: z.string() })).nullable()).optional() }).optional(),
});
const FourByteReply = z.object({ results: z.array(z.object({ text_signature: z.string() })).optional() });

export interface ResolvedSignature { signature: string | null; source: HookFunction["source"] }
const remoteCache = new Map<string, ResolvedSignature>();
export function clearSignatureCache(): void { remoteCache.clear(); }

/** Keeps only candidates whose keccak selector equals the requested one (a database entry can never lie about the selector, only about the name). */
function verifiedCandidates(selector: string, names: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  for (const n of names) if (/^[A-Za-z_$][\w$]*\(.*\)$/.test(n) && selectorOf(n) === selector && !out.includes(n)) out.push(n);
  return out;
}

/** Ambiguous when several verified candidates have different function names (a selector collision or spam entries): then the name is withheld. */
function pickUnambiguous(candidates: ReadonlyArray<string>): string | null {
  if (candidates.length === 0) return null;
  const names = new Set(candidates.map((c) => c.slice(0, c.indexOf("("))));
  return names.size === 1 ? candidates[0] : null;
}

export async function resolveSignatures(fetchJson: FetchJson, selectors: ReadonlyArray<string>, notes: string[]): Promise<Map<string, ResolvedSignature>> {
  const out = new Map<string, ResolvedSignature>();
  const unresolved: string[] = [];
  for (const s of selectors) {
    const builtin = BUILTIN_BY_SELECTOR.get(s);
    if (builtin) { out.set(s, { signature: builtin, source: "builtin" }); continue; }
    const cached = remoteCache.get(s);
    if (cached) { out.set(s, cached); continue; }
    unresolved.push(s);
  }
  if (unresolved.length === 0) return out;
  try {
    for (let i = 0; i < unresolved.length; i += 40) {
      const chunk = unresolved.slice(i, i + 40);
      const raw = await fetchJson(`${OPENCHAIN}?function=${chunk.join(",")}&filter=true`);
      const parsed = OpenchainReply.safeParse(raw);
      const table = parsed.success ? parsed.data.result?.function ?? {} : {};
      for (const s of chunk) {
        const names = (table[s] ?? []).map((x) => x.name);
        const sig = pickUnambiguous(verifiedCandidates(s, names));
        if (sig) { const r: ResolvedSignature = { signature: sig, source: "openchain" }; out.set(s, r); remoteCache.set(s, r); }
      }
    }
  } catch (e) {
    notes.push(`openchain signature lookup unavailable (${e instanceof Error ? e.message.slice(0, 80) : "error"}); some selectors stay unresolved.`);
  }
  const still = unresolved.filter((s) => !out.has(s)).slice(0, MAX_FOURBYTE_LOOKUPS);
  for (const s of still) {
    try {
      const parsed = FourByteReply.safeParse(await fetchJson(`${FOURBYTE}?hex_signature=${s}`));
      const sig = parsed.success ? pickUnambiguous(verifiedCandidates(s, (parsed.data.results ?? []).map((x) => x.text_signature))) : null;
      if (sig) { const r: ResolvedSignature = { signature: sig, source: "4byte" }; out.set(s, r); remoteCache.set(s, r); }
    } catch { break; }
  }
  for (const s of unresolved) if (!out.has(s)) out.set(s, { signature: null, source: "unresolved" });
  return out;
}

// ── access probe ─────────────────────────────────────────────────────────────

const ACCESS_ERROR_NAMES = [
  "Unauthorized()", "NotOwner()", "OnlyOwner()", "NotAuthorized()", "NotAdmin()", "OnlyAdmin()", "NotCreator()", "OnlyCreator()", "NotPlatform()",
  "OnlyPlatform()", "NotPoolManager()", "OnlyPoolManager()", "CallerNotOwner()", "NotAllowed()", "Forbidden()", "AccessDenied()", "OnlyFactory()",
  "NotFactory()", "OnlyLauncher()", "NotLauncher()", "OnlyGovernance()", "NotGovernance()", "OnlyRegistry()", "OnlyCreatorOrOwner()", "NotOperator()",
  "OwnableUnauthorizedAccount(address)", "OwnableInvalidOwner(address)", "AccessControlUnauthorizedAccount(address,bytes32)",
];
const ACCESS_ERROR_SELECTORS: Record<string, true> = Object.fromEntries(ACCESS_ERROR_NAMES.map((n) => [selectorOf(n), true as const]));
const ERROR_STRING_SELECTOR = "0x08c379a0";
const ACCESS_TEXT = /(only|not).{0,24}(owner|admin|creator|platform|authori[sz]ed|manager|factory|launcher|governance|operator|registry)|unauthori[sz]ed|forbidden|access denied|caller is not|not allowed|permission/i;

/** true = the revert is an access-control refusal. */
export function isAccessRevert(data: string): boolean {
  if (data.length < 10) return false;
  const sel = data.slice(0, 10).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ACCESS_ERROR_SELECTORS, sel)) return true;
  if (sel === ERROR_STRING_SELECTOR) {
    try {
      const [msg] = ethers.AbiCoder.defaultAbiCoder().decode(["string"], `0x${data.slice(10)}`);
      return ACCESS_TEXT.test(String(msg));
    } catch { return false; }
  }
  return false;
}

/** Encodes placeholder arguments for a signature; null when it has a tuple/array argument (not probed, gated stays unknown). */
export function placeholderCalldata(signature: string, poolId: string | undefined): string | null {
  const inner = signature.slice(signature.indexOf("(") + 1, -1);
  if (inner.includes("(") || inner.includes("[")) return null;
  const types = inner === "" ? [] : inner.split(",");
  const values: unknown[] = [];
  for (const t of types) {
    if (t === "address") values.push(PROBE_PLACEHOLDER_ADDRESS);
    else if (t === "bool") values.push(false);
    else if (t === "bytes32") values.push(poolId ?? ethers.id("finch-probe"));
    else if (/^u?int\d*$/.test(t)) values.push(1);
    else if (t === "bytes") values.push("0x");
    else if (t === "string") values.push("");
    else return null;
  }
  try { return ethers.Interface.from([`function ${signature}`]).encodeFunctionData(signature.slice(0, signature.indexOf("(")), values); } catch { return null; }
}

// ── proxy / owner ────────────────────────────────────────────────────────────

async function readProxy(rpc: RpcFn, address: string, code: string, blockTag: string): Promise<HookScanAdmin["proxy"]> {
  const clone = MINIMAL_PROXY.exec(code.toLowerCase());
  if (clone) return { isProxy: true, implementation: normAddress(`0x${clone[1]}`), kind: "EIP-1167 minimal proxy (clone)" };
  const read = async (slot: string): Promise<string | null> => {
    try { return wordToAddress(hexResult(await rpc("eth_getStorageAt", [address, slot, blockTag]), "eth_getStorageAt")); } catch { return null; }
  };
  const [impl, admin, beacon] = await Promise.all([read(EIP1967_IMPL_SLOT), read(EIP1967_ADMIN_SLOT), read(EIP1967_BEACON_SLOT)]);
  const nz = (a: string | null): string | undefined => (a !== null && BigInt(a) !== 0n ? a : undefined);
  if (nz(impl)) return { isProxy: true, implementation: nz(impl), admin: nz(admin), kind: "EIP-1967 proxy" };
  if (nz(beacon)) return { isProxy: true, kind: "EIP-1967 beacon proxy" };
  return { isProxy: false };
}

async function classifyOwner(rpc: RpcFn, blockTag: string, ownerResult: { ok: boolean; data: string }, hasOwnerSelector: boolean): Promise<{ owner: string | null; ownerKind: OwnerKind }> {
  if (!ownerResult.ok || ownerResult.data.length < 66) return { owner: null, ownerKind: hasOwnerSelector ? "unknown" : "none" };
  const owner = wordToAddress(ownerResult.data.slice(0, 66));
  if (owner === null) return { owner: null, ownerKind: "unknown" };
  if (BigInt(owner) === 0n) return { owner, ownerKind: "renounced" };
  const code = hexResult(await rpc("eth_getCode", [owner, blockTag]), "eth_getCode");
  return { owner, ownerKind: code === "0x" || code.toLowerCase().startsWith(EIP7702_PREFIX) ? "eoa" : "contract" };
}

// ── main ─────────────────────────────────────────────────────────────────────

export async function inspectHook(i: InspectInput): Promise<InspectedHook> {
  const notes: string[] = [];
  const sources: string[] = [];
  const address = normAddress(i.hookAddress);
  const decoded = decodeHookAddress(address, i.feeIsDynamic ?? true);
  const family = familyByHook(address);
  const code = hexResult(await i.rpc("eth_getCode", [address, i.blockTag]), "eth_getCode").toLowerCase();
  const codeBytes = (code.length - 2) / 2;
  const codeHash = codeBytes > 0 ? ethers.keccak256(code) : null;
  sources.push(`rpc eth_getCode ${address}`);

  const base = { address, hasHook: true, family: family?.id ?? null, codeMatchesRegistry: family && codeHash ? codeHash.toLowerCase() === family.codeHash.toLowerCase() : null };
  const emptyAdmin: HookScanAdmin = { owner: null, ownerKind: "unknown", proxy: { isProxy: false }, functions: [], capabilities: [] };
  if (codeBytes === 0) {
    notes.push("There is no contract code at the hook address: the PoolManager would revert any call into it.");
    return {
      hook: { ...base, codeSize: 0, codeHash: null, permissions: decoded.permissions, active: decoded.active, canTakeSwapCut: decoded.canTakeSwapCut, canInterceptSwaps: decoded.canInterceptSwaps, addressBitsValid: decoded.addressBitsValid, codeFlags: { delegatecall: false, selfdestruct: false, create: false, callcode: false } },
      admin: { ...emptyAdmin, ownerKind: "none" }, family, scan: null, code, notes, sources,
    };
  }

  const scan = scanRuntimeCode(code);
  const proxy = await readProxy(i.rpc, address, code, i.blockTag);
  let selectors = scan.selectors;
  if (proxy.isProxy && proxy.implementation) {
    const implCode = hexResult(await i.rpc("eth_getCode", [proxy.implementation, i.blockTag]), "eth_getCode").toLowerCase();
    if (implCode.length > 2) {
      const implScan = scanRuntimeCode(implCode);
      selectors = [...new Set([...scan.selectors, ...implScan.selectors])];
      notes.push(`Functions were also read from the implementation ${proxy.implementation} (${(implCode.length - 2) / 2} bytes); the logic can be replaced by whoever controls the proxy.`);
    }
  }
  if (scan.embeddedSelectors.length) notes.push(`The code embeds a second contract (${scan.embeddedSelectors.length} further selectors, e.g. a token the hook deploys); those are not attributed to the hook.`);

  // signatures + classification
  const resolved = await resolveSignatures(i.fetchJson, selectors, notes);
  if ([...resolved.values()].some((r) => r.source === "openchain")) sources.push("openchain.xyz signature database (candidates verified by keccak)");
  if ([...resolved.values()].some((r) => r.source === "4byte")) sources.push("4byte.directory (candidates verified by keccak)");

  const callbacks = selectors.filter((s) => functionKind(resolved.get(s)?.signature ?? null) === "callback").length;
  let functions: HookFunction[] = selectors.map((selector) => {
    const r = resolved.get(selector) ?? { signature: null, source: "unresolved" as const };
    return { selector, signature: r.signature, source: r.source, category: categoriseFunction(r.signature), kind: functionKind(r.signature), gated: "unknown" as const };
  }).filter((f) => f.kind !== "callback");
  if (callbacks) notes.push(`${callbacks} v4 hook callbacks (beforeSwap, afterSwap, ...) are only callable by the PoolManager and are described by the permission bits, not listed as functions.`);

  // owner + one multicall that also probes zero-argument remote getters and every action function as a non-owner caller (msg.sender = Multicall3)
  const ownerSel = selectors.includes(OWNER_SELECTOR);
  const probes = functions
    .filter((f) => f.signature !== null && (f.kind === "action" || f.kind === "unknown" || (f.source !== "builtin" && f.kind === "getter" && f.signature.endsWith("()"))))
    .slice(0, MAX_PROBES)
    .map((f) => ({ f, data: placeholderCalldata(f.signature as string, i.poolId) }))
    .filter((p): p is { f: HookFunction; data: string } => p.data !== null);
  const calls = [
    { target: address, data: OWNER_SELECTOR }, { target: address, data: PENDING_OWNER_SELECTOR },
    ...probes.map((p) => ({ target: address, data: p.data })),
  ];
  let results: Array<{ ok: boolean; data: string }> = [];
  try { results = await multicall(i.rpc, calls, i.blockTag); } catch (e) {
    notes.push(`access probe unavailable (${e instanceof RpcError ? e.message.slice(0, 80) : "error"}); gated stays unknown.`);
  }
  const ownerInfo = results.length ? await classifyOwner(i.rpc, i.blockTag, results[0], ownerSel) : { owner: null, ownerKind: (ownerSel ? "unknown" : "none") as OwnerKind };
  const pendingRaw = results[1]?.ok && results[1].data.length >= 66 ? wordToAddress(results[1].data.slice(0, 66)) : null;
  const pendingOwner = pendingRaw && BigInt(pendingRaw) !== 0n ? pendingRaw : null;

  const gatedBySelector = new Map<string, boolean | "unknown">();
  probes.forEach((p, idx) => {
    const r = results[idx + 2];
    if (!r) return;
    if (r.ok) gatedBySelector.set(p.f.selector, false);
    else gatedBySelector.set(p.f.selector, isAccessRevert(r.data) ? true : "unknown");
  });
  // a zero-argument getter named by a remote database must answer; if the probe reverted its name is not trusted and is withheld
  functions = functions.map((f) => {
    const g = gatedBySelector.get(f.selector);
    if (f.kind === "getter") {
      if (f.source !== "builtin" && g !== undefined && g !== false) return { ...f, signature: null, source: "unresolved" as const, category: "other" as const, kind: "unknown" as const, gated: "unknown" as const };
      return { ...f, gated: false };
    }
    return g === undefined ? f : { ...f, gated: g };
  });

  const admin: HookScanAdmin = {
    owner: ownerInfo.owner, ownerKind: ownerInfo.ownerKind, ...(pendingOwner ? { pendingOwner } : {}),
    proxy, functions, capabilities: describeCapabilities(functions),
  };

  return {
    hook: {
      ...base, codeSize: codeBytes, codeHash, permissions: decoded.permissions, active: decoded.active, canTakeSwapCut: decoded.canTakeSwapCut,
      canInterceptSwaps: decoded.canInterceptSwaps, addressBitsValid: decoded.addressBitsValid, codeFlags: scan.flags,
    },
    admin, family, scan, code, notes, sources,
  };
}
