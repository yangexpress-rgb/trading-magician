'use client';

import { ApiError } from '@tm/contracts';
import { createMachineDefinition, createVolTargetDefinition, newWheelDefinition } from '@tm/domain';
import { Alert, Button, Dialog, SelectField, TextField } from '@tm/ui';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { apiClient } from '@/lib/api-client';
import { sortByStrategyNumberDesc } from '@/lib/strategy-order';
import { UnderlyingPicker, type UnderlyingChoice } from '@/components/strategy/underlying-picker';

/** A strategy the new one can be copied from. */
export interface CopySource {
  id: string;
  name: string;
  /** Its own S number (N284), shown before the name in the picker. */
  labNumber?: string | null;
  description: string;
  archived: boolean;
}

/** What a new Wheel can start on (ADR 0126): recorded options underlyings and accounts. */
export interface WheelChoices {
  underlyings: {
    id: string;
    symbol: string;
    displayName?: string | null;
    latestClose: string | null;
  }[];
  accounts: { id: string; nickname: string }[];
  preferredAccountId: string | null;
}

type StartFrom = 'blank' | 'machine' | 'voltarget' | 'wheel' | 'copy';

const copyName = (source: CopySource) => `Copy of ${source.name}`.slice(0, 120);

/**
 * "New strategy" dialog. It starts either a blank draft or a draft copied
 * from an existing strategy's conditions, orders, timing and risk settings,
 * or a blank state machine (state-machine brief v1.4 §5, ADR 0124 P3b).
 * `initialCopyFrom` opens the dialog straight away with that source picked,
 * which is how "Make a copy" on a strategy's page lands here.
 */
