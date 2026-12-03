// Built-in function signature database for the v4 hook scan. Every entry's selector is computed from the signature text at load
// (keccak256), so an entry can never carry a wrong selector. Sources: the published Montra LaunchHook ABI, signatures resolved on
// openchain.xyz for the Boxa / ElysPump / Kleos hooks and confirmed against the dispatcher selectors found in their runtime code
// (research read 2026-12-03), and the standard v4 / Ownable / Ownable2Step / ERC-1967 / Pausable surface.
// Selectors the databases do not know stay unresolved (`signature: null`): the scan never invents a name.

import { ethers } from "ethers";

const V4_KEY = "(address,address,uint24,int24,address)";

export const BUILTIN_SIGNATURES: readonly string[] = [
  // v4 hook callbacks
  `beforeInitialize(address,${V4_KEY},uint160)`,
  `afterInitialize(address,${V4_KEY},uint160,int24)`,
  `beforeAddLiquidity(address,${V4_KEY},(int24,int24,int256,bytes32),bytes)`,
  `afterAddLiquidity(address,${V4_KEY},(int24,int24,int256,bytes32),int256,int256,bytes)`,
  `beforeRemoveLiquidity(address,${V4_KEY},(int24,int24,int256,bytes32),bytes)`,
  `afterRemoveLiquidity(address,${V4_KEY},(int24,int24,int256,bytes32),int256,int256,bytes)`,
  `beforeSwap(address,${V4_KEY},(bool,int256,uint160),bytes)`,
  `afterSwap(address,${V4_KEY},(bool,int256,uint160),int256,bytes)`,
  `beforeDonate(address,${V4_KEY},uint256,uint256,bytes)`,
  `afterDonate(address,${V4_KEY},uint256,uint256,bytes)`,
  "unlockCallback(bytes)",
  "getHookPermissions()",
  "permissions()",
  "poolManager()",
  // ownership / admin (Ownable, Ownable2Step, common variants)
  "owner()", "pendingOwner()", "transferOwnership(address)", "acceptOwnership()", "renounceOwnership()", "setOwner(address)",
  "admin()", "setAdmin(address)", "changeAdmin(address)", "governance()", "setGovernance(address)",
  // proxies / upgrades
  "upgradeTo(address)", "upgradeToAndCall(address,bytes)", "implementation()", "proxiableUUID()", "initialize(address)", "initialize()",
  // pause / blocklist / limits
  "pause()", "unpause()", "paused()", "setPaused(bool)",
  "blacklist(address)", "addBlackList(address)", "addToBlacklist(address)", "isBlacklisted(address)", "setBlacklist(address,bool)",
  "setWhitelist(address,bool)", "setExempt(address,bool)", "setMaxWallet(uint256)", "setMaxTx(uint256)",
  // Montra LaunchHook
  "creatorTabTotal(address)", "claimTab(bytes32,address,uint256)", "poolConfig(bytes32)", "collectProtocol(address)", "sweep(bytes32)",
  "updateRecipient(bytes32,address)", "setProtocolVault(address)", "currentBuyFeeRate(bytes32)", "MODULE_GAS()", "pendingProtocol(bytes32)",
  "protocolVault()", "custodyOwed(address)", "pendingCreator(bytes32)", "protocolTab(address)", "harvestSeed(bytes32)", "lockFee(bytes32)",
  "quoteOf(bytes32)", "MAX_EARLY_BUY_FEE_PIPS()", "lowerTotalFee(bytes32,uint24)", "claim(bytes32,address)", "lpLineHold()",
  "currentFeeRate(bytes32,address)", "lowerProtocolFee(bytes32,uint24)", "recipientOf(bytes32)", "MAX_EARLY_BUY_FEE_WINDOW()", "factory()",
  "poolKey(bytes32)", "MAX_TOTAL_FEE_PIPS()",
  `register(${V4_KEY},(address,address,uint24,uint24,uint24,uint24,bool,uint24,uint32,address,bool,uint24,uint24))`,
  "seed(bytes32,int24,uint256)", "tab(bytes32)",
  // Boxa uni / v4 / pairs hooks
  "MIN_START_TICK()", "DEAD()", "extraCutBps()", "MAX_START_TICK()", "launcher()", "claim(address,address)", "BPS()", "TICK_SPACING()",
  "proposeCreator(bytes32,address)", "treasury()", "acceptCreator(bytes32)", "MAX_EXTRA_CUT_BPS()", "BASE_FEE_PIPS()", "ANTI_SNIPE_DURATION()",
  "poolOf(address)", "startTickOf(address)", "quoteAssets(address)", "pools(bytes32)", "setExtraCutBps(uint16)", "claimable(address,address)",
  `processBuyback(${V4_KEY},uint256)`, "claimRewards(address,address)", "setQuoteAsset(address,bool,int24)",
  "claim(address)", "claimable(address)", "TREASURY_BPS()", "MAX_FEE_PIPS()", "FEE_PIPS()", "MIN_FEE_PIPS()", "owed(address)",
  // ElysPump hook
  "tokenOfPool(bytes32)", "quoteAllowed(address)", "launches(address)", "launchCount()", "owed(address,address)", "platformRecipient()",
  "totalFees(address)", "MAX_DEV_BUY_BPS()", "setQuoteAllowed(address,bool)", "LP_FEE()", "allTokens(uint256)", "flush(address)",
  "holderPending(address)", "burned(address)", "currentBuyFeeBps(address)", "SUPPLY()", "setPlatformRecipient(address)", "MAX_FEE_BPS()",
  "buybackPending(address)", "PLATFORM_SHARE_BPS()", "setFeeReceiver(address,address)", "MAX_SNIPE_SECS()", "MAX_SNIPE_BPS()", "keyOf(address)",
  // Kleos hooks
  "isToken(address)", "protocolFees()", "MAX_TAX_BPS()", "MIN_TAX_BPS()", "claimCreatorFees()", "claimProtocolFees()", "payHolder(address,uint256)",
  "poolKeyOf(address)", "creatorFees(address)", "MAX_PLATFORM_BPS()", "taxOf(address)", "BUYBACK_MIN()", "holderFunds()", "transferCreator(address,address)",
  "buyback(address)", "MIN_TWAP_WINDOW()", "BUYBACK_INTERVAL()", "platformFees(address)", "burnPending(address)", "whype()", "claimProtocolFees(address)",
  "MAX_TICK_DEVIATION()", "registry()", "planOf(address)", "opener()", "MAX_TWAP_WINDOW()", "creatorFees(address,address)", "lastBuybackAt(address)",
  "claimCreatorFees(address)", "creditHolders(address,uint256)",
];

