import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SETUP_RULES } from '@tm/domain';
import {
  backupWarning,
  changeRows,
  dataRows,
  hostCards,
  jobRows,
  switchRows,
} from '@/lib/setup-view';
import { input } from '@/lib/setup-view.fixtures';
import { SetupView } from './setup-view';

/** Patterns › Setup (N909): a table on wide screens, cards on a phone, every row on both. */
describe('SetupView', () => {
  it('renders every section, as tables and as phone cards', () => {
    const i = input();
    const data = dataRows(i);
    const html = renderToStaticMarkup(
      <SetupView
        hosts={hostCards(i)}
        jobs={jobRows(i)}
        data={data}
        switches={switchRows(i)}
        changes={changeRows(i.state)}
        rules={SETUP_RULES}
        backupWarning={backupWarning(data)}
        reportAt={null}
        labUnreachable={false}
        locale="en-US"
        now={i.now.toISOString()}
      />,
    );
    for (const title of ['Where things run', 'Scheduled jobs', 'Data', 'Choices in force'])
      expect(html).toContain(title);
    expect(html).toContain('Pre-open outlook');
    expect(html).toContain('Trading days, 9:10 AM');
    // Each job once in the table and once as a card.
    expect(html.split('font-medium">Pre-open outlook<').length - 1).toBe(2);
    expect(html).toContain('sm:hidden');
    expect(html).toContain('The Studio has not sent its setup report yet');
    expect(html).not.toMatch(/\/Users\/|tma_/);
  });
});
