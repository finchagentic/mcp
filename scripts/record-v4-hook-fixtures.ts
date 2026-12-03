// Records the network traffic of one hook scan into test/fixtures/v4hooks/<name>.json so the offline integration tests can replay it.
//   bun run scripts/record-v4-hook-fixtures.ts <name> elysium token 0x...
//   bun run scripts/record-v4-hook-fixtures.ts <name> elysium pool 0x<64 hex>
//   bun run scripts/record-v4-hook-fixtures.ts <name> <chain> hook 0x...        (chain: elysium|hyperevm|ethereum|base|arbitrum|bnb|robinhood)
// Read-only: eth_call / eth_getLogs / eth_getCode / eth_getStorageAt plus public HTTP APIs. No keys, no wallet, no .env.

import fs from "node:fs";
import path from "node:path";
import { CHAINS_TABLE } from "../src/data/v4-hook-families.js";
import { clearSignatureCache } from "../src/v4-hook-inspect.js";
import { createFetchJson, createRpc, RpcError } from "../src/v4-hook-io.js";
import { scanElysiumHook, scanV4Hook } from "../src/v4-hook-scan.js";
import { CHAIN_KEYS, type ChainKey } from "../src/v4-hook-schema.js";
import { rpcKey } from "../test/helpers/v4-hook-replay.js";

async function main(): Promise<void> {
  const [name, chainArg, mode, value] = process.argv.slice(2);
  if (!name || !chainArg || !mode || !value) throw new Error("usage: record-v4-hook-fixtures.ts <name> <chain> <token|pool|hook> <0x...>");
  const chain = CHAIN_KEYS.find((c) => c === chainArg);
  if (!chain) throw new Error(`chain must be one of ${CHAIN_KEYS.join(", ")}`);
  const entry = CHAINS_TABLE[chain as ChainKey];
  const realRpc = createRpc({ url: process.env[entry.rpcEnv]?.trim() || entry.defaultRpc });
  const realFetch = createFetchJson();
  const rpcLog = new Map<string, { key: string; result?: unknown; error?: { message: string; code?: number; data?: string } }>();
  const httpLog = new Map<string, { url: string; json?: unknown; missing?: boolean; error?: string }>();
  const recordedAt = new Date();
  clearSignatureCache();
  const rpc = async (method: string, params: unknown[]): Promise<unknown> => {
    const key = rpcKey(method, params);
    try {
      const result = await realRpc(method, params);
      rpcLog.set(key, { key, result });
      return result;
    } catch (e) {
      if (e instanceof RpcError) rpcLog.set(key, { key, error: { message: e.message, ...(e.code !== undefined ? { code: e.code } : {}), ...(e.data !== undefined ? { data: e.data } : {}) } });
      throw e;
    }
  };
  const fetchJson = async (url: string): Promise<unknown | null> => {
    try {
      const json = await realFetch(url);
      httpLog.set(url, json === null ? { url, missing: true } : { url, json });
      return json;
    } catch (e) {
      httpLog.set(url, { url, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  };
  const deps = { rpc, fetchJson, now: () => recordedAt };
  const request: Record<string, unknown> = { chain, mode, value };
  const report = mode === "hook" ? (chain === "elysium" ? await scanElysiumHook(deps, { hook: value }) : await scanV4Hook(deps, { chain, hook: value }))
    : mode === "token" ? await scanElysiumHook(deps, { token: value }) : await scanElysiumHook(deps, { poolId: value });
  const out = { name, recordedAt: recordedAt.toISOString(), request, rpc: [...rpcLog.values()], http: [...httpLog.values()] };
  const file = path.join(__dirname, "..", "test", "fixtures", "v4hooks", `${name}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out));
  console.log(`${name}: ${out.rpc.length} rpc + ${out.http.length} http recorded, block ${report.blockNumber}, ${(fs.statSync(file).size / 1024).toFixed(1)} KB, findings ${report.findings.map((f) => f.code).join(",")}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
