'use client';

import {
  fundableSignals,
  missedText,
  pctText,
  twoDecimals,
  type ML_SUMMARY_RULE_INFO,
  type MlSummaryRegime,
  type MlSummaryRow,
  type MlSummaryRule,
} from '@tm/domain';
import { Table, Td, Th } from '@tm/ui';
import Link from 'next/link';
import { useState } from 'react';

export interface RuleTab {
  rule: MlSummaryRule;
  info: (typeof ML_SUMMARY_RULE_INFO)[keyof typeof ML_SUMMARY_RULE_INFO];
  live: { number: string; strategyId: string; running: boolean; exposure: number | null } | null;
  /** For near misses on a market condition (SPY's day, 20-day return, 200-day distance). */
  regime: MlSummaryRegime;
}

const SHOWN_SIGNALS = 10;
const SHOWN_NEAR = 5;

function num(x: number | null): string {
  return x === null ? '—' : twoDecimals(Math.round(x * 100) / 100);
}

function fundedLine(t: RuleTab): string {
  const n = t.rule.signals;
  const head = `${n} signal${n === 1 ? '' : 's'} today`;
  if (!t.live) return `${head} · ${t.info.strategy} isn’t in your Strategy Lab`;
  if (!t.live.running || t.live.exposure === null)
    return `${head} · ${t.live.number} isn’t running`;
  const m = fundableSignals(n, t.live.exposure);
  return `${head} · about ${m} would be funded given its open positions ($${twoDecimals(
    Math.round(t.live.exposure * 100) / 100,
  )} of $10,000)`;
}

function Rows({ rows, tab }: { rows: MlSummaryRow[]; tab: RuleTab }) {
  const trend = tab.info.trend;
  return (
    <Table label={`${tab.info.title} signals`} sortable={false}>
      <thead>
        <tr>
          <Th>Symbol</Th>
          <Th>Sector</Th>
          <Th numeric>1-day return</Th>
          <Th numeric>Prior 5-day return</Th>
          {trend === 'ret60' && <Th numeric>Prior 60-day return</Th>}
          {trend === 'maDist200' && <Th numeric>Vs 200-day average</Th>}
          <Th numeric>RSI(2)</Th>
          <Th numeric>Relative volume</Th>
          <Th>Conditions met</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr
            key={r.symbol}
            className={r.signal ? undefined : 'text-ink-muted'}
            data-signal={r.signal}
          >
            <Td>{r.symbol}</Td>
            <Td>{r.sector ?? '—'}</Td>
            <Td numeric>{pctText(r.ret1)}</Td>
            <Td numeric>{pctText(r.ret5)}</Td>
            {trend === 'ret60' && <Td numeric>{pctText(r.ret60)}</Td>}
            {trend === 'maDist200' && <Td numeric>{pctText(r.maDist200)}</Td>}
            <Td numeric>{num(r.rsi2)}</Td>
            <Td numeric>{num(r.relVolume)}</Td>
            <Td>
              {r.met}/{r.of}
              {r.missed.length > 0 &&
                ` — missed: ${r.missed.map((m) => missedText(m, r, tab.regime)).join(', ')}`}
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

/** One tab per strategy rule (UI spec v1 §3). */
export function RuleSignalsTabs({ tabs }: { tabs: RuleTab[] }) {
  const [active, setActive] = useState(0);
  const tab = tabs[active];
  if (!tab) return null;
  const signals = tab.rule.rows.filter((r) => r.signal).slice(0, SHOWN_SIGNALS);
  const near = tab.rule.rows.filter((r) => !r.signal).slice(0, SHOWN_NEAR);
  return (
    <div className="space-y-3">
      <div role="tablist" aria-label="Strategy rules" className="flex flex-wrap gap-2">
        {tabs.map((t, i) => (
          <button
            key={t.rule.rule}
            type="button"
            role="tab"
            id={`lab-rule-tab-${t.rule.rule}`}
            aria-selected={i === active}
            aria-controls="lab-rule-panel"
            onClick={() => setActive(i)}
            className={`rounded-md border px-3 py-1 text-sm ${
              i === active ? 'border-accent bg-accent-soft font-semibold' : 'border-line'
            }`}
          >
            {t.info.title} ({t.info.universe.split(',')[0]})
            {t.rule.signals > 0 ? ` · ${t.rule.signals}` : ''}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id="lab-rule-panel"
        aria-labelledby={`lab-rule-tab-${tab.rule.rule}`}
        className="space-y-2"
      >
        <p className="text-sm" data-testid="lab-rule-line">
          {fundedLine(tab)}
          {tab.live && (
            <>
              {' · '}
              <Link href={`/strategy-lab/${tab.live.strategyId}`} className="underline">
                Open {tab.live.number}
              </Link>
            </>
          )}
        </p>
        <p className="text-xs text-ink-muted">
          {tab.info.universe}; ranked by {tab.info.ranking}. {tab.rule.members} members checked.
        </p>
        {signals.length + near.length === 0 ? (
          <p className="text-sm text-ink-muted">
            No stock met the conditions or came within one of them.
          </p>
        ) : (
          <>
            {signals.length === 0 && (
              <p className="text-sm text-ink-muted">
                No signals. Near misses (one condition short):
              </p>
            )}
            <Rows rows={[...signals, ...near]} tab={tab} />
          </>
        )}
      </div>
    </div>
  );
}
