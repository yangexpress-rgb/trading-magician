# ADR 0218: Where the app sends browser-style headers, and who allowed it

- **Status:** accepted
- **Date:** 2026-12-22
- **Design refs:** N803, N806. The owner's decisions of 2026-12-22 on three readers. Amends ADR 0140
  (CNN), ADR 0146 and ADR 0216 (Cboe's delayed quotes) and ADR 0152 (check 7).

## Context

Three readers named a browser in their User-Agent instead of the app. Each had its own history, and
nothing listed them together:

| Reader                                                      | Used for                                                                               | Permission                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cboe's delayed quotes (`packages/domain` `index-quotes.ts`) | The indices strip; since 2026-12-18 also the index outlook's closing quotes (ADR 0216) | The owner, 2026-12-02, for the strip (ADR 0146). The outlook reused the reader without a permission of its own. Kept by the owner on 2026-12-22 until the test below                                                                                                            |
| CNN's Fear & Greed (`packages/domain` `sentiment.ts`)       | The stored daily series                                                                | The owner, 2026-12-01 (ADR 0140). Kept on 2026-12-22                                                                                                                                                                                                                            |
| Yahoo's daily chart (companion `flow.ts`)                   | Check 7 of the flow signals' P1 report                                                 | None for Yahoo. The brief approved on 2026-12-03 asked for a comparison with "a consolidated (SIP) source" and named none; Yahoo was chosen in the build and named in ADR 0152 and in the P1 report, which the owner accepted that evening. Turned off by the owner, 2026-12-22 |

The owner's rule for Cboe's other files (2026-12-19) is no browser-style headers. The history files
follow it.

## Decision

1. **Cboe's delayed quotes keep the current reader for now**, so that the closing quotes are taken.
   On the evening of 2026-12-22 one request goes to the same address with the app's declared
   User-Agent and no browser headers. If it answers, a separate change moves every use to the
   declared reader, the strip included. If it does not, nothing changes and the owner decides.
2. **CNN's Fear & Greed stays as ADR 0140 allows.** It gets the same single test request. Nothing
   changes without the owner.
3. **The Yahoo read is removed**, with check 7 and its sample. No factor, metric, strategy or stored
   row ever read it, and `flow-report` was its only caller.
4. **A new reader names the app.** Browser-style headers need the owner's permission for that source
   and that use, with its date, in this table.
   A test reads every source file git tracks (TypeScript, JavaScript and Python; tests and docs left
   out) and fails if another file names a browser, or if any file reads Yahoo. Its one named
   exception is the Playwright configuration, which opens our own pages as a phone.
5. **No one-off reads of Yahoo either.** The volume-profile study's pre-check read Yahoo with a
   script outside the repository. The owner's rule of 2026-12-22 is that this is not repeated: the
   study's own data is the minute bars from Alpaca.

## Consequences

- **What the comparison was for.** Until 2026-12-05 the app's bars came from the IEX exchange alone.
  Check 7 measured how often that changed the flow-confirmed label against the whole market's
  volume: 5 of the 24 sampled days lost the label. The P1 report keeps the result.
- **What is lost.** The check cannot be run again. That matters little: the app's bars have come
  from the consolidated feed since 2026-12-05 (N609, ADR 0160), and the flow-signals study was
  closed on 2026-12-03 without a usable edge.
- `flow-report` still writes the fill state, the coverage and checks 6 and 8.

## Amendment 2026-12-22 (N806)

The test requests of decisions 1 and 2 were sent from the Mac on the evening of 2026-12-22. Each
named the app in its User-Agent and carried no browser headers.

| Request                                         | Answer                                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| CNN, the Fear & Greed address                   | 418, "You're a bot"                                                                                                                        |
| Cboe, `_SPX.json` on the delayed-quotes address | 307, a redirect, not followed                                                                                                              |
| Cboe, the same once more, following it once     | 307 to `https://cdn-api.cboe.com/api/global/delayed_quotes/quotes/_SPX.json`, which answered 403 with a Cloudflare block page and no quote |

1. **CNN is no longer read.** The reviewer recommended this to the owner on 2026-12-22, and it takes
   effect when the change is merged. The address and the browser headers are removed from the code, along
   with the `FNG_POLL` and `FNG_URL` settings, so no setting can start the read again. The job, its
   tests and their stand-in stay. The stored days stay, and every place that shows Fear & Greed
   shows the last one with its date; the Sentiment page and Settings › Data feeds say "Not
   updating". Strategies read the value as unknown once it is more than 3 trading days old, the
   existing rule. The test that lists the readers now also fails if any source file names CNN's
   site.
2. **Cboe is unchanged.** The declared request does not get the quotes, so decision 1 leaves the
   reader as it is and the choice with the owner: keep it by a dated permission for both uses, or
   turn it off (`INDEX_QUOTES=off`).

The reviewer asked for the second Cboe request the same evening. Cboe's delayed quotes are the one reader left that names a browser.

## Amendment 2026-12-24 (N833)

The owner chose to turn Cboe's delayed quotes off, on 2026-12-24.

1. **No reader names a browser any more.** The address, the browser headers and the `INDEX_QUOTES`
   and `INDEX_QUOTE_URL` settings are removed from the code, so no setting can start the read again.
   The test that lists the readers has no exception left except the Playwright configuration, and
   fails if any source file names the delayed-quotes address.
2. **The indices strip** shows SPX and NDX as estimates from SPY and QQQ in the session ("Estimate
   from SPY") and each index's last close otherwise. The VIX shows its last close all day: nothing
   stands in for it. The estimate's correction and its accuracy line (N695) needed the quotes and
   go with them, and so does today's range for the three.
3. **The index outlook** no longer gets closing quotes. The worker refuses the ML host's
   `index_quotes` request with the reason, and the host goes on with what it already did when the
   quotes were missing: the publishers' files, then the member rebuild for SPX and NDX. The evening
   snapshot has stopped, and a late VIX close is left out of the 09:10 run (ADR 0222, N832).

## Amendment 2026-12-28 (N936)

The owner chose, on 2026-12-28, to read CNN's Fear & Greed again with browser-style headers, on a
decision card in the thread "Fix stale Sentiment tab numbers": "Read CNN again (permit headers)".

| Reader                                                  | Used for                                              | Permission                                                      |
| ------------------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------- |
| CNN's Fear & Greed (`apps/worker/src/sentiment/cnn.ts`) | The stored daily series, the Sentiment tab, index FNG | The owner, 2026-12-28. Staging and own research only (ADR 0140) |

1. **The reader is back** with the address and the headers in one file, `cnn.ts`, the only source
   file besides the Playwright configuration that may name a browser or CNN's site. The test that
   lists the readers names it.
2. **`FNG_POLL=off`** stops the reader; it is on by default. `FNG_FAKE=true` still runs the job on
   the stand-in for tests.
3. **The missing days** (2026-12-23 onward) come in with the first evening poll, which stores every
   final day CNN lists that is not stored yet, with the time it was read as its known-at time.
   Stored days are never rewritten.
4. **The Sentiment page and Settings › Data feeds** say Behind or Too old again by the stored
   series' age, and the feed's health shows the last read's error, as before 2026-12-22.
5. Cboe's delayed quotes stay off: this permission is for CNN alone.
