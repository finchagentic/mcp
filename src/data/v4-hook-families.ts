// Registry of the Uniswap v4 launchpad families on Elysium (chain 99901) and the chain tables for generic hook scans.
// Every address and code hash below was read from the chain (eth_getCode + keccak256) on 2026-12-03 and, where Boxa publishes
// `runtimeHashes` (https://boxa.club/api/config) or its front-end bundle pins them, compared with those (all equal).
// Fee getters were verified against pool quotes (see docs/v4-hook-scan.md and test/fixtures/v4hooks): for every family the fee read
// from the hook reproduces the quoted buy/sell cost at 0.01 HYPE within price impact.
// A hook that is not listed here is scanned generically: permissions, code, owner, functions; its fee settings are not decoded.

import type { ChainKey } from "../v4-hook-schema.js";

export const WHYPE_ELYSIUM = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81";
export const NATIVE = "0x0000000000000000000000000000000000000000";

export type PoolManagerId = "uni" | "boxa" | "elys" | "kleos";

/** How a pool manager's pools are quoted. `v4-quoter` = a V4Quoter deployment bound to that PoolManager; `kleos-router` = the family router quotes by token. */
export type QuoteVenue =
  | { kind: "v4-quoter"; quoter: string; fn: "quoteExactInputSingleV4" | "quoteExactInputSingle"; amountType: "uint256" | "uint128" }
  | { kind: "kleos-router" };

export interface PoolManagerEntry {
  id: PoolManagerId;
  address: string;
  /** keccak256 of the runtime code at `address` (read 2026-12-03). */
  codeHash: string;
  venue: QuoteVenue;
}

export const POOL_MANAGERS: readonly PoolManagerEntry[] = [
  {
    id: "uni", address: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1",
    codeHash: "0xbb5fb2091cfd38e71f56d14a2b6b5e71a22ac2b8e5881faa422ccf92b40df7a1",
    venue: { kind: "v4-quoter", quoter: "0x976183AC3d09840D243A88c0268BADb3B3e3259f", fn: "quoteExactInputSingleV4", amountType: "uint256" },
  },
  {
    id: "boxa", address: "0x06C63714fBf1F5753017123E2FcfdEde4540B2c4",
    codeHash: "0x7d6d330e9684ed9645780f0909ef4b9f0fbfcca00dd8bc0b8c8b9cadb834b59f",
    venue: { kind: "v4-quoter", quoter: "0x1aD2186a2734dc8715dea55967dF823fd6e6FEA4", fn: "quoteExactInputSingle", amountType: "uint128" },
  },
  {
    id: "elys", address: "0x5fb015a49f5b35073f9Ce01C2aDb287A75F89600",
    codeHash: "0xaac49acb10c57097b4926825b0cdf465f3c4037f9b20fe321924d19f89ac5a0c",
    venue: { kind: "v4-quoter", quoter: "0x4861741785A8319a935741d0B570cafC33C4CA6B", fn: "quoteExactInputSingle", amountType: "uint128" },
  },
  {
    id: "kleos", address: "0xb308B5df891c300a5f5a5b8fdBC30108bA842490",
    codeHash: "0x3779ef18b25dc9becd6ccebb4f7363af0308349a73bc250e0e32bacccf95e774",
    venue: { kind: "kleos-router" },
  },
];

/** Shared executors, used by the live execution proof (test/v4-hook-live.test.ts) and `v4-hook-exec.ts`. */
export const UNI_ROUTER = "0x1B341FDD55d56F8E08409A2C25DDFad93Eb03C1a";
export const ELYS_ROUTER = "0x751Cefb96AC88DB5327D39E0FBdd5d882d80b430";
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

/** `pools(bytes32)`-style fee layouts verified for each family. */
export type FeeLayout = "montra" | "boxa-pools" | "boxa-uni-pools" | "elyspump" | "kleos-tax";

