// Zod schema of the Uniswap v4 hook scan report (`finch.v4hookscan/1`). This is the single source of truth for the report shape:
// the scanner returns `HookScanReport`, the MCP tools validate their structuredContent against it and publish
// `HOOK_SCAN_OUTPUT_JSON_SCHEMA` (derived from the same zod objects) as the tool outputSchema, and other ports (Convex, app UI)
// copy this file. Every figure in a report is read from chain or quoted by the pool's own quoter: optional fields are OMITTED
// when they could not be read, never filled with 0.

import { z } from "zod";

export const HOOK_SCAN_SCHEMA_ID = "finch.v4hookscan/1" as const;

const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const Hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
/** Raw integer amount as a decimal string (wei or token base units). */
const Raw = z.string().regex(/^\d+$/);

export const HookPermissionsSchema = z.object({
  beforeInitialize: z.boolean(),
  afterInitialize: z.boolean(),
  beforeAddLiquidity: z.boolean(),
  afterAddLiquidity: z.boolean(),
  beforeRemoveLiquidity: z.boolean(),
  afterRemoveLiquidity: z.boolean(),
  beforeSwap: z.boolean(),
  afterSwap: z.boolean(),
  beforeDonate: z.boolean(),
  afterDonate: z.boolean(),
  beforeSwapReturnsDelta: z.boolean(),
  afterSwapReturnsDelta: z.boolean(),
  afterAddLiquidityReturnsDelta: z.boolean(),
  afterRemoveLiquidityReturnsDelta: z.boolean(),
});
export type HookPermissions = z.infer<typeof HookPermissionsSchema>;
export type HookPermissionName = keyof HookPermissions;

export const CHAIN_KEYS = ["elysium", "hyperevm", "ethereum", "base", "arbitrum", "bnb", "robinhood"] as const;
export type ChainKey = (typeof CHAIN_KEYS)[number];

/** Untrusted creator data (token name / symbol): control characters stripped, length capped, wrapped by the MCP tool layer. */
const TokenSchema = z.object({ address: Address, symbol: z.string().optional(), name: z.string().optional() });

export const PoolSchema = z.object({
  id: Hex32,
  /** Registry family id (`montra`, `boxa-uni`, `boxa-v4`, `boxa-pairs`, `elyspump`, `kleos-v4`, `kleos-v4b`, ...) or `unknown-hook` / `plain`. */
  family: z.string(),
  /** True when the registry knows the pool as launchpad-created. False for plain pools and hooks outside the registry. */
  launchpad: z.boolean(),
  poolManager: Address,
  currency0: Address,
  currency1: Address,
  fee: z.number().int().nonnegative(),
  feeIsDynamic: z.boolean(),
  tickSpacing: z.number().int(),
  quoteAsset: z.object({ address: Address, symbol: z.string(), native: z.boolean(), isHype: z.boolean() }),
  /** Proof that the key was rebuilt correctly: keccak256(abi.encode(key)) equals `id`. Always present when `pool` is. */
  keyProof: z.object({ method: z.literal("keccak256(abi.encode(currency0,currency1,fee,tickSpacing,hooks))"), matches: z.literal(true), source: z.string() }),
  /** From PoolManager slot0 / liquidity at `blockNumber`. */
  state: z.object({
    initialized: z.boolean(),
    sqrtPriceX96: Raw.optional(),
    tick: z.number().int().optional(),
    protocolFeePips: z.number().int().optional(),
    lpFeePips: z.number().int().optional(),
    liquidity: Raw.optional(),
    /** liquidity / sqrtPrice in quote-asset wei: a depth proxy used to rank pools, NOT a TVL. */
    virtualQuoteReserve: Raw.optional(),
  }),
});
export type HookScanPool = z.infer<typeof PoolSchema>;

export const FUNCTION_CATEGORIES = ["fee", "ownership", "pause", "upgrade", "withdraw", "limits", "blocklist", "other"] as const;
export type FunctionCategory = (typeof FUNCTION_CATEGORIES)[number];

export const HookSchema = z.object({
  address: Address.nullable(),
  hasHook: z.boolean(),
  /** Registry family when the hook address is in the registry; `null` for hooks Finch has not verified. */
  family: z.string().nullable(),
  /** True only when the runtime code hash equals the one recorded for that registry hook. */
  codeMatchesRegistry: z.boolean().nullable(),
  codeSize: z.number().int().nonnegative(),
  codeHash: Hex32.nullable(),
  permissions: HookPermissionsSchema,
  active: z.array(z.string()),
  canTakeSwapCut: z.boolean(),
  canInterceptSwaps: z.boolean(),
  addressBitsValid: z.boolean(),
  codeFlags: z.object({ delegatecall: z.boolean(), selfdestruct: z.boolean(), create: z.boolean(), callcode: z.boolean() }),
});
export type HookScanHook = z.infer<typeof HookSchema>;

const EarlyBuyLimit = z.object({ raw: z.string(), unit: z.string(), note: z.string() });
const AntiSnipe = z.object({
  active: z.boolean().optional(),
  windowSeconds: z.number().int().nonnegative().optional(),
  maxFeeBps: z.number().nonnegative().optional(),
  endsAt: z.string().optional(),
  note: z.string(),
});

export const FeesSchema = z.object({
  read: z.boolean(),
  source: z.enum(["hook-contract", "pool-slot0", "montra-api", "unavailable"]),
  buyBps: z.number().nonnegative().optional(),
  sellBps: z.number().nonnegative().optional(),
  platformShareBps: z.number().nonnegative().optional(),
  creatorShareBps: z.number().nonnegative().optional(),
  earlyBuyLimit: EarlyBuyLimit.optional(),
  antiSnipe: AntiSnipe.optional(),
  poolFeePips: z.number().int().nonnegative().optional(),
  /** Every value read from the contract, name -> decimal string. */
  raw: z.record(z.string(), z.string()),
});
export type HookScanFees = z.infer<typeof FeesSchema>;

