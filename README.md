<div align="center">

# Finch

**The runtime layer for Agentic AI.**

Persistent memory, autonomous agents, and workflows that survive every session.

[Docs](https://docs.finch.com) · [App](https://app.finchagentic.com) · [npm](https://www.npmjs.com/package/@finchagentic/mcp) · [GitHub](https://github.com/finchagentic/mcp) · [X](https://x.com/finchagentic)

</div>

---

Most AI assistants disappear when the conversation ends. **Finch** gives them lasting state — memory that accumulates, agents that keep running, vaults that version knowledge, and workflows that continue after you close the chat.

## Why Finch

| | Without Finch | With Finch |
|--|---------------|------------|
| **Memory** | Resets every session | Full-text searchable + versioned vault, decays stale notes |
| **Agents** | One-shot tool calls | Named agents with state and audit history |
| **Workflows** | Manual chaining | Automations, monitors, packets, deep research |
| **Local** | Cloud-only | Vault + memory can run fully on your machine |

## Install

Pin an exact version (the commands below do). `@latest` is fine for a quick look at read-only tools, but do not use it
once the server can reach a funded wallet: an unreviewed new release would run with your keys, so upgrade deliberately by
bumping the pin after reading the [CHANGELOG](CHANGELOG.md).

```bash
# One-command installer (detects common MCP clients)
npx -y -p @finchagentic/mcp@4.10.0 finch install
```

### Claude Code

```bash
claude mcp add finch -s user -- npx -y -p @finchagentic/mcp@4.10.0 finch-mcp
```

### Cursor / Windsurf / Claude Desktop

```json
{
  "mcpServers": {
    "finch": {
      "command": "npx",
      "args": ["-y", "-p", "@finchagentic/mcp@4.10.0", "finch-mcp"]
    }
  }
}
```

### VS Code

```json
{
  "servers": {
    "finch": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "-p", "@finchagentic/mcp@4.10.0", "finch-mcp"]
    }
  }
}
```

<details>
<summary>Config file paths</summary>

| Client | Path |
|--------|------|
| Claude Desktop (Mac) | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Claude Desktop (Windows) | `%APPDATA%\Claude\claude_desktop_config.json` |
| Cursor | `.cursor/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| VS Code | `.vscode/mcp.json` |
| Zed | `.config/zed/settings.json` |

</details>

No LLM API key is required to start — 140 of 145 tools are plain reads/writes/on-chain calls that your MCP client's own model already drives; only 5 (`ask_finch`, `deep_research`, and scheduled agent learning) do their own multi-step reasoning server-side and need a key (see [Configuration](#configuration)). Tools load on first use.

## Quick start

```bash
finch doctor          # health check
finch setup           # local vault / memory / providers
finch vault           # inspect local vault
finch orders          # schedule Robinhood Chain DCA / TP-SL order ticks
```

Try in your MCP client:

```
remember: I prefer conservative DeFi strategies, max 5% risk
spawn an agent called research-bot to track AI agent news, update it after each session
save this thesis to vault
```

## What you get

**145 tools** across four pillars:

| Pillar | What it does |
|--------|----------------|
| **Memory** | Full-text searchable memory + versioned vault + chronicle |
| **Agents** | Spawn, recall, update named agents — `agent_recall` also pulls related memory/vault context matching the agent's goal, not just its own logged updates |
| **Workflows** | Automations, monitors, packets, deep research (auto-saves reports + auto-links related past research) |
| **Execution** | Base DeFi, Robinhood Chain, Solana (Jupiter swaps, SPL sends, pump.fun launches), Elysium (buy/sell/launch/bridge, default-deny), market data, web, GitHub |

Coding and research sessions persist the same way: `deep_research` auto-saves its report to vault and links it to related past reports; `code_session_save` does the same for coding/debugging sessions (`vault_save type=code`, versioned per project, auto-linked). Both exist so the next session — yours or another agent's — starts with real context instead of cold.

`vault_save` and `agent_spawn` also take an optional `workspaceProject` - the same named Projects a user organizes their Agents/vault content into on the webapp's Agents page. Pass a name and it's matched case-insensitively or created automatically (`list_projects` to browse what exists first). Hosted vault only - local-vault mode has no project concept.

Default palette is `core` (lighter context). Full set:

```json
"env": { "FINCH_TOOLS": "all" }
```

## Fully local

Finch is the runtime. **Your LLM is the brain. Your data stays yours.**

```bash
npx -y -p @finchagentic/mcp@4.10.0 finch setup
# enable local vault (and optional local memory)
```

| Piece | Location |
|-------|----------|
| Vault | `~/.finch/vault/` |
| Wallet | `~/.finch/wallet.json` |
| Config | `~/.finch/config.json` |
| Brain | your MCP client’s model |

Scheduled/cloud features still need an account. Core memory, vault, and public-data tools work offline of Finch cloud.

## Solana tools (`sol_*`, in the `defi` palette)

| Tool | What it does |
|------|--------------|
| `sol_wallet` | Public address of the local Solana wallet (`~/.finch/solana-wallet.json`, mode 600, AES-256-GCM; created on first use; secret never returned) |
| `sol_balance` | SOL + SPL balances (Token and Token-2022). Defaults to the local wallet |
| `sol_token_info` | Name/symbol/decimals/price/liquidity/mcap via Jupiter + DexScreener |
| `sol_quote` | Jupiter quote (exact BigInt amounts; `SOL`/`USDC`/`USDT`/`FINCH` symbols) |
| `sol_swap` | Jupiter swap, signed locally. Estimate only unless `confirmed: true`; rejects price impact > 5% |
| `sol_send` | Send SOL or an SPL token. Preview unless `confirmed: true` |
| `sol_launch_token` | pump.fun launch (image + metadata upload, optional dev buy). Preview unless `confirmed: true`; needs `devBuySol + 0.03` SOL |

**Spending is default-deny:** `sol_swap`/`sol_send`/`sol_launch_token` only execute when the operator sets `FINCH_SOL_ALLOW_SPEND=1` (per-call caps: `FINCH_SOL_MAX_SEND_SOL` default 1, `FINCH_SOL_MAX_SWAP_SOL` default 5). Swap/launch transactions are verified (program allowlist, lookup tables, simulation) before signing.

Set `FINCH_SOLANA_RPC_URL` for a private RPC (the URL/key is never echoed in tool output). Official `$FINCH` CA (Elysium): `0xb7d1ac22951f4c1c1ed8f5af8cee9f6faed1b6e3`; in `sol_*` tools the symbol `FINCH` still resolves to the earlier Solana pump.fun mint (see [docs/solana.md](docs/solana.md)).

## Elysium tools (`elysium_*`, in the `elysium` and `defi` palettes)

Read-only access to [Elysium](https://elysium.kinetiq.xyz/docs/what-is-elysium), Kinetiq's Hyperliquid L2 (chain `99901`, HYPE gas). No wallet, key or account needed: chain data comes from the public Elysium RPC and token data from the [Montra](https://montramarkets.xyz/docs/api) public indexer API. Nothing here signs or sends.

| Tool | What it does |
|---|---|
| `elysium_status` | Latest block, gas price, indexer lag, platform totals (tokens launched, holders, swaps, volume, fees) |
| `elysium_tokens` | Montra launchpad tokens by `sort` (`trending`, `new`, `mcap`, `volume`, `holders`, …) and `stage`, or search every Elysium token by name, symbol or address |
| `elysium_token` | One token: price, market cap, volume, holders; for Montra launches also pool fee, creator-fee recipient, sealed liquidity, graduation and holder concentration |
| `elysium_wallet` | A wallet's HYPE balance and the Montra-indexed tokens it holds, with USD value |
| `elysium_token_risk` | Heuristic risk report for any Elysium token from its own bytecode and state: proxy shape, `owner()`, mint/pause/blacklist selectors (a clone's implementation is scanned, not the clone), Montra-launch status, HYPE liquidity depth, holder concentration, and a quick Uniswap v4 hook check (`buy X% / sell Y%` when the hook takes a swap cut). `unknown` is never a pass; not an audit |
| `elysium_hook_scan` | Uniswap v4 hook scanner for a token, pool id or hook on Elysium: permissions, fees read from the hook, owner/admin functions and real quoted buy-then-sell round trips (see [below](#uniswap-v4-hook-scanner-elysium_hook_scan-scan_v4_hook)) |
| `scan_v4_hook` | The same hook facts for a hook address on Elysium, HyperEVM, Ethereum, Base, Arbitrum, BNB Chain or Robinhood Chain (fee sizes are read on Elysium only) |
| `elysium_buy` / `elysium_sell` | Trade a **Montra launch** against native HYPE from the local wallet via Montra's LaunchRouter (addresses read from Montra's registry, the pool's hook checked against it). Preview, then confirm with the returned `quoteId`; sells first send an exact-amount approval to the router. The preview also carries an informational `hook_scan` block (family, hook, buy/sell fee, owner kind, warning/danger codes) that never changes the quote, caps or gate |
| `elysium_launch_token` | Launch a token through the Montra factory (name, symbol, description, https links, fee tier 1/2/3/5/10%, optional first buy). **Irreversible**; no image is uploaded |
| `elysium_bridge_deposit` | Bridge native HYPE HyperEVM → Elysium (`Inbox.depositEth`), landing at the same address. Withdrawals back take about a day and are not covered |

**Spending is default-deny, twice.** `elysium_buy`/`sell`/`launch_token`/`bridge_deposit` only run when the operator sets **both** `FINCH_ELYSIUM_ALLOW_SPEND=1` and the global `FINCH_ALLOW_SPEND=1`, then go through the shared spend gate: kill-switch, per-call and rolling-24h USD caps (`FINCH_MAX_SPEND_USD_PER_CALL` / `_PER_DAY`), a single-use `quoteId` bound to the exact parameters, and a HYPE/USD price cross-checked between Hyperliquid and Montra (unpriceable or disagreeing sources refuse). Trades additionally refuse price impact above 5%, quote drift above 0.5% between preview and confirm, buy fees above 10% (anti-snipe windows), non-HYPE-quoted pools and any token the Montra lens does not know. Every transaction is simulated with `eth_call` first. **Not yet proven with real funds**: simulation against live contracts only.

Prompts: `elysium-watch` (spawns a persistent read-only watcher agent) and `elysium-token-check <address>` (market data, risk checks and the hook scan).

Token names and symbols are chosen by whoever launched the token (many tokens share a symbol), so output is fenced as untrusted and `elysium_tokens` warns on duplicate symbols: only the address identifies a token. Tokens that are not Montra launches are reported without Montra's no-owner/no-mint claims. Set `FINCH_ELYSIUM_RPC_URL` (for example an Alchemy endpoint) to replace the shared public RPC; `elysium_status` warns if it is not on chain 99901 and the spend tools refuse. Not financial advice.

## Uniswap v4 hook scanner (`elysium_hook_scan`, `scan_v4_hook`)

Read-only, keyless (Elysium RPC, and the public Montra / DexScreener / signature-database endpoints for hints), in the `elysium` and `defi` palettes. Given a token, a v4 pool id or a hook address it reports what the hook can do and what trading through the pool really costs. **It is not a safety audit and not advice**; it reports what the contracts expose and what the pool's own quoter returns at one block.

| Tool | Input |
|---|---|
| `elysium_hook_scan` | exactly one of `token` (address), `pool_id` (0x 32-byte) or `hook` (address); optional `sizes` (1-6 HYPE amounts between 0.001 and 1000, default `[0.01, 0.1, 1, 10]`) |
| `scan_v4_hook` | `chain` (`elysium`, `hyperevm`, `ethereum`, `base`, `arbitrum`, `bnb`, `robinhood`) and `hook` (address) |

**Method**

- **Permissions** are decoded from the low 14 bits of the hook address (Uniswap v4 `Hooks.sol`), including whether the hook can take a swap cut (`beforeSwapReturnsDelta` / `afterSwapReturnsDelta`) or intercept swaps. The hook's runtime code is hashed and checked for `delegatecall`, `selfdestruct` and proxy slots.
- **Pool key proof:** for a token or pool id the key is rebuilt from the `Initialize` event and accepted only if `keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks))` equals the pool id. When a token has several pools, the deepest HYPE-quoted one is scanned and the others are listed.
- **Fees** are read from the hook contract for the families Finch verified against pool quotes: Montra, Boxa (`boxa-uni`, `boxa-v4`, `boxa-pairs`), ElysPump and Kleos (`kleos-v4`, `kleos-v4b`). That gives the buy fee, sell fee, platform share and the early-buy limit. A hook outside this list gets the generic address-bit and bytecode facts only; fee-like zero-argument getters are shown raw, with no decoded buy/sell fee.
- **Round trips:** each size is a buy quote of that many HYPE and then a sell quote of exactly the tokens received, both from the pool's own quoter (a V4Quoter bound to that family's PoolManager; Kleos is quoted through its router) at one pinned block. The cost is split into the **hook fee** (compounded over both legs) and the **price impact** (the remainder), shown separately. Where a family's router can be simulated, the same size is also run as a real back-to-back round trip in `eth_simulateV1` from a throwaway funded address.
- **Owner and admin:** `owner()`, pending owner and proxy admin where present, and the function selectors found in the bytecode (names from a built-in table, then public signature databases verified by hashing). Capabilities are plain-words sentences derived only from the selectors found: they say what exists, not who may call it or whether it was used.
- **Findings** have a level (`info`, `notice`, `warning`, `danger`) and a stable code; the structured result follows the schema `finch.v4hookscan/1` (published as the tools' `outputSchema`).

**Limits (read these)**

- Quotes are not guarantees. The pool's quoter cannot see a **transfer tax** built into the token itself, so a taxed token delivers less than any quote.
- A hook can **change its fee over time** (dynamic fees, anti-snipe windows, owner-set fees): the fee can differ between the quote and your swap, and a scan is a snapshot of one block.
- Upgradeable logic and proxies can change behaviour after the scan; **anti-snipe state changes** are only described, not simulated.
- The sell leg is quoted from the same pre-trade state as the buy leg, so it does not see the price move the buy causes; the simulated round trip (when present) does.
- Pools quoted in an asset other than HYPE (for example KNTQ pairs) are reported with their fee settings, but HYPE-denominated sizes are not quoted.
- `scan_v4_hook` on HyperEVM, Ethereum, Base, Arbitrum, BNB Chain and Robinhood Chain reads permissions, code, owner and functions only; **fee sizes are read on Elysium only**. Unknown hooks get generic bits only.
- Token names, symbols and signature names are third-party data: the server fences the text output as untrusted and the structured fields are sanitized strings.

Nothing is signed and no wallet is used. All RPC reads go through a throttled client (the public Elysium RPC rate-limits above roughly 10 requests per second); on a transport failure of the primary Elysium RPC the scan retries on `https://rpc-live.boxa.club`. Override the RPC per chain with `FINCH_ELYSIUM_RPC_URL`, `FINCH_HYPEREVM_RPC_URL`, `FINCH_ETH_RPC_URL`, `FINCH_RPC_URL` (Base), `FINCH_ARBITRUM_RPC_URL`, `FINCH_BNB_RPC_URL`, `FINCH_RH_RPC_URL`.

