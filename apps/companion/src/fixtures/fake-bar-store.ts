/** A stand-in market store module for the back-test child process tests (N817). */
export async function openBarStore() {
  return {
    bars: {
      getBars: async () => {
        throw new Error('no bars in the fake store');
      },
    },
    // 1-minute bars for Pattern Lab (N916): `this` must be the store.
    minuteClose: 7,
    async minutes(this: { minuteClose: number }, _symbol: string, from: string) {
      const c = this.minuteClose;
      return [{ t: `${from}T14:30:00Z`, o: c, h: c, l: c, c, v: 1 }];
    },
    version: async () => ({ version: 3, dataThrough: '2026-12-21' }),
    close: async () => undefined,
  };
}
