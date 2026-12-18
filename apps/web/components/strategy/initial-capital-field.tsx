'use client';

import { shownDecimal, TWO_DECIMALS } from '@tm/domain';
import {
  capitalChangePreview,
  capitalOf,
  initialCapitalProblem,
  normaliseCapital,
  sameCapital,
  type CapitalChangePreview,
  type StrategyDefinition,
  withCapital,
} from '@tm/domain';
import { Button } from '@tm/ui';
import { useEffect, useId, useState } from 'react';
import { useEditor } from './editor-context';
import { MiniInput } from './fields';

const dollars = (v: string) =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    ...TWO_DECIMALS,
  }).format(Number(v));

const LIMIT_NAMES = {
  maxOrderNotional: 'Maximum order size',
  maxStrategyExposure: 'Maximum strategy exposure',
} as const;

/**
 * Initial capital (USD) in What to trade (initial capital brief v0.2 §3.1,
 * N533). The amount is applied when the field is left (or Enter), so limits
 * still at their defaults rescale once, from the saved amount, never through
 * the half-typed figures in between.
 *
 * While the strategy runs its rules are locked, but this one amount can still
 * change (D-e): it is saved on its own as a new version, and the runs going
 * keep their version and the capital they started with.
 */
export function InitialCapitalField({
  capital,
  editable,
  running,
  preview,
  onCommit,
  onSaveRunning,
  error,
  machine = false,
}: {
  /** The definition's initial capital now. */
  capital: string;
  /** The draft can be edited (not running). */
  editable: boolean;
  /** The strategy is running: the amount is saved on its own (D-e). */
  running: boolean;
  /** What a change does to the legs and limits (rules strategies). */
  preview?: ((typed: string) => CapitalChangePreview) | undefined;
  /** Applies the amount to the draft. */
  onCommit: (capital: string) => void;
  /** Saves the amount at once as a new version, while the strategy runs. */
  onSaveRunning?: ((capital: string) => Promise<void>) | undefined;
  error?: string | undefined;
  /** A state machine: its states keep their own % of equity (§3.3). */
  machine?: boolean;
}) {
  const id = useId();
  const [text, setText] = useState(capital);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // A save or a reload brings a new amount: show it.
  useEffect(() => setText(capital), [capital]);
  const problem = initialCapitalProblem(text);
  const typed = problem ? undefined : normaliseCapital(text);
  const changed = typed !== undefined && !sameCapital(typed, capital);
  const shown = preview && changed ? preview(typed) : undefined;
  const canChange = editable || (running && !!onSaveRunning);

  const commit = () => {
    if (editable && changed) onCommit(typed);
  };
  const saveRunning = async () => {
    if (!changed || !onSaveRunning) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onSaveRunning(typed);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Could not save. Try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-4 border-t border-line pt-3">
      <div className="flex flex-wrap items-end gap-3">
        <MiniInput
          id={`${id}-capital`}
          className="w-44"
          label="Initial capital (USD)"
          inputMode="decimal"
          value={text}
          disabled={!canChange}
          error={(text !== capital && problem) || error}
          aria-describedby={`${id}-help`}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (editable) commit();
              else void saveRunning();
            }
          }}
        />
        {running && onSaveRunning && changed && (
          <Button size="sm" variant="primary" onClick={() => void saveRunning()} disabled={saving}>
            {saving ? 'Saving…' : 'Save initial capital'}
          </Button>
        )}
      </div>
      <p id={`${id}-help`} className="mt-1 text-xs text-ink-muted">
        {machine
          ? 'The money a run starts with and the amount back tests run at. Each state keeps its own % of equity.'
          : 'The money a run starts with and the amount back tests run at. Legs sized as "% of initial capital" are that share of it.'}{' '}
        {running
          ? 'While the strategy runs, only this amount can change: saving it makes a new version, and the runs going keep their own version and capital.'
          : 'A run started with another amount changes it here too.'}
      </p>
      {shown && (shown.legs.length > 0 || shown.limits.length > 0) && (
        <div
          role="note"
          aria-label="What the new initial capital changes"
          className="mt-2 rounded-md border border-info/40 bg-info-soft p-2 text-sm"
        >
          <p className="font-medium">
            At {dollars(shown.to)} instead of {dollars(shown.from)}
            {shown.legs.length > 0
              ? `, this rescales ${shown.legs.length === 1 ? '1 leg' : `${shown.legs.length} legs`}:`
              : ':'}
          </p>
          <ul className="mt-1 list-disc pl-5">
            {shown.legs.map((l) => (
              <li key={l.id}>
                {l.label}: {shownDecimal(l.pct)}% = {dollars(l.from)} → {dollars(l.to)}
              </li>
            ))}
            {shown.limits.map((l) => (
              <li key={l.key}>
                {LIMIT_NAMES[l.key]}:{' '}
                {l.pinned
                  ? `stays at ${dollars(l.from)} (set on the strategy)`
                  : `${dollars(l.from)} → ${dollars(l.to)}`}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-ink-muted">
            Dollar, quantity and % of equity legs keep their exact sizes.
          </p>
        </div>
      )}
      {saveError && <p className="mt-1 text-xs font-medium text-danger">{saveError}</p>}
    </div>
  );
}

/** The field for a rules strategy or an options process, in the strategy editor. */
export function RulesCapitalField({
  definition,
  onChange,
}: {
  definition: StrategyDefinition;
  onChange: (def: StrategyDefinition) => void;
}) {
  const { editable, issueAt, saveCapital } = useEditor();
  return (
    <InitialCapitalField
      capital={capitalOf(definition)}
      editable={editable}
      running={!editable}
      preview={(typed) => capitalChangePreview(definition, typed)}
      onCommit={(capital) => onChange(withCapital(definition, capital))}
      onSaveRunning={saveCapital}
      error={issueAt(['initialCapital'])}
    />
  );
}
