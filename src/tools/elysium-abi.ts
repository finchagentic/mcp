// ABI fragments for the Montra contracts on Elysium, in ethers human-readable form.
// Generated from https://montramarkets.xyz/docs/abis/<Contract>.json (LaunchpadRegistry, LaunchLens, LaunchRouter,
// LaunchFactory). Only the functions these tools call are kept. Do not hand-edit: regenerate from the published ABIs.

export const REGISTRY_ABI = [
  "function get(bytes32 key) view returns (address)",
  "function isKnownHook(address) view returns (bool)",
];

export const LENS_ABI = [
  "function tokenView(address token) view returns (tuple(tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key,tuple(uint24 totalFeePips,uint24 lpFeePips,uint24 protocolFeePips,bool exists,bool quoteIsCurrency0,bool liquiditySealed,bool seeded,bool feeLocked,uint40 earlyBuyFeeUntil,int24 graduationTick,int24 lpLineTick,uint8 stage,uint32 lpCrossedAt,uint16 lpHeldSeconds,uint24 totalFeeMinPips,uint24 totalFeeMaxPips,address liquidityPolicy,int24 seedTickLower,int24 seedTickUpper,uint24 earlyBuyFeeStartPips,uint32 earlyBuyFeeWindow,uint128 seedLiquidity,address recipient) config,uint160 sqrtPriceX96,int24 tick,uint24 poolLpFee,uint128 activeLiquidity,uint24 totalFee,uint24 lpFee,uint24 protocolFee,uint24 creatorFee,uint256 effectiveTotalFee,uint24 buyFee,uint256 buyEffectiveTotalFee,uint24 coreProtocolFeeZeroForOne,uint24 coreProtocolFeeOneForZero,uint256 pendingCreator,uint256 tab,uint256 harvestableQuote,uint256 harvestableToken,uint256 pendingProtocol,uint256 graduationProgressBps,uint256 lpLineProgressBps,uint256 lpLineHeldSeconds,uint256 lpLineHoldSeconds))",
];

export const ROUTER_ABI = [
  "function quoteExactIn(tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key,bool zeroForOne,uint128 amountIn) returns (uint256)",
  "function swapExactIn(tuple(tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key,bool zeroForOne,uint128 amountIn,uint128 minAmountOut,address recipient,uint256 deadline) s) payable returns (uint256)",
];

export const FACTORY_ABI = [
  "function launch(tuple(string name,string symbol,string metadataURI,tuple(string logo,string description,tuple(string telegram,string twitter,string discord,string website,string extra) socials) profile,uint256 configId,uint256 supply,bytes32 salt,address[] feeRecipients,uint16[] feeShares,uint256 firstBuyAmount,uint256 firstBuyMinOut,tuple(uint256 deadline,uint8 v,bytes32 r,bytes32 s) permit) p) payable returns (address,bytes32)",
  "function getConfig(uint256 id) view returns (tuple(uint256 moduleSetId,address quote,uint256 baseSupply,int24 tickSpacing,int24 startTick,uint24 graduationTicks,uint24 lpLineTicks,uint24 totalFeePips,uint24 totalFeeMinPips,uint24 protocolFeePips,uint24 lpFeePips,uint24 earlyBuyFeeStartPips,uint32 earlyBuyFeeWindow,address liquidityPolicy,bool liquiditySealed,uint32 streamDuration,uint16 pushBountyBps,uint128 pushFloor,bool enabled,bool exists))",
  "function configCount() view returns (uint256)",
  "function launchFee() view returns (uint256)",
  "function launchEnabled() view returns (bool)",
  "event TokenLaunched(address indexed token,address indexed creator,bytes32 indexed poolId,uint256 configId,address quote,bool quoteIsCurrency0,uint256 supply,int24 startTick,address feeRecipient,bool feeLocked,uint256 firstBuyIn,uint256 firstBuyOut)",
];

export const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];

export const INBOX_ABI = ["function depositEth() payable returns (uint256)"];
