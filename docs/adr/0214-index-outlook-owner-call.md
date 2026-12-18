# ADR 0214: Daily index outlook: shared definitions and the owner's pre-open call

- **Status:** accepted; amended by ADR 0215 (a call may be replaced until the open, the last entry is scored; the app scores what it holds)
- **Date:** 2026-12-18
- **Design refs:** N793. Spec `docs/ml/ml_index_outlook_spec_v1.md` (Yong's daily index outlook
  spec v1.4 with his 2026-12-18 readings 1–24), §6b and §11. Builds on ADR 0205 (Pattern Lab),
  ADR 0208 (commitments stamped by the server), ADR 0210 (raw data stays on the Mac) and ADR 0213
  (Pattern Lab cards).

## Context

The index outlook predicts, for SPX and NDX, whether the day closes up, frozen before the open and
scored after the close. Yong wants to test his own read against it: a call entered before the open,
frozen, and scored the same way (spec §6b). Phase 1 runs the live jobs with baselines, setups and
his calls before any model exists. The calls are entered in the web app, which is the only app Yong
uses; the daily record lives on the ML host.

## Decision

1. **One definition of the series.** `packages/domain/src/lab/index-outlook.ts` names the six
   series (`index-v1-{spx,ndx}-{cc,oc,co}`; the overnight `co` series is predicted in the close
   snapshot only, reading 24), the two snapshots and the tiers, for the app and the ML host alike.
2. **The call is a Core row, written once.** `index_outlook_call` (Core migration 0185): session
   day, index, direction, confidence (55, 60, 65, 70, 75 or 80), reason, the server's time, who.
   One call per index and session.
   - A trigger stamps `entered_at` with the server's clock and refuses a call at or after that
     session's 09:30 New York open, whatever the caller sends.
   - A second trigger refuses every change and delete (only a deleted account's name is let go).
   - Only `index_outlook_record_call`, which checks again that the caller is an admin, writes it
     from the app. Everyone signed in may read the calls.
3. **When a call may be entered.** For the next session to open, from the close of the session
   before it until its open (`outlookCallWindow`). During a session there is nothing to call. The
   app checks the trading calendar; the database holds the hard 09:30 line.
4. **Tiers of a call.** 75% and up is Strong (spec §10a); 60–70% Lean; 55% No edge.
5. **The ML host asks for the calls.** A new companion fetch kind, `index_outlook_calls`
   (`{ from }`), answers every call from a session on, to an admin's pairing only. The host keeps
   them in its daily record and scores them; the app never scores.
6. **The card.** Pattern Lab opens with "Index outlook": the frozen calls for the next session, the
   form for an admin while the window is open, and a line saying the model's numbers follow when the
   daily runs are live. Information only; nothing places orders.

## Consequences

- A call cannot be corrected after a slip of the hand. That is the point: it is scored as entered.
- A call "noted afterwards" (the 2026-12-17 read) cannot go in this table and stays in the report,
  unscored.
- The daily jobs, the record, its backup and the model's numbers on the card are separate changes
  (Phase 1 continues); they read the definitions and the calls added here.

## Alternatives considered

- **Keep the calls on the Mac.** Yong enters them in the web app, and the server's clock is the one
  a frozen call can be shown against; the Mac may be asleep before the open.
- **Let the app enforce 09:30 alone.** A database trigger holds the line for every writer.
