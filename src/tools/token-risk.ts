// token_risk_check — read-only token risk report (Solana / Robinhood Chain / Base).
// The scoring runs on the Finch backend (GET /radar/check, the SAME logic as the app's Token Radar); this tool only
// authenticates, validates input, and renders. Output includes token-provided strings (name/symbol), so the server
// fences it as untrusted (see untrusted.ts). Heuristics, not advice. Nothing here signs or sends.

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ToolResult } from "../types.js";
import { callConvex } from "../convex.js";

export const TOKEN_RISK_DISCLAIMER = "Not financial advice. Scores are heuristics from on-chain data; \"unknown\" checks are never treated as safe.";

export const TOKEN_RISK_TOOLS: Tool[] = [
  {
    name: "token_risk_check",
    description:
      "Risk-check a token on Solana, Robinhood Chain or Base using real on-chain checks (Solana: mint/freeze authority, holder concentration, creator share, metadata mutability, token-2022 extensions; EVM: ownership, mint/pause/blacklist functions, proxy, transfer simulation, holder concentration, LP lock for Finch launches). " +
      "Returns a conservative 0-100 risk score (higher = riskier), a Low/Medium/High level, the share of checks that could be verified, and a pass/fail/unknown list with plain-language reasons. Unknown never counts as safe. Read-only; needs `finch login` or an API key. Not financial advice.",
    inputSchema: {
      type: "object",
      properties: {
        chain: { type: "string", enum: ["solana", "robinhood", "base"] },
        address: { type: "string", description: "Token address (0x…) on robinhood/base, or the exact case-sensitive base58 mint on Solana." },
      },
      required: ["chain", "address"],
    },
  },
];

const EVM = /^0x[0-9a-fA-F]{40}$/;
const SOL = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function parseRiskArgs(a: Record<string, any>): { chain: "solana" | "robinhood" | "base"; address: string } {
  const chain = String(a?.chain ?? "").toLowerCase();
  if (chain !== "solana" && chain !== "robinhood" && chain !== "base") throw new Error('chain must be "solana", "robinhood" or "base".');
  const address = String(a?.address ?? "").trim();
  if (chain === "solana" ? !SOL.test(address) : !EVM.test(address)) {
    throw new Error(chain === "solana" ? "address must be a base58 Solana mint address." : "address must be a 0x token address.");
  }
  return { chain, address };
}

const ICON: Record<string, string> = { pass: "✔", fail: "✖", unknown: "?" };
// eslint-disable-next-line no-control-regex
const clean = (s: unknown, max = 200) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max);

export function formatRisk(r: any): string {
  const checks: any[] = Array.isArray(r?.checks) ? r.checks : [];
  const lines = [
    `Token risk (${clean(r?.chain, 12)}) ${clean(r?.address, 64)}${r?.name || r?.symbol ? ` — ${clean(r?.name, 40)} ${r?.symbol ? "($" + clean(r.symbol, 12) + ")" : ""}` : ""}`,
    `Risk: ${clean(r?.level, 8).toUpperCase()} · score ${Number(r?.score)}/100 (higher = riskier) · ${Number(r?.confidence)}% of checks verified${r?.cached ? " · cached" : ""}`,
    "",
    ...checks.map((c) => `${ICON[c.status] ?? "?"} [${clean(c.status, 8)}] ${clean(c.label, 80)} — ${clean(c.detail, 300)}`),
    "",
    TOKEN_RISK_DISCLAIMER,
  ];
  const mkt = ["priceUsd", "marketCapUsd", "liquidityUsd", "volume24hUsd"].filter((k) => typeof r?.[k] === "number");
  if (mkt.length) lines.splice(3, 0, mkt.map((k) => `${k}=${r[k]}`).join(" · "));
  return lines.join("\n");
}

export async function handleTokenRiskTool(name: string, args: Record<string, any>): Promise<ToolResult> {
  try {
    if (name !== "token_risk_check") return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    const { chain, address } = parseRiskArgs(args ?? {});
    const r = await callConvex(`/radar/check?chain=${chain}&address=${encodeURIComponent(address)}`, "GET", undefined, "token_risk_check");
    if (!r || typeof r !== "object" || typeof r.score !== "number" || !Array.isArray(r.checks)) {
      return { content: [{ type: "text", text: "Error: unexpected response from the Finch backend." }], isError: true };
    }
    return { content: [{ type: "text", text: formatRisk(r) }], structuredContent: r as Record<string, unknown> };
  } catch (e) {
    return { content: [{ type: "text", text: `Error: ${String((e as any)?.message ?? e)}` }], isError: true };
  }
}
