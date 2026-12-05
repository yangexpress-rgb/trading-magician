import { RULE_OPS, RULE_READINGS, type BuiltInRule, type ReadingInfo } from '@tm/domain';
import { z } from 'zod';

/**
 * Settings › Errors and notifications (error rules brief v0.2 §3, step 4;
 * N612, ADR 0162): the person's rules, each editable, and the built-in
 * behaviours that stay in code, read-only.
 */

const threshold = z
  .string()
  .trim()
  .regex(
    /^\d{1,9}(\.\d{1,2})?$/,
    'A threshold is a number from 0 to 999,999,999, up to 2 decimals',
  );

export const ruleConditionSchema = z
  .object({
    reading: z.enum(RULE_READINGS),
    op: z.enum(RULE_OPS),
    value: threshold,
  })
  .strict();

export const conditionSetSchema = z
  .object({
    conditions: z.array(ruleConditionSchema).min(1, 'A band needs at least one condition').max(4),
    /** Held for at least this long, in seconds; 0 or absent means at once. */
    durationSec: z.number().int().min(0).max(86_400).optional(),
  })
  .strict();

export const updateAlertRuleRequest = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(500),
    enabled: z.boolean(),
    autoClose: z.boolean(),
    consequence: z.enum(['hold_entries', 'pause_runs']),
    notify: conditionSetSchema.nullable(),
    hard: conditionSetSchema.nullable(),
  })
  .strict()
  .refine((r) => r.notify !== null || r.hard !== null, {
    message: 'A rule needs a Notification band, a Hard-error band, or both',
    path: ['notify'],
  });
export type UpdateAlertRuleRequest = z.input<typeof updateAlertRuleRequest>;

export type RuleConditionDto = z.infer<typeof ruleConditionSchema>;
export type ConditionSetDto = z.infer<typeof conditionSetSchema>;

export interface AlertRuleDto {
  id: string;
  key: string;
  name: string;
  description: string;
  scope: 'account' | 'run' | 'system';
  /** What it watches, in words. */
  watches: string;
  /** A safety pause judged in code (N614): only the duration may change; its resume terms (D4). */
  codeDriven: { editable: 'duration' | 'none'; resumeTerms: string | null } | null;
  enabled: boolean;
  autoClose: boolean;
  consequence: 'hold_entries' | 'pause_runs';
  notify: ConditionSetDto | null;
  hard: ConditionSetDto | null;
  /** The two bands as sentences (§3). */
  notifyText: string | null;
  hardText: string | null;
  /** Open incidents of this rule now. */
  openIncidents: number;
  updatedAt: string;
}

export interface AlertRulesDto {
  rules: AlertRuleDto[];
  builtIns: readonly BuiltInRule[];
  /** Each reading's name and where it comes from (the advanced section). */
  readings: ({ id: (typeof RULE_READINGS)[number] } & ReadingInfo)[];
}
