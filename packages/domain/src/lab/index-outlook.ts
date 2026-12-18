import { z } from 'zod';
import { addDays, isTradingDay, nextOpenAfter, nyDate, regularSession } from '../market/calendar';

/**
 * The daily index outlook (ML spec "Daily index outlook" v1.4, readings 1-24;
 * N793, ADR 0214): for SPX and NDX, the probability of an up day, frozen
 * before the open and scored after the close. This file holds what the app and
 * the ML host must agree on: the series, the two snapshots, and the owner's
 * pre-open call (spec §6b).
 */

export const OUTLOOK_INDEXES = ['spx', 'ndx'] as const;
export type OutlookIndex = (typeof OUTLOOK_INDEXES)[number];

export const OUTLOOK_INDEX_NAMES: Record<OutlookIndex, string> = { spx: 'SPX', ndx: 'NDX' };

/**
 * What a series predicts: `cc` close above the prior close, `oc` close above
 * the rebuilt 09:35 level, `co` the rebuilt 09:35 level above the prior close
 * (reading 24).
 */
export const OUTLOOK_LABELS = ['cc', 'oc', 'co'] as const;
export type OutlookLabel = (typeof OUTLOOK_LABELS)[number];

/** `close`: 16:30 the session before. `preopen`: 09:10 on the day, never after 09:30. */
export const OUTLOOK_SNAPSHOTS = ['close', 'preopen'] as const;
export type OutlookSnapshot = (typeof OUTLOOK_SNAPSHOTS)[number];

export interface OutlookSeries {
  key: string;
  index: OutlookIndex;
  label: OutlookLabel;
  /** The overnight series is predicted in the evening only (reading 24). */
  snapshots: readonly OutlookSnapshot[];
}

const seriesOf = (index: OutlookIndex, label: OutlookLabel): OutlookSeries => ({
  key: `index-v1-${index}-${label}`,
  index,
  label,
  snapshots: label === 'co' ? ['close'] : OUTLOOK_SNAPSHOTS,
});

/** The six series, SPX first. */
export const OUTLOOK_SERIES: readonly OutlookSeries[] = OUTLOOK_INDEXES.flatMap((index) =>
  OUTLOOK_LABELS.map((label) => seriesOf(index, label)),
);

/** Confidence steps of the owner's call (spec §6b). */
export const OUTLOOK_CALL_CONFIDENCES = [55, 60, 65, 70, 75, 80] as const;
export type OutlookCallConfidence = (typeof OUTLOOK_CALL_CONFIDENCES)[number];
export const OUTLOOK_CALL_REASON_MAX = 500;

export const OutlookCallInput = z.object({
  index: z.enum(OUTLOOK_INDEXES),
  direction: z.enum(['up', 'down']),
  confidence: z
    .number()
    .int()
    .refine((c): c is OutlookCallConfidence =>
      (OUTLOOK_CALL_CONFIDENCES as readonly number[]).includes(c),
    ),
});
export type OutlookCallInput = z.infer<typeof OutlookCallInput>;

/** An owner's call as stored: frozen at entry, never edited (spec §6b). */
export interface OutlookCall {
  day: string;
  index: OutlookIndex;
  direction: 'up' | 'down';
  confidence: number;
  reason: string | null;
  /** The server's clock when it was entered. */
  enteredAt: string;
}

/** The probability of an up day a call stands for: 70% down is 0.30. */
export function outlookCallPUp(call: Pick<OutlookCall, 'direction' | 'confidence'>): number {
  return call.direction === 'up' ? call.confidence / 100 : 1 - call.confidence / 100;
}

export type OutlookTier = 'strong' | 'lean' | 'no_edge';
export const OUTLOOK_TIER_WORDS: Record<OutlookTier, string> = {
  strong: 'Strong',
  lean: 'Lean',
  no_edge: 'No edge',
};

/** A model probability's tier (spec §10a); an established setup makes it Strong elsewhere. */
export function outlookTier(pUp: number): OutlookTier {
  const side = Math.max(pUp, 1 - pUp);
  if (side >= 0.65) return 'strong';
  if (side >= 0.55) return 'lean';
  return 'no_edge';
}

/** The owner's call's tier: 75% and up is Strong (spec §10a), 60-70% Lean, 55% No edge. */
export function outlookCallTier(confidence: number): OutlookTier {
  if (confidence >= 75) return 'strong';
  if (confidence >= 60) return 'lean';
  return 'no_edge';
}

export interface OutlookCallWindow {
  /** The session the call is for: the next one to open. */
  day: string;
  /** The window opens when the session before has closed... */
  opensAt: string;
  /** ...and shuts at that session's 09:30 open. */
  closesAt: string;
  open: boolean;
}

/**
 * When the owner may enter a call (spec §6b: "available until 09:30"). A call
 * is for the next session to open, from the close of the session before it
 * (the evening view) until its open. During a session there is nothing to
 * call: today's is under way and tomorrow's evening view isn't in yet.
 */
export function outlookCallWindow(now: Date): OutlookCallWindow | undefined {
  const open = nextOpenAfter(now.getTime());
  if (open === undefined) return undefined;
  const day = nyDate(new Date(open));
  let before = addDays(day, -1);
  for (let i = 0; i < 10 && !isTradingDay(before); i += 1) before = addDays(before, -1);
  const prior = regularSession(before);
  if (!prior) return undefined;
  return {
    day,
    opensAt: prior.close,
    closesAt: new Date(open).toISOString(),
    open: now.getTime() >= Date.parse(prior.close) && now.getTime() < open,
  };
}
