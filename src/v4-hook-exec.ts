// Simulated execution of a buy-then-sell round trip through the pool family's own router, inside eth_simulateV1 from a funded throwaway
// address. Nothing is signed or sent: the sender has no key, its HYPE comes from a state override, and the RPC discards the simulated state.
//
// Two simulations per round trip, both pinned to the scan block:
//   phase 1: buy + token.balanceOf(WHO)             -> the tokens the router really delivered (compared with the quoter's buy output)
//   phase 2: buy + approvals + sell + HYPE balances -> the sell leg runs in the post-buy state, like a real back-to-back trade
// Calls inside one blockStateCall run sequentially on shared state. minOut is 0 everywhere (simulation only).
//
// HYPE back = native balance of WHO after the sell minus the balance before it. That is exact here: validation=false and gasPrice=0, so
// no gas is charged to WHO, the router sends all proceeds to WHO, and nothing else touches its balance. Where the router returns the
// amount (boxa/kleos buy+sell return uint256) the return value is cross-checked against the balance delta. The Universal-Router style
// routers return nothing, so the balance delta is the only source there.

import { ethers } from "ethers";
import { ELYS_ROUTER, NATIVE, PERMIT2, UNI_ROUTER, type HookFamily } from "./data/v4-hook-families.js";
import { MULTICALL3, RpcError, hexResult, type RpcFn } from "./v4-hook-io.js";
import { describeQuoteRevert, type PoolCandidate } from "./v4-hook-pool.js";

/** Throwaway sender with no known key. Its balance is injected through a state override, it never exists on chain. */
export const SIM_WALLET = "0x00000000000000000000000000000000000dead1";

export type ExecKind = "uni-router" | "boxa-router" | "elys-router" | "kleos-v4" | "kleos-v4b";
export interface ExecRoute { kind: ExecKind; router: string }

export interface SimOutcome {
  ok: boolean;
  tokensOut?: bigint;
  hypeBack?: bigint;
  buyGasUsed?: number;
  sellGasUsed?: number;
  error?: string;
  via: string;
}

const CODER = ethers.AbiCoder.defaultAbiCoder();
const KEY_T = "tuple(address,address,uint24,int24,address)";
const SIM_FUNDING = ethers.parseEther("10");
const DEADLINE_SECS = 600;

// Universal-Router command bytes: V4_SWAP = 0x10, SWEEP = 0x04.
const CMD_V4_SWAP = "0x10";
const CMD_V4_SWAP_SWEEP = "0x1004";

const IFACES = {
  uni: new ethers.Interface(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]),
  boxa: new ethers.Interface([
    `function buy(${KEY_T} key,uint256 minTokensOut,address recipient,uint256 deadline) payable returns (uint256)`,
    `function sell(${KEY_T} key,uint256 amountIn,uint256 minHypeOut,address recipient,uint256 deadline) returns (uint256)`,
  ]),
  kleos: new ethers.Interface([
    "function buy(address token,uint256 minOut,address recipient,uint256 deadline) payable returns (uint256)",
    "function sell(address token,uint256 amountIn,uint256 minOut,address recipient,uint256 deadline) returns (uint256)",
  ]),
  kleosB: new ethers.Interface([
    "function buy(address token,uint24 fee,uint256 minOut,address recipient,uint256 deadline) payable returns (uint256)",
    "function sell(address token,uint256 amountIn,uint24 fee,uint256 minOut,address recipient,uint256 deadline) returns (uint256)",
  ]),
  erc20: new ethers.Interface(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]),
  permit2: new ethers.Interface(["function approve(address token,address spender,uint160 amount,uint48 expiry)"]),
  mc3: new ethers.Interface(["function getEthBalance(address) view returns (uint256)"]),
};

