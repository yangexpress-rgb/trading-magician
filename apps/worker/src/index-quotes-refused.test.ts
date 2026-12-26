import { expect, it } from 'vitest';
import { companionFetchAnswerer } from './companion-fetch';

/** An installed companion still asks for the closing quotes (N795); they are gone (N833, ADR 0218). */
it('refuses the closing quotes with the reason, to an admin too', async () => {
  const answer = companionFetchAnswerer({
    db: {} as never,
    history: () => ({}) as never,
    fundamentals: (async () => ({})) as never,
    members: async () => [],
    patternMembers: async () => ({ members: [], sessionMembers: [], from: '2020-01-01' }),
    isAdmin: async () => true,
  });
  await expect(answer('index_quotes', {}, 'u1')).rejects.toThrow(/no longer read \(ADR 0218\)/);
});
