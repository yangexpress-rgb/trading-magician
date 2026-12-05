# ADR 0162: Settings rules page, rule edit and audit

- **Status:** accepted
- **Date:** 2026-12-05
- **Design refs:** N612. Error & notification rules brief v0.2 (Yong, 2026-12-05, FOR BUILD;
  Drive 1eqhzu2OpOD1wzYcHv5zSUZib1KmoP3NJ) §3, §5, §10 step 4, check 7; step 3 accepted
  2026-12-05. Builds on ADR 0159 and ADR 0161.

## Context

Step 2 stored each person's rules as data and step 3 made incidents readable. The brief asks for a
settings page where a person reads and edits their rules in plain language, sees the behaviours
that stay in code as read-only built-ins, and every edit is audit-logged and judged at once.

## Decision

1. **Settings › Errors and notifications** (`/settings/rules`) lists the person's rules: name, what
   it is, what it watches, the Notification and Hard-error conditions as sentences, the consequence
   and auto-close, and a link to its open incidents in the log.
2. **Edit** opens in place: name, description, On, each band (use it or not; up to 4 conditions on
   Books %, Invested % or Reserved %, each "over"/"under" a percent; "held for at least" minutes),
   a live sentence preview, the Hard-error consequence (hold entries or pause runs) and auto-close.
   Where each reading comes from is under an Advanced section. Thresholds that come from strategy
   or account settings (D5) are not rule fields and stay where they are set.
3. **Saving** (`PATCH /api/v1/alert-rules/{id}`, `updateRule`) changes future evaluations only: an
   open incident keeps its band, summary and readings. The audit log records `alert_rule.updated`
   with the rule before and after. Account rules are then judged at once (§5) for each of the
   person's active accounts from the latest stored broker figures; the rule's auto-close decides an
   open band that no longer matches, as on any poll.
4. **Built-in rules** (group 3 of the step 0 inventory, 11 behaviours) are listed read-only with
   their fixed terms in words (`BUILT_IN_RULES`, `packages/domain/src/execution/built-in-rules.ts`).
5. **Incident history readings for the retired rule:** events copied by migration 0152 hold the
   125% rule's readings `{ratio, books, equity}`. With no rule to word them they showed "—"; they now
   read e.g. "127% books ($129,422 of $102,216 equity)", in the detail's history and the row.

## Consequences

- No migration: rules, audit events and incident events already exist.
- A new Settings tab, so the Settings desktop baseline and its role tree change.
