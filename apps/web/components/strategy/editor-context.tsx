'use client';

import type { SlotMode } from '@tm/domain';
import { createContext, useContext } from 'react';

export interface InstrumentOption {
  id: string;
  symbol: string;
  displayName: string;
  assetClass: string;
  venue: string;
  /** `indicator_only` for an index: conditions may read it, legs can't trade it (v1.2 item 5). */
  kind?: 'tradable' | 'indicator_only' | undefined;
}

/** An underlying in the options recording, with the as-of date of its latest signal. */
export interface OptionUnderlying {
  id: string;
  symbol: string;
  /** Its company or fund name, for type-to-pick (N885). */
  displayName?: string | null | undefined;
  latestAsOf: string | null;
  /** Its latest recorded close, a Wheel's strike estimate (G7); null or absent when unknown. */
  latestClose?: string | null | undefined;
}

/** A model series the `ml.score` picker offers (ML brief v1 §8). */
export interface MlModelOption {
  modelKey: string;
  name: string;
  /** The latest active run's training end, or null before the first run. */
  latestTrainingEnd: string | null;
  /** The latest prediction date, or null. */
  latestPrediction: string | null;
  /** When the latest run was made and where: "Cloud" or the Local Companion (A5, ADR 0117). */
  latestMadeAt?: string | null;
  latestSource?: string | null;
  /** Series not promoted (experimental or not promoted, ADR 0212, N791) are listed only where a strategy already reads them. */
  stage?: 'experimental' | 'promoted' | 'not_promoted';
}

/** The series the picker offers: promoted ones, plus the one already chosen. */
export function pickableMlModels<T extends MlModelOption>(
  models: readonly T[],
  chosen?: unknown,
): T[] {
  return models.filter((m) => (m.stage ?? 'promoted') === 'promoted' || m.modelKey === chosen);
}

export interface AccountOption {
  id: string;
  nickname: string;
  mode: 'paper' | 'live';
  /** The account new legs start on: a broker's paper account when there is one. */
  isDefault: boolean;
  /** The account's own limits (N311), in dollars; null when not set. */
  maxExposure?: string | null | undefined;
  dailyLossLimit?: string | null | undefined;
  /** A live account's pilot caps while in pilot mode (N318); null otherwise. */
  pilot?: { maxOrder: string; maxExposure: string } | null | undefined;
  /** What the broker last reported (N320): equity, day trades in 5 days, margin. */
  brokerEquity?: string | null | undefined;
  brokerDayTrades?: number | null | undefined;
  brokerMargin?: boolean | null | undefined;
  /** N958 (ADR 0241): a live account whose runs are dry runs: orders go to the simulator. */
  dryRunOnly?: boolean | undefined;
}

export interface EditorContextValue {
  /** A discovery event (N981): metrics read only in Pattern Lab are offered too. */
  labEvent?: boolean;
  instruments: readonly InstrumentOption[];
  /**
   * The instrument new conditions, values and legs start on (N273): the
   * stock or ETF in What to trade when it names one. Absent for a group or
   * before an asset is chosen; pickers then start on the first instrument.
   */
  defaultInstrumentId?: string | undefined;
  /**
   * Adds an instrument a picker just looked up (N190), so every picker offers
   * it. Absent where the editor can't look symbols up.
   */
  addInstrument?: ((instrument: InstrumentOption) => void) | undefined;
  accounts: readonly AccountOption[];
  /** The user's display zone, the default for exact order times. */
  timeZone: string;
  baseCurrency: string;
  /** First problem reported at exactly this path in the definition, if any. */
  issueAt: (path: readonly (string | number)[]) => string | undefined;
  /** False when the strategy can't be edited, e.g. while actively executing. */
  editable: boolean;
  /**
   * Selection group or per-leg conditions (v1.2): instrument pickers then offer
   * "This instrument", the member or leg being evaluated.
   */
  slotMode: SlotMode;
  /** What "This instrument" is called where the editor sits outside a strategy (N968: "Each stock"). */
  contextName?: string | undefined;
  /** Asset classes of the instruments a Selection group can hold, for the metric picker. */
  universeClasses: readonly string[];
  /** Underlyings in the options recording (options brief v2 §6); none outside the editor page. */
  optionUnderlyings?: readonly OptionUnderlying[];
  /** Registered model series for `ml.score` (ML brief v1 §8); none outside the editor page. */
  mlModels?: readonly MlModelOption[];
  /**
   * Whether this server trades options (OPTIONS_TRADING_ENABLED, ADR 0123).
   * Off, legs offer no options fields; a saved options leg still shows them.
   */
  optionsTrading?: boolean | undefined;
  /**
   * Saves a new initial capital at once as a new version while the strategy
   * runs (initial capital brief v0.2 §3.5, D-e): the one change a running
   * strategy takes. Absent outside the strategy page.
   */
  saveCapital?: ((capital: string) => Promise<void>) | undefined;
}

export const EditorContext = createContext<EditorContextValue | null>(null);

export function useEditor(): EditorContextValue {
  const ctx = useContext(EditorContext);
  if (!ctx) throw new Error('useEditor must be used inside the strategy editor');
  return ctx;
}

/** The instrument a new condition, value or leg starts on (N273). */
export const defaultInstrumentOf = (ctx: EditorContextValue): string =>
  ctx.defaultInstrumentId ?? ctx.instruments[0]?.id ?? '';

export const pathKey = (path: readonly (string | number)[]) => path.join('.');
