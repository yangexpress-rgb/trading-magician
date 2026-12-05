# ADR 0161: The incident log and resolve flow

- **Status:** accepted
- **Date:** 2026-12-05
- **Design refs:** N610, N611. Error & notification rules brief v0.2 (Yong, 2026-12-05, FOR BUILD;
  Drive 1eqhzu2OpOD1wzYcHv5zSUZib1KmoP3NJ) §7 and §5, §10 step 3; step 2 accepted 2026-12-05.
  Builds on ADR 0159.

## Context

Incidents were stored but only open ones were shown, in the Execution banner. Step 2 added rules,
an event history per incident and the refused Hard-error resolve. The brief asks for a page that
keeps every incident and its history readable, with resolve from both the banner and the log.

## Decision

1. **Execution › Incidents** is a fifth Execution tab (`/execution/incidents`), also under More on
   phones. It lists every incident, open ones first and then history, newest first in each
   (`listIncidentLog`, `packages/db/src/incident-log.ts`), from the first stored incident: older
   kinds are included.
2. **Columns** (list `execution.incidents`, saved layouts, header filters in the address under
   `in.`): Incident (the rule's name or the kind's title), Band, Status, Account, Scope (Account,
   Run: strategy, or System), Opened, Readings, Closed, Closed by; Rule, Summary and Resolution note
   shipped hidden. Status is Open, Escalated, Resolved, Dismissed, Auto-closed or Closed by upgrade,
   from the incident's last closing event (older rows: by who closed them). The bar's Account, Type
   and Strategy filters apply to it too.
3. **Up to 2,000 incidents load**, newest first after the open ones; header filters and sorts work on
   those. The note under the list says when more are stored.
4. **Detail** (a dialog, from a row or from History beside each banner incident): the rule's
   Notification and Hard-error conditions as sentences, its consequence and auto-close; the whole
   event history (when, what, by, readings in words, note). An incident older than the event
   history (N607) shows its opened and closed steps from its own row.
5. **Resolve** from the detail and from the banner, with an optional note. It follows ADR 0159 item
   7: a Hard error is refused while its hard set still holds; the refusal shows the readings and
   appears in the history at once. Price incidents (`stale_data`) still close only on their own.
6. **The banner's count** ("1 open incident") links to the tab filtered to Open and Escalated.
7. **Rules evaluate at once after a run starts or stops** on the account (N611, §5), from the stored
   broker figures (`evaluateAccountRulesNow`), not only after the next poll.

## Consequences

- The three Execution desktop baselines change (one more tab).
- Rule edits (step 4) will add their own immediate evaluation and audit entries.
