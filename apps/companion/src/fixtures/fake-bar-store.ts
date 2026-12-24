/** A stand-in market store module for the back-test child process tests (N817). */
export async function openBarStore() {
  return {
    bars: {
      getBars: async () => {
        throw new Error('no bars in the fake store');
      },
    },
    version: async () => ({ version: 3, dataThrough: '2026-12-21' }),
    close: async () => undefined,
  };
}
