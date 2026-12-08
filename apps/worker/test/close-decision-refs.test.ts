import { decideDay, machineView, walkMachineConditions } from '@tm/domain';
import { dayResolver, regimeWalk, S, workedExample } from '@tm/domain/machine-fixtures';
import { describe, expect, it } from 'vitest';
import { closeDecision } from '../src/machine-runtime';

/**
 * N654: a close reading keeps every row a tested row's rule refers to, so a
 * reference ("rule of row 13") can show its conditions and values, also when
 * that row sits below the deciding row and was not tested in order.
 */
describe('closeDecision keeps rows read by reference (N654)', () => {
  const def = workedExample();
  const rows = new Map(def.machine.rows.map((r) => [r.id, r]));
  const at = dayResolver(regimeWalk(600));

  it('every reference in a tested row has that row read at the same close', () => {
    let sawRefBelow = false;
    for (let day = 260; day < 600; day += 7) {
      const resolver = at(day) as never;
      const v = machineView({ stateId: S.DEFEND, on: '2015-01-01' }, [], '2016-09-01');
      const decision = decideDay(def.machine, v, resolver);
      const d = closeDecision(def.machine, { on: '2016-09-01', v, decision }, resolver, rows);
      const tested = d.rows.filter((r) => !r.ref);
      const byId = new Map(d.rows.map((r) => [r.rowId, r]));
      // Rows read by reference come after the rows tested in order.
      expect(d.rows.slice(0, tested.length).every((r) => !r.ref)).toBe(true);
      for (const r of d.rows) {
        const cond = rows.get(r.rowId)?.condition;
        if (!cond) continue;
        for (const n of walkMachineConditions(cond))
          if (n.kind === 'row_ref') expect(byId.has(n.rowId)).toBe(true);
      }
      if (d.rows.some((r) => r.ref)) sawRefBelow = true;
    }
    expect(sawRefBelow).toBe(true);
  });
});