## Launchpad tools (`launchpad_*`, in the `defi` palette)

Launch and trade tokens on the **Finch launchpad** (Base, Robinhood Chain and Solana). Every launch also gets an AI founder that builds
a real web product, funded by the coin's trading fees. The wallet is **local** (`~/.finch/wallet.json`); the key never leaves
your machine and no tool returns it.

| Tool | What it does |
|---|---|
| `launchpad_wallet` | Local EVM address, ETH on Base + Robinhood, spend-gate state and caps (creates the wallet on first use) |
| `launchpad_pairs` | What a token can be paired with on each chain, and the fee split |
| `launchpad_launches` | Browse launches (`new`, `mcap`, `volume`, `gainers`, `holders`) |
| `launchpad_token` | Price, market cap, volume, holders, and the AI founder (status, version, product URL) |
| `token_risk_check` | Read-only risk report for any token on Solana, Robinhood Chain or Base: conservative 0-100 score plus pass/fail/unknown on-chain checks (authorities, ownership, mint/pause/blacklist functions, holder concentration, LP lock). Heuristic, not advice; needs `finch login` or an API key |
| `launchpad_launch_token` | Launch a token. Preview unless `confirmed: true` |
| `launchpad_buy` / `launchpad_sell` | Trade a launched token through Uniswap v4. Preview, then confirm with the returned `quoteId` |

