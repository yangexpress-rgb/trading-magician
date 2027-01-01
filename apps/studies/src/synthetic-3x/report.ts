import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Figures } from './runs';
import type {
  BeforeCloseRun,
  CompareRun,
  FundCheck,
  Holding,
  HistoryRun,
  MachineCheck,
  RunFigures,
} from './study';

const f1 = (n: number) => n.toFixed(1);
const f2 = (n: number) => n.toFixed(2);
const rdd = (f: Figures) => (f.returnPerDrawdown === null ? 'n/a' : f2(f.returnPerDrawdown));
const fig = (f: Figures) => `${f1(f.returnPct)}% / ${f1(f.maxDrawdownPct)}% / ${rdd(f)}`;
const row = (cells: (string | number)[]) => `| ${cells.join(' | ')} |`;

async function read<T>(dir: string, name: string): Promise<T | undefined> {
  const p = join(dir, name);
  return existsSync(p) ? (JSON.parse(await readFile(p, 'utf8')) as T) : undefined;
}

/** report.md from whichever of check.json, history.json and before-close.json exist. */
export async function renderReport(dir: string): Promise<string> {
  const out: string[] = ['# Synthetic 3x study: raw tables', ''];
  out.push('Figures are return / worst drawdown / return per unit of drawdown, in percent.', '');

  const check = await read<{ funds: { checks: FundCheck[] }; machines: MachineCheck[] }>(
    dir,
    'check.json',
  );
  if (check) {
    out.push('## 1. Synthetic funds against the real ones, 2016-2026', '');
    out.push(
      row([
        'Fund',
        'Spread',
        'Daily corr (all / after fit)',
        'Return syn / real',
        'Worst year gap',
        'Pass',
      ]),
    );
    out.push(row(['---', '---', '---', '---', '---', '---']));
    for (const c of check.funds.checks)
      out.push(
        row([
          c.fund,
          `${c.spreadPct}%`,
          `${c.correlation.all.toFixed(4)} / ${c.correlation.afterFit.toFixed(4)}`,
          `${f1(c.returnPct.synthetic)}% / ${f1(c.returnPct.real)}%`,
          `${f2(c.worstYearGapPts)} pts`,
          c.pass ? 'yes' : 'no',
        ]),
      );
    out.push('', '### Yearly gaps (synthetic minus real, points)', '');
    const years = check.funds.checks[0]?.years.map((y) => y.year) ?? [];
    out.push(row(['Fund', ...years]));
    out.push(row(['---', ...years.map(() => '---')]));
    for (const c of check.funds.checks)
      out.push(row([c.fund, ...c.years.map((y) => f1(y.gapPts))]));
    out.push('', '### Days where synthetic and real differ most (daily return, %)', '');
    for (const c of check.funds.checks)
      out.push(
        `- ${c.fund}: ${c.worstDays.map((w) => `${w.day} ${f1(w.synthetic)} vs ${f1(w.real)}`).join('; ')}`,
      );
    out.push('', '## 2. Machines on slice 0 windows', '');
    out.push(
      row([
        'Machine',
        'Window',
        'App',
        'Study, real bars',
        'Match',
        'Next close',
        'Next close, no collar',
        'Same, flat volume',
        'Synthetic',
        'Row 7 switches (real)',
      ]),
    );
    out.push(row(['---', '---', '---', '---', '---', '---', '---', '---', '---', '---']));
    for (const m of check.machines)
      out.push(
        row([
          m.machine,
          m.window,
          `${m.app.returnPct}% / ${m.app.maxDrawdownPct}%`,
          fig(m.real),
          m.matchesApp ? 'yes' : 'no',
          fig(m.realNextClose),
          fig(m.realNextCloseNoCollar),
          fig(m.realNextCloseNoCollarNoVolume),
          fig(m.synthetic),
          m.real.byRow.r7 ?? 0,
        ]),
      );
    out.push('');
  }

  const hist = await read<{ runs: HistoryRun[]; holdings: Holding[] }>(dir, 'history.json');
  if (hist) {
    out.push('## 3. 2000-2015 on synthetic funds, filled at the next close', '');
    out.push(row(['Run', 'Whole', 'Switches']));
    out.push(row(['---', '---', '---']));
    for (const r of hist.runs)
      out.push(
        row([
          `${r.machine} delay ${r.delay}${r.collar ? ', with collar' : ''}`,
          fig(r.whole),
          r.whole.switches,
        ]),
      );
    for (const h of hist.holdings) out.push(row([`Hold ${h.name}`, fig(h.whole), '']));
    out.push('', '### By year: return (worst drawdown)', '');
    const lines: { name: string; years: { year: string; figures: Figures }[] }[] = [
      ...hist.runs
        .filter((r) => !r.collar)
        .map((r) => ({ name: `${r.machine} k${r.delay}`, years: r.years })),
      ...hist.holdings.map((h) => ({ name: `Hold ${h.name}`, years: h.years })),
    ];
    const years = lines[0]?.years.map((y) => y.year) ?? [];
    out.push(row(['Run', ...years]));
    out.push(row(['---', ...years.map(() => '---')]));
    for (const l of lines)
      out.push(
        row([
          l.name,
          ...l.years.map((y) => `${f1(y.figures.returnPct)} (${f1(y.figures.maxDrawdownPct)})`),
        ]),
      );
    out.push('');
  }

  const bc = await read<{ runs: BeforeCloseRun[] }>(dir, 'before-close.json');
  if (bc) {
    out.push('## 4. Before the close (one declared try)', '');
    out.push(
      row(['Machine', 'Window', 'Next open (as today)', 'Deciding close', 'Change in R/DD']),
    );
    out.push(row(['---', '---', '---', '---', '---']));
    for (const r of bc.runs) {
      const a = r.nextOpen as RunFigures;
      const b = r.decidingClose as RunFigures;
      const change =
        a.returnPerDrawdown === null || b.returnPerDrawdown === null
          ? 'n/a'
          : f2(b.returnPerDrawdown - a.returnPerDrawdown);
      out.push(row([r.machine, r.window, fig(a), fig(b), change]));
    }
    out.push('');
  }
  const cmp = await read<{
    runs: CompareRun[];
    holdings: { window: string; QQQ: Figures; TQQQ: Figures; cash: Figures }[];
  }>(dir, 'compare.json');
  if (cmp) {
    out.push('## 5. Vol-target beside the machines, delays 0-3', '');
    const label = { history: '2000-2015 (synthetic)', A: '2016-2021', B: '2021-2026' } as const;
    for (const period of ['history', 'A', 'B'] as const) {
      out.push(`### ${label[period]}`, '');
      out.push(
        row([
          'Strategy',
          'Delay 0',
          'Delay 1',
          'Delay 2',
          'Delay 3',
          'R/DD change at delay 1',
          'Delay 0, cash at T-bill',
        ]),
      );
      out.push(row(['---', '---', '---', '---', '---', '---', '---']));
      for (const strategy of ['vol-target', 'S00123', 'S00127'] as const) {
        const rs = cmp.runs.filter((r) => r.strategy === strategy && r.period === period);
        const at = (k: number) => rs.find((r) => r.delay === k);
        const k0 = at(0)?.figures.returnPerDrawdown;
        const k1 = at(1)?.figures.returnPerDrawdown;
        const change =
          k0 && k1 !== null && k1 !== undefined
            ? `${f1(((k1 - k0) / Math.abs(k0)) * 100)}%`
            : 'n/a';
        out.push(
          row([
            strategy,
            ...[0, 1, 2, 3].map((k) => {
              const r = at(k);
              return r ? fig(r.figures) : '';
            }),
            change,
            at(0) ? fig((at(0) as CompareRun).withCashInterest) : '',
          ]),
        );
      }
      const h = cmp.holdings.find((x) => x.window === period);
      if (h)
        for (const k of ['QQQ', 'TQQQ', 'cash'] as const)
          out.push(row([`Hold ${k}`, fig(h[k]), '', '', '', '', '']));
      out.push('');
    }
    const vt = cmp.runs.filter(
      (r) => r.strategy === 'vol-target' && r.period === 'history' && r.delay === 0,
    )[0];
    if (vt?.years) {
      out.push('### Vol-target by year, 2000-2015, delay 0: return (worst drawdown)', '');
      out.push(row(vt.years.map((y) => y.year)));
      out.push(row(vt.years.map(() => '---')));
      out.push(
        row(vt.years.map((y) => `${f1(y.figures.returnPct)} (${f1(y.figures.maxDrawdownPct)})`)),
      );
      out.push('');
    }
  }
  return `${out.join('\n')}\n`;
}
