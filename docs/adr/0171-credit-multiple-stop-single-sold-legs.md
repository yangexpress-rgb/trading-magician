# ADR 0171: The credit-multiple stop on single sold legs

- **Status:** accepted
- **Date:** 2026-12-07
- **Design refs:** N640; N565 (the stop, ADR 0154 item 3). Widens ADR 0154 item 3's scope
  ("on a sold set only"). Yong's request of 2026-12-06 ("extend the credit-multiple stop to
  single-leg sold blocks").

## Context

ADR 0154 item 3 (N565) added the block exit `optionStop`: a multiple M (above 1, up to 100)
that fires when a sold set's buy-back cost reaches M × the credit taken. It was gated to sold
sets in two places: validation refused it unless `isSoldSet(block)` (a set of two or more legs
with a sold leg), and the process editor showed the field only for such a set.

The exit itself was never set-specific. `blockExitDue` reads any position with `side: 'sell'`,
and both the paper runtime (`blockExits` in `apps/worker/src/wheel-runtime.ts`) and the
process back test (`process-engine.ts`, block exits on today's closes) already call it for
single-leg blocks, priced as the profit target reads them: mids on paper, closes in back tests.
So a cash-secured put, both Wheel blocks and a single sold call had no stop path only because
of the gate; their only loss exits were assignment and the time close.

## Decision

- `optionStop` is allowed on any block whose position is sold: a single Sell Put or Sell Call
  block, as well as a sold set as before (`isSoldBlock` in `packages/domain/src/strategy/process.ts`:
  an options block with a sold leg). Asset blocks still take no exits.
- A bought block still refuses it, with the same code `process_stop_not_sold_set`; its words now
  say "for a block that sells options" (they said "for a set that sells options").
- Semantics unchanged: fires when the buy-back cost reaches M × the credit (inclusive), a net
  loss of (M − 1) × credit; a single leg closes its contract as one order through the normal
  single-leg close path, and the block's Closed early transition follows. Back tests read it
  on daily closes and close at the next open, as sets do.
- Editor: the field shows for single sold blocks too, worded for one leg ("Stop when buying it
  back costs a multiple of the credit"; the hint "Fires when buying it back costs M × the credit
  taken…"). Sets keep their wording. Switching a single block to Buy drops a stop it held; a
  block that holds a stop it can no longer use (a set whose sold legs were switched to Buy)
  still shows the field, so the stop can be turned off where the validation error points.

## Consequences

- No schema change, no migration: saved definitions are untouched. Existing sold-set stops
  read exactly as before.
- Out of scope: a stop for bought blocks. A debit-based stop is a different rule and a
  separate decision.
- Tests: domain `process-option-stop.test.ts` ("credit-multiple stop on single sold legs
  (N640)"), backtest `process-engine.test.ts` ("the credit-multiple stop on a single sold put
  (N640)").
