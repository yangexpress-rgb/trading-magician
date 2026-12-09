# ADR 0184: Options exits judged at the touch, bounded close tries, set closes stay whole

- **Status:** accepted
- **Date:** 2026-12-09
- **Design refs:** Yong's defect report "S00085-ED exit retry loop" (2026-12-09), findings 1 to 4;
  finding 1 report (Drive, 2026-12-09); Yong's decision card "Pick how the sold-set profit target
  should read prices", option B (2026-12-09 16:01Z, corrected in words to B); N667 to N670.
  Supersedes N508's leg-by-leg fallback for a sold set whose close ended unfilled (ADR 0145).

## Context

On Dec 9 S00085-ED's put credit spread (a $0.71 credit) hit its 50% profit target at 9:30:42 ET.
The check had read the legs' **mids**: $0.26 to close. At the touch the same close cost about $1.78,
and the 55 put's quote was 38.8% of its mid wide. No spread or age test applied at decision time,
and nothing about the check was stored.

The one-order close was canceled at its 2-minute re-price (no current quote on a leg). After that,
the process bought back the **short leg alone** (N508). Each order was sent at its mid. At 120 s the
single-leg re-price met the 30% spread gate, so the app canceled the order. The next pass, about 5 s
later, placed it again. This repeated 41 times by 10:54, with no cap, no incident and no pause. The
cancel reason was the entry gate's sentence, "wasn't sent because…", although the order had been
sent. The broker sync then overwrote it with "Canceled at Alpaca".

## Decision

1. **Exit reading (N668).** On paper, an options block exit (a single contract, a bought leg set or
   a sold set) reads each leg's quote.
   - If any leg has no two-sided quote, or a quote older than 60 seconds, **nothing is judged** that
     pass. Any spread is allowed.
   - The **profit target** reads the cost to close at the touch: a short is bought back at the ask,
     a long is sold at the bid.
   - The **credit-multiple stop** keeps the mids, so a wide quote can't fire it early.
   - Back tests have one price per contract and are unchanged.
2. **Exit checks stored (N668).** Each check is a `trigger_event` row of phase `exit` on the cycle,
   with `values.kind = option_exit` and its lines: each exit's figures, any gate failure, and each
   leg's bid, ask, mid, spread and age.
   - It is stored when it fires, when its result changes, or 15 minutes after the last stored check
     for that block and unit (`state.options.exitChecks`).
   - The cycle's Exit checks list shows these lines with the time of the check.
3. **Bounded close tries (N667).** A close of an option contract or a sold set is tried at most
   **3 times a session** (`CLOSE_TRIES_PER_SESSION`). A try is a close order that ended this New
   York day with nothing filled.
   - After the third, the close waits for the next session.
   - One `close_blocked` incident opens for the run, naming the last try's recorded reason. It
     notifies as an app cancel and pauses nothing.
   - At the next session the exit is judged again; for a sold set, the `closing` state is cleared.
     When a close goes ahead again, the incident auto-closes.
   - Expiry-day closes (from 15:00) are never capped.
4. **Set closes stay whole (N669).** A sold set whose one-order close ended unfilled, with every leg
   still held, is tried again as **one order covering every leg**. Each try has its own client order
   id (`set-<block>-<unit>-try<n>`, stored as `closeTries`).
   - The short leg is never bought back alone.
   - Leg by leg, short legs first, remains only for a broken set (a leg assigned, O295) or a set
     whose legs are already partly closed. Each such order is marked `legs_short_first`.
5. **Cancel reasons (N670).** When the broker confirms a cancel that the app or a person asked for,
   the order record keeps who asked and why:
   - "Canceled by the app: …" for the app's own cancels.
   - The person's reason for theirs ("Canceled by you").
   - "Canceled at Alpaca" only when nobody here asked.

   A cancel at the re-price now says the order was sent: "not filled 120 seconds after it was
   sent, and not re-priced because its spread was 38.8% of the mid (the limit is 30%)".
   Records written before this change keep their old reason.

## Consequences

- A thin, wide market can no longer fire a profit target that a close can't realise. The target
  fires later or not at all on such strikes, and the set then runs to its expiry-day close.
- A close that can't fill costs at most 3 tries a session, plus one incident, instead of an order
  every 2 minutes.
- Migration 0164 adds `close_blocked` to `execution_incident_kind`.
