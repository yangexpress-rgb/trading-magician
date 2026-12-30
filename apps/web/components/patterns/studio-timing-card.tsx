'use client';

import {
  clockPlus,
  clockText,
  STUDIO_TIMING_DEFAULTS,
  STUDIO_TIMING_GROUPS,
  STUDIO_TIMING_LIMITS,
  storeUpdateDueAt,
  timingProblems,
  type StudioTiming,
} from '@tm/domain';
import { Alert, Button, Card } from '@tm/ui';
import { useActionState, useState } from 'react';
import {
  saveStudioTimingAction,
  type StudioTimingState,
} from '@/app/(app)/(patterns)/pattern-lab/setup/actions';

const L = STUDIO_TIMING_LIMITS;

/**
 * N949: the owner sets the Studio's job times on Patterns › Setup (Yong, Dec 30 2026). Jobs that
 * depend on each other move as one group with one time; the outlook's three runs stay as they
 * are. The page checks the limits as the owner types, and the server checks them again on save.
 * The Studio takes the new times at its next check-in (every 15 minutes), without a restart.
 */
export function StudioTimingCard({
  timing,
  changedAt,
  studioSeenAt,
}: {
  timing: StudioTiming;
  /** When the owner last saved; null while the defaults stand. */
  changedAt: string | null;
  /** The Studio's last check-in: once it is after the save, the Studio has the new times. */
  studioSeenAt: string | null;
}) {
  const [state, action, pending] = useActionState<StudioTimingState, FormData>(
    saveStudioTimingAction,
    {},
  );
  const [draft, setDraft] = useState<StudioTiming>(timing);
  const set = (key: keyof StudioTiming, value: string | number) =>
    setDraft((d) => ({ ...d, [key]: value }));
  const problems = timingProblems(draft);
  const changed = (Object.keys(draft) as (keyof StudioTiming)[]).some(
    (k) => draft[k] !== timing[k],
  );
  const isDefault = (Object.keys(timing) as (keyof StudioTiming)[]).every(
    (k) => timing[k] === STUDIO_TIMING_DEFAULTS[k],
  );
  const taken =
    changedAt && studioSeenAt ? Date.parse(studioSeenAt) >= Date.parse(changedAt) : !changedAt;
  const [evening, night, discovery] = STUDIO_TIMING_GROUPS;

  return (
    <Card aria-labelledby="timing-heading" data-testid="studio-timing">
      <h2 id="timing-heading" className="section-title mb-1">
        Job times on the Studio
      </h2>
      <p className="mb-3 text-sm text-ink-muted">
        Jobs that need each other&apos;s results move together, so a later step can&apos;t be set
        before the one it waits for. The outlook&apos;s runs at 9:10 AM, 3:50 PM and 4:31 PM stay as
        they are: its models learned from data taken at those times. New York time.
      </p>
      <form action={action} className="space-y-4">
        <Group
          name={evening.name}
          steps={evening.steps}
          note={`From ${clockText(L.eveningFrom)}, and at least ${L.eveningBeforeNightMin} minutes before night prices. Takes 25 to 50 minutes; discovery runs wait while it works.`}
        >
          <Time label="Starts at" name="eveningAt" value={draft.eveningAt} onChange={set} />
        </Group>
        <Group
          name={night.name}
          steps={night.steps}
          note={`From ${clockText(L.nightFrom)} to ${clockText(L.nightTo)}, so even a bad night is done before 8:15 AM. Usually 1½ to 2½ hours; the store's agent looks every 30 minutes, so it can begin up to 30 minutes after the time set.`}
        >
          <Time label="Starts at" name="nightAt" value={draft.nightAt} onChange={set} />
          <Time
            label="Intraday refresh may start until"
            name="intradayUntil"
            value={draft.intradayUntil}
            onChange={set}
          />
          <p className="text-xs text-ink-muted">
            The store&apos;s update counts as late if not finished by{' '}
            {clockText(storeUpdateDueAt(draft))} on a trading day.
          </p>
        </Group>
        <Group name={discovery.name} steps={[]} note="1 to 4. A 5-minute run always works alone.">
          <label className="flex items-center gap-2 text-sm">
            <span>Runs side by side</span>
            <select
              name="discoverySlots"
              value={draft.discoverySlots}
              onChange={(e) => set('discoverySlots', Number(e.currentTarget.value))}
              className="rounded-md border border-line bg-surface px-2 py-1"
            >
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        </Group>

        {changed && (
          <div className="rounded-md border border-line p-3 text-sm" data-testid="timing-preview">
            <p className="font-medium">After saving, one night would run like this:</p>
            <ol className="mt-1 list-decimal space-y-0.5 pl-5">
              <li>
                {clockText(draft.eveningAt)}: second read of the day&apos;s prices, then features
                and ranks (done about {clockText(clockPlus(draft.eveningAt, 50))} at the latest
                seen)
              </li>
              <li>
                {clockText(draft.nightAt)} to {clockText(clockPlus(draft.nightAt, 30))}: the
                store&apos;s update begins (done about {clockText(clockPlus(draft.nightAt, 95))})
              </li>
              <li>
                Then Pattern Lab&apos;s copy and its ranks (done about{' '}
                {clockText(clockPlus(draft.nightAt, 140))} on a bad night)
              </li>
              <li>
                Then the intraday refresh, if it can start by {clockText(draft.intradayUntil)}
              </li>
              <li>9:10 AM: the morning outlook run (fixed)</li>
            </ol>
          </div>
        )}

        {problems.length > 0 && (
          <Alert tone="warn">
            <ul className="list-disc pl-5">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </Alert>
        )}
        {state.problems && state.problems.length > 0 && (
          <Alert tone="danger">Not saved: {state.problems.join(' ')}</Alert>
        )}
        {state.ok && !changed && (
          <Alert tone="ok">
            Saved. The Studio takes the new times at its next check-in, within 15 minutes.
          </Alert>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={!changed || problems.length > 0 || pending}>
            {pending ? 'Saving…' : 'Save times'}
          </Button>
          {changed && (
            <Button type="button" variant="secondary" onClick={() => setDraft(timing)}>
              Undo changes
            </Button>
          )}
          {!isDefault && (
            <Button
              type="submit"
              variant="secondary"
              name="reset"
              value="1"
              disabled={pending}
              onClick={() => setDraft(STUDIO_TIMING_DEFAULTS)}
            >
              Back to default
            </Button>
          )}
          <span className="text-xs text-ink-muted" data-testid="timing-taken">
            {!changedAt
              ? 'The default times.'
              : taken
                ? 'The Studio has these times.'
                : 'Waiting for the Studio’s next check-in to take these times.'}
          </span>
        </div>
      </form>
    </Card>
  );
}

function Group({
  name,
  steps,
  note,
  children,
}: {
  name: string;
  steps: readonly string[];
  note: string;
  children: React.ReactNode;
}) {
  return (
    <fieldset className="rounded-md border border-line p-3" data-group={name}>
      <legend className="px-1 font-medium">{name}</legend>
      {steps.length > 0 && (
        <ol className="mb-2 list-decimal pl-5 text-sm text-ink-muted">
          {steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      )}
      <div className="flex flex-wrap items-end gap-4">{children}</div>
      <p className="mt-2 text-xs text-ink-muted">{note}</p>
    </fieldset>
  );
}

function Time({
  label,
  name,
  value,
  onChange,
}: {
  label: string;
  name: keyof StudioTiming;
  value: string;
  onChange: (key: keyof StudioTiming, value: string) => void;
}) {
  return (
    <label className="flex flex-col text-sm">
      <span>{label}</span>
      <input
        type="time"
        name={name}
        value={value}
        step={300}
        required
        onChange={(e) => onChange(name, e.currentTarget.value.slice(0, 5))}
        className="rounded-md border border-line bg-surface px-2 py-1"
      />
    </label>
  );
}