/** The router that executes this pool, or null when none is wired. */
export function execRouteFor(pool: PoolCandidate, family: HookFamily | undefined): ExecRoute | null {
  const nativeIn = pool.key.currency0 === NATIVE;
  switch (pool.pm.id) {
    case "uni": return nativeIn ? { kind: "uni-router", router: UNI_ROUTER } : null;
    case "elys": return nativeIn ? { kind: "elys-router", router: ELYS_ROUTER } : null;
    case "boxa": return nativeIn && family?.router && family.exec === "boxa-router" ? { kind: "boxa-router", router: family.router } : null;
    case "kleos":
      return family?.router && (family.exec === "kleos-v4" || family.exec === "kleos-v4b") ? { kind: family.exec, router: family.router } : null;
  }
}

interface Calldata { to: string; data: string; value: bigint }
interface Plan { buy: Calldata; sell: (amount: bigint) => Calldata; approvals: (amount: bigint, expiry: number) => Calldata[] }

const keyTuple = (p: PoolCandidate): [string, string, number, number, string] => [p.key.currency0, p.key.currency1, p.key.fee, p.key.tickSpacing, p.key.hooks];
const encodeParams = (types: string[], values: unknown[]): string => CODER.encode(types, values);

/** Universal-Router style V4_SWAP input: abi.encode(bytes actions, bytes[] params). */
const v4SwapInput = (actions: string, params: string[]): string => CODER.encode(["bytes", "bytes[]"], [actions, params]);

function planFor(route: ExecRoute, pool: PoolCandidate, token: string, hypeIn: bigint, deadline: number): Plan {
  const key = keyTuple(pool);
  const router = route.router;
  const tokenApprove = (amount: bigint): Calldata => ({ to: token, data: IFACES.erc20.encodeFunctionData("approve", [router, amount]), value: 0n });
  const permit2Approvals = (amount: bigint, expiry: number): Calldata[] => [
    { to: token, data: IFACES.erc20.encodeFunctionData("approve", [PERMIT2, amount]), value: 0n },
    { to: PERMIT2, data: IFACES.permit2.encodeFunctionData("approve", [token, router, amount, expiry]), value: 0n },
  ];
  switch (route.kind) {
    case "boxa-router":
      return {
        buy: { to: router, data: IFACES.boxa.encodeFunctionData("buy", [key, 0, SIM_WALLET, deadline]), value: hypeIn },
        sell: (a) => ({ to: router, data: IFACES.boxa.encodeFunctionData("sell", [key, a, 0, SIM_WALLET, deadline]), value: 0n }),
        approvals: (a) => [tokenApprove(a)],
      };
    case "kleos-v4":
      return {
        buy: { to: router, data: IFACES.kleos.encodeFunctionData("buy", [token, 0, SIM_WALLET, deadline]), value: hypeIn },
        sell: (a) => ({ to: router, data: IFACES.kleos.encodeFunctionData("sell", [token, a, 0, SIM_WALLET, deadline]), value: 0n }),
        approvals: (a) => [tokenApprove(a)],
      };
    case "kleos-v4b":
      return {
        buy: { to: router, data: IFACES.kleosB.encodeFunctionData("buy", [token, 0, 0, SIM_WALLET, deadline]), value: hypeIn },
        sell: (a) => ({ to: router, data: IFACES.kleosB.encodeFunctionData("sell", [token, a, 0, 0, SIM_WALLET, deadline]), value: 0n }),
        approvals: (a) => [tokenApprove(a)],
      };
    case "uni-router": {
      // Canonical Universal Router v4 swap struct: (key, zeroForOne, amountIn, amountOutMinimum, minHopPriceX36, hookData).
      const swap = (zeroForOne: boolean, amountIn: bigint): string =>
        encodeParams([`tuple(${KEY_T},bool,uint128,uint128,uint256,bytes)`], [[key, zeroForOne, amountIn, 0, 0, "0x"]]);
      const buyInput = v4SwapInput("0x060b0e", [
        swap(true, hypeIn),
        encodeParams(["address", "uint256", "bool"], [NATIVE, 0, false]), // SETTLE the open native delta from msg.value
        encodeParams(["address", "address", "uint256"], [token, SIM_WALLET, 0]), // TAKE everything
      ]);
      const sweep = encodeParams(["address", "address", "uint256"], [NATIVE, SIM_WALLET, 0]);
      return {
        buy: { to: router, data: IFACES.uni.encodeFunctionData("execute", [CMD_V4_SWAP_SWEEP, [buyInput, sweep], deadline]), value: hypeIn },
        sell: (a) => {
          const input = v4SwapInput("0x060c0f", [swap(false, a), encodeParams(["address", "uint256"], [token, a]), encodeParams(["address", "uint256"], [NATIVE, 0])]);
          return { to: router, data: IFACES.uni.encodeFunctionData("execute", [CMD_V4_SWAP, [input], deadline]), value: 0n };
        },
        approvals: permit2Approvals,
      };
    }
    case "elys-router": {
      // ElysPump's router: the swap struct has no minHopPriceX36 and the buy settles with SETTLE_ALL.
      const swap = (zeroForOne: boolean, amountIn: bigint): string =>
        encodeParams([`tuple(${KEY_T},bool,uint128,uint128,bytes)`], [[key, zeroForOne, amountIn, 0, "0x"]]);
      const buyInput = v4SwapInput("0x060c0e", [
        swap(true, hypeIn),
        encodeParams(["address", "uint256"], [NATIVE, hypeIn]),
        encodeParams(["address", "address", "uint256"], [token, SIM_WALLET, 0]),
      ]);
      return {
        buy: { to: router, data: IFACES.uni.encodeFunctionData("execute", [CMD_V4_SWAP, [buyInput], deadline]), value: hypeIn },
        sell: (a) => {
          const input = v4SwapInput("0x060c0f", [swap(false, a), encodeParams(["address", "uint256"], [token, a]), encodeParams(["address", "uint256"], [NATIVE, 0])]);
          return { to: router, data: IFACES.uni.encodeFunctionData("execute", [CMD_V4_SWAP, [input], deadline]), value: 0n };
        },
        approvals: permit2Approvals,
      };
    }
  }
}

