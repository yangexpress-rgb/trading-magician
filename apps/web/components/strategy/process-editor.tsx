'use client';

import { twoDecimalsPlain, shownPct } from '@tm/domain';
import {
  actionWords,
  addBlockLeg,
  assetSide,
  awaitsEntry,
  entryConditionSet,
  DEFAULT_TRIGGER,
  type ConditionGroup,
  blockAction,
  blockActionWords,
  blockTitle,
  changeBlockAction,
  checkProcess,
  isAssetBlock,
  isSoldBlock,
  isSoldSet,
  isUndefinedRiskSet,
  setShortsOverLongs,
  undefinedRiskLimits,
  undefinedRiskStressEstimate,
  isWheelShaped,
  moveProcessBlock,
  newProcessBlock,
  outcomesOf,
  outcomeWordsOf,
  PROCESS_MAX_BLOCKS,
  PROCESS_MAX_SET_LEGS,
  processBlocks,
  removeBlockLeg,
  setLegSide,
  removeProcessBlock,
  shareSetExpiry,
  type BlockChoice,
  WHEEL_DEFAULTS,
  wheelRiskLimits,
  wheelUnderlying,
  type BlockWithLeg,
  type PlannedOrder,
  type ProcessBlock,
  type ProcessExit,
  type ProcessOutcome,
  type ProcessTarget,
  type StrategyDefinition,
} from '@tm/domain';
import { Button, Card } from '@tm/ui';
import { useMemo, type ReactNode } from 'react';
import { useEditor } from './editor-context';
import { IvRangeField } from './entry-conditions';
import { RulesCapitalField } from './initial-capital-field';
import { MiniInput, MiniSelect } from './fields';
import { OptionLegFields } from './orders-editor';
import { ScheduleField } from './slots-editor';
import { ConditionTreeEditor } from './condition-editor';
import { TriggerSettings } from './settings-editor';
import { UnderlyingPicker } from './underlying-picker';
import { HintedCheck } from '@/components/hinted-check';

/**
 * An options process's form (process brief v0.1 §6, ADR 0127; N417 to N419):
 * one underlying and account, U units, then the blocks as a list of cards.
 * Each card has its action in words (Sell or Buy, Put or Call), its strike
 * and expiry, its exits in a collapsed layer, and, always visible, where each
 * outcome leads. The Wheel is the preset. It replaces the Entry and Exit
 * cards: a process has no conditions and no exit legs. The amendment (ADR
 * 0128; N424, N426) adds legs to a Buy block, a set opened and closed
 * together on one expiry, and Asset blocks that buy or sell the unit's shares.
 */
