# Uniswap v4 hook scan (`elysium_hook_scan`, `scan_v4_hook`)

Read-only. Every figure is read from chain or quoted by the pool's own quoter; fields that could not be read are omitted (never 0). Not a safety audit and not advice. Report schema: `finch.v4hookscan/1` (`src/v4-hook-schema.ts`, zod; the MCP `outputSchema` is derived from it).

## What a scan reads

| Part | How |
|---|---|
| Pool (token or pool id) | Candidate pools come from the PoolManager `Initialize` events of the four Elysium PoolManagers (`topic3`/`topic2` = the token, or `topic1` = the pool id). The key in the event is **proven**: `keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks))` must equal the pool id, or the pool is not reported (`poolResolved:false` + reason). If logs cannot be read, Montra's directory keys are accepted only if they hash to the pool id. Several pools per token: the deepest HYPE-quoted one is scanned (Montra directory / DexScreener depth as a hint, on-chain `liquidity / sqrtPrice` as proxy); the rest are listed in `otherPools`. |
| Permissions | Low 14 bits of the hook address (v4-core `Hooks.sol`); `canTakeSwapCut` = either swap-returns-delta bit; `addressBitsValid` = `Hooks.isValidHookAddress`. |
| Code | `eth_getCode`: size, keccak, risky opcodes found by walking opcodes (PUSH data skipped): DELEGATECALL, SELFDESTRUCT, CREATE/CREATE2, CALLCODE; EIP-1967 / 1167 proxy slots. A registry hook whose code hash differs from the recorded one is flagged. |
| Functions | Dispatcher selectors = `PUSH4 sel ... EQ/SUB/XOR ... JUMPI`; a second, distant dispatcher (an embedded contract such as a token the hook deploys) is not attributed to the hook. Signatures: built-in database, then openchain, then 4byte; **every candidate is verified by hashing** (name must hash to the selector), ambiguous names are withheld, a remote zero-argument getter that does not answer an `eth_call` loses its name. Categories: fee / ownership / pause / upgrade / withdraw / limits / blocklist / other; kind: getter / action / callback. `gated` = an `eth_call` of the function with placeholder arguments from a non-owner caller (Multicall3 is `msg.sender`): refused with an access error = `true`, succeeded = `false`, anything else = `"unknown"`. |
| Owner | `owner()` / `pendingOwner()`; zero = renounced; EOA vs contract by code (EIP-7702 delegated wallets count as EOA). |
| Fees (Elysium) | From the hook contract, per family, see below. Other chains: only fee-like zero-argument constants are read into `fees.raw`; no buy/sell fee is shown. |
| Round trips | For 0.01 / 0.1 / 1 / 10 HYPE (or `sizes`): buy quote of that many HYPE, then sell quote of exactly the tokens received, from the pool's own quoter at one pinned block. `hookFeePct` = buy and sell fees compounded; `priceImpactPct` = cost − fee (clamped at 0 with a note); unknown fee gives `null`, never a guess. |
| Simulated execution | The same sizes executed through the family's router in `eth_simulateV1` from a funded throwaway address (state override; nothing is sent): buy, approvals, sell back-to-back. The buy output equals the quoter's to the wei on every verified family. |

## Verified families (Elysium 99901, read 2026-12-03)

| Family | Hook | PoolManager | Quoter / router quote | Fee getters (verified against quotes) |
|---|---|---|---|---|
| Montra | `0x6b12…f8ec` (dynamic fee flag) | uni `0xE2e1…23F1` | V4Quoter `0x9761…259F` `quoteExactInputSingleV4(uint256)` | buy `currentBuyFeeRate(poolId)` pips; sell `poolConfig(poolId)` word 0 (`totalFeePips`); platform share = `protocolFeePips / totalFeePips`; early buy `MAX_EARLY_BUY_FEE_PIPS` / `_WINDOW` + pool `earlyBuyFeeStartPips` / `Window` / `Until`; owner `owner()` (a contract) |
| Boxa Uniswap launcher v1–v4 | `0x00C0…2aCC`, `0x10f1…2aeC`, `0x22D6…2aeC`, `0x5125…eAeC` | uni | same | per leg `BASE_FEE_PIPS` + `pools(poolId)` word 8 (buy) / word 9 (sell); `extraCutBps` (owner `setExtraCutBps`, ceiling `MAX_EXTRA_CUT_BPS`), `ANTI_SNIPE_DURATION` (v1) |
| Boxa v4 | `0xBCc1…6acC` | boxa `0x06C6…B2c4` | V4Quoter `0x1ad2…6fea4` `quoteExactInputSingle(uint128)` | last two words of `pools(poolId)` = buy, sell (pips); `TREASURY_BPS` = platform share; `ANTI_SNIPE_DURATION` |
| Boxa v4 pairs | `0xB3E2…2AcC` (pairs, quote asset often KNTQ) | boxa | same | same layout as Boxa v4 (11 words) |
| ElysPump v2 | `0xe11C…20Cc` | elys `0x5fb0…9600` | V4Quoter `0x4861…ca6b` (uint128) | buy `currentBuyFeeBps(token)`; sell `launches(token)` word 4 (bps); `PLATFORM_SHARE_BPS`; `MAX_SNIPE_SECS` / `MAX_SNIPE_BPS`; owner EOA |
| Kleos v4 / v4b | `0x0c83…E0Cc` / `0xD506…EAcC` | kleos `0xB308…2490` | the router quotes by token: `quoteBuy/quoteSell(token, amount[, 0])` (`0xBA0b…344c` / `0xB15D…c6Fc3`) | `taxOf(token)`: word 2 buy, word 3 sell, word 4 platform share (bps); `MAX_TAX_BPS` |
| Plain pool | no hook | any | PoolManager's quoter | LP fee from slot0 (static) |
| Ascend, Volta, Quoted | recognised by address (Boxa market index label) | uni / elys | PoolManager's quoter | fee layout **not decoded**: quotes and fee-like constants only |

