# ADR 0201: Bulk archive and restore of strategies

- **Status:** accepted
- **Date:** 2026-12-14
- **Design refs:** N726, N727. Yong's archive UX note v0.1 (Drive, 2026-12-14). Archiving itself
  (§7.3, C8) is unchanged.

## Context

Archive was only a per-row action in the Strategy Lab list. A cleanup of 174 never-run drafts took
174 clicks, and the strategy page had no Archive or Restore at all.

## Decision

1. **One call for many**: `POST /api/v1/strategies/archive` with `{ ids, archived }` (1 to 2,000
   ids) runs `setStrategiesArchived` in one transaction and answers `{ changed, skipped }`, each
   entry with the strategy's id, S number and name.
2. **Same meaning as one row.** Archive sets `archived_at`, Restore clears it, and the row version
   moves, exactly as `updateStrategy` does. A strategy that is actively executing is never archived:
   it is skipped with reason `running`, and the update itself repeats the check, so one started
   between the read and the write is still skipped. One running strategy never fails the rest.
   Strategies already in the asked state are skipped as `unchanged`; ids the member cannot see
   (another member's, deleted) as `not_found`, untouched.
3. **One audit record per strategy**, `strategy.updated` with `changed: ['archived']` (or
   `'unarchived'`) and `bulk: true`, so the Audit log reads as it does for row clicks.
4. **No row-version check per strategy.** A bulk action names strategies, not versions; archiving
   touches no rules, so a concurrent rename is not a conflict worth failing the batch for.
5. **The list's selection is the share selection widened**: every row can be ticked; only numbered
   rows count for Share selected. Select-all takes every row the filters keep, across pages, and a
   row a filter hides leaves the selection, so a bulk action only touches rows the list shows.

## Consequences

The strategy page's Archive (N726) still uses the single-strategy `PATCH`, with the page's row
version. No migration.
