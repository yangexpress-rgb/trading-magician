import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { type CopySource, NewStrategyButton } from './new-strategy';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {}, replace: () => {} }) }));

/** "Make a copy" (?copy=) opens the dialog for any strategy, or says why it can't. */

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const sources: CopySource[] = Array.from({ length: 281 }, (_, i) => ({
  id: `s${i}`,
  name: i === 275 ? 'XLE Wheel' : `Strategy ${i}`,
  labNumber: `S${String(i).padStart(5, '0')}`,
  description: '',
  archived: false,
}));

describe('Make a copy', () => {
  it('opens preset to a copy of a strategy far down the list', () => {
    const t = text(
      renderToStaticMarkup(<NewStrategyButton sources={sources} initialCopyFrom="s275" />),
    );
    expect(t).toContain('The copy starts as a new draft');
    expect(t).not.toContain('could not be found');
    expect(
      renderToStaticMarkup(<NewStrategyButton sources={sources} initialCopyFrom="s275" />),
    ).toContain('value="Copy of XLE Wheel"');
  });

  it('opens with an error when the strategy to copy is not there', () => {
    const t = text(
      renderToStaticMarkup(<NewStrategyButton sources={sources} initialCopyFrom="gone" />),
    );
    expect(t).toContain('The strategy to copy could not be found');
  });

  it('stays closed without ?copy=', () => {
    const t = text(renderToStaticMarkup(<NewStrategyButton sources={sources} />));
    expect(t).not.toContain('Start from');
  });
});
