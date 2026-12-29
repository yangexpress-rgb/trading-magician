# ADR 0238: 1-minute bars in back tests, paper and live

- **Status:** accepted (2026-12-29). The owner chose the design note at 11:52 New York and ruled at 11:57 that running strategies must cover it on paper and live. He said "yes, let's build this" at 11:59.
- **Date:** 2026-12-29
- **Design refs:** N945. Design doc §8.4, §16 and §19. Closes O135. Amends ADR 0063 (run interval), ADR 0196 (range per interval) and ADR 0223 (bar sizes the Studio's store serves to back tests).
- **Note:** Drive 1FyN4ifsrnvxark6UwIDFt2Vx2ncNzriCIrcdcScw78I (v0.2).

## Context

The builder offered 1-minute bars and 1-minute checks, but nothing loaded 1-minute bars.

- **Alpaca adapter:** asked for `5Min`, `30Min` (joined to hours) and `1Day` only.
- **Back tests:** stepped on 1d, 1h or 5m.
- **The Studio:** served 1d, 1h and 5m to back tests, although its store keeps 1-minute bars (5-minute and hourly ones are built from them).

The result was that a rule on 1-minute bars failed when it was loaded: S00507 v3's back tests stopped with "not 1m". It would have failed on paper too. Validation said nothing.

## Decision

1. **The adapter asks Alpaca for `1Min` bars.** Each is one regular-session minute, `[t, t + 1 min)`. Paper, live and Railway back tests all read through it. The Studio's store already answers `1Min`.
2. **Back tests gain a `1m` run interval.** A run steps on 1-minute bars when a rule reads 1-minute bars, or when Check Entry or Check Exit runs on 1-minute bars (every bar, 1st, 2nd or after the open) on a strategy that trades named instruments.
   - A group checked every minute that reads no 1-minute bars keeps 5-minute steps and the existing note.
   - Fills keep the model at the finer step: decide at a bar's end, fill at the next bar's open plus slippage. Flatten still closes at the session's last bar.
3. **Limits.**
   - A 1-minute run covers at most 1 year.
   - A group's 1-minute run tests at most 10 named members (`ONE_MINUTE_GROUP_MAX`), which keeps a run near a few hundred thousand bars.
4. **Routing.** The Studio serves 1-minute bars (`STUDIO_BARS`), so a 1-minute run goes to the Studio when the setting says so, read from its stored minutes. Railway can also load them from Alpaca, so there is no refusal there.
5. **Validation.** A new warning, `bars_unavailable`, fires when a rule reads 15- or 30-minute, 4-hour or weekly bars. No feed serves those, so back tests and runs can't read them. 1- and 5-minute, hourly and daily bars are served.
6. **Stops are unchanged.** The trailing, ATR and expected-move stops on a 1-minute Check Exit still read 5-minute closes (`stopInterval`), so the paper runs already going are unchanged. Moving them to 1-minute closes is a separate change.

## Consequences

- No running strategy reads 1-minute bars (they could not load), so paper requests and checks are unchanged for every running strategy.
  - A strategy that reads 1-minute bars asks again about once a minute: the cache has a 1-minute step and a 20-second grace.
  - That is far under Algo Trader Plus's 10,000 requests a minute.
- Back tests of strategies checked every minute, or at the 1st or 2nd 1-minute bar, now step on 1-minute bars. Their results can differ from earlier 5-minute runs, which were coarser than the rules.
- 1-minute back tests on the Studio need a companion restart onto this commit, which needs the owner's yes.
