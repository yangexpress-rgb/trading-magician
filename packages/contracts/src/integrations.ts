import type { CustomRestConfig } from '@tm/domain';
import { z } from 'zod';

/**
 * Settings integrations (§9.2–9.3, §14.4). Credential values travel only in
 * the body of a create or rotate request; no response ever carries them.
 */

const secretValue = z.string().trim().min(1).max(500);

export const createCredentialRequest = z.object({
  provider: z.string().min(1).max(40),
  label: z.string().trim().min(1).max(100),
  fields: z.record(z.string().max(40), secretValue),
  /** A live key, only while the server's live-trading flag is on (ADR 0109). */
  environment: z.enum(['paper', 'live']).optional(),
});
export type CreateCredentialRequest = z.infer<typeof createCredentialRequest>;

export const rotateCredentialRequest = z.object({
  fields: z.record(z.string().max(40), secretValue),
});
export type RotateCredentialRequest = z.infer<typeof rotateCredentialRequest>;

export const renameCredentialRequest = z.object({
  label: z.string().trim().min(1).max(100),
});
export type RenameCredentialRequest = z.infer<typeof renameCredentialRequest>;

export interface CredentialDto {
  id: string;
  provider: string;
  label: string;
  /** A live key signs only a live platform (ADR 0109). */
  environment: 'paper' | 'live';
  /** Field name to masked tail, e.g. { keyId: '••••7Q2A' }. */
  hint: Record<string, string>;
  createdAt: string;
  rotatedAt: string | null;
  usedBy: { kind: 'data_feed' | 'broker'; id: string; name: string }[];
}

export interface CredentialListDto {
  credentials: CredentialDto[];
  /** False until the server has a key to seal new credentials with. */
  storageReady: boolean;
}

// ---------------------------------------------------------------------------
// Data feeds and routes (§9.2, §14.4)
// ---------------------------------------------------------------------------

const assetClassList = z.array(z.string().min(1).max(20)).min(1).max(10);

/**
 * A custom REST feed's description (ADR 0041). Checked in full on the server
 * (`checkCustomRestConfig`); here only its size is bounded.
 */
const customConfig = z
  .record(z.string().max(40), z.unknown())
  .refine((v) => JSON.stringify(v).length <= 8_000, 'The feed settings are too long');

export const createFeedRequest = z.object({
  name: z.string().trim().min(1).max(100),
  provider: z.string().min(1).max(40),
  credentialId: z.uuid().nullable().optional(),
  assetClasses: assetClassList,
  config: customConfig.optional(),
  /** A succeeded test of this config and key; a custom feed cannot be saved without one. */
  testId: z.uuid().nullable().optional(),
});
export type CreateFeedRequest = z.infer<typeof createFeedRequest>;

export const updateFeedRequest = z.object({
  rowVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(100).optional(),
  credentialId: z.uuid().nullable().optional(),
  assetClasses: assetClassList.optional(),
  config: customConfig.optional(),
  testId: z.uuid().nullable().optional(),
});
export type UpdateFeedRequest = z.infer<typeof updateFeedRequest>;

/** "Test" on a custom REST feed before it is saved (ADR 0041). */
export const customFeedTestRequest = z.object({
  config: customConfig,
  credentialId: z.uuid().nullable().optional(),
  symbol: z.string().trim().min(1).max(12).optional(),
});
export type CustomFeedTestRequest = z.infer<typeof customFeedTestRequest>;

export interface CustomFeedTestDto {
  id: string;
  status: 'pending' | 'succeeded' | 'failed';
  symbol: string;
  result: {
    symbol: string;
    bars: {
      count: number;
      first: string | null;
      last: string | null;
      sample: {
        date: string;
        open: string;
        high: string;
        low: string;
        close: string;
        volume: string;
      }[];
      url: string;
    };
    quote: { last: string; bid: string | null; ask: string | null; at: string | null; url: string };
  } | null;
  message: string | null;
  createdAt: string;
}

export const setFeedActiveRequest = z.object({
  active: z.boolean(),
  replacementFeedId: z.uuid().optional(),
  pauseStrategies: z.boolean().optional(),
});
export type SetFeedActiveRequest = z.infer<typeof setFeedActiveRequest>;

export const ROUTE_DATA_TYPES = ['quotes', 'trades', 'bars'] as const;