**Fee split of a new launch (written into the locker at launch, permanent):** 90% of trading fees fund the AI founder's budget
wallet, 10% go to you, 0% to Finch. `burn` and 0%-fee launches route nothing to the agent; a quote that cannot fund the agent keeps
100% with you (the preview says which applies).

**Safety**
- Spending is **default-deny**: set `FINCH_LAUNCHPAD_ALLOW_SPEND=1` to allow `launchpad_launch_token`, `launchpad_buy`, `launchpad_sell`.
- Caps per call: `FINCH_LAUNCHPAD_MAX_BUY_ETH` (default 0.05), `FINCH_LAUNCHPAD_MAX_BUY_USDG` (default 100), `FINCH_LAUNCHPAD_MAX_GAS_ETH` (default 0.01). Junk values fail closed.
- Before signing a launch the tool checks the server's answer field by field (launcher, factory, locker, tick, fee, and that the
  recipients are exactly the expected split) and simulates the transaction; a tampered response is refused and nothing is sent.
- Trades: slippage default 1% (ceiling 5%), price impact above 5% refused, the transaction is simulated before it is sent.
- To move ETH out of the wallet use `base_mcp_send`.

### Solana (`chain: "solana"`)

Solana is not a copy of the EVM flow:

- **Reads** (`launchpad_pairs`, `launchpad_launches`, `launchpad_token`): SOL-denominated; pass the exact, case-sensitive base58 mint.
- **Launch executes in your Finch account, not your local wallet.** A Solana launch creates a 1B-supply SPL mint (9 decimals, mint
  authority revoked) and a single-sided Meteora DAMM v2 pool priced by `startingMarketCapSol` (whole SOL, default 30). It costs about
  **0.025 SOL** of rent and fees, paid by your **Finch custodial Solana wallet**. The agent's share is not split by a contract:
  Finch's fee-claim job claims LP fees from that Finch wallet, sends 90% to the coin's AI founder and leaves 10% with you; Finch takes 0%.
  Launching from a local wallet would never fund the AI founder, so the tool does not do it.
  - **It needs `finch login`** (a real session token: `FINCH_SESSION_TOKEN` or the token cached by `finch login`). A `FINCH_API_KEY`
    or a wallet signature is not enough; without a session the tool stops with a "run `finch login`" error before contacting the launch route.
  - The preview shows your Finch Solana wallet address and its SOL balance so you can fund it (`GET /launchpad/solana/wallet`).
  - Optional `boostSol` deposits SOL into the AI founder's budget. `FINCH_LAUNCHPAD_MAX_SOL_LAUNCH` (default 0.5 SOL) caps boost + rent.
  - It is a server-side action and is **never retried**. If the response is lost, check `launchpad_token` and your Finch wallet before trying again.
