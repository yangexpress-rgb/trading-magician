'use client';

import type {
  AlertRuleDto,
  AlertRulesDto,
  ConditionSetDto,
  RuleConditionDto,
  UpdateAlertRuleRequest,
} from '@tm/contracts';
import { ApiError } from '@tm/contracts';
import {
  conditionSetText,
  readingsLike,
  RULE_OPS,
  RULE_READING_TEXT,
  type ReadingSource,
  type RuleReading,
} from '@tm/domain';
import { Alert, Badge, Button, Card, SelectField, TextField } from '@tm/ui';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';
import { executionPath } from '@/lib/execution-tabs';
import { filtersToParams } from '@/lib/list-table';

/**
 * Settings › Errors and notifications (error rules brief v0.2 §3, step 4;
 * N612, ADR 0162): each rule in plain language, its two bands as sentences,
 * an edit view per rule, and the behaviours that stay in code listed as
 * read-only built-ins. Where a reading comes from sits in the edit view's
 * advanced section.
 */

const SCOPE_TEXT = {
  account: 'Watches each of your broker accounts.',
  run: 'Watches each running strategy.',
  system: 'Watches the whole app.',
} as const;

const OP_LABEL: Record<(typeof RULE_OPS)[number], string> = {
  gt: 'is over',
  gte: 'is at least',
  lt: 'is under',
  lte: 'is at most',
};

const CONSEQUENCE_TEXT = {
  hold_entries:
    'A hard error holds new starts and new entries on the account until you resolve it; exits, stops and covered calls keep running.',
  pause_runs: 'A hard error pauses the account’s runs until you resolve it.',
} as const;

const RUN_CONSEQUENCE_TEXT = {
  hold_entries:
    'A hard error holds new starts and new entries on the run’s account until you resolve it; exits, stops and covered calls keep running.',
  pause_runs: 'A hard error pauses the run until you resolve it.',
} as const;

const consequenceText = (rule: Pick<AlertRuleDto, 'scope' | 'consequence' | 'codeDriven'>) =>
  // A safety pause states how it ends in its resume terms, on the next line.
  rule.codeDriven
    ? rule.scope === 'run'
      ? 'A hard error pauses the run; positions stay open.'
      : 'A hard error pauses the account’s runs; positions stay open.'
    : (rule.scope === 'run' ? RUN_CONSEQUENCE_TEXT : CONSEQUENCE_TEXT)[rule.consequence];

const WHEN_TEXT: Record<ReadingSource, string> = {
  account_figures:
    'Judged after each broker-figures fetch (every 5 minutes in the session, every 15 outside it), and at once after a run starts or stops, a rule edit or a resolve. Figures older than 10 minutes in the session (30 outside) make a reading unknown, and an unknown reading changes nothing.',
  account_close: 'Judged at each final close, when the app compares its figures with the broker’s.',
  connection_health: 'Judged at each health check of a broker platform or data feed you turned on.',
  storage: 'Judged at each storage check of the worker, every 15 minutes.',
  lab_status:
    'Judged when the ML host reports a feature-store build, after the close each trading day.',
  lab_host:
    'Judged every minute on trading days, from 30 minutes before each scheduled index-outlook run (9:10 AM, 10 minutes before the close, and 31 minutes after it) to 20 minutes after it, and until the host is back once it was reported silent.',
  alpaca_traffic:
    'Judged every minute from the worker’s count of each Alpaca key’s requests, and once more the minute after a refused key is no longer used.',
  market_store:
    'Judged each time the Mac Studio’s market store reports, after its update each night (from 10:00 PM New York), on its last check against Alpaca’s prices.',
  outlook_run:
    'Judged each time the ML host sends a 9:10 AM index-outlook run, on which daily bars the run read.',
  run_options: 'Judged on each options decision day of the run.',
  run_machine: 'Judged each time a state-machine move finishes, gets stuck or is superseded.',
  run_broker:
    'Watched by each running run on every pass: how long the broker has not answered, or has answered “too many requests”.',
  run_prices: 'Watched by each running run on every pass: how old its newest price is.',
  account_feeds:
    'Watched by the account’s data-feed check: whether every turned-on price feed has stopped.',
  account_loss:
    'Watched after each fill and figures fetch: the account’s loss today against its own daily loss limit (Accounts settings).',
};

const UNIT_LABEL = {
  pct: 'Percent',
  usd: 'Dollars',
  days: 'Days',
  minutes: 'Minutes',
  bars: 'Bars',
  flag: '',
} as const;
const UNIT_SUFFIX = {
  pct: ' (%)',
  usd: ' ($)',
  days: ' (days)',
  minutes: ' (minutes)',
  bars: ' (bars)',
  flag: '',
} as const;