export function NewStrategyButton({
  sources = [],
  initialCopyFrom,
  wheel,
  volTarget,
}: {
  /** N994: the 1× and 3× instruments a new vol-target allocation starts on (QQQ, TQQQ). */
  volTarget?: { baseId: string; leveragedId: string } | undefined;
  sources?: readonly CopySource[];
  initialCopyFrom?: string | undefined;
  /** Set when this server trades options and a Wheel has something to start on. */
  wheel?: WheelChoices | undefined;
}) {
  const router = useRouter();
  const preset = sources.find((s) => s.id === initialCopyFrom);
  // "Make a copy" of a strategy that can't be found opens the dialog with an
  // error rather than doing nothing.
  const missing = Boolean(initialCopyFrom) && !preset;
  const [open, setOpen] = useState(Boolean(initialCopyFrom));
  const [startFrom, setStartFrom] = useState<StartFrom>(preset ? 'copy' : 'blank');
  const [sourceId, setSourceId] = useState(preset?.id ?? sources[0]?.id ?? '');
  const [name, setName] = useState(preset ? copyName(preset) : '');
  const [description, setDescription] = useState(preset?.description ?? '');
  // Once the person types a name or description, picking another source keeps it.
  const [touched, setTouched] = useState({ name: false, description: false });
  const [underlyingId, setUnderlyingId] = useState(wheel?.underlyings[0]?.id ?? '');
  // A symbol looked up in the picker that the options recording doesn't list yet (N885).
  const [looked, setLooked] = useState<UnderlyingChoice | null>(null);
  const [accountId, setAccountId] = useState(
    wheel?.accounts.find((a) => a.id === wheel.preferredAccountId)?.id ??
      wheel?.accounts[0]?.id ??
      '',
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | undefined>(
    missing ? 'The strategy to copy could not be found. Pick another, or start blank.' : undefined,
  );

  const source = sources.find((s) => s.id === sourceId);
  const copying = startFrom === 'copy' && source !== undefined;

  function fillFrom(next: CopySource | undefined, mode: StartFrom) {
    const from = mode === 'copy' ? next : undefined;
    if (!touched.name) setName(from ? copyName(from) : '');
    if (!touched.description) setDescription(from?.description ?? '');
  }

  function close() {
    setOpen(false);
    setError(undefined);
    // Drop ?copy= so a refresh does not reopen the dialog.
    if (initialCopyFrom) router.replace('/strategy-lab');
  }

  async function create() {
    setPending(true);
    setError(undefined);
    try {
      const strategy =
        startFrom === 'copy' && source
          ? await apiClient.strategies.duplicate(source.id, { name, description })
          : startFrom === 'voltarget' && volTarget
            ? await apiClient.strategies.create({
                name,
                description,
                definition: createVolTargetDefinition(volTarget.baseId, volTarget.leveragedId),
              })
            : startFrom === 'machine'
              ? await apiClient.strategies.create({
                  name,
                  description,
                  definition: createMachineDefinition(),
                })
              : startFrom === 'wheel'
                ? await apiClient.strategies.create({
                    name,
                    description,
                    definition: newWheelDefinition({
                      underlyingId,
                      accountId,
                      // The suggested limits need a strike estimate: the latest close (G7).
                      price:
                        wheel?.underlyings.find((u) => u.id === underlyingId)?.latestClose ??
                        undefined,
                    }),
                  })
                : await apiClient.strategies.create({ name, description });
      router.push(`/strategy-lab/${strategy.id}`);
    } catch (e) {
      setError(
        e instanceof ApiError
          ? (e.body.issues?.[0]?.message ?? e.message)
          : 'Could not create the strategy. Try again.',
      );
      setPending(false);
    }
  }

  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)}>
        New strategy
      </Button>
      <Dialog
        open={open}
        onClose={close}
        title="New strategy"
        description={
          copying
            ? 'The copy starts as a new draft. You can change everything before you test or run it.'
            : startFrom === 'wheel'
              ? 'An options process trades one underlying in blocks you set up, moving from block to block as each option expires, is assigned or closes early. It starts as the Wheel: sell cash-secured puts, take assignment, sell covered calls against the shares and start again once they are called away. It decides once a trading day.'
              : startFrom === 'voltarget'
                ? 'A vol-target allocation sets its leverage from a target volatility and the 1× instrument’s realized volatility, and holds it as a blend of the 1× and 3× instruments, the rest in cash. It starts on QQQ and TQQQ at a 25% target, 21 days, cap 3×, weekly; change them on its page.'
                : startFrom === 'machine'
                  ? 'A state machine holds one set of holdings per state, and rows that decide the state at each daily close. It starts with two states and a row going to Cash.'
                  : 'It starts as a draft with the default paper risk limits. You can change everything later.'
        }
      >
        <form action={create} className="space-y-4">
          {error && <Alert tone="danger">{error}</Alert>}
          <fieldset>
            <legend className="text-sm font-medium">Start from</legend>
            <div className="mt-1 grid-fields gap-2">
              {(
                [
                  ['blank', 'A blank strategy', 'For stock & ETF trading'],
                  ['machine', 'A blank state machine', 'For stock & ETF trading'],
                  ...(volTarget
                    ? [['voltarget', 'A vol-target allocation', 'For stock & ETF trading'] as const]
                    : []),
                  ...(wheel
                    ? [['wheel', 'An options process', 'For options trading'] as const]
                    : []),
                  // A copy's type follows the strategy copied: no descriptor.
                  ...(sources.length > 0
                    ? [['copy', 'A copy of an existing strategy', undefined] as const]
                    : []),
                ] as const
              ).map(([value, label, descriptor]) => (
                <label
                  key={value}
                  className="choice-card flex cursor-pointer items-start gap-2 rounded-md border border-line px-3 py-2 text-sm has-[:checked]:border-accent has-[:checked]:bg-accent/5"
                >
                  <input
                    type="radio"
                    name="new-strategy-start-from"
                    value={value}
                    className="mt-0.5"
                    checked={startFrom === value}
                    aria-describedby={descriptor ? `new-strategy-${value}-for` : undefined}
                    onChange={() => {
                      setStartFrom(value);
                      fillFrom(source, value);
                    }}
                  />
                  <span>
                    {label}
                    {/* What each door is for (N442), in the dialog's hint style. */}
                    {descriptor && (
                      <span
                        id={`new-strategy-${value}-for`}
                        aria-hidden="true"
                        className="block text-sm text-ink-muted"
                      >
                        {descriptor}
                      </span>
                    )}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          {startFrom === 'copy' && sources.length > 0 && (
            <SelectField
              label="Strategy to copy"
              name="new-strategy-source"
              value={sourceId}
              onChange={(e) => {
                const next = sources.find((s) => s.id === e.target.value);
                setSourceId(e.target.value);
                fillFrom(next, 'copy');
              }}
              hint="Its conditions, orders, timing and risk settings are copied. Back test results, versions, orders and run history are not."
            >
              {sortByStrategyNumberDesc(sources).map((s) => (
                <option key={s.id} value={s.id}>
                  {`${s.labNumber ? `${s.labNumber} ` : ''}${s.name}${s.archived ? ' (archived)' : ''}`}
                </option>
              ))}
            </SelectField>
          )}
          {startFrom === 'wheel' && wheel && (
            <>
              <UnderlyingPicker
                id="new-strategy-wheel-underlying"
                choices={wheel.underlyings}
                value={underlyingId}
                valueSymbol={looked?.id === underlyingId ? looked.symbol : undefined}
                onPick={(choice) => {
                  setUnderlyingId(choice.id);
                  setLooked(wheel.underlyings.some((u) => u.id === choice.id) ? null : choice);
                }}
                hint="Type to narrow the list, or look up any US stock or ETF. You can change the put, the call and the units on the strategy page."
              />
              <SelectField
                label="Account"
                name="new-strategy-wheel-account"
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
              >
                {wheel.accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.nickname}
                  </option>
                ))}
              </SelectField>
            </>
          )}
          <TextField
            label="Name"
            name="new-strategy-name"
            required
            maxLength={120}
            autoFocus
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setTouched((t) => ({ ...t, name: true }));
            }}
          />
          <TextField
            label="Notes (optional)"
            name="new-strategy-description"
            maxLength={2000}
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
              setTouched((t) => ({ ...t, description: true }));
            }}
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={pending}>
              {pending ? 'Creating…' : copying ? 'Create copy' : 'Create strategy'}
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
