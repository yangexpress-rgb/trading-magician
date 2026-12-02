#!/usr/bin/env node
// Splits the end-to-end spec files across the CI shards by measured time
// (throughput note v0.1 C4), not by file count as `playwright --shard` does.
//
//   node .github/scripts/e2e-shard.mjs <shard> <total> <test-list-file>
//
// Writes the shard's files, one per line relative to apps/web/e2e, for
// `playwright test --test-list`. Every spec file under apps/web/e2e is assigned
// to exactly one shard, so every test still runs once: a new file with no
// timing yet counts as the median file. The split is checked before it is
// written, and a gap or a file on two shards fails the job.
import fs from 'node:fs';
import path from 'node:path';

const [shardArg, totalArg, outFile] = process.argv.slice(2);
const shard = Number(shardArg);
const total = Number(totalArg);
if (
  !Number.isInteger(shard) ||
  !Number.isInteger(total) ||
  shard < 1 ||
  shard > total ||
  !outFile
) {
  console.error('usage: e2e-shard.mjs <shard> <total> <test-list-file>');
  process.exit(2);
}

const e2eDir = path.join(path.dirname(new URL(import.meta.url).pathname), '../../apps/web/e2e');

function specFiles(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return specFiles(full);
      return entry.name.endsWith('.spec.ts')
        ? [path.relative(e2eDir, full).split(path.sep).join('/')]
        : [];
    })
    .sort();
}

const files = specFiles(e2eDir);
const timings = JSON.parse(fs.readFileSync(path.join(e2eDir, 'shard-timings.json'), 'utf8')).files;
const known = Object.values(timings).sort((a, b) => a - b);
const median = known.length ? known[Math.floor(known.length / 2)] : 1;
const weight = (file) => timings[file] ?? median;

// Longest file first onto the least-loaded shard (ties: lower shard number).
const shards = Array.from({ length: total }, () => ({ load: 0, files: [] }));
for (const file of [...files].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
  const target = shards.reduce((best, s) => (s.load < best.load ? s : best), shards[0]);
  target.files.push(file);
  target.load += weight(file);
}

const assigned = shards.flatMap((s) => s.files);
const missing = files.filter((f) => !assigned.includes(f));
const twice = assigned.filter((f, i) => assigned.indexOf(f) !== i);
if (missing.length || twice.length || assigned.length !== files.length) {
  console.error(
    `e2e shard split is wrong: missing ${missing.join(', ') || 'none'}; on two shards ${twice.join(', ') || 'none'}`,
  );
  process.exit(1);
}

shards.forEach((s, i) =>
  console.error(
    `shard ${i + 1}/${total}: ${s.files.length} files, about ${Math.round(s.load)} s of tests`,
  ),
);
const mine = shards[shard - 1].files;
fs.writeFileSync(outFile, mine.join('\n') + '\n');
console.log(mine.join('\n'));