- **Buy / sell use your LOCAL Solana wallet** (`sol_wallet`, `~/.finch/solana-wallet.json`) with a direct Meteora cp-amm swap
  (Jupiter refuses fresh Finch pools). The instruction builders and the quote math are byte-for-byte ports of Finch's backend
  (parity tests import the backend modules). Only Finch-launched mints are accepted (checked via `launchpad_token`, and the pool is
  verified on-chain: owned by cp-amm, WSOL + your token). The transaction is checked to contain exactly the planned instructions,
  only cp-amm / token / ATA / system / compute-budget programs, and is simulated: SOL leaving the wallet is capped at input + 0.01 SOL.
  Slippage default 1% (ceiling 5%), price impact above 5% refused, quote drift above 0.5% between preview and execution refused,
  per-buy cap `FINCH_LAUNCHPAD_MAX_BUY_SOL` (default 0.5). Same default-deny `FINCH_LAUNCHPAD_ALLOW_SPEND=1`.
- Not yet proven: no Solana transaction has been sent through these tools; buy/sell are covered by mocks, byte parity with the backend
  and read-only mainnet simulation only.

## Configuration

| Variable | Purpose |
|----------|---------|
| `FINCH_SESSION_TOKEN` | Signed-in session (vault/memory/agents against your account) |
| `FINCH_API_KEY` | API key (`finch_sk_…`) |
| `FINCH_TOOLS` | `core` (default) · `all` · or palettes like `memory,defi` |
| `FINCH_PROVIDER` | Force `bankr` · `anthropic` · `openai` · `grok` |
| `FINCH_MODEL` | Model override for host-side loops |
| `BANKR_API_KEY` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GROK_API_KEY` | Required for `ask_finch`, `deep_research`'s synthesis stages, and scheduled-agent learning extraction — these do their own multi-step reasoning server-side and there is no free hosted fallback (BYOK only, one key is enough) |
| `FIRECRAWL_API_KEY` | Better crawl quality (optional) |
| `GITHUB_TOKEN` | For `github_search_code` |
| `ALCHEMY_API_KEY` | Faster Base RPC (optional) |
| `FINCH_SOL_ALLOW_SPEND` | Set to `1` to let `sol_swap`/`sol_send`/`sol_launch_token` execute (default: disabled). Caps: `FINCH_SOL_MAX_SEND_SOL` (1), `FINCH_SOL_MAX_SWAP_SOL` (5) |
| `FINCH_SOLANA_RPC_URL` | Solana RPC for `sol_*` tools (default `https://api.mainnet-beta.solana.com`) |
| `FINCH_ELYSIUM_RPC_URL` | Elysium RPC for `elysium_*` tools (default `https://rpc.elysium.kinetiq.xyz`, shared and rate limited) |
| `FINCH_ELYSIUM_ALLOW_SPEND` | Set to `1` (together with `FINCH_ALLOW_SPEND=1`) to let `elysium_buy`/`sell`/`launch_token`/`bridge_deposit` execute (default: disabled) |
| `FINCH_HYPEREVM_RPC_URL` | HyperEVM RPC for `elysium_bridge_deposit` (default `https://rpc.hyperliquid.xyz/evm`) |

