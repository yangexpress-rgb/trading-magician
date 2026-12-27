/**
 * What the Studio's market store says when a back test ends before a ticker's present share began to
 * trade (a merger's new company, a reverse split's new share), though an earlier share traded under
 * that ticker (N902). Alpaca answers such a request with the earlier share; the store, which asked
 * for the whole history at once, has none of its daily bars. The app looks for these words and
 * sends the run to Railway, so they must not change.
 */
export const EARLIER_SHARE_TEXT = 'only an earlier share traded under this ticker then';

/** Whether a Studio back test ended only because Railway alone can read an earlier share. */
export const readsEarlierShare = (message: string): boolean => message.includes(EARLIER_SHARE_TEXT);
