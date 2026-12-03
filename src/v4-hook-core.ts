// Pure building blocks of the Uniswap v4 hook scan: no network, no clock, no env.
//   - permission bits decoded from a hook address (v4-core Hooks.sol, low 14 bits)
//   - pool key / id proof (keccak256(abi.encode(key)))
//   - dispatcher selector extraction from runtime bytecode (PUSH4 + EQ scan, embedded-code split)
//   - function categories and plain-words capabilities
//   - fee maths: round-trip cost vs hook fee vs price impact
//   - rule-based findings
// Everything here is deterministic and covered by golden-vector tests (test/v4-hook-core.test.ts).

import { ethers } from "ethers";
import { poolIdOf, type PoolKey } from "./launchpad-v4.js";
import { KNOWN_READ_ONLY } from "./data/v4-hook-signatures.js";
import type {
  FunctionCategory, HookFunction, HookPermissionName, HookPermissions, HookScanAdmin, HookScanFees, HookScanFinding, HookScanHook,
  HookScanPool, HookScanRoundTrip,
} from "./v4-hook-schema.js";

// ── permission bits ──────────────────────────────────────────────────────────

/** Bit positions of Uniswap v4 `Hooks.sol` (BEFORE_INITIALIZE = 1<<13 ... AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA = 1<<0). */
export const HOOK_PERMISSION_BITS: ReadonlyArray<readonly [HookPermissionName, number]> = [
  ["beforeInitialize", 13], ["afterInitialize", 12],
  ["beforeAddLiquidity", 11], ["afterAddLiquidity", 10],
  ["beforeRemoveLiquidity", 9], ["afterRemoveLiquidity", 8],
  ["beforeSwap", 7], ["afterSwap", 6],
  ["beforeDonate", 5], ["afterDonate", 4],
  ["beforeSwapReturnsDelta", 3], ["afterSwapReturnsDelta", 2],
  ["afterAddLiquidityReturnsDelta", 1], ["afterRemoveLiquidityReturnsDelta", 0],
];
export const ALL_HOOK_MASK = (1 << 14) - 1;
export const DYNAMIC_FEE_FLAG = 0x800000;
export const MAX_LP_FEE_PIPS = 1_000_000;

export interface DecodedHookAddress {
  /** The low 14 bits of the address. */
  bits: number;
  permissions: HookPermissions;
  /** Names of the permissions that are set, in bit order (13 -> 0). */
  active: HookPermissionName[];
  canTakeSwapCut: boolean;
  canInterceptSwaps: boolean;
  /** v4-core `Hooks.isValidHookAddress`: a *ReturnsDelta bit needs its base bit, and a flagless hook needs a dynamic fee. */
  addressBitsValid: boolean;
}

export function isDynamicFee(fee: number): boolean {
  return (fee & DYNAMIC_FEE_FLAG) !== 0;
}

export function decodeHookAddress(hook: string, feeIsDynamic = false): DecodedHookAddress {
  if (!/^0x[0-9a-fA-F]{40}$/.test(hook)) throw new Error("hook must be a 0x address (40 hex chars).");
  const bits = Number(BigInt(hook) & BigInt(ALL_HOOK_MASK));
  const flags = Object.fromEntries(HOOK_PERMISSION_BITS.map(([name, bit]) => [name, (bits & (1 << bit)) !== 0]));
  const permissions: HookPermissions = {
    beforeInitialize: flags.beforeInitialize, afterInitialize: flags.afterInitialize,
    beforeAddLiquidity: flags.beforeAddLiquidity, afterAddLiquidity: flags.afterAddLiquidity,
    beforeRemoveLiquidity: flags.beforeRemoveLiquidity, afterRemoveLiquidity: flags.afterRemoveLiquidity,
    beforeSwap: flags.beforeSwap, afterSwap: flags.afterSwap,
    beforeDonate: flags.beforeDonate, afterDonate: flags.afterDonate,
    beforeSwapReturnsDelta: flags.beforeSwapReturnsDelta, afterSwapReturnsDelta: flags.afterSwapReturnsDelta,
    afterAddLiquidityReturnsDelta: flags.afterAddLiquidityReturnsDelta, afterRemoveLiquidityReturnsDelta: flags.afterRemoveLiquidityReturnsDelta,
  };
  const active = HOOK_PERMISSION_BITS.filter(([name]) => permissions[name]).map(([name]) => name);
  const deltaBitsHaveBase =
    (!permissions.beforeSwapReturnsDelta || permissions.beforeSwap) &&
    (!permissions.afterSwapReturnsDelta || permissions.afterSwap) &&
    (!permissions.afterAddLiquidityReturnsDelta || permissions.afterAddLiquidity) &&
    (!permissions.afterRemoveLiquidityReturnsDelta || permissions.afterRemoveLiquidity);
  return {
    bits, permissions, active,
    canTakeSwapCut: permissions.beforeSwapReturnsDelta || permissions.afterSwapReturnsDelta,
    canInterceptSwaps: permissions.beforeSwap || permissions.afterSwap,
    addressBitsValid: deltaBitsHaveBase && (bits !== 0 || feeIsDynamic),
  };
}