export const createRouteRequest = z.object({
  assetClass: z.string().min(1).max(20),
  venue: z.string().trim().min(1).max(20).nullable(),
  dataType: z.enum(ROUTE_DATA_TYPES),
  primaryFeedId: z.uuid(),
  fallbackFeedId: z.uuid().nullable(),
});
export type CreateRouteRequest = z.infer<typeof createRouteRequest>;

export const updateRouteRequest = z.object({
  rowVersion: z.number().int().positive(),
  primaryFeedId: z.uuid(),
  fallbackFeedId: z.uuid().nullable(),
});
export type UpdateRouteRequest = z.infer<typeof updateRouteRequest>;

export type ConnectionHealthDto = 'healthy' | 'degraded' | 'down' | 'unknown';

export interface FeedDto {
  id: string;
  name: string;
  provider: string;
  credential: { id: string; label: string } | null;
  assetClasses: string[];
  isRealtime: boolean;
  isActive: boolean;
  health: ConnectionHealthDto;
  entitlement: 'unknown' | 'entitled' | 'not_entitled';
  lastSuccessAt: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  checking: boolean;
  routes: {
    routeId: string;
    role: 'primary' | 'fallback';
    assetClass: string;
    venue: string | null;
    dataType: (typeof ROUTE_DATA_TYPES)[number];
    serving: boolean;
  }[];
  /** A custom REST feed's description (`CustomRestConfig`); null for other providers. */
  config: CustomRestConfig | null;
  rowVersion: number;
}

export interface RouteDto {
  id: string;
  assetClass: string;
  venue: string | null;
  dataType: (typeof ROUTE_DATA_TYPES)[number];
  primary: { id: string; name: string; isActive: boolean };
  fallback: { id: string; name: string; isActive: boolean } | null;
  activeSource: 'primary' | 'fallback';
  switchedAt: string | null;
  rowVersion: number;
}

export interface FeedListDto {
  feeds: FeedDto[];
  routes: RouteDto[];
  /**
   * The admin's feeds this person uses because they have none of that kind
   * (N237, ADR 0084): names and providers only.
   */
  shared: SharedFeedDto[];
  /** For an admin: whether their feeds are shared with members; null for everyone else. */
  sharing: boolean | null;
}

export interface SharedFeedDto {
  name: string;
  provider: string;
  kind: 'prices' | 'company' | 'options';
}

export const setFeedSharingRequest = z.object({ on: z.boolean() });
export type SetFeedSharingRequest = z.infer<typeof setFeedSharingRequest>;

/** `details` of the invalid_state error when a feed in use is turned off. */
export interface FeedInUseDetails {
  dependents: { runtimeId: string; strategyId: string; strategyName: string; status: string }[];
}

// ---------------------------------------------------------------------------
// Instrument lookups (ADR 0017)

export const createInstrumentLookupRequest = z.object({
  /** A ticker, or a company name to search for (ADR 0029). */
  symbol: z.string().trim().min(1).max(60),
});
export type CreateInstrumentLookupRequest = z.infer<typeof createInstrumentLookupRequest>;

export interface InstrumentOptionDto {
  id: string;
  symbol: string;
  displayName: string;
  assetClass: string;
  venue: string;
  /** `indicator_only` for an index such as the VIX: watched, never traded (v1.2 item 5). */
  kind?: 'tradable' | 'indicator_only' | undefined;
}

