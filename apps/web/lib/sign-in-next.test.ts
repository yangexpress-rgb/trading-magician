import { describe, expect, it } from 'vitest';
import { nextPath } from './sign-in-next';

describe('nextPath', () => {
  it('returns to the page asked for', () => {
    expect(nextPath('/execution/orders?strategy=abc', false)).toBe(
      '/execution/orders?strategy=abc',
    );
    expect(nextPath('/oauth/authorize?client_id=x', true)).toBe('/oauth/authorize?client_id=x');
  });
  it('lands phones on Home and desktops on the Lab', () => {
    expect(nextPath(null, true)).toBe('/home');
    expect(nextPath(null, false)).toBe('/strategy-lab');
  });
  it('never leaves the app or loops back to sign-in', () => {
    for (const bad of [
      '//evil.test/x',
      '/\\evil.test',
      'https://evil.test',
      'javascript:alert(1)',
      '/sign-in',
      '/sign-in?next=/x',
      '/api/v1/orders',
      '',
    ])
      expect(nextPath(bad, false)).toBe('/strategy-lab');
  });
});