export function ProcessEditor({
  definition,
  onChange,
}: {
  definition: StrategyDefinition;
  onChange: (def: StrategyDefinition) => void;
}) {
  const {
    accounts,
    instruments,
    addInstrument,
    optionUnderlyings = [],
    editable,
    issueAt,
    baseCurrency,
  } = useEditor();
  const process = definition.process ?? { units: 1, blocks: [] };
  const blocks = processBlocks(definition);
  const underlyingId =
    wheelUnderlying(definition) ?? definition.entry.orders[0]?.instrumentId ?? '';
  const underlying = optionUnderlyings.find((u) => u.id === underlyingId);
  const accountId = definition.entry.orders[0]?.accountId ?? '';
  const wheelShaped = isWheelShaped(definition);

  // The process's own checks, on the field they concern (§6).
  const notes = useMemo(() => {
    const map = new Map<string, { severity: 'error' | 'warning'; message: string }[]>();
    checkProcess(definition, (severity, _code, message, path, nodeId) => {
      const key = nodeId ?? path.join('.');
      map.set(key, [...(map.get(key) ?? []), { severity, message }]);
    });
    return map;
  }, [definition]);

  const setLegs = (patch: (o: PlannedOrder) => PlannedOrder) =>
    onChange({
      ...definition,
      entry: { ...definition.entry, orders: definition.entry.orders.map(patch) },
    });
  const setProcess = (next: Partial<typeof process>) =>
    onChange({ ...definition, process: { ...process, ...next } });
  const setBlock = (id: string, patch: (b: ProcessBlock) => ProcessBlock, def = definition) =>
    onChange({
      ...def,
      process: {
        ...process,
        blocks: process.blocks.map((b) => (b.id === id ? patch(b) : b)),
      },
    });
  const addBlock = () => {
    const { block, leg } = newProcessBlock(definition, WHEEL_DEFAULTS.put);
    onChange({
      ...definition,
      entry: { ...definition.entry, orders: [...definition.entry.orders, leg] },
      process: { ...process, blocks: [...process.blocks, block] },
    });
  };

  // G7: maximum order size and strategy exposure = U × strike estimate × 100, plus 10% (O281).
  const estimate = underlying?.latestClose ? Number(underlying.latestClose) : undefined;
  // N560: a process with an undefined-risk set suggests limits at its stress loss instead.
  const stressLimits =
    estimate && estimate > 0 ? undefinedRiskLimits(definition, estimate) : undefined;
  const suggested =
    stressLimits ??
    (estimate && estimate > 0 ? wheelRiskLimits(process.units, estimate) : undefined);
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
  const general = notes.get('process') ?? [];

  return (
    <Card className="border-l-4 border-l-entry bg-entry-soft!" aria-labelledby="process-heading">
      <h2 id="process-heading" className="text-lg font-semibold text-entry">
        {wheelShaped ? 'The Wheel' : 'Options process'}
      </h2>
      <p className="mb-3 text-sm text-ink-muted">
        {wheelShaped
          ? 'Sells cash-secured puts while it holds no shares. Once assigned, it sells covered calls against the shares, and starts again with puts once they are called away. '
          : ''}
        Each unit starts at Block 1 and moves from block to block as its option expires, is assigned
        or closes early, or as its shares are bought or sold, as set below. Sold options are held to
        expiry unless a block sets an exit; bought ones are closed from 15:00 New York time on their
        expiry day.
      </p>
      {/* N642: the decision time comes first, above the blocks. */}
      <fieldset disabled={!editable} className="mb-4">
        <section aria-labelledby="wheel-timing-heading">
          <h3 id="wheel-timing-heading" className="text-base font-semibold">
            When it decides
          </h3>
          <p className="mb-2 text-xs text-ink-muted">
            Once each trading day, at the Entry check time.
          </p>
          <ScheduleField definition={definition} onChange={onChange} />
        </section>
      </fieldset>
      {/* N734: the conditions a unit set to wait for them checks at each decision. */}
      {(awaitsEntry(definition) || entryConditionSet(definition)) && (
        <section aria-labelledby="process-entry-heading" className="mb-4">
          <h3 id="process-entry-heading" className="text-base font-semibold text-cond">
            Entry conditions
          </h3>
          <p className="mb-2 text-xs text-ink-muted">
            {awaitsEntry(definition)
              ? 'Checked at each decision while a unit waits: at the start, and after an outcome set to “Wait for Entry conditions, then start again”. When they qualify, the unit starts again at Block 1. A daily value checked in the session is the last completed close.'
              : 'Not checked: set an outcome below to “Wait for Entry conditions, then start again” for a unit to wait for them.'}
          </p>
          <ConditionTreeEditor
            root={definition.entry.condition}
            onChange={(condition: ConditionGroup) =>
              onChange({ ...definition, entry: { ...definition.entry, condition } })
            }
            label="Entry conditions"
            path={['entry', 'condition']}
          />
          <TriggerSettings
            phase="entry"
            value={definition.entry.trigger ?? DEFAULT_TRIGGER}
            onChange={(trigger) =>
              onChange({ ...definition, entry: { ...definition.entry, trigger } })
            }
          />
        </section>
      )}
      {/* Its book and its back test capital (§3.1); its limits stay units × strike (O281). */}
      <div className="mb-4">
        <RulesCapitalField definition={definition} onChange={onChange} />
      </div>
      <fieldset disabled={!editable} className="space-y-4">
        <div className="grid-fields-wide gap-2">
          <UnderlyingPicker
            id="wheel-underlying"
            compact
            choices={optionUnderlyings}
            value={underlyingId}
            valueSymbol={instruments.find((i) => i.id === underlyingId)?.symbol}
            error={issueAt(['entry', 'orders', 0, 'instrumentId'])}
            disabled={!editable}
            onPick={(choice, looked) => {
              if (looked) addInstrument?.(looked);
              setLegs((o) => ({ ...o, instrumentId: choice.id }));
            }}
          />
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
            value={String(process.units)}
            error={issueAt(['process', 'units'])}
            onChange={(e) =>
              setProcess({
                units: Math.max(1, Math.min(100, Math.round(Number(e.target.value) || 1))),
              })
            }
          />
        </div>
        {/* O280: U is fixed per run, like its starting capital. */}
        <p id="wheel-units-note" className="text-xs text-ink-muted">
          Units are fixed for a run, like its starting capital. To change them, stop the process,
          edit and start it again. The new run starts with an empty book, and the stopped run keeps
          its shares and options, so change units while it is flat: no shares and no open options.
        </p>
        {general.map((n) => (
          <p
            key={n.message}
            className={n.severity === 'error' ? 'text-sm text-danger' : 'text-sm text-warn'}
          >
            {n.message}
          </p>
        ))}

        <ol aria-label="Blocks" className="space-y-3">
          {blocks.map((b) => (
            <BlockCard
              key={b.block.id}
              b={b}
              count={blocks.length}
              definition={definition}
              notes={notes.get(b.block.id) ?? []}
              price={estimate}
              money={money}
              onBlock={(patch) => setBlock(b.block.id, patch)}
              onBoth={(legPatch, blockPatch) => {
                const legged = {
                  ...definition,
                  entry: {
                    ...definition.entry,
                    orders: definition.entry.orders.map((o) =>
                      o.id === b.block.id ? legPatch(o) : o,
                    ),
                  },
                };
                setBlock(b.block.id, blockPatch, legged);
              }}
              onAction={(choice) =>
                onChange(
                  changeBlockAction(
                    definition,
                    b.block.id,
                    choice,
                    choice.kind === 'option' && choice.right === 'call'
                      ? WHEEL_DEFAULTS.call
                      : WHEEL_DEFAULTS.put,
                  ),
                )
              }
              onSetLeg={(legId, patch) => {
                const next = {
                  ...definition,
                  entry: {
                    ...definition.entry,
                    orders: definition.entry.orders.map((o) => (o.id === legId ? patch(o) : o)),
                  },
                };
                onChange(shareSetExpiry(next, b.block.id));
              }}
              onAddLeg={(right) => onChange(addBlockLeg(definition, b.block.id, right))}
              onSetSide={(legId, side) => onChange(setLegSide(definition, b.block.id, legId, side))}
              onRemoveLeg={(legId) => onChange(removeBlockLeg(definition, b.block.id, legId))}
              onMove={(by) => onChange(moveProcessBlock(definition, b.block.id, by))}
              onRemove={() => onChange(removeProcessBlock(definition, b.block.id))}
            />
          ))}
        </ol>
        {blocks.length < PROCESS_MAX_BLOCKS ? (
          <Button size="sm" variant="secondary" onClick={addBlock}>
            Add a block
          </Button>
        ) : (
          <p className="text-xs text-ink-muted">
            A process has at most {PROCESS_MAX_BLOCKS} blocks.
          </p>
        )}

        <section aria-labelledby="wheel-limits-heading">
          <h3 id="wheel-limits-heading" className="text-base font-semibold">
            Suggested limits
          </h3>
          {suggested ? (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <p>
                {money(suggested)} for the largest order and the strategy&rsquo;s exposure:{' '}
                {stressLimits ? (
                  <>
                    {process.units} × the set&rsquo;s stress loss, a 15% move in{' '}
                    {underlying?.symbol ?? instruments.find((i) => i.id === underlyingId)?.symbol}{' '}
                    (about {money(estimate ?? 0)}) either way with every leg at the money, plus 10%
                    for the price to move, rounded up.
                  </>
                ) : (
                  <>
                    {process.units} ×{' '}
                    {underlying?.symbol ?? instruments.find((i) => i.id === underlyingId)?.symbol}{' '}
                    about {money(estimate ?? 0)} × 100, plus 10% for the price to move, rounded up.
                  </>
                )}{' '}
                There is no daily loss limit and no strategy trailing stop.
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

/** How the planner sizes each kind of block (§2), in words. */
function quantityWords(b: BlockWithLeg): string {
  const a = blockAction(b.leg);
  if (!a) return '';
  if (a.side === 'buy' && b.legs.length > 1)
    return "Up to the units, one set each, as many as the cash covers at the set's premium (what every leg asks). The legs open and close together.";
  if (a.side === 'buy')
    return 'Up to the units, as many as the cash covers at the premium for each contract.';
  return a.right === 'put'
    ? 'Up to the units, less each unit holding shares and each put already open, and as many as the cash covers at strike × 100 for each contract.'
    : 'One call for each 100 shares held and not already covered by a call.';
}

function BlockCard({
  b,
  count,
  definition,
  notes,
  price,
  money,
  onBlock,
  onBoth,
  onAction,
  onSetLeg,
  onAddLeg,
  onSetSide,
  onRemoveLeg,
  onMove,
  onRemove,
}: {
  b: BlockWithLeg;
  count: number;
  definition: StrategyDefinition;
  notes: { severity: 'error' | 'warning'; message: string }[];
  /** The underlying's latest close, for the stress estimate (N560). */
  price: number | undefined;
  money: (v: string | number) => string;
  onBlock: (patch: (b: ProcessBlock) => ProcessBlock) => void;
  onBoth: (
    leg: (o: PlannedOrder) => PlannedOrder,
    block: (b: ProcessBlock) => ProcessBlock,
  ) => void;
  onAction: (choice: BlockChoice) => void;
  onSetLeg: (legId: string, patch: (o: PlannedOrder) => PlannedOrder) => void;
  onAddLeg: (right: 'put' | 'call') => void;
  onSetSide: (legId: string, side: 'buy' | 'sell') => void;
  onRemoveLeg: (legId: string) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
}) {
  const { block, index, leg } = b;
  const { issueAt } = useEditor();
  const action = blockAction(leg);
  const asset = isAssetBlock(b);
  const assetAs = assetSide(b);
  const set = b.legs.length > 1;
  const n = index + 1;
  const idOf = (f: string) => `process-${n}-${f}`;
  const exits = block.exits ?? [];
  const exitOf = <K extends ProcessExit['kind']>(kind: K) =>
    exits.find((e) => e.kind === kind) as Extract<ProcessExit, { kind: K }> | undefined;
  const setExit = (kind: ProcessExit['kind'], value: ProcessExit | undefined) =>
    onBlock((x) => {
      const rest = (x.exits ?? []).filter((e) => e.kind !== kind);
      const next = value ? [...rest, value] : rest;
      const { exits: _e, ...without } = x;
      void _e;
      return next.length > 0 ? { ...without, exits: next } : without;
    });

  const soldSet = isSoldSet(b);
  // N640: the credit-multiple stop is for any sold block, a single sold leg too.
  const soldBlock = isSoldBlock(b);
  const setSellsPut = b.legs.some((l) => l.side === 'sell_short' && l.option?.right === 'put');
  const setAction = (side: 'sell' | 'buy', right: 'put' | 'call') =>
    asset || set
      ? onAction({ kind: 'option', side, right })
      : onBoth(
          (o) => ({
            ...o,
            side: side === 'sell' ? 'sell_short' : 'buy',
            legLabel: actionWords({ side, right }),
            ...(o.option ? { option: { ...o.option, right } } : {}),
          }),
          (x) => {
            const { costFloor, minCredit, ...rest } = x;
            const keepFloor = side === 'sell' && right === 'call';
            // A bought contract has no credit to stop on (N640).
            if (side === 'buy' && rest.exits?.some((e) => e.kind === 'optionStop')) {
              const kept = rest.exits.filter((e) => e.kind !== 'optionStop');
              if (kept.length > 0) rest.exits = kept;
              else delete rest.exits;
            }
            const on = { ...x.on };
            // Only a sold option is assigned (§3).
            if (side === 'buy') delete on.assigned;
            else on.assigned ??= { kind: 'repeat' };
            return {
              ...rest,
              ...(keepFloor && costFloor !== undefined ? { costFloor } : {}),
              // N648: the minimum credit is a sold block's.
              ...(side === 'sell' && minCredit !== undefined ? { minCredit } : {}),
              on,
            };
          },
        );

  const targets = processBlocks(definition).map((x) => ({
    value: `block:${x.block.id}`,
    label: `Go to Block ${x.index + 1} (${blockTitle(x)})`,
    self: x.block.id === block.id,
  }));
  const targetValue = (t: ProcessTarget | undefined) =>
    !t
      ? ''
      : t.kind === 'block'
        ? t.blockId === block.id
          ? 'repeat'
          : `block:${t.blockId}`
        : t.kind;
  const parseTarget = (v: string): ProcessTarget =>
    v === 'end'
      ? { kind: 'end' }
      : v === 'awaitEntry'
        ? { kind: 'awaitEntry' }
        : v.startsWith('block:')
          ? { kind: 'block', blockId: v.slice(6) }
          : { kind: 'repeat' };
  const known = new Set(targets.map((t) => t.value));

  return (
    <li className="rounded-md border border-line bg-surface p-3" aria-labelledby={idOf('heading')}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 id={idOf('heading')} className="text-base font-semibold">
          Block {n}: {blockTitle(b)}
        </h3>
        <div className="flex gap-1">
          <Button
            size="sm"
            variant="secondary"
            disabled={index === 0}
            aria-label={`Move Block ${n} up`}
            onClick={() => onMove(-1)}
          >
            ↑
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={index === count - 1}
            aria-label={`Move Block ${n} down`}
            onClick={() => onMove(1)}
          >
            ↓
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={count <= 1}
            aria-label={`Remove Block ${n}`}
            onClick={onRemove}
          >
            Remove
          </Button>
        </div>
      </div>
      <div className="grid-fields gap-2">
        <MiniInput
          id={idOf('name')}
          label="Name (optional)"
          maxLength={60}
          placeholder={blockActionWords(b)}
          value={block.name ?? ''}
          onChange={(e) =>
            onBlock((x) => {
              const { name: _n, ...rest } = x;
              void _n;
              return e.target.value ? { ...rest, name: e.target.value } : rest;
            })
          }
        />
        <MiniSelect
          id={idOf('side')}
          label="Action"
          value={asset ? `asset-${assetAs ?? 'buy'}` : (action?.side ?? 'sell')}
          onChange={(e) => {
            const v = e.target.value;
            if (v === 'asset-buy' || v === 'asset-sell')
              onAction({ kind: 'asset', side: v === 'asset-buy' ? 'buy' : 'sell' });
            else setAction(v as 'sell' | 'buy', action?.right ?? 'put');
          }}
        >
          <option value="sell">Sell</option>
          <option value="buy">Buy</option>
          <option value="asset-buy">Buy shares</option>
          <option value="asset-sell">Sell all shares</option>
        </MiniSelect>
        {!asset && (
          <MiniSelect
            id={idOf('right')}
            label={set ? 'Kind (leg 1)' : 'Kind'}
            value={action?.right ?? 'put'}
            onChange={(e) => setAction(action?.side ?? 'sell', e.target.value as 'put' | 'call')}
          >
            <option value="put">Put</option>
            <option value="call">Call</option>
          </MiniSelect>
        )}
      </div>
      {/* N716: the block's Entry condition, first, before the contract it trades. */}
      {!asset && (
        <IvRangeField
          blockIndex={index}
          gate={block.ivGate}
          issueAt={issueAt}
          onGate={(gate) =>
            onBlock((x) => {
              const { ivGate: _g, ...without } = x;
              void _g;
              return gate === undefined ? without : { ...without, ivGate: gate };
            })
          }
        />
      )}
      {asset ? (
        <p className="mt-2 text-sm text-ink-muted">
          {assetAs === 'sell'
            ? 'Sells every lot of 100 shares the unit holds, at market. Shares that cover an open call are never sold; a unit holding none moves on at once, with nothing to sell.'
            : 'Buys one lot of 100 shares for the unit, at market, once the cash covers the whole lot at the price plus slippage; until then it waits and says why. The fill sets the shares’ cost for a cost floor.'}
        </p>
      ) : leg ? (
        <OptionLegFields
          order={leg}
          idOf={idOf}
          error={undefined}
          fixedRight
          onChange={(option) =>
            option &&
            onSetLeg(leg.id, (o) => ({
              ...o,
              option: { ...option, right: o.option?.right ?? option.right },
            }))
          }
        />
      ) : (
        <p className="text-sm text-danger">This block has no option to trade.</p>
      )}
      {!asset &&
        b.legs.slice(1).map((other, k) => (
          <div key={other.id} className="mt-2 rounded border border-line p-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-medium">
                Leg {k + 2}: {other.side === 'sell_short' ? 'Sell' : 'Buy'}{' '}
                {other.option?.right ?? 'option'}
              </p>
              <select
                id={idOf(`leg${k + 2}-side`)}
                aria-label={`Leg ${k + 2} of Block ${n}: buy or sell`}
                className="rounded border border-line bg-surface px-2 py-1 text-sm"
                value={other.side === 'sell_short' ? 'sell' : 'buy'}
                onChange={(e) => onSetSide(other.id, e.target.value as 'buy' | 'sell')}
              >
                <option value="buy">Buy</option>
                <option value="sell">Sell</option>
              </select>
              <Button
                size="sm"
                variant="secondary"
                aria-label={`Remove leg ${k + 2} of Block ${n}`}
                onClick={() => onRemoveLeg(other.id)}
              >
                Remove leg
              </Button>
            </div>
            <OptionLegFields
              order={other}
              idOf={(f) => idOf(`leg${k + 2}-${f}`)}
              error={undefined}
              fixedRight
              onChange={(option) =>
                option &&
                onSetLeg(other.id, (o) => ({
                  ...o,
                  option: {
                    ...option,
                    right: o.option?.right ?? option.right,
                    // The set shares Leg 1's expiry (A1).
                    expiryRule: leg?.option?.expiryRule ?? option.expiryRule,
                  },
                }))
              }
            />
          </div>
        ))}
      {!asset && (
        // N716: the IV percentile range is the block's Entry condition, at the top of the card.
        <div className="mt-2 space-y-2">
          <p className="text-xs text-ink-muted">{quantityWords(b)}</p>
        </div>
      )}
      {!asset && action && (
        <div className="mt-2 space-y-1">
          {b.legs.length < PROCESS_MAX_SET_LEGS ? (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={() => onAddLeg('call')}>
                Add a call leg
              </Button>
              <Button size="sm" variant="secondary" onClick={() => onAddLeg('put')}>
                Add a put leg
              </Button>
            </div>
          ) : (
            <p className="text-xs text-ink-muted">
              A block has at most {PROCESS_MAX_SET_LEGS} legs.
            </p>
          )}
          <p className="text-xs text-ink-muted">
            {soldSet
              ? 'A set that sells a leg is defined risk: for each put or call it sells, it buys one too, so a credit spread or an iron condor. Its legs go as one order, share Leg 1’s expiry and are closed before expiry. If a leg is assigned early, the rest of the set is closed, short legs first, the shares it moved are settled as the block says, and the block ends as Assigned. Sold sets need a spreads account (options level 3).'
              : set
                ? 'Every leg of a block shares Leg 1’s expiry. For a straddle, buy a call and a put, both At the money: calls and puts of one expiry share one strike list, so both legs pick the listed strike nearest the price.'
                : 'Add a leg to make a set: buy a call and a put for a straddle, or sell a put and buy a further one for a credit spread. Every leg shares Leg 1’s expiry.'}
          </p>
        </div>
      )}
      {soldSet && setSellsPut && (
        <MiniSelect
          id={idOf('assigned-shares')}
          label="When a sold put is assigned"
          value={block.assignedShares ?? 'sell'}
          onChange={(e) =>
            onBlock((x) => ({ ...x, assignedShares: e.target.value as 'sell' | 'hold' }))
          }
        >
          <option value="sell">Sell the shares with the rest of the set</option>
          <option value="hold">Hold the shares as the unit&rsquo;s lot</option>
        </MiniSelect>
      )}

      {soldSet &&
        (block.allowUndefinedRisk === true ||
          setShortsOverLongs(b).call > 0 ||
          setShortsOverLongs(b).put > 0) && (
          <HintedCheck
            className="mt-2 text-sm"
            control={
              <input
                id={idOf('undefined-risk')}
                type="checkbox"
                className="mt-1"
                checked={block.allowUndefinedRisk === true}
                onChange={(e) =>
                  onBlock((x) => {
                    const { allowUndefinedRisk: _u, ...rest } = x;
                    void _u;
                    return e.target.checked ? { ...rest, allowUndefinedRisk: true } : rest;
                  })
                }
              />
            }
            hint={
              <>
                <span className="block text-xs text-ink-muted">
                  Lets this set sell more puts or calls than it buys, such as a short straddle. Its
                  loss is not capped. It saves and back tests, counted at its stress loss: what the
                  legs lose if the price moved 15% at once, the worse way, before any credit. Start
                  stays refused: Alpaca does not accept uncovered short options.
                </span>
                {isUndefinedRiskSet(b) && price !== undefined && (
                  <span className="block text-xs text-warn" data-testid="stress-estimate">
                    Stress loss about{' '}
                    {money(undefinedRiskStressEstimate(b, price)?.toFixed(0) ?? 0)} a set, with
                    every leg at the money at about {money(price)}.
                  </span>
                )}
              </>
            }
          >
            Allow undefined risk
          </HintedCheck>
        )}

      {!set && action?.side === 'sell' && action.right === 'call' && (
        <HintedCheck
          className="mt-2 text-sm"
          control={
            <input
              id={idOf('cost-floor')}
              type="checkbox"
              className="mt-1"
              checked={block.costFloor === true}
              onChange={(e) => onBlock((x) => ({ ...x, costFloor: e.target.checked }))}
            />
          }
          hint={
            <span className="text-xs text-ink-muted">
              The strike is raised to the lowest listed strike at or above the shares&rsquo; average
              cost. When none is listed, no call is sold that day.
            </span>
          }
        >
          Never sell a call below what the shares cost
        </HintedCheck>
      )}

      {/* N648, N805: any block that sells a leg can set its minimum net credit. */}
      {!asset && soldBlock && (
        <div className="mt-2">
          <ExitField
            id={idOf('min-credit')}
            label={set ? 'Minimum net credit, $ a set' : 'Minimum credit, $ a contract'}
            checkbox={
              set ? 'Only enter if the set nets at least this credit' : 'Set a minimum credit'
            }
            min={0}
            max={100_000}
            value={block.minCredit !== undefined ? Number(block.minCredit) : undefined}
            fallback={set ? 0 : 50}
            onChange={(v) =>
              onBlock((x) => {
                const { minCredit: _m, ...rest } = x;
                void _m;
                return v === undefined ? rest : { ...rest, minCredit: String(v) };
              })
            }
            hint={
              block.minCredit === undefined
                ? undefined
                : set
                  ? `A set of one contract of each leg must net at least $${Number(block.minCredit).toFixed(2)} credit at the mids ($0 refuses any debit), or it isn't opened that day; its price never steps under it. A back test judges the set's own fill prices.`
                  : `The entry starts at the mid and steps down to $${(Number(block.minCredit) / 100).toFixed(2)} a share, never lower; a mid under it isn't sold that day.`
            }
          />
          {block.minCredit === undefined && !set && (
            <p className="mt-1 text-xs text-ink-muted">
              The entry starts at the mid and steps 4 times, 90 seconds apart, down to the bid when
              it was placed, never lower.
            </p>
          )}
        </div>
      )}

      <fieldset className="mt-3 space-y-1" aria-label={`Block ${n}: where each outcome leads`}>
        {outcomesOf(b).map((outcome: ProcessOutcome) => {
          const t = block.on[outcome];
          const value = targetValue(t);
          return (
            <div key={outcome} className="flex flex-wrap items-center gap-2 text-sm">
              <label htmlFor={idOf(`on-${outcome}`)} className="min-w-56">
                {outcomeWordsOf(b, outcome)}
              </label>
              <span aria-hidden>→</span>
              <select
                id={idOf(`on-${outcome}`)}
                className="rounded border border-line bg-surface px-2 py-1 text-sm"
                value={value}
                onChange={(e) =>
                  onBlock((x) => ({
                    ...x,
                    on: { ...x.on, [outcome]: parseTarget(e.target.value) },
                  }))
                }
              >
                {(value === '' || (value.startsWith('block:') && !known.has(value))) && (
                  <option value={value}>Choose where to go</option>
                )}
                <option value="repeat">Repeat this block</option>
                {targets
                  .filter((x) => !x.self)
                  .map((x) => (
                    <option key={x.value} value={x.value}>
                      {x.label}
                    </option>
                  ))}
                <option value="awaitEntry">Wait for Entry conditions, then start again</option>
                <option value="end">End the process</option>
              </select>
            </div>
          );
        })}
      </fieldset>

      {notes.map((x) => (
        <p
          key={x.message}
          className={x.severity === 'error' ? 'mt-1 text-sm text-danger' : 'mt-1 text-sm text-warn'}
        >
          {x.message}
        </p>
      ))}

      {!asset && (
        <details className="mt-3">
          <summary className="cursor-pointer text-sm font-medium">Exits</summary>
          <div className="mt-2 space-y-2">
            <ExitField
              id={idOf('target')}
              label="Close at a profit of, % of the premium"
              checkbox="Take a profit target"
              min={1}
              max={1000}
              value={(() => {
                const t = exitOf('optionTarget');
                return t ? Number(t.pct) : undefined;
              })()}
              fallback={50}
              onChange={(v) =>
                setExit(
                  'optionTarget',
                  v === undefined
                    ? undefined
                    : { kind: 'optionTarget', id: `${block.id}-target`, pct: String(v) },
                )
              }
            />
            <ExitField
              id={idOf('dte')}
              label="Days before expiry"
              checkbox="Close before it expires"
              min={1}
              max={365}
              value={exitOf('optionDte')?.days}
              fallback={1}
              onChange={(v) =>
                setExit(
                  'optionDte',
                  v === undefined
                    ? undefined
                    : { kind: 'optionDte', id: `${block.id}-dte`, days: v },
                )
              }
            />
            {(soldBlock || exitOf('optionStop')) && (
              <ExitField
                id={idOf('stop')}
                label="Buy-back cost, × the credit"
                checkbox={
                  set
                    ? 'Stop when buying the set back costs a multiple of the credit'
                    : 'Stop when buying it back costs a multiple of the credit'
                }
                min={1.1}
                max={100}
                step={0.1}
                value={(() => {
                  const s = exitOf('optionStop');
                  return s ? Number(s.multiple) : undefined;
                })()}
                fallback={2}
                hint={(() => {
                  const s = exitOf('optionStop');
                  if (!s) return undefined;
                  const m = Number(s.multiple);
                  return `Fires when buying ${set ? 'the set' : 'it'} back costs ${twoDecimalsPlain(m)} × the credit taken, a net loss of ${twoDecimalsPlain(m - 1)} × the credit. A $6.20 credit fires at $${(6.2 * m).toFixed(2)}.`;
                })()}
                onChange={(v) =>
                  setExit(
                    'optionStop',
                    v === undefined
                      ? undefined
                      : { kind: 'optionStop', id: `${block.id}-stop`, multiple: String(v) },
                  )
                }
              />
            )}
            {(soldBlock || exitOf('optionDelta')) && (
              <ExitField
                id={idOf('delta')}
                label="Delta reaches"
                checkbox="Close when a sold leg's delta reaches"
                min={0.05}
                max={0.95}
                step={0.01}
                value={(() => {
                  const d = exitOf('optionDelta');
                  return d ? Number(d.delta) : undefined;
                })()}
                fallback={0.5}
                hint={(() => {
                  const d = exitOf('optionDelta');
                  if (!d) return undefined;
                  return `Reads each sold leg's delta, the same way the Entry picks strikes by delta: the broker's, else the app's own from the option's price. A leg with no price that moment is not judged, and the exit checks say so.${set ? '' : ' Back tests judge it on each day’s close.'}`;
                })()}
                onChange={(v) => {
                  const d = exitOf('optionDelta');
                  setExit(
                    'optionDelta',
                    v === undefined
                      ? undefined
                      : {
                          kind: 'optionDelta',
                          id: `${block.id}-delta`,
                          delta: String(v),
                          ...(d?.scope ? { scope: d.scope } : {}),
                        },
                  );
                }}
              >
                {set && exitOf('optionDelta') && (
                  <div className="mt-1 max-w-xs">
                    <MiniSelect
                      id={idOf('delta-scope')}
                      label="Close"
                      value={exitOf('optionDelta')?.scope ?? 'set'}
                      onChange={(e) => {
                        const d = exitOf('optionDelta');
                        if (!d) return;
                        const { scope: _s, ...rest } = d;
                        void _s;
                        setExit(
                          'optionDelta',
                          e.target.value === 'leg' ? { ...rest, scope: 'leg' } : rest,
                        );
                      }}
                    >
                      <option value="set">The whole set</option>
                      <option value="leg">The touched leg only</option>
                    </MiniSelect>
                    {exitOf('optionDelta')?.scope === 'leg' && (
                      <p className="mt-1 text-xs text-warn">
                        Closing one leg leaves the others open on their own: a strangle left with
                        one sold leg has no limit to its loss.
                      </p>
                    )}
                  </div>
                )}
              </ExitField>
            )}
            {(soldBlock || exitOf('optionPin')) && (
              <ExitField
                id={idOf('pin')}
                label="Within % of strike"
                checkbox="On expiry day, close a sold leg in the money"
                min={0}
                max={20}
                step={0.1}
                value={(() => {
                  const p = exitOf('optionPin');
                  return p ? Number(p.bufferPct) : undefined;
                })()}
                fallback={0}
                hint={(() => {
                  const p = exitOf('optionPin');
                  if (!p) return undefined;
                  const buffer =
                    Number(p.bufferPct) > 0
                      ? `in the money or within ${shownPct(p.bufferPct)}% of its strike`
                      : 'in the money (0 = strictly in the money)';
                  return `From ${p.time} ET on its expiry day, a sold leg ${buffer} is bought back; the other legs ride to expiry.${set ? ' This replaces the app’s 3:00 PM close of the whole set on expiry day.' : ''} Back tests judge it on the expiry day’s close.`;
                })()}
                onChange={(v) => {
                  const p = exitOf('optionPin');
                  setExit(
                    'optionPin',
                    v === undefined
                      ? undefined
                      : {
                          kind: 'optionPin',
                          id: `${block.id}-pin`,
                          time: p?.time ?? '15:00',
                          bufferPct: String(v),
                        },
                  );
                }}
              >
                {exitOf('optionPin') && (
                  <div className="mt-1 max-w-xs">
                    <MiniInput
                      id={idOf('pin-time')}
                      label="Time (ET)"
                      type="time"
                      min="09:30"
                      max="15:59"
                      value={exitOf('optionPin')?.time ?? '15:00'}
                      onChange={(e) => {
                        const p = exitOf('optionPin');
                        const v = e.target.value;
                        if (!p || !/^\d{2}:\d{2}$/.test(v) || v < '09:30' || v > '15:59') return;
                        setExit('optionPin', { ...p, time: v });
                      }}
                    />
                  </div>
                )}
              </ExitField>
            )}
            <ExitField
              id={idOf('roll')}
              label="Days before expiry"
              checkbox={
                action?.side === 'sell'
                  ? 'Roll it before it expires, only when out of the money'
                  : 'Roll it before it expires'
              }
              min={1}
              max={365}
              value={exitOf('optionRoll')?.days}
              fallback={1}
              onChange={(v) =>
                setExit(
                  'optionRoll',
                  v === undefined
                    ? undefined
                    : { kind: 'optionRoll', id: `${block.id}-roll`, days: v },
                )
              }
            />
            <p className="text-xs text-ink-muted">
              {set
                ? `On a set, the profit target reads the legs together: what they cost against what they are worth now. A close before expiry closes every leg, and a roll rolls the whole set.${soldSet ? ' The stop reads the same: what buying every leg back costs now against the credit taken.' : ''}`
                : `A profit target${soldBlock ? ', a stop' : ''} or a close before expiry ends the block as closed early. A roll keeps the block going: the new contract replaces the old one.`}
            </p>
          </div>
        </details>
      )}
    </li>
  );
}

/** A checkbox that turns an exit on, with its number when on. */
function ExitField({
  id,
  label,
  checkbox,
  min,
  max,
  value,
  fallback,
  onChange,
  step = 1,
  hint,
  children,
}: {
  id: string;
  label: string;
  checkbox: string;
  min: number;
  max: number;
  value: number | undefined;
  fallback: number;
  onChange: (v: number | undefined) => void;
  /** The smallest change: 1 for whole numbers (the default), 0.1 for a multiple. */
  step?: number;
  /** A line under the field while it is on. */
  hint?: string | undefined;
  /** More settings of the exit, under its number while it is on (N714, N715). */
  children?: ReactNode;
}) {
  return (
    <div>
      <label className="flex items-center gap-2 text-sm">
        <input
          id={`${id}-on`}
          type="checkbox"
          checked={value !== undefined}
          onChange={(e) => onChange(e.target.checked ? fallback : undefined)}
        />
        {checkbox}
      </label>
      {value !== undefined && (
        <div className="mt-1 max-w-xs">
          <MiniInput
            id={id}
            label={label}
            type="number"
            min={min}
            max={max}
            step={step}
            value={String(value)}
            onChange={(e) => {
              const raw = Number(e.target.value) || min;
              const stepped = Number((Math.round(raw / step) * step).toFixed(4));
              onChange(Math.max(min, Math.min(max, stepped)));
            }}
          />
          {hint && <p className="mt-1 text-xs text-ink-muted">{hint}</p>}
        </div>
      )}
      {value !== undefined && children}
    </div>
  );
}