/** The permissions of "no hook": everything false. */
export function emptyPermissions(): HookPermissions {
  return decodeHookAddress(ethers.ZeroAddress, true).permissions;
}

// ── pool key proof ───────────────────────────────────────────────────────────

export type { PoolKey };

/** Normalises an address of any case to its checksummed form (ethers rejects mixed-case with a wrong checksum). */
export function normAddress(a: string): string {
  return ethers.getAddress(a.toLowerCase());
}

export function normKey(k: PoolKey): PoolKey {
  return { currency0: normAddress(k.currency0), currency1: normAddress(k.currency1), fee: k.fee, tickSpacing: k.tickSpacing, hooks: normAddress(k.hooks) };
}

/** keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks)), computed from the normalised key. */
export function poolIdOfKey(k: PoolKey): string {
  return poolIdOf(normKey(k));
}

/** The proof: a rebuilt key is accepted only when its hash equals the pool id (case-insensitive hex compare). */
export function keyMatchesPoolId(k: PoolKey, poolId: string): boolean {
  return poolIdOfKey(k).toLowerCase() === poolId.toLowerCase();
}

// ── bytecode: dispatcher selectors and risky opcodes ─────────────────────────

const OP = { PUSH0: 0x5f, PUSH1: 0x60, PUSH4: 0x63, PUSH32: 0x7f, EQ: 0x14, SUB: 0x03, XOR: 0x18, JUMP: 0x56, JUMPI: 0x57, CREATE: 0xf0, CALLCODE: 0xf2, DELEGATECALL: 0xf4, CREATE2: 0xf5, SELFDESTRUCT: 0xff } as const;
/** A real dispatcher compare is `PUSH4 sel ... EQ|SUB|XOR ... JUMPI`; PUSH4 constants that never reach a compare are masks / error selectors. */
const COMPARE_LOOKAHEAD = 4;
/** Two compares further apart than this many bytes of code do not belong to the same dispatcher (an embedded contract's own dispatcher). */
const DISPATCHER_GAP_BYTES = 4096;

export interface CodeScan {
  /** Selectors of the contract's own dispatcher, in code order. */
  selectors: string[];
  /** Selectors found in a second, distant dispatcher: code the contract embeds (e.g. a token it deploys). Not attributed to the contract. */
  embeddedSelectors: string[];
  flags: { delegatecall: boolean; selfdestruct: boolean; create: boolean; callcode: boolean };
}

interface Op { pc: number; op: number; data?: string }

function walkOpcodes(codeHex: string): Op[] {
  if (!/^0x([0-9a-fA-F]{2})*$/.test(codeHex)) throw new Error("bytecode must be 0x-prefixed hex with an even number of digits.");
  const hex = codeHex.slice(2);
  const ops: Op[] = [];
  let i = 0;
  while (i < hex.length / 2) {
    const op = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (op >= OP.PUSH1 && op <= OP.PUSH32) {
      const n = op - OP.PUSH1 + 1;
      ops.push({ pc: i, op, data: hex.slice((i + 1) * 2, (i + 1 + n) * 2) });
      i += 1 + n;
    } else {
      ops.push({ pc: i, op });
      i += 1;
    }
  }
  return ops;
}