/** selector (0x + 8 lowercase hex) -> signature text. */
export const BUILTIN_BY_SELECTOR: ReadonlyMap<string, string> = new Map(BUILTIN_SIGNATURES.map((s) => [ethers.id(s).slice(0, 10), s]));

/**
 * Names of the built-in signatures that only read state (Montra's published ABI marks them `view`; the Boxa / ElysPump / Kleos getters are
 * read-only by name and were called through eth_call without state change). Everything else is treated as an action or unknown.
 */
export const KNOWN_READ_ONLY: Readonly<Record<string, true>> = Object.fromEntries(
  [
    "creatorTabTotal", "poolConfig", "custodyOwed", "protocolTab", "pendingProtocol", "pendingCreator", "protocolVault", "quoteOf", "recipientOf", "poolKey", "tab",
    "currentFeeRate", "currentBuyFeeRate", "lpLineHold", "factory", "poolManager", "owner", "pendingOwner", "getHookPermissions", "permissions", "implementation", "paused",
    "isBlacklisted", "admin", "governance", "pools", "poolOf", "startTickOf", "quoteAssets", "claimable", "owed", "treasury", "launcher", "tokenOfPool", "quoteAllowed",
    "launches", "launchCount", "totalFees", "allTokens", "holderPending", "burned", "buybackPending", "keyOf", "platformRecipient", "currentBuyFeeBps", "isToken",
    "protocolFees", "poolKeyOf", "creatorFees", "taxOf", "holderFunds", "planOf", "whype", "registry", "opener", "platformFees", "burnPending", "lastBuybackAt",
  ].map((n) => [n, true as const]),
);
