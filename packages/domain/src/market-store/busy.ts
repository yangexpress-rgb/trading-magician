/**
 * What the Studio's market store says when a writer finds another one at work (a download or the
 * nightly update). The app looks for these words in a back test's failure (N851), and Studio
 * installs older than N851 say them too, so they must not change.
 */
export const STORE_BUSY_TEXT = 'Another backfill or update is running on this store';

/** Whether a Studio back test ended only because its store was busy, not for a fault of its own. */
export const storeWasBusy = (message: string): boolean => message.includes(STORE_BUSY_TEXT);