/** Walks the opcodes (skipping PUSH data, so data bytes are never mistaken for opcodes) and extracts dispatcher selectors and risky opcodes. */
export function scanRuntimeCode(codeHex: string): CodeScan {
  const ops = walkOpcodes(codeHex);
  const flags = { delegatecall: false, selfdestruct: false, create: false, callcode: false };
  const hits: Array<{ sel: string; pc: number }> = [];
  for (let k = 0; k < ops.length; k++) {
    const o = ops[k];
    if (o.op === OP.DELEGATECALL) flags.delegatecall = true;
    else if (o.op === OP.SELFDESTRUCT) flags.selfdestruct = true;
    else if (o.op === OP.CREATE || o.op === OP.CREATE2) flags.create = true;
    else if (o.op === OP.CALLCODE) flags.callcode = true;
    if (o.op !== OP.PUSH4 || o.data === undefined || o.data.length !== 8 || o.data === "ffffffff") continue;
    for (let j = k + 1; j < Math.min(k + 1 + COMPARE_LOOKAHEAD, ops.length); j++) {
      const n = ops[j].op;
      if (n === OP.JUMPI || n === OP.JUMP) break;
      if (n === OP.EQ || n === OP.SUB || n === OP.XOR) { hits.push({ sel: `0x${o.data.toLowerCase()}`, pc: o.pc }); break; }
    }
  }
  const own: string[] = [];
  const embedded: string[] = [];
  let embeddedFrom = -1;
  for (let i = 0; i < hits.length; i++) {
    if (embeddedFrom < 0 && i > 0 && hits[i].pc - hits[i - 1].pc > DISPATCHER_GAP_BYTES) embeddedFrom = i;
    const bucket = embeddedFrom >= 0 ? embedded : own;
    if (!own.includes(hits[i].sel) && !embedded.includes(hits[i].sel)) bucket.push(hits[i].sel);
  }
  return { selectors: own, embeddedSelectors: embedded, flags };
}

/** First four bytes of keccak256(signature), `0x`-prefixed lowercase. */
export function selectorOf(signature: string): string {
  return ethers.id(signature).slice(0, 10);
}

// ── function classification ──────────────────────────────────────────────────

/** v4 hook callbacks and the unlock callback: only the PoolManager calls them; they are listed by the permission bits, not as admin surface. */
const CALLBACK_NAMES: Record<string, true> = {
  beforeInitialize: true, afterInitialize: true, beforeAddLiquidity: true, afterAddLiquidity: true, beforeRemoveLiquidity: true,
  afterRemoveLiquidity: true, beforeSwap: true, afterSwap: true, beforeDonate: true, afterDonate: true, unlockCallback: true,
};

const CATEGORY_RULES: ReadonlyArray<readonly [FunctionCategory, RegExp]> = [
  ["upgrade", /^(upgrade|set(Implementation|Logic|Beacon)|initialize|reinitialize|proxiableUUID|changeAdmin|setProxyAdmin|migrate)/i],
  ["withdraw", /^(withdraw|sweep|collect|claim|harvest|rescue|skim|flush|drain|payout|redeem|recover|release)/i],
  ["blocklist", /(black|block(list)?|white|allowlist|deny|ban|bot|exempt|sniper|restrict)/i],
  ["pause", /(pause|unpause|freeze|halt|emergency|disable|enable|shutdown|killswitch|circuit|setTrading|tradingOpen)/i],
  ["ownership", /(owner|ownership|admin|governance|setCreator|proposeCreator|acceptCreator|transferCreator|authority|operator|guardian|role)/i],
  ["limits", /(max(wallet|tx|buy|sell|hold|amount|dev)|limit|cooldown|cap\b|minTick|maxTick|MAX_(WALLET|TX|DEV|SNIPE|EARLY)|snipe|antisnipe|window)/i],
  ["fee", /(fee|tax|cut|share|rate|bps|pips|royalt|spread|treasury|recipient|receiver|payee|beneficiar)/i],
  ["withdraw", /(withdraw|sweep|collect|claim|rescue|skim|harvest|flush|drain|payout|redeem|recover|release|take)/i],
];