export interface HookFamily {
  id: string;
  label: string;
  hook: string;
  poolManager: PoolManagerId;
  /** keccak256 of the hook's runtime code (read 2026-12-03). */
  codeHash: string;
  /** null = recognised launchpad hook whose fee layout is not decoded. */
  feeLayout: FeeLayout | null;
  /** Router that executes swaps for this family (for the simulated execution check); null = not wired. */
  router: string | null;
  /** Router calldata shape, see v4-hook-exec.ts. */
  exec: "uni-router" | "boxa-router" | "elys-router" | "kleos-v4" | "kleos-v4b" | null;
  note?: string;
}

export const HOOK_FAMILIES: readonly HookFamily[] = [
  { id: "montra", label: "Montra", hook: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", poolManager: "uni", codeHash: "0x1be97e9e8bab23afd85598310005dd27f934013c3993cc3db6bd806ae8d1d953", feeLayout: "montra", router: UNI_ROUTER, exec: "uni-router" },
  { id: "boxa-uni", label: "Boxa (Uniswap launcher v1)", hook: "0x00C002Cdae688F39a90CF2AD74c59421C9502aCC", poolManager: "uni", codeHash: "0x1d27e76e5d5d09ce30d09b9ee4eed615751ed29f45de3b0fe2e78aeb402a69fd", feeLayout: "boxa-uni-pools", router: UNI_ROUTER, exec: "uni-router" },
  { id: "boxa-uni-v2", label: "Boxa (Uniswap launcher v2)", hook: "0x10F11002b148BE522005f9b5D666bef339392aEC", poolManager: "uni", codeHash: "0x703e60938507f56d9996013c8ae692f76afda5aeae8021ca5a1d3cc4459c0be7", feeLayout: "boxa-uni-pools", router: UNI_ROUTER, exec: "uni-router" },
  { id: "boxa-uni-v3", label: "Boxa (Uniswap launcher v3)", hook: "0x22D6385638e26dedEA42aA98D60c6b0E2fa12Aec", poolManager: "uni", codeHash: "0x2da607fcfc5638a69348876088014a10be44919139bd3f702a21fff053a6248a", feeLayout: "boxa-uni-pools", router: UNI_ROUTER, exec: "uni-router" },
  { id: "boxa-uni-v4", label: "Boxa (Uniswap launcher v4)", hook: "0x5125Be1752dE3c7dC16D68Fa10b2D6236697eAeC", poolManager: "uni", codeHash: "0x47aec2855e286fc715f90e7c1f0f86120abc82cedabc4bcd012a78e5d24fa1e2", feeLayout: "boxa-uni-pools", router: UNI_ROUTER, exec: "uni-router" },
  { id: "boxa-v4", label: "Boxa v4", hook: "0xBCc1f22d137C1D98DFa5548E4d4261D7AeE06acC", poolManager: "boxa", codeHash: "0x210aad55bc3dee165cb7855e5e08c4466e66640d9f73ad25a758d430929954c2", feeLayout: "boxa-pools", router: "0x7d812380c241B331d753e8eEF1CEfDEA4e539496", exec: "boxa-router" },
  { id: "boxa-pairs", label: "Boxa v4 pairs", hook: "0xB3E25CDf4a2f42e7f37aB3aE43Bfb90EE8052AcC", poolManager: "boxa", codeHash: "0x8241dd658e717e009a89c23d6365a209f3e23d46dc64ef2ad32f6edb6b8ad7c3", feeLayout: "boxa-pools", router: "0x1A3E2535E6fe26C82DfD3600745349326B2355dE", exec: "boxa-router" },
  { id: "boxa-memepairs", label: "Boxa v4 meme pairs", hook: "0xD2f8e16ba85e9D160724e893B3ebCe53D00E6Acc", poolManager: "boxa", codeHash: "0x254a009a9d1cfba2d31faa5e46b4dfbc3322fda0d593658e9cd87da31c1c15f8", feeLayout: "boxa-pools", router: "0x1932D3Dd41c47f9d563e1fAd78917A70d2c67504", exec: null, note: "Same fee layout as boxa-pairs; swap route not simulated by Finch." },
  { id: "elyspump", label: "ElysPump v2", hook: "0xe11CaFA5901B0aaB51eB78251488400f9e4320Cc", poolManager: "elys", codeHash: "0xe092fe7f04001d4a23e8a3d50b1afbde84ea3abfc2d48da2e96d3cd4f947fee3", feeLayout: "elyspump", router: ELYS_ROUTER, exec: "elys-router" },
  { id: "kleos-v4", label: "Kleos v4", hook: "0x0c835e6A51717a514144d95c7F0a1C640179E0Cc", poolManager: "kleos", codeHash: "0xaf16a01031be47d7e640b63afd04fd8e6d5bc28d9711e83aca70734cc65b1633", feeLayout: "kleos-tax", router: "0xbA0b2699A9d21a2a138C494db82DFD2fFce3344c", exec: "kleos-v4" },
  { id: "kleos-v4b", label: "Kleos v4b", hook: "0xD5068e7f4e2D70d5eFbaC6fD28A8407252E1EAcC", poolManager: "kleos", codeHash: "0x8e43719af855137925a6e23aa7de68e5088043482d96c4e671b84a692fca3874", feeLayout: "kleos-tax", router: "0xB15D5A0159Fc11BF1a1F9E383b0DE76440Ec6FC3", exec: "kleos-v4b" },
  { id: "ascend", label: "Ascend", hook: "0xe0dEF4221b9840a610D4e7d55812a79A6431a8eC", poolManager: "uni", codeHash: "0x190f4d572cbca47e96519434e6c6dfd537ffd13ce9e5a657fa5fa120a4bad6f1", feeLayout: null, router: UNI_ROUTER, exec: null, note: "Label from the Boxa market index (launchpad=ascend); pools pair a token with a non-native quote and use the dynamic-fee flag. Fee layout not decoded." },
  { id: "volta", label: "Volta", hook: "0x3aB88DDc3CF2A012af88B60828edb4553697E5dC", poolManager: "uni", codeHash: "0x5087d2c7278b95cc4b8db5013740d556b37a26e8798c3b4f9a2325cbec4c9c66", feeLayout: null, router: UNI_ROUTER, exec: null, note: "Label from the Boxa market index (launchpad=volta). Fee layout not decoded." },
  { id: "quoted", label: "Quoted", hook: "0x92Cc902b9AB7cC936EA30Ea80D31f43994f4a0cc", poolManager: "elys", codeHash: "0x6aac75cc4b6dc275c28cbe3a162d408727865e913726547f84807bcd617d884b", feeLayout: null, router: null, exec: null, note: "Label from the Boxa market index (launchpad=quoted). Fee layout not decoded." },
];

export function familyByHook(hook: string): HookFamily | undefined {
  const h = hook.toLowerCase();
  return HOOK_FAMILIES.find((f) => f.hook.toLowerCase() === h);
}
export function poolManagerByAddress(addr: string): PoolManagerEntry | undefined {
  const a = addr.toLowerCase();
  return POOL_MANAGERS.find((p) => p.address.toLowerCase() === a);
}

// ── fee getter ABIs (ethers human-readable) ──────────────────────────────────

/**
 * Montra LaunchHook (published ABI https://montramarkets.xyz/docs/abis/LaunchHook.json).
 *   buy fee now   = currentBuyFeeRate(poolId)  (pips; higher inside the early-buy window)
 *   sell fee      = poolConfig(poolId).totalFeePips  (word 0; equals the quoted sell cost, verified)
 *   early buy     = config.earlyBuyFeeStartPips / earlyBuyFeeWindow / earlyBuyFeeUntil + contract ceilings MAX_EARLY_BUY_FEE_PIPS / _WINDOW
 */
export const MONTRA_HOOK_ABI = [
  "function currentBuyFeeRate(bytes32 poolId) view returns (uint256)",
  "function poolConfig(bytes32 poolId) view returns (tuple(uint24 totalFeePips,uint24 lpFeePips,uint24 protocolFeePips,bool exists,bool quoteIsCurrency0,bool liquiditySealed,bool seeded,bool feeLocked,uint40 earlyBuyFeeUntil,int24 graduationTick,int24 lpLineTick,uint8 stage,uint32 lpCrossedAt,uint16 lpHeldSeconds,uint24 totalFeeMinPips,uint24 totalFeeMaxPips,address liquidityPolicy,int24 seedTickLower,int24 seedTickUpper,uint24 earlyBuyFeeStartPips,uint32 earlyBuyFeeWindow,uint128 seedLiquidity,address recipient))",
  "function MAX_TOTAL_FEE_PIPS() view returns (uint24)",
  "function MAX_EARLY_BUY_FEE_PIPS() view returns (uint24)",
  "function MAX_EARLY_BUY_FEE_WINDOW() view returns (uint32)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function protocolVault() view returns (address)",
];

/**
 * Getters that return a flat struct of static words (pools, launches, taxOf) are declared with a one-word return here (the ABI is only
 * used to ENCODE the call); the scanner decodes the whole return as raw 32-byte words, see readWords() in v4-hook-scan.ts.
 *
 * Boxa v4 / pairs hooks: pools(poolId) returns 10 (v4) or 11 (pairs) words; the LAST TWO are the buy fee and the sell fee in pips
 * (verified: quoted cost = 1-(1-buy)(1-sell) for 12+12 pools). Contract constants: TREASURY_BPS (platform share), MAX_FEE_PIPS, MIN_FEE_PIPS,
 * ANTI_SNIPE_DURATION (seconds).
 */
export const BOXA_POOLS_ABI = [
  "function pools(bytes32 poolId) view returns (uint256 word0)",
  "function TREASURY_BPS() view returns (uint256)",
  "function MAX_FEE_PIPS() view returns (uint256)",
  "function MIN_FEE_PIPS() view returns (uint256)",
  "function ANTI_SNIPE_DURATION() view returns (uint256)",
  "function treasury() view returns (address)",
];

/**
 * Boxa Uniswap-launcher hooks (v1..v4): per-leg fee = BASE_FEE_PIPS + pools(poolId) word 8 (buy) / word 9 (sell), all pips
 * (verified by quote: implied buy fee 1.002/2.002/3.002/10.001 % for words 0/10000/20000/90000, sell 2.501 % for 15000 on HELIOS).
 * The hook also exposes extraCutBps (owner-settable via setExtraCutBps, ceiling MAX_EXTRA_CUT_BPS) and MAX_TOTAL_FEE_PIPS.
 */
export const BOXA_UNI_ABI = [
  "function pools(bytes32 poolId) view returns (uint256 word0)",
  "function BASE_FEE_PIPS() view returns (uint256)",
  "function extraCutBps() view returns (uint256)",
  "function MAX_EXTRA_CUT_BPS() view returns (uint256)",
  "function MAX_TOTAL_FEE_PIPS() view returns (uint256)",
  "function ANTI_SNIPE_DURATION() view returns (uint256)",
  "function treasury() view returns (address)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
];

/** ElysPump v2: buy fee = currentBuyFeeBps(token); sell fee = launches(token) word 4 (bps). PLATFORM_SHARE_BPS, MAX_SNIPE_SECS / MAX_SNIPE_BPS (anti-snipe ceilings), MAX_FEE_BPS. */
export const ELYSPUMP_ABI = [
  "function currentBuyFeeBps(address token) view returns (uint256)",
  "function launches(address token) view returns (uint256 word0)",
  "function PLATFORM_SHARE_BPS() view returns (uint256)",
  "function MAX_SNIPE_SECS() view returns (uint256)",
  "function MAX_SNIPE_BPS() view returns (uint256)",
  "function MAX_FEE_BPS() view returns (uint256)",
  "function LP_FEE() view returns (uint256)",
  "function owner() view returns (address)",
  "function platformRecipient() view returns (address)",
];

/** Kleos v4 / v4b: taxOf(token) returns 8 words: word 2 = buy bps, word 3 = sell bps, word 4 = platform share bps. Ceilings MAX_TAX_BPS, MIN_TAX_BPS, MAX_PLATFORM_BPS. */
export const KLEOS_ABI = [
  "function taxOf(address token) view returns (uint256 word0)",
  "function MAX_TAX_BPS() view returns (uint256)",
  "function MIN_TAX_BPS() view returns (uint256)",
  "function MAX_PLATFORM_BPS() view returns (uint256)",
];

/** Quoter / router ABIs per venue. */
export const QUOTER_ABIS = {
  quoteExactInputSingleV4: "function quoteExactInputSingleV4(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint256 exactAmount,bytes hookData) params) returns (uint256 amountOut,uint256 gasEstimate)",
  quoteExactInputSingle: "function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256 amountOut,uint256 gasEstimate)",
} as const;
export const KLEOS_ROUTER_QUOTE_ABIS = {
  "kleos-v4": ["function quoteBuy(address token,uint256 hypeIn) returns (uint256)", "function quoteSell(address token,uint256 amountIn) returns (uint256)"],
  "kleos-v4b": ["function quoteBuy(address token,uint256 hypeIn,uint24 fee) returns (uint256)", "function quoteSell(address token,uint256 amountIn,uint24 fee) returns (uint256)"],
} as const;

// ── chain table ──────────────────────────────────────────────────────────────

export interface ChainEntry {
  key: ChainKey;
  chainId: number;
  name: string;
  nativeSymbol: string;
  defaultRpc: string;
  rpcEnv: string;
  /** Official Uniswap v4 PoolManager (Uniswap deployments page, code re-checked on chain 2026-12-02 by the Zypher hook dataset). */
  officialPoolManager: string | null;
}

export const CHAINS_TABLE: Record<ChainKey, ChainEntry> = {
  elysium: { key: "elysium", chainId: 99901, name: "Elysium", nativeSymbol: "HYPE", defaultRpc: "https://rpc.elysium.kinetiq.xyz", rpcEnv: "FINCH_ELYSIUM_RPC_URL", officialPoolManager: null },
  hyperevm: { key: "hyperevm", chainId: 999, name: "HyperEVM", nativeSymbol: "HYPE", defaultRpc: "https://rpc.hyperliquid.xyz/evm", rpcEnv: "FINCH_HYPEREVM_RPC_URL", officialPoolManager: "0x12D4Fd9C5DeDd00ab8a0bCe2CF0167bbf94b6B1F" },
  ethereum: { key: "ethereum", chainId: 1, name: "Ethereum", nativeSymbol: "ETH", defaultRpc: "https://ethereum-rpc.publicnode.com", rpcEnv: "FINCH_ETH_RPC_URL", officialPoolManager: "0x000000000004444c5dc75cB358380D2e3dE08A90" },
  base: { key: "base", chainId: 8453, name: "Base", nativeSymbol: "ETH", defaultRpc: "https://mainnet.base.org", rpcEnv: "FINCH_RPC_URL", officialPoolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b" },
  arbitrum: { key: "arbitrum", chainId: 42161, name: "Arbitrum One", nativeSymbol: "ETH", defaultRpc: "https://arb1.arbitrum.io/rpc", rpcEnv: "FINCH_ARBITRUM_RPC_URL", officialPoolManager: "0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32" },
  bnb: { key: "bnb", chainId: 56, name: "BNB Smart Chain", nativeSymbol: "BNB", defaultRpc: "https://bsc-dataseed.binance.org", rpcEnv: "FINCH_BNB_RPC_URL", officialPoolManager: "0x28e2Ea090877bF75740558f6BFB36A5ffeE9e9dF" },
  robinhood: { key: "robinhood", chainId: 4663, name: "Robinhood Chain", nativeSymbol: "ETH", defaultRpc: "https://rpc.mainnet.chain.robinhood.com", rpcEnv: "FINCH_RH_RPC_URL", officialPoolManager: "0x8366a39CC670B4001A1121B8F6A443A643e40951" },
};

/** Fallback RPC for Elysium when the primary is down (Boxa's public RPC, same chain). */
export const ELYSIUM_FALLBACK_RPC = "https://rpc-live.boxa.club";

/** Known quote assets on Elysium. Anything else is shown by address (token symbols are creator data and are not trusted). */
export const KNOWN_QUOTE_ASSETS: Record<string, { symbol: string; isHype: boolean }> = {
  [NATIVE]: { symbol: "HYPE", isHype: true },
  [WHYPE_ELYSIUM.toLowerCase()]: { symbol: "WHYPE", isHype: true },
  "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65": { symbol: "USDC", isHype: false },
  "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0": { symbol: "KNTQ", isHype: false },
};
