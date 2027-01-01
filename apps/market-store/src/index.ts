/**
 * The market store's public face for other Studio programs (the Studio
 * back-test runner, the ML readers): read bars as the app reads Alpaca, and
 * the store version to record beside `ran_on` (ADR 0223, decision 5).
 */
export {
  createStoreHistory,
  createStoreOptionsHistory,
  dailyBars,
  NotHeldError,
  NotInStoreError,
  storeTransport,
} from './read';
export type { StoreOptionsHistory, StoreReadOptions } from './read';
export { createIndexStoreHistory, withIndexHistory } from './index-history';
export { aggregateBars } from './intraday';
export type { Rounding } from './adjust';
export { connect, currentStoreVersion, type ServerAddress, type Sql } from './db';
export {
  defaultDeps,
  instanceServer,
  resolveInstance,
  startInstance,
  STORE_PG_USER,
  type Instance,
} from './instance';
export {
  companionHome,
  readCompanionSettings,
  readStoreSettings,
  storeHome,
  STORE_DB,
} from './config';
export { coverageSummary } from './coverage';
export { indexStays, type Stay } from './index-days';
export type { CoverageSink, CoverageSummary, NonBarMirror } from './cloud';
export type { MarketDataVendor } from './vendor';
export type { CopiedBar, CopiedMember, MembersCopy } from './sources';