export function categoriseFunction(signature: string | null): FunctionCategory {
  if (signature === null) return "other";
  const name = signature.split("(")[0];
  for (const [cat, re] of CATEGORY_RULES) if (re.test(name)) return cat;
  return "other";
}

const ACTION_PREFIX = /^(set|update|lower|raise|change|propose|accept|transfer|renounce|pause|unpause|freeze|withdraw|sweep|collect|claim|rescue|skim|harvest|flush|drain|upgrade|add|remove|block|unblock|ban|unban|allow|deny|configure|register|lock|seed|initialize|reinitialize|enable|disable|execute|buyback|payHolder|creditHolders|processBuyback|notify|mint|burn|migrate|exit|compound|sync|toggle|revoke|grant|renew|reset|push|pull|emergency|rescue|recover|release|settle|donate|take|swap|deposit|stake|unstake|approve)/;
const GETTER_PREFIX = /^(get|is|has|can|current|pending|quote|preview|view|check|owner$|supportsInterface|name$|symbol$|decimals$|totalSupply$|balanceOf$|allowance$)/;

/** Whether the name says the function reads or changes state. UPPER_CASE names are constants (getters). Callbacks are told apart first. */
export function functionKind(signature: string | null): HookFunction["kind"] {
  if (signature === null) return "unknown";
  const name = signature.split("(")[0];
  if (Object.prototype.hasOwnProperty.call(CALLBACK_NAMES, name)) return "callback";
  if (Object.prototype.hasOwnProperty.call(KNOWN_READ_ONLY, name)) return "getter";
  if (/^[A-Z][A-Z0-9_]*$/.test(name)) return "getter";
  if (GETTER_PREFIX.test(name)) return "getter";
  if (ACTION_PREFIX.test(name)) return "action";
  // zero-argument names that are plain nouns (poolManager(), launcher(), treasury()) are getters
  if (signature.endsWith("()")) return "getter";
  return "unknown";
}

// ── capabilities (plain words, only from found selectors) ────────────────────

const CAPABILITY_TEXT: Record<Exclude<FunctionCategory, "other">, string> = {
  fee: "has functions that change fee settings, fee recipients or fee shares",
  ownership: "has functions that move or hand over control (owner, creator or admin)",
  pause: "has functions that pause, freeze or switch parts of the contract on or off",
  upgrade: "has functions that initialise or swap the contract's logic (upgrade/initialize)",
  withdraw: "has functions that pay out or sweep funds held by the contract",
  limits: "has functions that set limits (max amount, cooldown, anti-snipe window)",
  blocklist: "has functions that block, allow or exempt addresses",
};

/** One sentence per category that has at least one state-changing function. It states what exists, never who may call it or whether it was used. */
export function describeCapabilities(functions: ReadonlyArray<HookFunction>): string[] {
  const out: string[] = [];
  const order: Array<Exclude<FunctionCategory, "other">> = ["fee", "ownership", "pause", "upgrade", "withdraw", "limits", "blocklist"];
  for (const cat of order) {
    const names = functions.filter((f) => f.category === cat && f.kind === "action" && f.signature !== null).map((f) => (f.signature as string).split("(")[0]);
    if (names.length) out.push(`The hook ${CAPABILITY_TEXT[cat]} (${[...new Set(names)].join(", ")}). Who may call them, and any limits, are set by the code and not visible from the function list.`);
  }
  return out;
}

// ── fee maths ────────────────────────────────────────────────────────────────

export function pipsToPct(pips: number): number {
  return pips / 10_000;
}
export function bpsToPct(bps: number): number {
  return bps / 100;
}

/** Fee charged over a buy then a sell, compounded: 1 - (1 - b)(1 - s), in percent. */
export function compoundFeePct(buyPct: number, sellPct: number): number {
  return Math.round((1 - (1 - buyPct / 100) * (1 - sellPct / 100)) * 100 * 1e8) / 1e8;
}

