# ADR 0239: The owner sets the Studio's job times on Patterns › Setup

- **Status:** accepted (2026-12-30). Yong asked to change the timing of the Studio's ongoing jobs himself ("I can switch to 2am, 3am, etc.") and to bundle jobs that depend on each other, so a dependent job's time can't be changed by accident. He said yes to the plan at 20:46 New York on Dec 29, with the outlook's run times locked.
- **Date:** 2026-12-30
- **Design refs:** N949. Amends ADR 0223 (the store's night from 22:00), N857 (the second read at 20:15), N906 (discovery runs side by side), N938 (the intraday refresh from 22:00 to 05:00).

## Context

On trading evenings the 20:15 second read of the session's daily bars marks 415 to 460 stocks as owing features, and every discovery run waits until their features and every day's ranks are done (lab-ready.ts), 25 to 50 minutes. Then the store's night update (22:00) and Pattern Lab's copy of it do the same. The owner wants his evenings for discovery and the jobs moved into the night. Their times were in code: a change took a pull request and a Studio restart.

## Decision

1. **One setting, `studio_timing`** (one row, migration 0210), in @tm/domain's `StudioTiming` shape: `eveningAt` (20:15), `nightAt` (22:00), `intradayUntil` (05:00), `discoverySlots` (4). No row reads as the defaults. Only `set_studio_timing`, by a platform admin, writes it. Each change is audited and noted in Setup's recent changes.
2. **Groups, one time each.** Evening prices = the second read, then daily features, then ranks. Night prices = the store's update (its price check inside), then Pattern Lab's copy and its features and ranks, then the intraday refresh. Discovery = runs side by side. The outlook's 9:10, 15:50 and 16:31 runs are not in the setting: its models learned from data taken at those times.
3. **Limits** (`timingProblems`, checked on the page and on save), from the Studio's measured times Dec 25 to 29: evening from 20:05 (after-hours ends at 20:00) and at least 60 minutes before the night (the copy follows the read, as it always has); night from 21:05 to 03:00 (worst case about 2 h 20 min plus a failed try, done before 08:15); the intraday refresh may start until at least 2 hours after the night's start and at most 07:30. Times are read from noon to noon, so 02:00 comes after 20:15.
4. **How the Studio takes it.** The hello's reply carries the setting. The companion keeps it in `studio-timing.json` in its folder and uses it from each job's next pass: no restart. The market store reads that file (it already reads the companion's folder, never writes it) for its night's start; its agent ticks every 5 minutes (it ticked every 30 until Dec 30 2026), so the update starts within 5 minutes of the time set. A failed try waits 30 minutes before the next, as the old tick did, and so does a repeat copy of the index histories after the update (the first goes at once); once the night's work is over the tick writes `night-settled.json` in the store's log folder and later ticks that night read only that file, without starting Postgres.
5. **After midnight.** The second read is counted in minutes from the session's close, so 02:00 is the next morning. The store files a night by the evening it began (`nightKey`), whatever its start, so moving the start never runs a night twice. The store_update_late alert is due at 06:00, or 3 hours after the night's start when later (at most 08:15). It counts any update finished from 20:00 the evening before, whatever the start set (amended Dec 30 2026: counting only from the start raised a false alarm at 6:00 AM, after the night's 22:21 update and the 5:32 AM move to 2:00 AM).
6. **No waiting in the night (amended Dec 30 2026).** From the evening read until 08:00 New York the companion's lab job does not sit out its ten minutes: while the night's copy from the store is awaited (inside the night, no copy applied since it began; `awaitingNightCopy`) it looks every minute and asks the store every minute instead of every half hour; while features are still owed after a pass that made headway it runs the next pass at once (`labNextMs`, the scheduler's `nextMs`). A pass that made none waits as before. In the day nothing changes. Measured Dec 28 to 30: 25 to 45 minutes from the store's end to ready data, most of it these waits.

## Consequences

- A run started in the evening begins at once on the features of the 16:05 read, as long as both groups are set after it.
- The 16:05 first read is not in the setting; it still makes runs wait 12 to 27 minutes after the close.
- The companion part goes live with the next companion restart; the store part with the next store code install. Until then the old times hold.