Checks done: pool key proof for 421 pools (421/421 hash matches, 12+ pools per family probed live); for each family the fee read from the hook reproduces the quoted buy/sell cost at 0.01 HYPE within price impact (e.g. Boxa v4 2%/2% reads 3.96%, quotes 3.97%; Boxa uni v2 HELIOS 2%/2.5% reads 4.45%, quotes 4.47%; Kleos 1%/1% reads 1.99%, quotes 2.03%). Boxa uni `pools()` words 8/9 were calibrated on 60+ pools by comparing an implied per-leg fee (quote vs slot0 spot) with the words: buy 1.002 / 2.002 / 3.002 / 10.001 % for words 0 / 10000 / 20000 / 90000 on top of the 1% base.

## Honesty notes and limits

- **Quote vs back-to-back.** Each quote leg is computed against the pool state at the pinned block, so the sell quote does not see the price move the buy causes. The quoted round trip therefore measures how far a size moves the price against an unmoved pool (and counts the impact on both legs); a real immediate back-to-back trade sells into the post-buy state and costs about the fees only (simulated: Montra 10 HYPE 12.5% quoted vs 1.99% simulated). In a pool nobody has bought from yet the sell quote can revert (`NotEnoughLiquidity`) although the sell after your own buy works; the report keeps both numbers and says so.
- **Transfer taxes** built into a token are invisible to the quoter: a fee-on-transfer token delivers less than quoted. The simulated execution moves real token balances, so it exposes such a tax only where it applies to the transfers the router performs.
- **Fees can change.** A hook may raise a fee or open an anti-snipe window between the quote and the swap; reads are at one block.
- **Upgradeable logic.** Proxy hooks and DELEGATECALL can change behaviour after the scan.
- **Function list = what exists**, not who may call it or whether it was used. `gated` is a probe with placeholder arguments, not a proof.
- **Hook-only scans** on HyperEVM, Ethereum, Base, Arbitrum, BNB Chain and Robinhood Chain report permissions, code, owner, proxy and functions; fee sizes are decoded on Elysium only (as the families were only verified there).
- **Non-HYPE quote assets.** Sizes are HYPE-denominated; pools quoted in KNTQ/USDC get fees and permissions but no round trips (WHYPE pools are quoted 1:1).
- Rate limit: the public Elysium RPC allows about 10 requests/s; the client throttles to 8/s and packs reads into Multicall3.

## Porting notes (Convex backend, app UI)

- The report shape is `HookScanReportSchema` in `src/v4-hook-schema.ts`; copy that file and `src/v4-hook-core.ts` (pure) unchanged, plus `src/data/v4-hook-families.ts` and `src/data/v4-hook-signatures.ts`.
- Network is behind two functions: `RpcFn(method, params)` and `FetchJson(url)` (see `src/v4-hook-io.ts`). In Convex actions implement them with `fetch` and keep the throttle (8 req/s per RPC host) and the Multicall3 packing.
- Untrusted text: `token.symbol` / `token.name` are creator data (control and bidi characters already stripped, 32 / 64 chars); function signatures come from public databases. Render both as plain text, never as HTML or instructions.
- Findings (`level` info/notice/warning/danger, stable `code`) are rule based; the UI should show `text` verbatim and never turn a finding into buy/sell advice.
- Re-record the offline fixtures with `bun run scripts/record-v4-hook-fixtures.ts <name> <chain> <token|pool|hook> <0x…>`.