export const FunctionEntrySchema = z.object({
  selector: z.string().regex(/^0x[0-9a-f]{8}$/),
  signature: z.string().nullable(),
  /** Where the signature came from: built-in registry, a public signature database (verified by hashing), or unresolved. */
  source: z.enum(["builtin", "openchain", "4byte", "unresolved"]),
  category: z.enum(FUNCTION_CATEGORIES),
  /** `getter` reads state, `action` changes state, `callback` is a v4 hook callback only the PoolManager calls, `unknown` could not be told. */
  kind: z.enum(["getter", "action", "callback", "unknown"]),
  /** true = an eth_call from a random address was refused; false = it succeeded or the function only reads; 'unknown' = not decidable. */
  gated: z.union([z.boolean(), z.literal("unknown")]),
});
export type HookFunction = z.infer<typeof FunctionEntrySchema>;

export const OWNER_KINDS = ["eoa", "contract", "renounced", "none", "unknown"] as const;
export type OwnerKind = (typeof OWNER_KINDS)[number];

export const AdminSchema = z.object({
  owner: Address.nullable(),
  ownerKind: z.enum(OWNER_KINDS),
  pendingOwner: Address.nullable().optional(),
  proxy: z.object({ isProxy: z.boolean(), implementation: Address.optional(), admin: Address.optional(), kind: z.string().optional() }),
  functions: z.array(FunctionEntrySchema),
  /** Plain-words sentences derived ONLY from the selectors found (and the owner state); they say what exists, not who may use it or whether it was used. */
  capabilities: z.array(z.string()),
});
export type HookScanAdmin = z.infer<typeof AdminSchema>;

export const ROUND_TRIP_SIZES = [0.01, 0.1, 1, 10] as const;

/** The same size executed through the family's own router inside eth_simulateV1 from a funded throwaway address (the sell leg sees the post-buy state). */
export const SimulatedRoundTripSchema = z.object({
  ok: z.boolean(),
  tokensOut: Raw.optional(),
  hypeBack: Raw.optional(),
  roundTripCostPct: z.number().optional(),
  /** Whether the simulated token / HYPE amounts equal the quoter's numbers to the wei (buy leg: tokens; sell leg only when the sold amount is the quoted tokens). */
  matchesQuote: z.object({ buyTokens: z.boolean() }).optional(),
  error: z.string().optional(),
  via: z.string(),
});
export type HookScanSimulatedRoundTrip = z.infer<typeof SimulatedRoundTripSchema>;

export const RoundTripSchema = z.object({
  sizeHype: z.number().positive(),
  ok: z.boolean(),
  hypeIn: Raw,
  tokensOut: Raw.optional(),
  hypeBack: Raw.optional(),
  /** (in - back) / in, percent. Can be negative only if the quotes say so; never clamped. */
  roundTripCostPct: z.number().optional(),
  /** Fees the pool/hook charges over buy + sell (compounded), percent. null when the fee could not be read. */
  hookFeePct: z.number().nullable().optional(),
  /** roundTripCostPct - hookFeePct, clamped at 0 (see `impactNote`). null when the fee is unknown. */
  priceImpactPct: z.number().nullable().optional(),
  impactNote: z.string().optional(),
  quotedBy: z.string(),
  error: z.string().optional(),
  /** Present when the family's router could be simulated; the cost of a real back-to-back round trip. */
  simulated: SimulatedRoundTripSchema.optional(),
});
export type HookScanRoundTrip = z.infer<typeof RoundTripSchema>;

export const SpotComparisonSchema = z.object({
  /** Single-leg spot comparison: the buy quote against the pool's own slot0 price (no impact, no fee). */
  buyQuoteVsSpotPct: z.number(),
  spotTokensOut: Raw,
  quotedTokensOut: Raw,
  sizeHype: z.number().positive(),
  note: z.string(),
});

export const FINDING_LEVELS = ["info", "notice", "warning", "danger"] as const;
export const FindingSchema = z.object({ level: z.enum(FINDING_LEVELS), code: z.string(), text: z.string() });
export type HookScanFinding = z.infer<typeof FindingSchema>;

export const HookScanReportSchema = z.object({
  schema: z.literal(HOOK_SCAN_SCHEMA_ID),
  chain: z.enum(CHAIN_KEYS),
  chainId: z.number().int().positive(),
  scannedAt: z.string(),
  blockNumber: z.number().int().nonnegative(),
  token: TokenSchema.optional(),
  poolResolved: z.boolean(),
  poolUnresolvedReason: z.string().optional(),
  pool: PoolSchema.nullable(),
  /** Other pools of the same token that were NOT scanned (shallower, other quote asset or other hook). */
  otherPools: z.array(z.object({ id: Hex32, hooks: Address, family: z.string(), quoteAsset: z.string(), virtualQuoteReserve: Raw.optional() })),
  hook: HookSchema,
  fees: FeesSchema,
  admin: AdminSchema,
  roundTrips: z.array(RoundTripSchema),
  spot: SpotComparisonSchema.optional(),
  findings: z.array(FindingSchema),
  notes: z.array(z.string()),
  sources: z.array(z.string()),
});
export type HookScanReport = z.infer<typeof HookScanReportSchema>;

/** JSON Schema for MCP `outputSchema`, derived from the zod object (single source of truth). */
export const HOOK_SCAN_OUTPUT_JSON_SCHEMA: Record<string, unknown> = z.toJSONSchema(HookScanReportSchema, { target: "draft-7" });
