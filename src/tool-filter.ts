import { Tool } from "@modelcontextprotocol/sdk/types.js";

// Tool-subset filter. Full handler map stays intact (any tool can still be
// invoked by name); only the LIST response sent to clients is trimmed by
// FINCH_TOOLS, to cut LLM context cost. Default = "core".
//
//   FINCH_TOOLS=core|defi|research|memory|coder|solana-trader|launcher|elysium|all, or comma-separated
//
// Unknown presets fall back to all to avoid silently hiding tools.

// Each preset's regex is checked against every tool name in ALL_TOOLS by
// tools-registration.test.ts (see "every tool matches at least one preset")
// - a tool that matches no preset's regex is invisible under every FINCH_TOOLS
// setting except "all", which happened silently to 33/121 tools before that
// test existed (rh_* order-management tools, all *_automation tools, packets,
// playbooks, wallet balance/sign, miroshark, stock_* - a user on
// FINCH_TOOLS=defi couldn't even see rh_order_cancel for an order placed
// through that same preset). New tools MUST match a preset or the test fails
// the build, instead of quietly vanishing like these did.
const PRESETS: Record<string, RegExp> = {
  core: /^(memory_|vault_|code_session_save|list_projects|agent_|ask_finch|finch_status|finch_diagnostics|finch_shell_chat|get_wallet_address|get_wallet_balance|wallet_sign_message|wallet_policy|approvals_|chronicle_|packet_)/,
  defi: /^(get_market_data|get_token_data|compare_tokens|market_overview|token_history|get_base_token_data|stock_fundamentals|stock_insider|stock_events|market_thesis|trade_plan|base_mcp_|rh_|sol_|launchpad_|base_|elysium_|scan_v4_hook|get_defi_yields|score_token|check_token|token_risk_check|scan_market|get_wallet_balance|wallet_sign_message|wallet_policy|approvals_|create_automation|list_automations|pause_automation|delete_automation|get_automation_runs|run_automation|miroshark_|stake_|unstake_finch|claim_vested_rewards)/,
  research: /^(memory_|vault_|code_session_save|list_projects|deep_research|research_compare|research_chain|web_search|web_scrape|schedule_research|list_monitors|cancel_monitor|ask_finch|stock_fundamentals|stock_insider|stock_events)/,
  memory: /^(memory_|vault_|code_session_save|list_projects|agent_|chronicle_)/,
  // Solana-only trader: market data, sol_*, Solana launchpad legs, safety rails.
  "solana-trader": /^(get_market_data|get_token_data|compare_tokens|market_overview|token_history|score_token|check_token|token_risk_check|scan_market|sol_|launchpad_(wallet|pairs|launches|token|buy|sell)|wallet_policy|get_wallet_address|web_search|finch_status|memory_(add|search))/,
  // Elysium (Kinetiq's Hyperliquid L2): read-only chain/token/wallet tools plus memory/vault to keep notes.
  elysium: /^(elysium_|scan_v4_hook|finch_status|memory_(add|search)|vault_(save|search))/,
  // Launchpad operator: launch + trade Finch-launched tokens, approvals hygiene, orders.
  launcher: /^(launchpad_|get_wallet_address|get_wallet_balance|wallet_policy|approvals_|rh_orders_|rh_dca_create|rh_bracket_create|rh_order_cancel|rh_mcp_(status|balance)|base_mcp_(status|balance)|get_base_token_data|finch_status)/,
  coder: /^(audit_contract|github_|code_session_save)/,
};

export function filterTools(allTools: Tool[]): Tool[] {
  // Default is "core" - keeps LLM context cost low while everything
  // is still callable by name. Power users opt back in via
  // FINCH_TOOLS=all. Explicit empty env still means "all" for back-compat.
  // FINCH_PRESET is the friendly alias (single preset name only); FINCH_TOOLS
  // stays the power-user env (comma-separated combos + all).
  const raw = (process.env.FINCH_TOOLS ?? process.env.FINCH_PRESET ?? "core").trim().toLowerCase();
  const env = raw === "" ? "core" : raw;
  if (env === "all") return allTools;

  const presetKeys = env.split(",").map((s) => s.trim()).filter(Boolean);
  const patterns = presetKeys
    .map((k) => PRESETS[k])
    .filter((p): p is RegExp => !!p);

  if (patterns.length === 0) {
    // Unknown preset(s) - surface full tool set rather than silently hide.
    return allTools;
  }

  return allTools.filter((t) => patterns.some((p) => p.test(t.name)));
}