export interface InstrumentLookupDto {
  id: string;
  symbol: string;
  status: 'pending' | 'found' | 'not_found' | 'failed';
  /** Why nothing was found, in words for the person. */
  message: string | null;
  instrument: InstrumentOptionDto | null;
  /** When nothing trades as what was typed: the closest listings, to pick from. */
  candidates: Omit<InstrumentOptionDto, 'id'>[];
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Trading platforms and accounts (§9.3, §14.4; ADR 0018)

export const createPlatformRequest = z.object({
  name: z.string().trim().min(1).max(100),
  provider: z.string().min(1).max(40),
  credentialId: z.uuid(),
  /**
   * Live needs the server's live-trading flag, a live key and the person's acknowledgement
   * that it trades real money (ADR 0109).
   */
  environment: z.enum(['paper', 'live']).default('paper'),
  acknowledgeRealMoney: z.boolean().optional(),
});
export type CreatePlatformRequest = z.input<typeof createPlatformRequest>;

export const updatePlatformRequest = z.object({
  rowVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(100).optional(),
  credentialId: z.uuid().optional(),
});
export type UpdatePlatformRequest = z.infer<typeof updatePlatformRequest>;

export const setPlatformActiveRequest = z.object({
  active: z.boolean(),
  /** Turning off a platform running strategies trade through pauses them (§9.4). */
  pauseStrategies: z.boolean().optional(),
});
export type SetPlatformActiveRequest = z.infer<typeof setPlatformActiveRequest>;

const accountLimit = z
  .string()
  .trim()
  .regex(/^\d+(\.\d{1,2})?$/, 'Enter an amount in dollars, such as 25000')
  .refine((v) => Number(v) > 0, 'Enter an amount above zero');

const accountPct = z
  .string()
  .trim()
  .regex(/^\d+(\.\d{1,2})?$/, 'Enter a percentage, such as 20')
  .refine((v) => Number(v) > 0, 'Enter a percentage above zero');

export const updateAccountRequest = z.object({
  rowVersion: z.number().int().positive(),
  nickname: z.string().trim().min(1).max(100).optional(),
  makeDefault: z.literal(true).optional(),
  /** With makeDefault: also move strategies from the old default (§9.4). */
  migrateStrategies: z.boolean().optional(),
  active: z.boolean().optional(),
  pauseStrategies: z.boolean().optional(),
  /** Account limits in dollars (ADR 0107); null clears one. */
  maxExposure: accountLimit.nullable().optional(),
  dailyLossLimit: accountLimit.nullable().optional(),
  /** N781: % below the high-water mark that holds new entries; null clears it. */
  maxDrawdownPct: accountPct.nullable().optional(),
  /** N781: the budget for running allocations as a % of equity. */
  allocationHeadroomPct: accountPct
    .refine((v) => Number(v) <= 1000, 'Enter at most 1000%')
    .optional(),
  /** N781: more symbols whose strategies need a daily loss limit to start. */
  lossLimitSymbols: z
    .array(
      z
        .string()
        .trim()
        .regex(/^[A-Za-z][A-Za-z0-9.]{0,9}$/, 'Enter symbols such as SOXL'),
    )
    .max(50)
    .optional(),
  /** N932: stock/ETF runs and options runs may share the account. */
  mixedTrading: z.boolean().optional(),
});
export type UpdateAccountRequest = z.infer<typeof updateAccountRequest>;

export interface AccountCapabilitiesDto {
  assetClasses: readonly string[];
  orderTypes: readonly string[];
  timeInForce: readonly string[];
  sides: readonly string[];
  extendedHours: boolean;
  shortSelling: boolean;
  fractionalQuantity: boolean;
  atomicMultiLeg: boolean;
  coverage?: 'demo' | 'us' | undefined;
}

export interface AccountDto {
  id: string;
  platformId: string;
  nickname: string;
  maskedExternalId: string;
  /** Paper or live, as its platform is (ADR 0109). */
  mode: 'paper' | 'live';
  currency: string;
  capabilities: AccountCapabilitiesDto;
  isDefault: boolean;
  isActive: boolean;
  lastSyncedAt: string | null;
  usedBy: { strategyId: string; strategyName: string; status: 'running' | 'paused' }[];
  /** Account limits in dollars (ADR 0107); null when the account has none. */
  maxExposure: string | null;
  dailyLossLimit: string | null;
  /** N781: % below the high-water mark that holds new entries; null for none. */
  maxDrawdownPct: string | null;
  /** N781: running allocations may add up to this % of equity (100 = the whole account). */
  allocationHeadroomPct: string;
  /** N781: symbols beyond the built-in leveraged ETFs whose strategies need a daily loss limit. */
  lossLimitSymbols: string[];
  /** N932: stock/ETF runs and options runs may share the account (same stock excepted). */
  mixedTrading: boolean;
  /** The halt in force: the account's kill switch, or its daily loss limit for today. */
  halt: {
    kind: 'kill_switch' | 'daily_loss' | 'drawdown';
    at: string;
    reason: string | null;
  } | null;
  /**
   * The account's own data feeds in order, the first its primary (ADR 0108); empty means it
   * prices through the data routes.
   */
  feeds: { id: string; name: string }[];
  /** If the data feed stops: its own setting, or null for the default of its kind. */
  onFeedFailure: 'fallback' | 'pause' | null;
  /** The feed pricing it now, when it has feeds of its own. */
  feedNow: { id: string; name: string } | null;
  /** A live account's pilot caps in dollars while in pilot mode (ADR 0109); null otherwise. */
  pilot: { maxOrder: string; maxExposure: string } | null;
  /** What the broker last reported: day trades in 5 days, equity, margin (ADR 0109). */
  broker: { dayTrades: number | null; equity: string | null; margin: boolean | null };
  rowVersion: number;
}

/**
 * An account's own data feeds (ADR 0108): in order, the first its primary; an empty list
 * goes back to the data routes. `onFeedFailure` null means the default (paper: fallback).
 */
export const accountFeedsRequest = z.object({
  feedIds: z.array(z.string().uuid()).max(5),
  onFeedFailure: z.enum(['fallback', 'pause']).nullable(),
});
export type AccountFeedsRequest = z.infer<typeof accountFeedsRequest>;

/** A live account's pilot caps (ADR 0109), in dollars, within the ceiling. */
export const accountPilotRequest = z.union([
  z.object({
    maxOrder: z
      .string()
      .trim()
      .regex(/^\d+(\.\d{1,2})?$/, 'Enter an amount in dollars'),
    maxExposure: z
      .string()
      .trim()
      .regex(/^\d+(\.\d{1,2})?$/, 'Enter an amount in dollars'),
    /** N961: the owner's password, typed again for a live action. */
    password: z.string().max(200).optional(),
  }),
  /** Ends pilot mode: a separate, deliberate action. */
  z.object({ endPilot: z.literal(true), password: z.string().max(200).optional() }),
]);
export type AccountPilotRequest = z.infer<typeof accountPilotRequest>;

/** The account kill switch (ADR 0107): engage it, or release the account's halt. */
export const accountKillSwitchRequest = z.object({
  engaged: z.boolean(),
  reason: z.string().trim().max(500).optional(),
});
export type AccountKillSwitchRequest = z.infer<typeof accountKillSwitchRequest>;

export interface AccountKillSwitchDto {
  paused: number;
  canceled: number;
}

export interface PlatformDto {
  id: string;
  name: string;
  provider: string;
  environment: 'paper' | 'live';
  credential: { id: string; label: string } | null;
  isActive: boolean;
  health: ConnectionHealthDto;
  lastCheckedAt: string | null;
  lastError: string | null;
  /** A connect or test is waiting for the worker. */
  checking: boolean;
  /**
   * For a platform the owner signs in to (TradeStation, ADR 0240): none,
   * waiting, code_received, signed_in or failed. null for key-only platforms.
   */
  signIn: { status: string; signedInAt: string | null; lastError: string | null } | null;
  accounts: AccountDto[];
  rowVersion: number;
}

export interface PlatformListDto {
  platforms: PlatformDto[];
}

export interface AccountUpdateDto {
  account: AccountDto;
  migrated: number;
  skipped: number;
}

/** `details` of the invalid_state error when something running strategies use is turned off. */
export interface AccountInUseDetails {
  dependents: { runtimeId: string; strategyId: string; strategyName: string; status: string }[];
}

/** N960 (ADR 0243): a TradeStation order whose answer was lost and that no order matched. */
export interface HeldSendDto {
  id: string;
  account: string;
  symbol: string;
  side: string;
  quantity: string;
  createdAt: string;
}

/** N965 (ADR 0247): one run of the SIM test checklist on a TradeStation SIM platform. */
export interface SimChecklistItemDto {
  item: string;
  question: string;
  outcome: 'pass' | 'fail' | 'answered' | 'skipped';
  detail: string;
}

export interface SimChecklistRunDto {
  id: string;
  state: 'waiting' | 'running' | 'done' | 'failed';
  results: SimChecklistItemDto[];
  message: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface SimChecklistListDto {
  runs: SimChecklistRunDto[];
}

export interface HeldSendListDto {
  held: HeldSendDto[];
}

export interface ReleaseSendRequest {
  outcome: 'placed' | 'not_placed';
  brokerOrderId?: string | undefined;
}

/** N962 (ADR 0245): the hold on live orders after the live service starts on new code. */
export interface LiveHoldDto {
  hold: {
    commit: string;
    fullCommit: string;
    startedAt: string;
    simChecked: boolean;
    needsOwner: boolean;
    released: boolean;
    held: boolean;
    reason: string | null;
  } | null;
}
