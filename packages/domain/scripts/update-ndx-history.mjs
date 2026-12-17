// Point-in-time Nasdaq-100 membership (ML feature store v1, 2026-12-17).
// Reads the yearly files n100-ticker-changes-YYYY.yaml of jmccarrell/n100tickers
// (MIT licence; src/nasdaq_100_ticker_history/) from a local folder a person
// downloaded (never fetched by the app) and writes
// src/market/groups/ndx-history.ts: one period per stretch a symbol was a
// member, [from, to), to null while it still is. Symbols are the ones that
// traded at the time (PCLN, not BKNG). The worker stores the periods in
// group_membership_period on its next start.
// Run with:
//   pnpm --filter @tm/domain groups:ndx-history --dir "<folder>" --through YYYY-MM-DD
// --through is the last day the files are known to cover (the project's README says).
/* global URL, console, process */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const arg = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const dir = arg('--dir');
const through = arg('--through');
if (!dir || !through || !/^\d{4}-\d{2}-\d{2}$/.test(through)) {
  // eslint-disable-next-line no-console -- a command-line script says how to run it
  console.error(
    'Use: groups:ndx-history --dir "<folder of n100-ticker-changes-YYYY.yaml>" --through YYYY-MM-DD',
  );
  process.exit(1);
}

const SYMBOL = /^[A-Z][A-Z0-9.]{0,9}$/;

/**
 * The files' small YAML shape: year, tickers_on_Jan_1 (a list), and changes
 * keyed by date, each with union and/or difference lists. Comments are skipped.
 */
function parseYear(text) {
  const out = { year: 0, jan1: [], changes: [] };
  let section = '';
  let change;
  let op = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '').replace(/^\s*#.*$/, '');
    if (!line.trim() || line.trim() === '---') continue;
    let m;
    if ((m = /^year:\s*(\d{4})\s*$/.exec(line))) out.year = Number(m[1]);
    else if (/^tickers_on_Jan_1:\s*$/.test(line)) section = 'jan1';
    else if (/^changes:\s*$/.test(line)) section = 'changes';
    else if (section === 'changes' && (m = /^ {2}["']?(\d{4}-\d{2}-\d{2})["']?:\s*$/.exec(line))) {
      change = { date: m[1], union: [], difference: [] };
      out.changes.push(change);
      op = '';
    } else if (section === 'changes' && (m = /^ {4}(union|difference):\s*$/.exec(line))) op = m[1];
    else if ((m = /^\s+-\s+["']?([^"'\s]+)["']?\s*$/.exec(line))) {
      const s = m[1].toUpperCase();
      if (!SYMBOL.test(s)) throw new Error(`Unexpected symbol "${m[1]}"`);
      if (section === 'jan1') out.jan1.push(s);
      else if (section === 'changes' && change && op) change[op].push(s);
      else throw new Error(`List item outside a list: ${rawLine}`);
    } else throw new Error(`Unreadable line: ${rawLine}`);
  }
  if (!out.year || out.jan1.length < 90)
    throw new Error(`Year file looks wrong (year ${out.year})`);
  return out;
}

const files = readdirSync(dir)
  .filter((f) => /^n100-ticker-changes-\d{4}\.yaml$/.test(f))
  .sort();
if (files.length < 10) throw new Error(`Only ${files.length} year files in ${dir}`);
const hash = createHash('sha256');
const years = files.map((f) => {
  const text = readFileSync(join(dir, f), 'utf8');
  hash.update(f).update(text);
  return parseYear(text);
});
const sha256 = hash.digest('hex');
for (let i = 1; i < years.length; i++)
  if (years[i].year !== years[i - 1].year + 1)
    throw new Error(`Year ${years[i - 1].year + 1} is missing`);

// Snapshots: each year's Jan 1 list, then each change applied in date order.
const snapshots = [];
const notes = [];
let carried;
for (const y of years) {
  const jan1 = new Set(y.jan1);
  if (carried) {
    const added = [...jan1].filter((s) => !carried.has(s));
    const dropped = [...carried].filter((s) => !jan1.has(s));
    if (added.length || dropped.length)
      notes.push(
        `${y.year}-01-01 list differs from the carried one: +${added.join(' ')} -${dropped.join(' ')}`,
      );
  }
  let set = jan1;
  snapshots.push({ date: `${y.year}-01-01`, symbols: new Set(set) });
  for (const c of [...y.changes].sort((a, b) => a.date.localeCompare(b.date))) {
    if (!c.date.startsWith(String(y.year))) throw new Error(`${c.date} sits in the ${y.year} file`);
    set = new Set(set);
    for (const s of c.difference) set.delete(s);
    for (const s of c.union) set.add(s);
    snapshots.push({ date: c.date, symbols: set });
  }
  carried = set;
}
const last = snapshots[snapshots.length - 1];
if (last.symbols.size < 95 || last.symbols.size > 110)
  throw new Error(`The last list has ${last.symbols.size} members; expected about 100`);
if (through < last.date)
  throw new Error(`--through ${through} is before the last change ${last.date}`);

// A symbol is a member from the first snapshot that lists it until the first that does not.
const open = new Map();
const periods = [];
let prev = new Set();
for (const { date, symbols } of snapshots) {
  for (const s of symbols) if (!prev.has(s)) open.set(s, date);
  for (const s of prev)
    if (!symbols.has(s)) {
      periods.push([s, open.get(s), date]);
      open.delete(s);
    }
  prev = symbols;
}
for (const [s, from] of open) periods.push([s, from, null]);
periods.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));

const out = new URL('../src/market/groups/ndx-history.ts', import.meta.url);
writeFileSync(
  out,
  `/**
 * Point-in-time Nasdaq-100 membership (ML feature store v1), generated by
 * \`pnpm --filter @tm/domain groups:ndx-history --dir <folder> --through <day>\`
 * from jmccarrell/n100tickers (MIT licence), whose symbols are the ones that
 * traded at the time (PCLN, not BKNG); do not edit by hand.
 */

export const NDX_HISTORY_SOURCE = 'jmccarrell-n100tickers';
/** The files' first day and the last day they are known to cover. */
export const NDX_HISTORY_FROM = '${snapshots[0].date}';
export const NDX_HISTORY_THROUGH = '${through}';
/** SHA-256 over the imported files, so a re-import of the same files changes nothing. */
export const NDX_HISTORY_SHA256 = '${sha256}';

/** \`[symbol, from, to]\`: a member from \`from\` until the day before \`to\`; \`to\` null while still one. */
export const NDX_HISTORY_PERIODS: readonly (readonly [string, string, string | null])[] = [
${periods.map((p) => `  ${JSON.stringify(p)},`).join('\n')}
];
`,
);
// pnpm puts the package's prettier on the PATH.
execFileSync('prettier', ['--write', out.pathname], { stdio: 'ignore' });
// eslint-disable-next-line no-console -- a command-line script reports what it wrote
console.log(
  `Nasdaq-100 history: ${years.length} years ${snapshots[0].date}..${through}, ` +
    `${new Set(periods.map((p) => p[0])).size} symbols, ${periods.length} periods, ` +
    `${last.symbols.size} members on the last list` +
    (notes.length ? `\n${notes.join('\n')}` : ''),
);