// ── eth_simulateV1 plumbing ──────────────────────────────────────────────────

interface SimCall { ok: boolean; returnData: string; gasUsed: number; error?: string }

const hex = (n: bigint): string => `0x${n.toString(16)}`;

function parseCall(v: unknown): SimCall {
  if (typeof v !== "object" || v === null) throw new RpcError("eth_simulateV1: malformed call result", undefined, undefined);
  const o = Object.fromEntries(Object.entries(v));
  const err = typeof o.error === "object" && o.error !== null ? Object.fromEntries(Object.entries(o.error)) : undefined;
  return {
    ok: o.status === "0x1",
    returnData: typeof o.returnData === "string" ? o.returnData : "0x",
    gasUsed: typeof o.gasUsed === "string" ? Number(BigInt(o.gasUsed)) : 0,
    ...(err ? { error: typeof err.message === "string" ? err.message : "reverted" } : {}),
  };
}

async function simulate(rpc: RpcFn, blockTag: string, calls: Calldata[], hypeIn: bigint): Promise<SimCall[]> {
  const body = {
    blockStateCalls: [{
      stateOverrides: { [SIM_WALLET]: { balance: hex(hypeIn + SIM_FUNDING) } },
      calls: calls.map((c) => ({ from: SIM_WALLET, to: c.to, data: c.data, ...(c.value > 0n ? { value: hex(c.value) } : {}) })),
    }],
    validation: false,
  };
  const res = await rpc("eth_simulateV1", [body, blockTag]);
  const first = Array.isArray(res) && typeof res[0] === "object" && res[0] !== null ? Object.fromEntries(Object.entries(res[0])) : undefined;
  if (!first || !Array.isArray(first.calls) || first.calls.length !== calls.length) throw new RpcError("eth_simulateV1: unexpected result shape", undefined, undefined);
  return first.calls.map(parseCall);
}

const failure = (step: string, c: SimCall): string => {
  const reason = c.returnData.length >= 10 ? describeQuoteRevert(c.returnData) : "reverted without data";
  return `${step}: ${reason}${c.error ? ` [${c.error.slice(0, 80)}]` : ""}`;
};

