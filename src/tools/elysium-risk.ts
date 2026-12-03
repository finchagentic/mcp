// elysium_token_risk: read-only, local, heuristic risk report for ANY token on Elysium (chain 99901).
// Evidence is the contract's own bytecode and state (via the Elysium RPC), whether Montra's lens knows the token as a
// launch, and the Montra indexer for liquidity depth and holder concentration. No backend, no key, no signing.
// "unknown" is never reported as a pass. Heuristics, not an audit.

import { ethers } from "ethers";
import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ToolResult } from "../types.js";
import { cachedFetch } from "../_http-cache.js";
import { ELYSIUM_DISCLAIMER, MONTRA_API, parseAddress } from "./elysium.js";
import { IFACES, elysiumCtx, ethCall, montraContracts, readContract, rpcCall } from "./elysium-chain.js";
import { quickHookScan } from "./elysium-hook-scan.js";

export const ELYSIUM_RISK_TOOLS: Tool[] = [
  {
    name: "elysium_token_risk",
    description:
      "Heuristic risk report for any token on Elysium (chain 99901), from its own bytecode and state: contract present, minimal-proxy/upgradeable proxy, owner(), mint/pause/blacklist functions in the bytecode, " +
      "whether it is a Montra launch (factory-published, no owner/mint by design), HYPE liquidity depth, holder concentration and a quick Uniswap v4 hook check (buy/sell fee when the pool's hook takes a swap cut; elysium_hook_scan has the full scan). Each check is pass / warn / fail / unknown; unknown is never a pass. " +
      "Read-only, no key. Not an audit and not financial advice.",
    inputSchema: {
      type: "object",
      properties: { address: { type: "string", description: "Token address (0x…)." } },
      required: ["address"],
    },
  },
];

type Status = "pass" | "warn" | "fail" | "unknown";
interface Check { status: Status; label: string; detail: string }

/** Selectors whose presence in the bytecode is a privilege worth flagging. */
const RISKY_SELECTORS: Record<string, string> = {
  "40c10f19": "mint(address,uint256)",
  a0712d68: "mint(uint256)",
  "8456cb59": "pause()",
  "0ecb93c0": "addBlackList(address)",
  f9f92be4: "blacklist(address)",
  "44337ea1": "addToBlacklist(address)",
};
const EIP1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const ICON: Record<Status, string> = { pass: "✔", warn: "!", fail: "✖", unknown: "?" };

const Num = z.union([z.string(), z.number()]).nullable().optional().catch(undefined);
const DirSchema = z.object({ token: z.object({ depthWei: Num, montra: z.boolean().optional().catch(undefined), altered: z.boolean().optional().catch(undefined) }).optional(), pools: z.array(z.unknown()).catch([]) });
const HoldersSchema = z.object({ top10Pct: Num, creatorPct: Num, count: Num });

// eslint-disable-next-line no-control-regex
const clean = (s: unknown, max = 160): string => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

const HOOK_SCAN_TIMEOUT_MS = 12_000;

/**
 * One quick hook scan (1 HYPE round trip). Never rejects: a failed or timed-out scan is `unknown` with the reason.
 * no hook -> pass; hook that can take a swap cut -> warn (buy/sell when read), fail when the core raises a danger-level BUY_FEE_HIGH / SELL_FEE_HIGH
 * finding (leg fee >= 25%); swap callbacks without a cut -> warn; other hooks -> pass; no pool resolved -> unknown.
 */
async function hookCheck(addr: string): Promise<Check> {
  const label = "Uniswap v4 hook";
  try {
    const r = await quickHookScan({ token: addr, sizes: [1], simulate: false }, HOOK_SCAN_TIMEOUT_MS);
    if (!r.poolResolved || !r.pool) return { status: "unknown", label, detail: `No Uniswap v4 pool resolved for this token${r.poolUnresolvedReason ? `: ${clean(r.poolUnresolvedReason)}` : ""}. Hook fees could not be checked.` };
    if (!r.hook.hasHook) return { status: "pass", label, detail: `The pool has no hook; it charges its own pool fee only${r.pool.feeIsDynamic ? " (dynamic)" : ` (${(r.pool.fee / 10_000).toFixed(2)}%)`}.` };
    const family = r.hook.family ?? "unverified hook";
    const fees = r.fees.read && r.fees.buyBps !== undefined && r.fees.sellBps !== undefined ? `buy ${(r.fees.buyBps / 100).toFixed(2)}% / sell ${(r.fees.sellBps / 100).toFixed(2)}%` : null;
    if (r.hook.canTakeSwapCut) {
      const danger = r.findings.some((f) => f.level === "danger" && (f.code === "BUY_FEE_HIGH" || f.code === "SELL_FEE_HIGH"));
      return { status: danger ? "fail" : "warn", label, detail: `${family} hook ${r.hook.address} can take a cut of swaps: ${fees ?? "fee size could not be read"}. Run elysium_hook_scan for permissions, owner/admin functions and quoted round trips.` };
    }
    if (r.hook.canInterceptSwaps) return { status: "warn", label, detail: `${family} hook ${r.hook.address} has swap callbacks (can intercept swaps) but no swap-cut permission. Run elysium_hook_scan for details.` };
    return { status: "pass", label, detail: `${family} hook ${r.hook.address} has no swap callbacks and cannot take a swap cut.` };
  } catch (e) {
    return { status: "unknown", label, detail: `Hook scan failed: ${clean(e instanceof Error ? e.message : e)}.` };
  }
}

