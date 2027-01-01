# ADR 0255: The night update in two parts, and no weekly full chain copy

- **Status:** accepted (2027-01-01). Design "Pattern Lab without waiting for the option steps" v1.0 (agreed by Yong 2027-01-01, Drive 1ybL-yB3FLOLwQK0OxwQ61eV5yf0YGn2t0pxtVk8aLzM).
- **Date:** 2027-01-01
- **Design refs:** N991, N992. Amends ADR 0223 decision 7 (N818).

## Context

Pattern Lab's copy and its 1-hour, 5-minute and 1-minute bars start when the store's night update has finished. Of that update's 70 minutes, the stock prices take about 20 and the options about 50, and Pattern Lab reads no options. Every seventh night the recorded option chains were pulled whole: 87 minutes on 2027-01-01 (12,946 underlying-days, 16.3 million contracts), 55 on 2026-12-24.

The whole pull was there for what a changed pull cannot see: an older chain changed without a stamp, or deleted. Railway's own late fills stop after 10 days, which changed pulls resend. Its deletions are the retention of raw chains (90 days, ADR 0115), and the whole pull removed from the store whatever it did not list: from the first chain turning 90 days old it would have deleted the only copy left.

## Decision

1. **Stock prices first (N992).** The update ends with the price check, without the options. The options (contracts, daily and opening bars, recorded chains) follow in the same tick as a store version of their own: kind `backfill`, dataset `night-options`, because Pattern Lab's copy waits while an `update` runs. They have their own three tries; a failed part makes that version `failed`, and the prices' version stands.
2. **Count, don't copy (N991).** `core_mirror` gets the dataset `option_chain_days`: contracts and newest recording time per underlying and day. Every 7 days the store compares it with its own and pulls only the days that differ (`option_chains` with `days`).
3. **Nothing is taken away.** A day Railway no longer lists stays in the store, after a whole pull too (`mirror-chains --full`).
4. Patterns › Setup shows the options as a job of their own. The late alert at 6:00 AM still follows the prices, which the outlook reads.

## Consequences

- Pattern Lab's copy can start about 50 minutes earlier on a usual night and about two hours earlier on a seventh. Measured after the first nights.
- Back tests with options get the newest day when they did before; those on stocks about 50 minutes sooner.
- The options are written while Pattern Lab copies and lays out its bars.
- A correction made by hand on Railway to a chain older than 10 days that keeps both its count and its recording time is not seen; `mirror-chains --full` brings it.
- Going back: the store's former commit. Its code would pull the chains whole again 7 days after the last count, and delete what Railway no longer has: from about February 2027 on, don't let it reach that night.
