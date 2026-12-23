# CI

`.github/workflows/ci.yml` runs on every pull request, every push to `main`,
once a day on `main` (07:17 UTC) and on demand. Brief: CI speed-up v0.1
(2026-12-01).

## The gate is the required check

Branch protection on `main` requires one check: **gate**. It needs every other
job, always runs, and fails if any job failed or was cancelled. The only
"not run" it accepts is a job its path filter turned off; a job skipped for
any other reason (for example because `changes` failed) fails the gate.

Never make a path-filtered job a required check: a skipped required check
blocks the merge forever.

## Which jobs run

`changes` lists the files the change touches (a pull request: its merge commit
against the base; a push: against the commit `main` was on before) and
`.github/scripts/ci-changes.sh` decides the filtered jobs. The daily and manual
runs, and any push whose previous commit can't be read, run everything.

| Job                                                  | Runs when                                                                                                                                                               |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check` (format, lint, typecheck, unit tests, build) | always                                                                                                                                                                  |
| `integration`                                        | always                                                                                                                                                                  |
| `secrets` (gitleaks, whole history)                  | always                                                                                                                                                                  |
| `gate`                                               | always                                                                                                                                                                  |
| `e2e`                                                | `apps/web/`, `apps/worker/`, `packages/` (web and worker import every package), or a shared file                                                                        |
| `scan` (image build, Trivy image + config)           | any `package.json`, any `Dockerfile*`, `.dockerignore`, `.trivyignore`, `docker-compose*.yml`, `deploy/`, `*.tf`, `apps/ml-trainer/requirements*.txt`, or a shared file |
| `ml-trainer`                                         | `apps/ml-trainer/`, `packages/{db,domain,backtest,broker,config,market-data}/` (the migrations it runs and the fixtures it reads), or a shared file                     |
| `audit`                                              | any `package.json`, or a shared file                                                                                                                                    |

Shared files run every filtered job: `package.json`, `pnpm-lock.yaml`,
`pnpm-workspace.yaml`, `.npmrc`, `.nvmrc`, `tsconfig.base.json`, `turbo.json`,
`.github/workflows/ci.yml` and `.github/scripts/ci-changes.sh`.

When a job starts reading new paths, add them to `ci-changes.sh` in the same
pull request. A filter may only ever be too wide, never too narrow.

## Speed

- `e2e` runs on 2 runners (3 until 2026-12-23: each extra shard repeats about 1.5
  minutes of setup and build, roughly 2,000 Actions minutes a month). `.github/scripts/e2e-shard.mjs` splits the spec
  files by measured time (throughput note v0.1 C4), longest first onto the
  least-loaded shard, using `apps/web/e2e/shard-timings.json` (median seconds
  per file); a new file counts as the median file until timed. The script
  checks every file lands on exactly one shard and hands the list to
  `playwright test --test-list`. To refresh the timings, take the
  `✓ … (12.3s)` lines from a few green e2e job logs, sum them per file, and
  write the medians to that file. Each shard uploads a
  blob report; when any shard fails, `e2e-report` merges them into one HTML
  report, uploaded as `playwright-report` as before.
- The Playwright browser download is cached per Playwright version
  (`~/.cache/ms-playwright`).
- `scan` builds the image with buildx and the GitHub Actions layer cache
  (`type=gha`): pushes to main write the cache, pull requests only read it
  (exporting costs about a minute). The daily and manual runs build with
  `--no-cache` so a cached `apt-get upgrade` layer can't hide newly fixed
  packages for more than a day.

## Throughput (note v0.1, 2026-12-02)

- **Superseded runs are cancelled on pull requests only.** A new push to a
  pull request cancels its earlier run. Pushes to `main`, the daily run and
  manual runs each run in a group of their own and are never cancelled.
- **A merge whose tree already passed isn't tested again.** When a pull
  request's gate passes, the gate job records the tree it tested (the merge
  with `main`) as a `ci/tested-tree` status on the pull request's head; a
  manual run on a branch records its own commit's tree. On a push to `main`,
  `changes` finds the pull request's head: the merge commit's second parent,
  or for a squash merge the head of the merged pull request GitHub links to
  the commit. If a `ci/tested-tree` status there names exactly the pushed
  tree, every job is skipped and the gate passes with "already passed". This
  is tree identity, not just "the head was tested": if `main` moved on
  between the pull request's run and its merge, the trees differ and the push
  run tests everything. Direct pushes, the daily run and manual runs on
  `main` always run everything.
- **Merge queue.** GitHub offers merge queues only for organization-owned
  repositories; this one belongs to a user account. Branch protection keeps
  "require branches to be up to date" off, so a pull request that is behind
  `main` but has no conflicts merges on its own green gate without a rebase.
  A pull request that conflicts with `main` (often the shared design doc and
  `docs/traceability.md`) still needs its branch updated by hand; no queue or
  automatic update can resolve a content conflict.

## Phone checks and desktop screenshots (mobile cockpit)

- Playwright has a `mobile` project (Chromium at 390 × 844, touch, phone
  pointer) for files under `apps/web/e2e/mobile/`; the `chromium` project
  skips them. The shard split covers every spec file in both projects.
- `e2e/mobile/no-sideways-scroll.ts` is the phone check 1 helper: it fails when
  the page or any element inside `main` (or the phone bar) scrolls sideways,
  not only when the page itself is too wide.
- `e2e/desktop/desktop-unchanged.spec.ts` compares nine main pages at
  1280 × 800 with the PNGs and role trees beside it, taken before any phone
  work. Phone-only parts carry `data-phone` and must not be on a desktop page.
  Numbers, dates, months and the test email are written the same way every
  run before the screenshot, and live figures are masked by box.
- The PNGs are Linux-only and must match the CI runner's fonts. When a desktop
  page changes on purpose, take `*-actual.png` from the failed run's
  `blob-report-N` artifact (or the merged `playwright-report`) and commit it
  with the reason in the PR body. Never regenerate them on a Mac.

## Guardrails

- No test is deleted, skipped or quarantined to make CI faster. Filtered is
  not removed (a job runs whenever a path it exercises changes); sharded is not
  reduced.
- Security scans keep blocking on new findings. Trivy and `pnpm audit`
  exceptions keep their existing pattern: a reviewed, justified entry in
  `.trivyignore` or `pnpm-workspace.yaml`, with Yong's OK.

## gitleaks: the one pre-approved exception

Yong pre-approved exactly one class of gitleaks finding (brief v0.1 §2.4,
2026-12-01): **flagged text that is an API payload field name** (the PR #320
class, for example the CNN Fear & Greed keys). For those, and only those:

1. Add one `.gitleaksignore` line per finding, by its exact fingerprint
   (`commit:file:rule:line`), in the same pull request.
2. List the fingerprints in the pull request description.

Never disable a rule, never add a path or wildcard ignore, never change the
gitleaks config. **Anything that could be a real credential** (a token, key,
password, connection string, or anything you're not sure about) is not covered:
it stops the line and goes to Yong before the pull request merges.