/** A first condition on a reading, at a sensible starting threshold. */
function conditionOn(reading: RuleReading): RuleConditionDto {
  switch (RULE_READING_TEXT[reading].unit) {
    case 'flag':
      return { reading, op: 'gte', value: '1' };
    case 'usd':
    case 'bars':
      return { reading, op: 'gt', value: '0' };
    case 'days':
      return { reading, op: 'gte', value: '3' };
    case 'minutes':
      return { reading, op: 'gt', value: '15' };
    case 'pct':
      return { reading, op: 'gt', value: '50' };
  }
}

/** The readings this rule may use: those from the same source as its own (§5). */
function familyOf(rule: Pick<AlertRuleDto, 'notify' | 'hard'>): RuleReading[] {
  const first = (rule.notify ?? rule.hard)?.conditions[0]?.reading ?? 'books_pct';
  return readingsLike(first);
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function incidentsHref(ruleName: string) {
  return executionPath(
    'incidents',
    `?${filtersToParams(new URLSearchParams(), 'in', {
      rule: { kind: 'values', values: [ruleName] },
      status: { kind: 'values', values: ['Open', 'Escalated'] },
    }).toString()}`,
  );
}

export function RulesView() {
  const [data, setData] = useState<AlertRulesDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => {
    apiClient.alertRules
      .list()
      .then(setData)
      .catch((e: unknown) =>
        setError(e instanceof ApiError ? e.message : 'Could not load your rules.'),
      );
  }, []);
  if (error) return <Alert>{error}</Alert>;
  if (!data) return <p className="text-sm text-ink-muted">Loading rules…</p>;
  return (
    <div className="max-w-4xl space-y-6">
      <p className="text-sm text-ink-muted">
        Each rule watches readings and opens an incident when a line is crossed: a Notification
        tells you, a Hard error also acts. Every incident stays in{' '}
        <Link className="text-accent hover:underline" href={executionPath('incidents')}>
          Execution › Incidents
        </Link>
        .
      </p>
      {saved && <Alert tone="ok">{saved}</Alert>}
      <section aria-labelledby="rules-yours" className="space-y-3">
        <h2 id="rules-yours" className="text-lg font-semibold">
          Your rules
        </h2>
        {data.rules.map((r) =>
          editing === r.id ? (
            <RuleEditor
              key={r.id}
              rule={r}
              readings={data.readings}
              onCancel={() => setEditing(null)}
              onSaved={(next) => {
                setData(next);
                setEditing(null);
                setSaved(
                  `${r.name} saved. It applies from the next evaluation; open incidents keep what they say.`,
                );
              }}
            />
          ) : (
            <RuleCard
              key={r.id}
              rule={r}
              onEdit={() => {
                setSaved(null);
                setEditing(r.id);
              }}
            />
          ),
        )}
      </section>
      <section aria-labelledby="rules-built-in" className="space-y-3">
        <h2 id="rules-built-in" className="text-lg font-semibold">
          Built-in rules
        </h2>
        <p className="text-sm text-ink-muted">
          These stay as the app defines them. They can’t be edited, but their incidents are in the
          same log.
        </p>
        <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
          {data.builtIns.map((b) => (
            <li key={b.key} className="space-y-1 px-4 py-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{b.name}</span>
                <Badge tone="neutral">Built-in</Badge>
              </div>
              <p>{b.terms}</p>
              <p className="text-xs text-ink-muted">
                {SCOPE_TEXT[b.scope]} {b.why}
              </p>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function RuleCard({ rule, onEdit }: { rule: AlertRuleDto; onEdit: () => void }) {
  return (
    <Card aria-label={rule.name} className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-semibold">{rule.name}</h3>
        <Badge tone={rule.enabled ? 'ok' : 'neutral'}>{rule.enabled ? 'On' : 'Off'}</Badge>
        {rule.codeDriven && <Badge tone="neutral">Safety pause</Badge>}
        <Button size="sm" className="ml-auto" onClick={onEdit}>
          Edit
        </Button>
      </div>
      {rule.description && <p>{rule.description}</p>}
      <p className="text-ink-muted">{rule.watches}</p>
      <ul className="list-disc space-y-1 pl-5">
        {rule.notifyText && <li>Notify when {rule.notifyText}.</li>}
        {rule.hardText && <li>Hard error when {rule.hardText}.</li>}
        {rule.hardText && <li>{consequenceText(rule)}</li>}
        {rule.codeDriven?.resumeTerms ? (
          <li>{rule.codeDriven.resumeTerms}</li>
        ) : (
          <li>
            {rule.autoClose
              ? 'An incident closes on its own once neither line is crossed.'
              : 'An incident stays open until you resolve it.'}
          </li>
        )}
        {rule.codeDriven && (
          <li>
            {rule.codeDriven.editable === 'duration'
              ? 'Always on. Only how long it waits can be changed.'
              : 'Always on. Its limit comes from the strategy or account settings.'}
          </li>
        )}
      </ul>
      {rule.openIncidents > 0 && (
        <p>
          <Link className="text-accent hover:underline" href={incidentsHref(rule.name)}>
            {rule.openIncidents === 1 ? '1 open incident' : `${rule.openIncidents} open incidents`}
          </Link>
        </p>
      )}
    </Card>
  );
}

type Band = 'notify' | 'hard';

interface Draft {
  name: string;
  description: string;
  enabled: boolean;
  autoClose: boolean;
  consequence: AlertRuleDto['consequence'];
  notify: ConditionSetDto | null;
  hard: ConditionSetDto | null;
}

function RuleEditor({
  rule,
  readings,
  onCancel,
  onSaved,
}: {
  rule: AlertRuleDto;
  readings: AlertRulesDto['readings'];
  onCancel: () => void;
  onSaved: (next: AlertRulesDto) => void;
}) {
  const [draft, setDraft] = useState<Draft>({
    name: rule.name,
    description: rule.description,
    enabled: rule.enabled,
    autoClose: rule.autoClose,
    consequence: rule.consequence,
    notify: rule.notify,
    hard: rule.hard,
  });
  const code = rule.codeDriven;
  const family = familyOf(rule);
  const blankSet = (): ConditionSetDto => ({ conditions: [conditionOn(family[0] ?? 'books_pct')] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setBand = (band: Band, set: ConditionSetDto | null) =>
    setDraft((d) => ({ ...d, [band]: set }));
  const setCondition = (band: Band, i: number, patch: Partial<RuleConditionDto>) => {
    const set = draft[band];
    if (!set) return;
    setBand(band, {
      ...set,
      conditions: set.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)),
    });
  };

  async function save() {
    setBusy(true);
    setError(null);
    const body: UpdateAlertRuleRequest = {
      name: draft.name,
      description: draft.description,
      enabled: draft.enabled,
      autoClose: draft.autoClose,
      consequence: draft.consequence,
      notify: draft.notify,
      hard: draft.hard,
    };
    try {
      onSaved(await apiClient.alertRules.update(rule.id, body));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save the rule. Try again.');
    } finally {
      setBusy(false);
    }
  }

  const bandEditor = (band: Band, title: string, sentence: string) => {
    const set = draft[band];
    const words = set ? conditionSetText(set) : null;
    return (
      <fieldset className="space-y-2 rounded-md border border-line p-3">
        <legend className="px-1 font-semibold">{title}</legend>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={set !== null}
            onChange={(e) => setBand(band, e.target.checked ? (rule[band] ?? blankSet()) : null)}
          />
          Use this band
        </label>
        {set && (
          <>
            {set.conditions.map((c, i) => (
              <div key={i} className="flex flex-wrap items-end gap-2">
                <SelectField
                  label={i === 0 ? 'When' : 'and'}
                  name={`${rule.id}-${band}-reading-${i}`}
                  value={c.reading}
                  onChange={(e) => {
                    const reading = e.target.value as RuleReading;
                    const unit = RULE_READING_TEXT[reading].unit;
                    setCondition(
                      band,
                      i,
                      unit === RULE_READING_TEXT[c.reading].unit
                        ? { reading }
                        : conditionOn(reading),
                    );
                  }}
                >
                  {family.map((r) => (
                    <option key={r} value={r}>
                      {cap(RULE_READING_TEXT[r].name)}
                      {UNIT_SUFFIX[RULE_READING_TEXT[r].unit]}
                    </option>
                  ))}
                </SelectField>
                {RULE_READING_TEXT[c.reading].unit !== 'flag' && (
                  <SelectField
                    label="Comparison"
                    name={`${rule.id}-${band}-op-${i}`}
                    value={c.op}
                    onChange={(e) =>
                      setCondition(band, i, { op: e.target.value as RuleConditionDto['op'] })
                    }
                  >
                    {RULE_OPS.map((o) => (
                      <option key={o} value={o}>
                        {OP_LABEL[o]}
                      </option>
                    ))}
                  </SelectField>
                )}
                {RULE_READING_TEXT[c.reading].unit !== 'flag' && (
                  <div className="w-28">
                    <TextField
                      label={UNIT_LABEL[RULE_READING_TEXT[c.reading].unit]}
                      name={`${rule.id}-${band}-value-${i}`}
                      inputMode="decimal"
                      value={c.value}
                      onChange={(e) => setCondition(band, i, { value: e.target.value })}
                    />
                  </div>
                )}
                {set.conditions.length > 1 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      setBand(band, {
                        ...set,
                        conditions: set.conditions.filter((_, j) => j !== i),
                      })
                    }
                  >
                    Remove
                  </Button>
                )}
              </div>
            ))}
            {set.conditions.length < 4 && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  setBand(band, {
                    ...set,
                    conditions: [...set.conditions, conditionOn(family[0] ?? 'books_pct')],
                  })
                }
              >
                Add a condition
              </Button>
            )}
            <div className="w-56">
              <TextField
                label="Held for at least (minutes)"
                name={`${rule.id}-${band}-minutes`}
                inputMode="numeric"
                hint="0 means at once."
                value={String((set.durationSec ?? 0) / 60)}
                onChange={(e) => {
                  const m = Number(e.target.value);
                  setBand(band, {
                    conditions: set.conditions,
                    ...(Number.isFinite(m) && m > 0 ? { durationSec: Math.round(m * 60) } : {}),
                  });
                }}
              />
            </div>
            <p className="text-ink-muted">{words ? `${sentence} ${words}.` : 'Add a condition.'}</p>
          </>
        )}
      </fieldset>
    );
  };

  return (
    <Card aria-label={`Edit ${rule.name}`} className="space-y-4 text-sm">
      <h3 className="text-base font-semibold">Edit {rule.name}</h3>
      <TextField
        label="Name"
        name={`${rule.id}-name`}
        value={draft.name}
        maxLength={80}
        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
      />
      <TextField
        label="What it is"
        name={`${rule.id}-description`}
        value={draft.description}
        maxLength={500}
        onChange={(e) => setDraft({ ...draft, description: e.target.value })}
      />
      {code ? (
        <>
          <p className="text-ink-muted">
            {[
              rule.notifyText && `Notify when ${rule.notifyText}.`,
              rule.hardText && `Hard error when ${rule.hardText}.`,
            ]
              .filter(Boolean)
              .join(' ')}{' '}
            This safety pause is judged by the app and is always on.
            {code.resumeTerms ? ` ${code.resumeTerms}` : ''}
          </p>
          {code.editable === 'duration' && draft.hard && (
            <div className="w-56">
              <TextField
                label="Held for at least (seconds)"
                name={`${rule.id}-hard-seconds`}
                inputMode="numeric"
                hint="10 seconds to 60 minutes."
                value={String(draft.hard.durationSec ?? 0)}
                onChange={(e) => {
                  const sec = Number(e.target.value);
                  if (!draft.hard) return;
                  setBand('hard', {
                    conditions: draft.hard.conditions,
                    ...(Number.isFinite(sec) && sec > 0 ? { durationSec: Math.round(sec) } : {}),
                  });
                }}
              />
            </div>
          )}
        </>
      ) : (
        <>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
            />
            On (off stops new evaluations; open incidents stay until resolved)
          </label>
          {bandEditor('notify', 'Notification', 'Notify when')}
          {rule.scope !== 'system' && bandEditor('hard', 'Hard error', 'Hard error when')}
        </>
      )}
      {!code && draft.hard && (
        <SelectField
          label="On a hard error"
          name={`${rule.id}-consequence`}
          value={draft.consequence}
          onChange={(e) =>
            setDraft({ ...draft, consequence: e.target.value as Draft['consequence'] })
          }
        >
          <option value="hold_entries">Hold new starts and entries (exits keep running)</option>
          <option value="pause_runs">
            {rule.scope === 'run' ? 'Pause the run' : 'Pause the account’s runs'}
          </option>
        </SelectField>
      )}
      {!code && (
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={draft.autoClose}
            onChange={(e) => setDraft({ ...draft, autoClose: e.target.checked })}
          />
          Close an incident on its own once neither line is crossed
        </label>
      )}
      <details className="rounded-md border border-line px-3 py-2">
        <summary className="cursor-pointer">Advanced: where the readings come from</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-ink-muted">
          {readings
            .filter((r) => family.includes(r.id))
            .map((r) => (
              <li key={r.id}>{r.detail}</li>
            ))}
          <li>{WHEN_TEXT[RULE_READING_TEXT[family[0] ?? 'books_pct'].source]}</li>
          <li>
            Editing a rule changes the next evaluation only; open incidents keep what they say.
          </li>
        </ul>
      </details>
      {error && <Alert>{error}</Alert>}
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={busy} onClick={() => void save()}>
          Save rule
        </Button>
      </div>
    </Card>
  );
}
