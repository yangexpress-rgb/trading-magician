import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * N721: a tick box or radio button reacts only to its box and its own name.
 * A label that wraps one may not also hold a description line (a `block`
 * element, p or div): the label would then span the description's width and
 * a click beside the name would tick it. Use HintedCheck instead. Bordered
 * choice cards (`choice-card`) are the one exception.
 */
const ROOT = join(__dirname, '..');
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === 'node_modules' || e.name.startsWith('.')) return [];
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return /\.tsx$/.test(e.name) && !/\.test\.tsx$/.test(e.name) ? [p] : [];
  });

describe('tick box labels (N721)', () => {
  it('no label wraps a tick box together with a description line', () => {
    const offenders: string[] = [];
    for (const f of [...files(join(ROOT, 'app')), ...files(join(ROOT, 'components'))]) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/<label\b[\s\S]*?<\/label>/g)) {
        const body = m[0];
        if (!/type="(checkbox|radio)"/.test(body)) continue;
        if (body.slice(0, body.indexOf('<input')).includes('choice-card')) continue;
        const inside = body.slice(body.indexOf('>') + 1);
        if (/className="[^"]*\bblock\b/.test(inside) || /<(p|div)\b/.test(inside)) {
          const line = src.slice(0, m.index).split('\n').length;
          offenders.push(`${relative(ROOT, f)}:${line}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
