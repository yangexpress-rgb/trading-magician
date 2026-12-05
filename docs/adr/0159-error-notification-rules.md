# ADR 0159: Error and notification rules, entry hold and incident event history

- **Status:** accepted
- **Date:** 2026-12-05
- **Design refs:** N605–N608. Error & notification rules brief v0.2 (Yong, 2026-12-05, FOR BUILD;
  Drive 1eqhzu2OpOD1wzYcHv5zSUZib1KmoP3NJ) §10 step 2; step 0 inventory approved 2026-12-05 with
  decisions D1–D6 as recommended. Supersedes the hardcoded `account_oversubscribed` alert (books
  over 125%, N467–N472).

## Context

Alerts and errors were hardcoded per behaviour. The brief makes each one a rule with a
Notification condition set and a Hard-error condition set, a stored state per subject, an entry
hold as the Hard-error consequence, and a full event history per incident. Step 2 builds the
mechanism and the seed rule only; the other conversions wait for step 5.

## Decision

1. **Rule shape** (`packages/domain/src/execution/alert-rules.ts`): a rule has `notify` and `hard`
   condition sets. Conditions in a set are ANDed (reading, `>`/`<`, number), with an optional
   `durationSec` ("held for N s"). Hard wins over Notification. Consequence is `hold_entries` or
   `pause_runs`; `autoClose` is per rule. Readings: Books %, Invested %, Reserved % (offered, not
   in the seed rule).
2. **Readings** (`packages/db/src/alert-rules.ts` `accountReadings`): Books % = active (not
   stopped) runs' current book equity ÷ broker equity; Invested % = (|long market value| + |short
   market value|) ÷ broker equity (the Accounts card Exposure); Reserved % = options reserve ÷
   equity. Broker figures older than 10 min in session / 30 min outside make every reading
   unknown: the rule is skipped and nothing changes.
3. **Seed rule 1.1 "Books over the account"** (`books_over_account`, per account): Notification
   when Invested > 50% and Books > 200%; Hard error when Invested > 80% and Books > 150%; consequence
   hold entries; no auto-close. Seeded per person on first evaluation (`ensureSeedRules`).
4. **Evaluation** runs where the old oversubscribed check ran: after each broker-figures poll in
   `evaluateAccountAlerts`. `ruleStep` is pure; it opens, escalates (Notification → Hard on the same
   incident), re-opens, or auto-closes. A dismissed Notification re-arms only after the band reads
   None on `REARM_EVALUATIONS` (2) evaluations in a row; escalation to Hard always opens.
5. **Tables** (migration 0152): `alert_rule` (per person, unique key), `alert_rule_state` (per rule
   and subject: band, state, last readings, skip reason) and `incident_event` (insert-only history:
   opened, escalated, dismissed, resolve_refused, resolved, reopened, auto_closed,
   closed_by_upgrade, paused, auto_resumed, retry_scheduled, gave_up, entries_held, note; each with
   actor, time, readings, note, optional dedupe key). `execution_incident` gains `rule_id`, `band`
   and `holds_entries`. Open `account_oversubscribed` incidents are closed by the migration with a
   `closed_by_upgrade` event.
6. **Entry hold** (N606): an open Hard incident with `holds_entries` holds the account. The check is
   a lookup (`accountEntryHold`), never an evaluation. Three places: Start (`runAccountFor` refuses
   with `account_held`), the worker's early check (`work.entryHold` → no new entry decisions, plus
   the `account_hold` risk check that refuses only orders adding exposure, so exits and covered
   calls pass), and at send (`entryHoldRefusal` in `submit`/`submitCombo` for entry intents not
   cleared by the risk check). Entry orders already working stay untouched; Resume is allowed. Hold
   refusals never count toward the repeated-rejects pause. One `entries_held` event per run per day.
7. **Resolve** (N607): resolving a Hard rule incident re-reads the account first and is refused
   while the hard set still holds; the refusal is recorded as `resolve_refused` with readings and
   the route answers 409. Resolving a Notification records `dismissed`.
8. **Log wiring** (N608, inventory 3.2, 3.3, 3.8, 3.11): pause incidents get `paused`,
   `retry_scheduled`, `auto_resumed` and `gave_up` events; a strategy daily-loss / drawdown stop is
   a run-scoped `strategy_loss_stop` log entry (no notification; D6), closed automatically when no
   longer hit; feed failover opens a per-person `feed_failover` entry with note events, closed when
   no route is on its fallback.

## Consequences

- `OVERSUBSCRIBED_RATIO` (125%) is gone; the seed rule's thresholds replace it.
- The Incidents page (step 3) and the Settings rules page (step 4) read these tables; until then the
  rules are seed-only and the history shows in the existing incident views.
