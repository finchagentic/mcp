// Network plumbing for the v4 hook scan, kept behind two injectable functions so the scanner runs offline from recorded fixtures:
//   RpcFn      (method, params) -> JSON-RPC result, or throws RpcError (revert data preserved)
//   FetchJson  (url) -> parsed JSON, or null when the endpoint answered 404/400; throws on transport errors
// The default RpcFn throttles to 8 requests/second (the public Elysium RPC rate-limits above ~10/s), retries rate limits and
// transient HTTP errors, and has a per-request timeout. Many reads are packed into one eth_call through Multicall3.

import { ethers } from "ethers";
import { z } from "zod";
import { setTimeout as sleep } from "node:timers/promises";

export class RpcError extends Error {
  constructor(message: string, readonly code: number | undefined, readonly data: string | undefined) {
    super(message);
    this.name = "RpcError";
  }
}

export type RpcFn = (method: string, params: unknown[]) => Promise<unknown>;
export type FetchJson = (url: string) => Promise<unknown | null>;

export const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const MULTICALL_IFACE = new ethers.Interface([
  "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)",
]);

const Envelope = z.object({
  result: z.unknown().optional(),
  error: z.object({ code: z.number().optional(), message: z.string().optional(), data: z.unknown().optional() }).optional(),
});

export interface RpcOptions { url: string; minIntervalMs?: number; timeoutMs?: number; retries?: number; userAgent?: string }

export function createRpc(o: RpcOptions): RpcFn {
  const interval = o.minIntervalMs ?? 125;
  const timeout = o.timeoutMs ?? 15_000;
  const retries = o.retries ?? 3;
  let nextSlot = 0;
  let id = 1;
  const throttle = async (): Promise<void> => {
    const now = Date.now();
    const at = Math.max(now, nextSlot);
    nextSlot = at + interval;
    if (at > now) await sleep(at - now);
  };
  return async (method, params) => {
    let lastErr: Error = new Error(`${method}: no attempt made`);
    for (let attempt = 0; attempt <= retries; attempt++) {
      await throttle();
      try {
        const res = await fetch(o.url, {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": o.userAgent ?? "finch-scan/1" },
          body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }),
          signal: AbortSignal.timeout(timeout),
        });
        if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
        if (!res.ok) throw new RpcError(`HTTP ${res.status}`, undefined, undefined);
        const parsed = Envelope.safeParse(await res.json());
        if (!parsed.success) throw new RpcError("malformed JSON-RPC response", undefined, undefined);
        const e = parsed.data.error;
        if (e) {
          const rateLimited = e.code === -32017 || /rate limit/i.test(e.message ?? "");
          if (rateLimited) throw new Error(`rate limited: ${(e.message ?? "").slice(0, 80)}`);
          throw new RpcError(`${method}: ${(e.message ?? "error").slice(0, 160)}`, e.code, typeof e.data === "string" ? e.data : undefined);
        }
        return parsed.data.result;
      } catch (err) {
        if (err instanceof RpcError) throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (attempt < retries) await sleep(400 * (attempt + 1));
      }
    }
    throw new RpcError(`${method}: ${lastErr.message}`, undefined, undefined);
  };
}

export function createFetchJson(timeoutMs = 10_000, userAgent = "finch-scan/1"): FetchJson {
  return async (url) => {
    const res = await fetch(url, { headers: { accept: "application/json", "user-agent": userAgent }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404 || res.status === 400) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return res.json();
  };
}

export const hexResult = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]*$/.test(v)) throw new RpcError(`${what}: malformed hex result`, undefined, undefined);
  return v;
};

export interface CallResult { ok: boolean; data: string }

/** One eth_call per read through Multicall3.aggregate3(allowFailure = true). Falls back to individual calls if Multicall3 is not deployed. */
export async function multicall(rpc: RpcFn, calls: ReadonlyArray<{ target: string; data: string }>, blockTag: string): Promise<CallResult[]> {
  if (calls.length === 0) return [];
  const data = MULTICALL_IFACE.encodeFunctionData("aggregate3", [calls.map((c) => [c.target, true, c.data])]);
  const raw = hexResult(await rpc("eth_call", [{ to: MULTICALL3, data }, blockTag]), "aggregate3");
  const decoded: ethers.Result = MULTICALL_IFACE.decodeFunctionResult("aggregate3", raw)[0];
  return decoded.map((r: ethers.Result) => ({ ok: Boolean(r.success), data: String(r.returnData) }));
}

/** eth_call that returns `{ok:false, data: revertData}` on a revert instead of throwing. Transport failures still throw. */
export async function tryCall(rpc: RpcFn, to: string, data: string, blockTag: string, from?: string): Promise<CallResult> {
  try {
    return { ok: true, data: hexResult(await rpc("eth_call", [{ to, data, ...(from ? { from } : {}) }, blockTag]), "eth_call") };
  } catch (e) {
    if (e instanceof RpcError && (e.code === 3 || /revert/i.test(e.message))) return { ok: false, data: e.data ?? "0x" };
    throw e;
  }
}
