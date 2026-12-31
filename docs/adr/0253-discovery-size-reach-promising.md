# ADR 0253: Size and reach for event runs, and the "promising" label

- **Status:** accepted (2026-12-31). Discovery value design v2 (agreed 2026-12-31, Drive 1yXJCHabKr2RVJpOFghv8YmmFO5cBU5ef), build B4 and decision 2.
- **Date:** 2026-12-31
- **Design refs:** N983. Builds on ADR 0248 (discovery after an event, saved events N974) and ADR 0250 (rise, fall or either, N980).

## Context

An event run said whether the difference passed, not how large a difference it could have confirmed: a run with 40 events and one with 40,000 read the same. Decision 2 also fixes a label, "promising", before any run: it never enters the verdict, nothing acts on it, and a promising event is saved for the forward record by itself (the forward record adds no try).

## Decision

1. **Smallest confirmable difference.** Each yardstick carries `smallest: { rise, fall }`: the shuffled copies' 95th (5th) percentile, never past zero, in the difference's own units. Where the figure is a t value (each stock), the bar times the standard error (difference / t). The run page writes "the smallest difference this run could have confirmed" beside each difference, on the side tested.
2. **Promising** (`screen.promising`, the side): on the side tested (either side for "either"), (a) the difference is on that side of zero against both yardsticks; (b) both figures are beyond the shuffled copies' 80th percentile on that side (the 20th for a fall); (c) the difference against the first yardstick was on that side in more than half of the event's years. Claude Code read "the event's move" in (c) as that difference, the figure the verdict judges, rather than the raw move, which is positive in most years after any event. A run that holds up is not called promising. The run page shows a "Promising" badge under the verdict, with what it means.
3. **Saved by itself.** When the ML host reports a promising run, the cloud saves its event as the admin who asked for the run (Core migration 0217, `lab_save_promising_event`), with the same definition a save by hand writes. An event saved by hand is kept; a failure leaves the run's result in place.

## Consequences

- Runs before N983 carry neither field; they are not rewritten.
- The 80th and 20th percentiles come from the same shuffled copies as the bars; nothing new is drawn.