/** (in - back) / in as a percent from raw integer amounts, computed in bigint (micro-percent resolution) so 18-decimal amounts never lose precision. */
export function costPct(inRaw: bigint, backRaw: bigint): number {
  if (inRaw <= 0n) throw new Error("input amount must be positive.");
  const diff = (inRaw - backRaw) * 100_000_000n;
  const half = inRaw / 2n;
  return Number((diff >= 0n ? diff + half : diff - half) / inRaw) / 1_000_000;
}

export interface Decomposition { roundTripCostPct: number; hookFeePct: number | null; priceImpactPct: number | null; impactNote?: string }

/** Splits a quoted round-trip cost into the fees the pool/hook charges and the remainder (price impact). Unknown fee -> impact unknown, never guessed. */
export function decomposeRoundTrip(cost: number, feePct: number | null): Decomposition {
  if (feePct === null) return { roundTripCostPct: cost, hookFeePct: null, priceImpactPct: null };
  const rawImpact = Math.round((cost - feePct) * 1e6) / 1e6;
  if (rawImpact < 0) {
    return {
      roundTripCostPct: cost, hookFeePct: feePct, priceImpactPct: 0,
      impactNote: `The quoted cost (${cost.toFixed(4)}%) is ${rawImpact > -0.05 ? "marginally " : ""}below the fees read from the contract (${feePct.toFixed(4)}%)${rawImpact > -0.05 ? " (rounding, or LP-fee growth improving the sell leg)" : ": the fee read does not match what the quoter charged right now (a fee that changed, or fees not applied to this quote)"}. Price impact is shown as 0, not negative.`,
    };
  }
  return { roundTripCostPct: cost, hookFeePct: feePct, priceImpactPct: Math.max(0, rawImpact) };
}

/** Per-leg fee as a fraction of the quote, in percent, from the pool's LP-fee pips (a plain pool: both legs pay the pool fee). */
export function poolFeeRoundTripPct(pips: number): number {
  return compoundFeePct(pipsToPct(pips), pipsToPct(pips));
}

// ── findings ─────────────────────────────────────────────────────────────────

export const FEE_WARN_BPS = 500;
export const FEE_DANGER_BPS = 2500;
export const IMPACT_NOTICE_PP = 2;
export const IMPACT_WARN_PP = 5;
export const UNEXPLAINED_COST_PP = 1;
/** A round trip at the smallest size that already loses this much is reported as danger. */
export const SMALL_SIZE_LOSS_DANGER_PCT = 20;

export interface FindingInput {
  hook: HookScanHook;
  pool: HookScanPool | null;
  fees: HookScanFees;
  admin: HookScanAdmin;
  roundTrips: ReadonlyArray<HookScanRoundTrip>;
  familyKnown: boolean;
  /** true for hook-only scans (no pool, no round trip possible) */
  hookOnly: boolean;
  chainName: string;
  feesReadableOnChain: boolean;
  otherPoolCount: number;
}

const fmtPct = (n: number): string => `${n.toFixed(2)}%`;