const nativeBalance = (): Calldata => ({ to: MULTICALL3, data: IFACES.mc3.encodeFunctionData("getEthBalance", [SIM_WALLET]), value: 0n });
const word = (c: SimCall): bigint => BigInt(hexResult(c.returnData, "simulated call return"));

async function blockTimestamp(rpc: RpcFn, blockTag: string): Promise<number> {
  const block = await rpc("eth_getBlockByNumber", [blockTag, false]);
  const ts = typeof block === "object" && block !== null ? Object.fromEntries(Object.entries(block)).timestamp : undefined;
  if (typeof ts !== "string") throw new RpcError(`block ${blockTag} not found`, undefined, undefined);
  return Number(BigInt(ts));
}

export interface SimInput { route: ExecRoute; pool: PoolCandidate; token: string; hypeIn: bigint; blockTag: string; soldTokens?: bigint }

/** Buy `hypeIn` HYPE of `token`, then sell `soldTokens` (default: everything received) back, through the family's router, at `blockTag`. Reverts are returned, transport errors throw. */
export async function simulateRoundTrip(rpc: RpcFn, input: SimInput): Promise<SimOutcome> {
  const { route, pool, token, hypeIn, blockTag } = input;
  const via = `eth_simulateV1 ${route.kind} ${route.router}`;
  const ts = await blockTimestamp(rpc, blockTag);
  const plan = planFor(route, pool, token, hypeIn, ts + DEADLINE_SECS);
  const balanceOf: Calldata = { to: token, data: IFACES.erc20.encodeFunctionData("balanceOf", [SIM_WALLET]), value: 0n };

  // phase 1: what the buy really delivers
  const p1 = await simulate(rpc, blockTag, [plan.buy, balanceOf], hypeIn);
  if (!p1[0].ok) return { ok: false, error: failure("buy", p1[0]), buyGasUsed: p1[0].gasUsed, via };
  const received = word(p1[1]);
  if (received === 0n) return { ok: false, error: "buy: the router call succeeded but delivered no tokens", tokensOut: 0n, buyGasUsed: p1[0].gasUsed, via };
  const sold = input.soldTokens ?? received;

  // phase 2: buy again from the same state, then approve and sell into the post-buy state
  const approvals = plan.approvals(sold, ts + 3600);
  const calls = [plan.buy, nativeBalance(), ...approvals, plan.sell(sold), nativeBalance()];
  const sellAt = 2 + approvals.length;
  const p2 = await simulate(rpc, blockTag, calls, hypeIn);
  if (!p2[0].ok) return { ok: false, error: failure("buy (phase 2)", p2[0]), tokensOut: received, buyGasUsed: p2[0].gasUsed, via };
  const bad = p2.findIndex((c, i) => i >= 2 && i < sellAt && !c.ok);
  if (bad >= 0) return { ok: false, error: failure(`approve step ${bad - 1}`, p2[bad]), tokensOut: received, buyGasUsed: p2[0].gasUsed, via };
  const sell = p2[sellAt];
  if (!sell.ok) return { ok: false, error: failure("sell", sell), tokensOut: received, buyGasUsed: p2[0].gasUsed, sellGasUsed: sell.gasUsed, via };
  const back = word(p2[sellAt + 1]) - word(p2[1]);
  if (route.kind === "boxa-router" || route.kind === "kleos-v4" || route.kind === "kleos-v4b") {
    // these routers return the HYPE they paid out: it must equal the balance delta
    const returned = word(sell);
    if (returned !== back) return { ok: false, error: `sell: router returned ${returned} but the sender's balance moved by ${back}`, tokensOut: received, buyGasUsed: p2[0].gasUsed, sellGasUsed: sell.gasUsed, via };
  }
  return { ok: true, tokensOut: received, hypeBack: back, buyGasUsed: p2[0].gasUsed, sellGasUsed: sell.gasUsed, via };
}
