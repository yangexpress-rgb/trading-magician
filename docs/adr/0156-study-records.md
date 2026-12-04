# ADR 0156: Study records in Patterns, written only by two companion uploads

- **Status:** accepted
- **Date:** 2026-12-04
- **Design refs:** N568. Study records brief v0.2 (Yong, 2026-12-04; Drive
  1FOMwd51M6cx7GMq0yiXIUdn-3AFi1J99), §1–§10, decisions D1–D5 and STUDY-n numbering; Claude's
  review of v0.1 (Drive 1mLoilH-2bwvDuybsoRs2SVkjmn_SebkBzN37XbtylYc). Builds on ADR 0117 (the
  companion's push channel) and ADR 0115/0122 (the Research Store and the companion's data move).

## Context

Hypothesis tests with a pre-registered pass bar (flow-signals Phase 1 first) ended as chat reports
and Drive documents; the app kept no record that they ran. The brief asks for a permanent study
record on Research › Patterns whose bar is locked before the run and whose verdict is computed,
never typed.

## Decision

1. **Two tables, `study` and `study_result`**, in the Research Store (and, like every research
   table, in Core until a Research database is configured). Core migration 0148 also widens the
   `companion_push.kind` check; Research migration 0004 creates the tables there, and the
   companion's local store gets them from the same Research migrations (empty there).
2. **Exactly two upload types** on the existing channel (ADR 0117): `study_register` and
   `study_results`. The schemas are `StudyRegisterUpload` / `StudyResultsUpload` in
   `packages/domain/src/studies/schema.ts`: that schema is the study-file interface. The companion
   sends them with `tm-companion study-register <file>` and `study-results <file>`. There is no
   in-app editor and no second route.
3. **Registration lock.** The worker gives a new key the next STUDY-n and the cloud's own
   timestamp. A later register for the same key may only set Running; any change to the bar or the
   rest of the registration is refused. A database trigger (`study_guard`) refuses rewriting the
   number, key, title, registration, bar, timestamp or source, and refuses taking a finished study
   back to Registered or Running. A results row is written once (`study_result_guard`); a newer
   results upload only marks the older one superseded.
4. **Bar rules and verdict (§6.2).** A bar is scopes (horizons) × typed conditions — `threshold`
   (actual vs bound), `ratio` (numerator ÷ denominator vs bound; computed only when the denominator
   is above zero, since it is a share of it), `direction` (actual > 0) — combined `within` a scope
   (all/any) and `across` scopes (all/any). Inclusive comparisons forgive 1e-12 of float noise, as
   the study code does. A missing actual is "not computed" and never helps. A results upload is
   refused when the verdict, any per-condition flag, or any post-registration line's verdict that
   it states differs from the cloud's recomputation, or when it carries a bar that is not the
   locked one. Pages recompute every Met / Not met from the stored rows on each view.
5. **Cloud-resident only (§6.3).** `STUDY_TABLES` (`research.ts`) are in `CLOUD_ONLY_TABLES`
   (`companion-fetch.ts`), so `RESEARCH_EXPORT_TABLES` — the companion's data move and its
   `research_export` request schema — never include them. `tm-companion move-data --list` prints
   what the move copies and what stays in the cloud.
6. **Visibility.** Studies are shared research from the research producer (only the producer's
   companion may push, as for every push kind): the app role reads all rows, writes none. No
   row-level security, like `factor_coverage_report`.
7. **STUDY-1 backfill.** `backfillStudyOne`, run by `db:migrate` after the Research migrations,
   applies the STUDY-1 register and results uploads once through the same functions (lock and
   recomputation included), source "Backfill from the P2 report (brief v0.2 §7)". Its numbers are
   the P2 report's printed figures; the companion's unrounded short result file was not reachable
   from the build, and a later `study-results` upload from the companion can supersede them.
8. **Display.** Patterns shows a Studies section first (above New scan and Scans); each study has a
   page at `/research/patterns/studies/<n>` in the brief's §3 order. Outcomes read "Completed — Bar
   met" / "Completed — Bar not met"; no study surface says "Failed". The headline bar table stacks
   into rows at phone width.

## Consequences

- A study's bar cannot be changed after registration, by an upload or by hand.
- Adding a rule type means a schema change on both sides (domain package), which is the point: a
  new kind of bar is a design decision, not a free-text field.
- Studies are not per-member; a member-facing question would be decided separately (brief §10).