export function buildFindings(i: FindingInput): HookScanFinding[] {
  const f: HookScanFinding[] = [];
  const add = (level: HookScanFinding["level"], code: string, text: string): void => { f.push({ level, code, text }); };
  const h = i.hook;

  if (!h.hasHook) {
    add("info", "NO_HOOK", i.pool
      ? `This pool has no hook: only the pool's own fee (${i.fees.poolFeePips !== undefined ? fmtPct(pipsToPct(i.fees.poolFeePips)) : "not read"}) applies, and nobody can change it.`
      : "There is no hook at this address.");
  } else {
    if (h.codeSize === 0) add("danger", "HOOK_HAS_NO_CODE", "There is no contract code at the hook address: the PoolManager reverts any call into a hook without code, so swaps through such a pool cannot execute.");
    if (!h.addressBitsValid) add("warning", "ADDRESS_BITS_INVALID", "The hook address bits are not a valid v4 permission set (a ReturnsDelta bit without its base bit, or no flags with a static fee). The PoolManager would refuse to initialise a pool with it.");
    if (h.canTakeSwapCut) {
      const which = [h.permissions.beforeSwapReturnsDelta ? "beforeSwapReturnsDelta" : "", h.permissions.afterSwapReturnsDelta ? "afterSwapReturnsDelta" : ""].filter(Boolean).join(" + ");
      add("notice", "HOOK_CAN_TAKE_SWAP_CUT", `The hook address carries ${which}: it can take part of every swap (that is how hook fees and taxes are built). The size of the cut is set by its code, not by the permission.`);
    } else if (h.canInterceptSwaps) {
      add("info", "HOOK_INTERCEPTS_SWAPS", "The hook runs inside swaps (beforeSwap/afterSwap) but has no ReturnsDelta permission: it can reject swaps or change the LP fee (dynamic fee) but cannot take a cut of the amounts.");
    }
    if (h.permissions.afterAddLiquidityReturnsDelta || h.permissions.afterRemoveLiquidityReturnsDelta) {
      add("notice", "HOOK_CAN_TAKE_LIQUIDITY_CUT", "The hook can change what liquidity providers receive when adding or removing liquidity (afterAddLiquidityReturnsDelta / afterRemoveLiquidityReturnsDelta).");
    }
    if (!i.familyKnown) {
      add("notice", "HOOK_NOT_IN_REGISTRY", `This hook is not in Finch's registry of verified hooks, so only generic facts are shown (address-bit permissions, code, owner, function selectors). Its fee settings were not decoded${i.feesReadableOnChain ? "" : ` (fee sizes are only read on Elysium; ${i.chainName} gets permissions, code, owner and functions)`}.`);
    } else if (h.codeMatchesRegistry === false) {
      add("warning", "HOOK_CODE_CHANGED", "The runtime code at this registry hook address does not match the code hash Finch recorded for it. Its fee layout may differ from what was verified.");
    }
    if (h.codeFlags.delegatecall) add("notice", "HOOK_DELEGATECALL", "The hook code contains DELEGATECALL: behaviour can depend on another contract's code.");
    if (h.codeFlags.selfdestruct) add("notice", "HOOK_SELFDESTRUCT", "The hook code contains the SELFDESTRUCT opcode. Since the Cancun upgrade (EIP-6780) it only removes the code when called in the same transaction that created the contract, so on current EVM chains it is rarely a risk by itself; it is reported because older chains and unusual deployments behave differently.");
    if (h.codeFlags.callcode) add("notice", "HOOK_CALLCODE", "The hook code contains CALLCODE.");
    if (i.admin.proxy.isProxy) add("warning", "HOOK_UPGRADEABLE", `The hook is a ${i.admin.proxy.kind ?? "proxy"}${i.admin.proxy.implementation ? ` (implementation ${i.admin.proxy.implementation})` : ""}: its logic can be replaced by whoever controls the proxy, so what was scanned can change.`);
  }

  // owner and admin surface
  const a = i.admin;
  const feeActions = a.functions.filter((x) => x.kind === "action" && x.category === "fee");
  const pauseActions = a.functions.filter((x) => x.kind === "action" && (x.category === "pause" || x.category === "blocklist"));
  if (h.hasHook) {
    if (a.ownerKind === "eoa" && a.owner) {
      add("notice", "OWNER_IS_EOA", `The hook has an owner and it is a plain wallet (EOA) ${a.owner}: one key controls every owner-only function.`);
      if (feeActions.length) add("warning", "OWNER_EOA_CAN_CHANGE_FEES", `The owner is a wallet (EOA) and the hook has fee-changing functions (${feeActions.map((x) => x.signature?.split("(")[0] ?? x.selector).join(", ")}). Whether the owner may call them is decided by the code; an eth_call from a random address was ${feeActions.every((x) => x.gated === true) ? "refused for all of them" : "not refused for all of them"}.`);
      if (pauseActions.length) add("warning", "OWNER_CAN_PAUSE_OR_BLOCKLIST", `The owner is a wallet (EOA) and the hook has pause/blocklist-style functions (${pauseActions.map((x) => x.signature?.split("(")[0] ?? x.selector).join(", ")}).`);
    } else if (a.ownerKind === "contract" && a.owner) {
      add("info", "OWNER_IS_CONTRACT", `The hook's owner is a contract (${a.owner}); what controls that contract (multisig, timelock, governance) was not examined.`);
      if (pauseActions.length) add("notice", "OWNER_CAN_PAUSE_OR_BLOCKLIST", `The hook has pause/blocklist-style functions (${pauseActions.map((x) => x.signature?.split("(")[0] ?? x.selector).join(", ")}) behind a contract owner.`);
    } else if (a.ownerKind === "renounced") {
      add("info", "OWNER_RENOUNCED", "The hook's owner is the zero address (renounced): owner-only functions can no longer be called, unless another role (creator, admin, platform) holds the same powers.");
    } else if (a.ownerKind === "none") {
      add("info", "NO_OWNER_FUNCTION", "The hook has no owner() function. Other roles (creator, platform, factory) may still hold admin functions.");
    }
    const ungated = a.functions.filter((x) => x.kind === "action" && x.gated === false && x.category !== "withdraw" && x.category !== "other");
    if (ungated.length) add("notice", "UNGATED_ADMIN_FUNCTION", `eth_call from a random address was NOT refused for: ${ungated.map((x) => x.signature?.split("(")[0] ?? x.selector).join(", ")} (with placeholder arguments). That can mean anyone may call them, or that the placeholder arguments passed validation.`);
  }

  // fees
  const fees = i.fees;
  if (fees.buyBps !== undefined && fees.buyBps > FEE_WARN_BPS) {
    add(fees.buyBps >= FEE_DANGER_BPS ? "danger" : "warning", "BUY_FEE_HIGH", `The buy fee is ${fmtPct(bpsToPct(fees.buyBps))} per leg (${fees.source}).`);
  }
  if (fees.sellBps !== undefined && fees.sellBps > FEE_WARN_BPS) {
    add(fees.sellBps >= FEE_DANGER_BPS ? "danger" : "warning", "SELL_FEE_HIGH", `The sell fee is ${fmtPct(bpsToPct(fees.sellBps))} per leg (${fees.source}).`);
  }
  if (fees.buyBps !== undefined && fees.sellBps !== undefined && fees.sellBps >= fees.buyBps + 100) {
    add(fees.sellBps > FEE_WARN_BPS && fees.sellBps >= 2 * fees.buyBps ? "warning" : "notice", "SELL_FEE_ABOVE_BUY_FEE",
      `The sell fee (${fmtPct(bpsToPct(fees.sellBps))}) is higher than the buy fee (${fmtPct(bpsToPct(fees.buyBps))}).`);
  }
  if (fees.antiSnipe?.active) add("notice", "ANTI_SNIPE_FEE_ACTIVE", `An anti-snipe/early-buy fee window is active right now: ${fees.antiSnipe.note}`);
  if (i.pool) {
    if (i.pool.feeIsDynamic) add("info", "DYNAMIC_FEE", "The pool uses the dynamic-fee flag: the hook sets the LP fee on each swap, so the fee can differ between a quote and the swap.");
    else if (i.pool.fee >= 100_000) add("warning", "POOL_FEE_HIGH", `The pool's static LP fee is ${fmtPct(pipsToPct(i.pool.fee))} per swap.`);
    if (!fees.read && i.pool.family !== "plain") add("notice", "FEES_NOT_DECODED", "The fee settings of this hook were not decoded, so the quoted cost cannot be split into fee and price impact.");
  }
  if (i.otherPoolCount > 0) add("info", "OTHER_POOLS_EXIST", `${i.otherPoolCount} other v4 pool(s) exist for this token (other quote assets or shallower); only the deepest HYPE-quoted pool was scanned.`);

  // quotes
  if (!i.hookOnly) {
    const ok = i.roundTrips.filter((r) => r.ok && r.roundTripCostPct !== undefined);
    const failed = i.roundTrips.filter((r) => !r.ok);
    if (i.roundTrips.length && ok.length === 0) {
      const noLiq = failed.every((r) => /liquidity/i.test(r.error ?? ""));
      if (failed.every((r) => r.simulated?.ok)) {
        add("notice", "QUOTE_FAILED_SIMULATION_OK", `The pool's own quoter failed for every size (${failed[0]?.error ?? "revert"}) but the simulated back-to-back execution through the router succeeded: the quoter cannot see a sell into the state after your own buy (typical for a pool nobody has bought from yet).`);
        return f;
      }
      if (failed.every((r) => /quote asset is/i.test(r.error ?? ""))) {
        add("info", "QUOTE_ASSET_NOT_HYPE", `The pool is quoted in another asset than HYPE (${failed[0]?.error ?? "see round trips"}); the HYPE-denominated round trips were not run. Hook permissions, fees and owner above still apply.`);
        return f;
      }
      add("warning", noLiq ? "NO_LIQUIDITY" : "QUOTE_REVERTS", noLiq ? "The pool's own quoter reports no liquidity for every size: nothing can be bought or sold right now." : `The pool's own quoter failed for every size (${failed[0]?.error ?? "revert"}): a swap would most likely fail too.`);
    } else if (failed.length) {
      add("notice", "SOME_QUOTES_FAILED", `The quoter failed for size(s) ${failed.map((r) => r.sizeHype).join(", ")} HYPE (${failed[0]?.error ?? "revert"}); likely not enough liquidity at that size.`);
    }
    if (ok.length) {
      const small = ok[0];
      const large = ok[ok.length - 1];
      const smallCost = small.roundTripCostPct as number;
      const largeCost = large.roundTripCostPct as number;
      if (smallCost >= SMALL_SIZE_LOSS_DANGER_PCT) add("danger", "ROUND_TRIP_LOSS_HIGH", `A quoted buy then sell of ${small.sizeHype} HYPE returns ${fmtPct(100 - smallCost)} of the input: the round trip costs ${fmtPct(smallCost)} even at the smallest size.`);
      if (small.hookFeePct !== null && small.hookFeePct !== undefined && smallCost - small.hookFeePct > UNEXPLAINED_COST_PP) {
        add("warning", "COST_ABOVE_READ_FEES", `At ${small.sizeHype} HYPE the round trip costs ${fmtPct(smallCost)} but the fees read from the contract explain only ${fmtPct(small.hookFeePct)}: ${fmtPct(smallCost - small.hookFeePct)} is unexplained (thin liquidity, a token transfer tax the quote cannot see, or fees the scan did not read).`);
      }
      const simulated = ok.find((r) => r.simulated?.ok && r.simulated.roundTripCostPct !== undefined && r.hookFeePct !== null && r.hookFeePct !== undefined);
      if (simulated && simulated.simulated?.roundTripCostPct !== undefined && simulated.hookFeePct !== null && simulated.hookFeePct !== undefined) {
        const extra = simulated.simulated.roundTripCostPct - simulated.hookFeePct;
        if (extra > UNEXPLAINED_COST_PP) {
          add("warning", "SIMULATED_COST_ABOVE_READ_FEES", `The simulated back-to-back execution of ${simulated.sizeHype} HYPE through the router lost ${fmtPct(simulated.simulated.roundTripCostPct)} but the fees read from the contract explain only ${fmtPct(simulated.hookFeePct)}: ${fmtPct(extra)} went somewhere else (a token transfer tax, a fee the scan did not read, or hook behaviour not visible in its settings).`);
        }
      }
      if (ok.length > 1 && largeCost - smallCost >= IMPACT_NOTICE_PP) {
        add(largeCost - smallCost >= IMPACT_WARN_PP ? "warning" : "notice", "ROUND_TRIP_DEGRADES_WITH_SIZE",
          `The round trip costs ${fmtPct(smallCost)} at ${small.sizeHype} HYPE but ${fmtPct(largeCost)} at ${large.sizeHype} HYPE: ${fmtPct(largeCost - smallCost)} more, which is price impact, not fee.`);
      }
      if (ok.some((r) => r.impactNote)) add("notice", "FEE_READ_MISMATCH", "At least one quoted cost is lower than the fee read from the contract; see the impact notes of the round trips.");
    }
    if (!i.hookOnly && i.pool && i.roundTrips.length) add("info", "TRANSFER_TAX_NOT_VISIBLE", "Quotes are computed by the pool and cannot see a transfer tax built into the token itself (a token that takes a cut on transfer). A token tax would make real results worse than the quote.");
  }
  return f;
}