**Cost model:** almost everything is free to run — the other 140 tools are plain API/RPC calls, and your MCP client's own model (Claude, GPT, whatever's driving the chat) does all the tool-selection reasoning at no cost to Finch. The 5 exceptions above need their own key because their reasoning happens *inside* the tool call, invisible to your client, and can't be delegated to it. Set exactly one of the four env vars and every tool that needs it will use it automatically.

Guided setup:

```bash
npx -y -p @finchagentic/mcp@4.10.0 finch setup
```

## Security

Defaults are deny-by-default. Everything below is enforced in code and covered by tests (`test/spend-gate.test.ts` and friends).

| # | Boundary | Rule |
|:-:|----------|------|
| 1 | Prompt injection | Output of `web_scrape`, `web_search`, `deep_research`, `github_*` and `memory_search` is wrapped in `<untrusted_content source="…">` with a standing "data, not instructions" note; the fence cannot be closed from inside |
| 2 | EVM spend is default-deny | Nothing leaves the local wallet unless the operator sets `FINCH_ALLOW_SPEND=1` in the MCP server env (Solana: `FINCH_SOL_ALLOW_SPEND=1`, launchpad: `FINCH_LAUNCHPAD_ALLOW_SPEND=1`, Elysium: both `FINCH_ELYSIUM_ALLOW_SPEND=1` and `FINCH_ALLOW_SPEND=1`) |
| 3 | Preview-bound confirmation | `confirm:true` alone never spends. A preview call mints a single-use `quoteId` bound to the exact parameters; the executing call must repeat the same params with `confirm:true` + that `quoteId` |
| 4 | Caps and allowlist | `FINCH_MAX_SPEND_USD_PER_CALL` (default $100), `FINCH_MAX_SPEND_USD_PER_DAY` (default $500, rolling 24h, bigint ledger in `~/.finch/spend-ledger.json`), optional `FINCH_SPEND_ALLOWLIST=0x…`. Unpriceable spends are refused (fail closed); ETH/USD is sanity-bounded |
| 5 | Kill-switch | `FINCH_SPEND_DISABLED=1` or the file `~/.finch/spend.OFF` stops every spend immediately. Only the operator can release it |
| 6 | Model can only tighten | `wallet_policy` can lower caps, narrow the allowlist and engage the kill-switch; it cannot raise, widen or release |
| 7 | Unattended orders | `rh_dca_create`/`rh_bracket_create` need the same preview + `quoteId`; `rh_orders_tick` re-checks the kill-switch, enable flag and daily cap on every fill, uses integer wei accounting, and sanity-checks prices. A corrupt order book stops the tick rather than being overwritten |
| 8 | Allowances | Exact-amount approvals only, spender/target allowlist, calldata validation and `eth_call` simulation before signing; `approvals_list` / `approvals_revoke` to audit and remove them |
| 9 | Pinned install | Use an exact `@finchagentic/mcp@4.10.0` pin for anything with wallet access; `@latest` only for read-only trials |
| 10 | Secrets | `vault_get_credential` is masked unless `reveal:true`, and is not marked auto-runnable. `~/.finch` is `0700`, files `0600`, writes are atomic; a corrupt config/index is backed up and never overwritten |
| 11 | Wallet encryption | Set `FINCH_WALLET_PASSPHRASE` for a portable scrypt-derived key (existing keystores are migrated on first unlock). Without it the key derives from a random per-install secret + machine info |
| 12 | Network egress | `web_scrape` refuses private/loopback/metadata addresses in any spelling (IPv4-mapped, NAT64, hex, decimal) and re-validates every redirect hop. BYOK provider keys are only sent to the official backend unless `FINCH_ALLOW_CUSTOM_BACKEND_BYOK=1` |
| 13 | Premium tier | An API key unlocks premium tools only if the backend accepts it; otherwise hold ≥1 FINCH on Robinhood Chain |
| 14 | Tool annotations | Fail closed: any tool without an explicit classification is reported as destructive so clients confirm first |
| 15 | Credential vault | Never paste secrets into prompts or third-party tools |
| 16 | Data disclosure | Know what leaves the machine (LLM, Firecrawl, GitHub, chain RPCs; `elysium_*` sends the token/wallet addresses you query to the Montra indexer; `elysium_hook_scan` also queries DexScreener and, for unknown function selectors, the public signature databases openchain.xyz / 4byte.directory) |
| 17 | Server monitors | Scheduled jobs need explicit confirmation |

Presets for a smaller attack surface: `FINCH_TOOLS=solana-trader`, `launcher`, `elysium`, `research`, `defi`, `core`, `memory`, `coder` (comma-combinable).

## Troubleshooting

| Problem | Fix |
|---------|-----|
| Tools missing | Fully restart the MCP client |
| Old version | `npx clear-npx-cache` then restart |
| Auth issues | `finch login` or set `FINCH_API_KEY` / `FINCH_SESSION_TOKEN` |
| `ask_finch`/`deep_research` error: "No LLM provider configured" | Set one of `BANKR_API_KEY` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GROK_API_KEY` — see [Configuration](#configuration), no free fallback exists |
| Diagnose | `finch doctor` |

## Links

| | |
|--|--|
| **Docs** | [docs.finchagentic.com](https://docs.finchagentic.com) |
| **App** | [app.finchagentic.com](https://app.finchagentic.com) |
| **npm** | [@finchagentic/mcp](https://www.npmjs.com/package/@finchagentic/mcp) |
| **GitHub** | [github.com/finchagentic/mcp](https://github.com/finchagentic/mcp) |
| **X** | [@finchagentic](https://x.com/finchagentic) |

---

MIT License · Finch
