import { describe, expect, it } from 'vitest';
import { isPhoneAgent } from './phone-agent';

const h = (ua: string, mobile?: string) => ({
  get: (name: string) =>
    name === 'user-agent' ? ua : name === 'sec-ch-ua-mobile' ? (mobile ?? null) : null,
});

describe('isPhoneAgent', () => {
  it('knows an iPhone, including the installed app', () => {
    expect(
      isPhoneAgent(
        h(
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        ),
      ),
    ).toBe(true);
  });
  it('knows an Android phone by its client hint or user agent', () => {
    expect(isPhoneAgent(h('anything', '?1'))).toBe(true);
    expect(
      isPhoneAgent(
        h(
          'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36',
        ),
      ),
    ).toBe(true);
  });
  it('leaves desktops and iPads alone', () => {
    expect(
      isPhoneAgent(
        h(
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15',
        ),
      ),
    ).toBe(false);
    expect(
      isPhoneAgent(
        h('Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'),
      ),
    ).toBe(false);
    expect(
      isPhoneAgent(h('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0 Safari/537.36', '?0')),
    ).toBe(false);
  });
});
