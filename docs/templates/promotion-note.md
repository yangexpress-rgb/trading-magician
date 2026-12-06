# Promotion note: `production` → `<commit>` (<date>)

One page per promotion (ADR 0170 B2). Attach it to the promotion PR's body. Yong reads this and
merges the PR; auto-merge stays off. No key, password or connection string goes in this note.

## What changed

- `production` moves from `<old commit>` to `<new commit>` (fast-forward; `<n>` commits).
- The changes in plain words, one line each, with their PRs.
- Migrations carried: `<none | Core 0NNN to 0NNN>`. With a migration, merge in the evening
  window only (after 8:15 PM New York).

## Soak evidence

- Install: the local install on Yong's Mac (`./tm status` shows `<new commit>`).
- Running that commit since: `<date and time, New York>` (an automatic or manual update; quote
  the update notification).
- At least one full trading day: open of `<day>` to the next morning's final close, with a clean
  worker log (`./tm logs worker`: no `error` or `fatal` lines since the update, or each one named
  here with why it is harmless).
- Soak waived? `<no | yes: Yong's words, quoted, with date>` (B5; only Yong can waive it).

## D4 evidence, per live strategy version

| Strategy | Version | Back test of this exact version (date, link, result) | Paper record (account, since, cycles, result) |
| -------- | ------- | ---------------------------------------------------- | --------------------------------------------- |
|          |         |                                                      |                                               |

## Eligibility (A4)

| Strategy | Version | Live eligibility (as the strategy page shows it) | Research-only inputs, if any |
| -------- | ------- | ------------------------------------------------ | ---------------------------- |
|          |         | Eligible                                         | none                         |

## Rollback

The previous commit is `<old commit>`. Reverting `production` to it needs only Yong's approval:
no soak and no window (B4). This note's author fills in the revert PR afterwards.
