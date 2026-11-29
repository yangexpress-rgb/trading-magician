'use client';

import {
  type PlannedOrder,
  type StrategyDefinition,
  WHEEL_CALL_LEG_ID,
  WHEEL_PUT_LEG_ID,
  wheelLegs,
  wheelRiskLimits,
  wheelUnderlying,
} from '@tm/domain';
import { Button, Card } from '@tm/ui';
import { useEditor } from './editor-context';
import { MiniInput, MiniSelect } from './fields';
import { OptionLegFields } from './orders-editor';
import { ScheduleField } from './slots-editor';

/**
 * The Wheel's own form (brief v0.5 §4, ADR 0126): one underlying and account,
 * U units, the put it sells (Block 1), the call it sells against the shares
 * (Block 2), the cost floor, an optional roll and the Entry check time. It
 * replaces the Entry and Exit cards: a Wheel has no conditions and no exit legs.
 */
export function WheelEditor({
  definition,
  onChange,
}: {
  definition: StrategyDefinition;
  onChange: (def: StrategyDefinition) => void;
}) {
  const { accounts, optionUnderlyings = [], editable, issueAt, baseCurrency } = useEditor();
  const wheel = definition.wheel ?? { units: 1, costFloor: true };
  const { put, call } = wheelLegs(definition);
  const underlyingId = wheelUnderlying(definition) ?? '';
  const underlying = optionUnderlyings.find((u) => u.id === underlyingId);
  const accountId = (put ?? call)?.accountId ?? '';
  const roll = definition.exit.rules?.find((r) => r.kind === 'optionRoll');

  const setLegs = (patch: (o: PlannedOrder) => PlannedOrder) =>
    onChange({
      ...definition,
      entry: { ...definition.entry, orders: definition.entry.orders.map(patch) },
    });
  const setLeg = (id: string, option: PlannedOrder['option']) =>
    option &&
    setLegs((o) =>
      o.id === id ? { ...o, option: { ...option, right: o.option?.right ?? option.right } } : o,
    );
  const setWheel = (next: Partial<typeof wheel>) =>
    onChange({ ...definition, wheel: { ...wheel, ...next } });
  const setRoll = (days: number | undefined) => {
    const others = (definition.exit.rules ?? []).filter((r) => r.kind !== 'optionRoll');
    const rules =
      days === undefined
        ? others
        : [...others, { kind: 'optionRoll' as const, id: roll?.id ?? 'wheel-roll', days }];
    onChange({
      ...definition,
      exit: { ...definition.exit, rules: rules.length > 0 ? rules : undefined },
    });
  };

  // G7: maximum order size and strategy exposure = U × strike estimate × 100, plus 10% (O281).
  const estimate = underlying?.latestClose ? Number(underlying.latestClose) : undefined;
  const suggested = estimate && estimate > 0 ? wheelRiskLimits(wheel.units, estimate) : undefined;
  const risk = definition.risk;
  const limitsMatch =
    suggested !== undefined &&
    risk.maxOrderNotional === suggested &&
    risk.maxStrategyExposure === suggested;
  const money = (v: string | number) =>
    new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: baseCurrency,
      maximumFractionDigits: 0,
    }).format(Number(v));

  return (
    <Card className="border-l-4 border-l-entry bg-entry-soft!" aria-labelledby="wheel-heading">
      <h2 id="wheel-heading" className="text-lg font-semibold text-entry">
        The Wheel
      </h2>
      <p className="mb-3 text-sm text-ink-muted">
        Sells cash-secured puts while it holds no shares. Once assigned, it sells covered calls
        against the shares, and starts again with puts once they are called away. Options are held
        to expiry unless a roll is set.
      </p>
      <fieldset disabled={!editable} className="space-y-4">
        <div className="grid-fields-wide gap-2">
          <MiniSelect
            id="wheel-underlying"
            label="Underlying"
            value={underlyingId}
            error={issueAt(['entry', 'orders', 0, 'instrumentId'])}
            onChange={(e) => setLegs((o) => ({ ...o, instrumentId: e.target.value }))}
          >
            {!underlying && <option value={underlyingId}>Choose an underlying</option>}
            {optionUnderlyings.map((u) => (
              <option key={u.id} value={u.id}>
                {u.symbol}
              </option>
            ))}
          </MiniSelect>
          <MiniSelect
            id="wheel-account"
            label="Account"
            value={accountId}
            onChange={(e) => setLegs((o) => ({ ...o, accountId: e.target.value }))}
          >
            {!accounts.some((a) => a.id === accountId) && (
              <option value={accountId}>Choose an account</option>
            )}
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.nickname}
              </option>
            ))}
          </MiniSelect>
          <MiniInput
            id="wheel-units"
            label="Units (contracts per sale; 100 shares each)"
            type="number"
            min={1}
            max={100}
            value={String(wheel.units)}
            error={issueAt(['wheel', 'units'])}
            onChange={(e) =>
              setWheel({
                units: Math.max(1, Math.min(100, Math.round(Number(e.target.value) || 1))),
              })
            }
          />
        </div>
        {/* O280: U is fixed per run, like its starting capital. */}
        <p id="wheel-units-note" className="text-xs text-ink-muted">
          Units are fixed for a run, like its starting capital. To change them, stop the Wheel, edit
          and start it again. The new run starts with an empty book, and the stopped run keeps its
          shares and options, so change units while the Wheel is flat: no shares and no open puts or
          calls.
        </p>

        <section aria-labelledby="wheel-put-heading">
          <h3 id="wheel-put-heading" className="text-base font-semibold">
            Block 1: the put it sells
          </h3>
          <p className="text-xs text-ink-muted">
            Sold while the run holds no shares, as many as the cash covers at strike × 100 for each
            contract, up to the units.
          </p>
          {put ? (
            <OptionLegFields
              order={put}
              idOf={(f) => `wheel-put-${f}`}
              error={undefined}
              fixedRight
              onChange={(o) => setLeg(WHEEL_PUT_LEG_ID, o)}
            />
          ) : (
            <p className="text-sm text-danger">This Wheel has no put to sell.</p>
          )}
        </section>

        <section aria-labelledby="wheel-call-heading">
          <h3 id="wheel-call-heading" className="text-base font-semibold">
            Block 2: the call it sells against the shares
          </h3>
          <p className="text-xs text-ink-muted">
            One call for each 100 shares held and not already covered.
          </p>
          {call ? (
            <OptionLegFields
              order={call}
              idOf={(f) => `wheel-call-${f}`}
              error={undefined}
              fixedRight
              onChange={(o) => setLeg(WHEEL_CALL_LEG_ID, o)}
            />
          ) : (
            <p className="text-sm text-danger">This Wheel has no call to sell.</p>
          )}
          <label className="mt-2 flex items-start gap-2 text-sm">
            <input
              id="wheel-cost-floor"
              type="checkbox"
              className="mt-1"
              checked={wheel.costFloor}
              onChange={(e) => setWheel({ costFloor: e.target.checked })}
            />
            <span>
              Never sell a call below what the shares cost
              <span className="block text-xs text-ink-muted">
                The strike is raised to the lowest listed strike at or above the shares&rsquo;
                average cost. When none is listed, no call is sold that day.
              </span>
            </span>
          </label>
        </section>

        <section aria-labelledby="wheel-timing-heading">
          <h3 id="wheel-timing-heading" className="text-base font-semibold">
            When it decides
          </h3>
          <p className="mb-2 text-xs text-ink-muted">
            Once each trading day, at the Entry check time.
          </p>
          <ScheduleField definition={definition} onChange={onChange} />
          <label className="flex items-center gap-2 text-sm">
            <input
              id="wheel-roll"
              type="checkbox"
              checked={roll !== undefined}
              onChange={(e) => setRoll(e.target.checked ? 1 : undefined)}
            />
            Roll an out-of-the-money option before it expires
          </label>
          {roll && (
            <div className="mt-2 max-w-xs">
              <MiniInput
                id="wheel-roll-days"
                label="Trading days before expiry"
                type="number"
                min={1}
                max={365}
                value={String(roll.days)}
                onChange={(e) =>
                  setRoll(Math.max(1, Math.min(365, Math.round(Number(e.target.value) || 1))))
                }
              />
            </div>
          )}
        </section>

        <section aria-labelledby="wheel-limits-heading">
          <h3 id="wheel-limits-heading" className="text-base font-semibold">
            Suggested limits
          </h3>
          {suggested ? (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <p>
                {money(suggested)} for the largest order and the strategy&rsquo;s exposure:{' '}
                {wheel.units} × {underlying?.symbol} about {money(estimate ?? 0)} × 100, plus 10%
                for the price to move, rounded up. There is no daily loss limit and no strategy
                trailing stop.
              </p>
              {!limitsMatch && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    onChange({
                      ...definition,
                      risk: {
                        ...risk,
                        maxOrderNotional: suggested,
                        maxStrategyExposure: suggested,
                      },
                    })
                  }
                >
                  Use these limits
                </Button>
              )}
            </div>
          ) : (
            <p className="text-sm text-ink-muted">
              No recent price for this underlying yet: set the limits below by hand.
            </p>
          )}
        </section>
      </fieldset>
    </Card>
  );
}
