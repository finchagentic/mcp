// Replays recorded JSON-RPC / HTTP traffic for the v4 hook scanner so integration tests run fully offline.
// A fixture (test/fixtures/v4hooks/*.json) is produced by scripts/record-v4-hook-fixtures.ts: every request the scanner made, keyed by
// `method|JSON(params)`. A request that is not in the fixture throws (the scanner changed its calls: re-record), it is never guessed.

import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RpcError, type FetchJson, type RpcFn } from "../../src/v4-hook-io.js";

const RpcEntry = z.object({
  key: z.string(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string(), code: z.number().optional(), data: z.string().optional() }).optional(),
});
const HttpEntry = z.object({ url: z.string(), json: z.unknown().optional(), missing: z.boolean().optional(), error: z.string().optional() });
export const FixtureSchema = z.object({
  name: z.string(),
  recordedAt: z.string(),
  request: z.record(z.string(), z.unknown()),
  rpc: z.array(RpcEntry),
  http: z.array(HttpEntry),
});
export type Fixture = z.infer<typeof FixtureSchema>;

export const FIXTURE_DIR = path.join(__dirname, "..", "fixtures", "v4hooks");

export function rpcKey(method: string, params: unknown[]): string {
  return `${method}|${JSON.stringify(params)}`;
}

export function loadFixture(name: string): Fixture {
  return FixtureSchema.parse(JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, `${name}.json`), "utf8")));
}

export interface ReplayCalls { rpc: string[]; http: string[] }

export interface ReplayDeps { rpc: RpcFn; fetchJson: FetchJson; now: () => Date; calls: ReplayCalls }

export function replayDeps(f: Fixture): ReplayDeps {
  const rpcTable = new Map(f.rpc.map((e) => [e.key, e]));
  const httpTable = new Map(f.http.map((e) => [e.url, e]));
  const calls: ReplayCalls = { rpc: [], http: [] };
  const rpc: RpcFn = async (method, params) => {
    const key = rpcKey(method, params);
    calls.rpc.push(key);
    const hit = rpcTable.get(key);
    if (!hit) throw new Error(`fixture ${f.name}: unrecorded RPC request ${key.slice(0, 200)}`);
    if (hit.error) throw new RpcError(hit.error.message, hit.error.code, hit.error.data);
    return hit.result;
  };
  const fetchJson: FetchJson = async (url) => {
    calls.http.push(url);
    const hit = httpTable.get(url);
    if (!hit) throw new Error(`fixture ${f.name}: unrecorded HTTP request ${url}`);
    if (hit.error) throw new Error(hit.error);
    return hit.missing ? null : hit.json ?? null;
  };
  return { rpc, fetchJson, now: () => new Date(f.recordedAt), calls };
}
