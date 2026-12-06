# ADR 0169: Options-process exclusivity counts state machines, in both directions

- **Status:** accepted
- **Date:** 2026-12-06
- **Design refs:** N635; O276. Supersedes the wording of O276 in ADR 0126 ("one share-holding
  run per underlying per account"). Yong's decision on design doc v1.4 §25, 2026-12-06 ("change
  the check so state-machine runs count on both sides, as ADR 0126 intends").

## Context

ADR 0126 (O276) gave a Wheel its underlying on an account to itself: a Wheel infers assignments
from shares the broker holds that its book doesn't, so another run holding the same stock on the
same account would be mistaken for an assignment, or would see its shares called away. ADR 0127
made the Wheel the preset of an options process, and the check (`wheelAccountProblem`) was
written for any options process.

The 2026-12-06 documentation refresh found two gaps between the ADR and the code (design v1.4
§25):

- The check compared rules-form runs only. A state-machine run was skipped on both sides: Start
  did not call the check for a state machine, and a running state machine was not read when an
  options process started. (In practice the account split of ADR 0123, where options runs and
  stock/ETF runs never share an account, already refused both cases; the exclusivity rule itself
  did not.)
- ADR 0126 words the rule as "a second share-holding run", but the code refuses any active run
  that trades the stock, holding shares or not.

## Decision

- An options process (a Wheel or any other) must be the only active run trading its stock on its
  account, **state machines included, in both directions**: Start refuses a state machine whose
  states hold an options process's stock on that account, and refuses an options process on an
  account where an active state machine's states hold its stock.
- A state machine "trades" the instruments its states hold (`machine.states[].targets`); the
  instruments it only reads as signals (`trade.instrumentIds`) do not count, since it never
  orders them.
- The rule's wording is **"the only run trading its stock on the account"**, which is what the code
  enforced for rules-form runs; this ADR supersedes ADR 0126's "share-holding" wording.
- Code: `tradedInstruments` and `wheelAccountProblem` in `packages/db/src/options-trading.ts`;
  `startStrategy` in `packages/db/src/strategies.ts` now calls the check for both forms. Refusal
  reason `wheel_shared_stock`, words unchanged.

## Consequences

- The account split (ADR 0123) still refuses most of these cases first, with its own words; this
  rule now holds on its own if that split is ever relaxed.
- Runs already active are not stopped or changed; the check runs at Start.
- Test: worker `wheel-runtime.test.ts`, "counts state-machine runs on both sides (ADR 0169)".