async function montraGet<S extends z.ZodType>(path: string, schema: S): Promise<z.infer<S> | null> {
  try {
    const r = await cachedFetch(`${MONTRA_API}${path}`, { headers: { accept: "application/json" } }, { ttlMs: 15_000 });
    if (!r.ok) return null;
    const p = schema.safeParse(JSON.parse(r.text));
    return p.success ? p.data : null;
  } catch { return null; }
}

export async function runRisk(addr: string): Promise<Check[]> {
  const ctx = elysiumCtx();
  const checks: Check[] = [];
  const codeRaw = await rpcCall(ctx, "eth_getCode", [addr, "latest"]);
  const code = typeof codeRaw === "string" ? codeRaw.toLowerCase() : "";
  if (!/^0x[0-9a-f]*$/.test(code)) throw new Error("RPC returned malformed bytecode.");
  if (code === "0x") {
    return [{ status: "fail", label: "Contract code", detail: "No contract code at this address on Elysium: it is an EOA, undeployed, or on another chain." }];
  }
  checks.push({ status: "pass", label: "Contract code", detail: `${(code.length - 2) / 2} bytes of code.` });
  const hookScan = hookCheck(addr);

  // Montra launch?
  let montraLaunch = false;
  try {
    const c = await montraContracts();
    const v = (await readContract(ctx, IFACES.lens, c.lens, "tokenView", [addr]))[0];
    const hook = ethers.getAddress(String(v.key.hooks));
    const known = (await readContract(ctx, IFACES.registry, c.registry, "isKnownHook", [hook]))[0] === true;
    montraLaunch = known && Boolean(v.config.exists);
    checks.push(montraLaunch
      ? { status: "pass", label: "Montra launch", detail: `Pool registered with a hook Montra's factory announced (${hook}). Per Montra's docs launch tokens have no owner, mint, tax, pause or blacklist and the whole supply is locked in the pool.` }
      : { status: "warn", label: "Montra launch", detail: "The lens knows a pool for it but the hook is not one the factory announced." });
  } catch {
    checks.push({ status: "unknown", label: "Montra launch", detail: "Not a Montra launch (the lens has no pool for it). Montra's no-owner/no-mint guarantees do not apply; the checks below are the only evidence." });
  }

  // Proxy shapes
  const minimalProxy = code.match(/^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3/);
  let scanCode = code;
  let scanOf = "";
  if (minimalProxy) {
    checks.push({ status: montraLaunch ? "pass" : "warn", label: "Minimal proxy (EIP-1167)", detail: `Clone of 0x${minimalProxy[1]}; behaviour is that implementation's, fixed (clones cannot be upgraded).` });
    const implRaw = String(await rpcCall(ctx, "eth_getCode", [`0x${minimalProxy[1]}`, "latest"])).toLowerCase();
    if (/^0x[0-9a-f]+$/.test(implRaw) && implRaw !== "0x") {
      scanCode = implRaw;
      scanOf = ` (scanned the implementation 0x${minimalProxy[1]}: the clone itself holds no logic)`;
    } else {
      scanCode = "";
    }
  }
  try {
    const slot = String(await rpcCall(ctx, "eth_getStorageAt", [addr, EIP1967_IMPL_SLOT, "latest"]));
    const impl = /^0x0*([0-9a-f]{40})$/.exec(slot.toLowerCase());
    checks.push(impl && BigInt("0x" + impl[1]) !== 0n
      ? { status: "fail", label: "Upgradeable proxy (EIP-1967)", detail: `Logic lives at 0x${impl[1]} and can be swapped by whoever controls the proxy admin.` }
      : { status: "pass", label: "Upgradeable proxy (EIP-1967)", detail: "No EIP-1967 implementation slot set." });
  } catch { checks.push({ status: "unknown", label: "Upgradeable proxy (EIP-1967)", detail: "Could not read the implementation slot." }); }

  // owner()
  try {
    const out = await ethCall(ctx, addr, "0x8da5cb5b");
    const owner = out.length >= 66 ? ethers.getAddress("0x" + out.slice(26, 66)) : null;
    checks.push(owner === null ? { status: "pass", label: "owner()", detail: "No owner() function." }
      : owner === ethers.ZeroAddress ? { status: "pass", label: "owner()", detail: "Ownership renounced (owner is the zero address)." }
      : { status: "warn", label: "owner()", detail: `Has an owner: ${owner}. Check what the owner can do.` });
  } catch { checks.push({ status: "pass", label: "owner()", detail: "No owner() function (call reverted)." }); }

  // risky selectors
  const found = Object.entries(RISKY_SELECTORS).filter(([sel]) => scanCode.includes(sel)).map(([, n]) => n);
  checks.push(scanCode === ""
    ? { status: "unknown", label: "Privileged functions in bytecode", detail: "Could not read the clone's implementation bytecode." }
    : found.length
      ? { status: montraLaunch ? "warn" : "fail", label: "Privileged functions in bytecode", detail: `Selectors present: ${found.join(", ")}${scanOf}. Presence in bytecode does not prove they are callable or by whom.` }
      : { status: "pass", label: "Privileged functions in bytecode", detail: `No mint/pause/blacklist selectors found${scanOf}.` });

  // Liquidity depth
  const dir = await montraGet(`/api/directory/tokens/${addr}`, DirSchema);
  if (dir?.token) {
    const depth = Number(ethers.formatUnits(BigInt(String(dir.token.depthWei ?? "0")), 18));
    checks.push({ status: depth >= 100 ? "pass" : depth >= 10 ? "warn" : "fail", label: "HYPE liquidity depth", detail: `${depth.toFixed(2)} HYPE across ${dir.pools.length} pool(s) known to the indexer${dir.token.altered ? "; directory flag altered=true" : ""}.` });
  } else {
    checks.push({ status: "unknown", label: "HYPE liquidity depth", detail: "The Montra directory has no pools for this token (or is unreachable)." });
  }

  // Holder concentration (Montra launches only)
  const holders = montraLaunch ? await montraGet(`/api/tokens/${addr}/holders?limit=5`, HoldersSchema) : null;
  if (holders && Number.isFinite(Number(holders.top10Pct))) {
    const t = Number(holders.top10Pct);
    checks.push({ status: t > 50 ? "fail" : t > 30 ? "warn" : "pass", label: "Holder concentration", detail: `Top 10 hold ${t.toFixed(1)}%; creator ${Number(holders.creatorPct ?? NaN).toFixed(1)}%; ${Number(holders.count ?? NaN)} holders.` });
  } else {
    checks.push({ status: "unknown", label: "Holder concentration", detail: montraLaunch ? "Holder data unavailable right now." : "Only available for Montra launches." });
  }

  checks.push(await hookScan);
  return checks;
}

export function formatRisk(addr: string, checks: Check[]): string {
  const bad = checks.filter((c) => c.status === "fail").length;
  const warn = checks.filter((c) => c.status === "warn").length;
  const unk = checks.filter((c) => c.status === "unknown").length;
  return [
    `Elysium token risk · ${addr}`,
    `${bad} fail · ${warn} warn · ${unk} unknown of ${checks.length} checks (heuristic; unknown is never a pass)`,
    "",
    ...checks.map((c) => `${ICON[c.status]} [${c.status}] ${c.label}: ${clean(c.detail, 320)}`),
    "",
    ELYSIUM_DISCLAIMER,
  ].join("\n");
}

export async function handleElysiumRiskTool(name: string, args: unknown): Promise<ToolResult> {
  try {
    if (name !== "elysium_token_risk") return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    const a = args !== null && typeof args === "object" && !Array.isArray(args) ? Object.fromEntries(Object.entries(args)) : {};
    const addr = ethers.getAddress(parseAddress(a.address, "address"));
    const checks = await runRisk(addr);
    return { content: [{ type: "text", text: formatRisk(addr, checks) }], structuredContent: { chainId: 99901, address: addr, checks } };
  } catch (e) {
    return { content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
  }
}
