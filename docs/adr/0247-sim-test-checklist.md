# ADR 0247: the SIM test checklist, run by the app on the owner's request

- **Status:** accepted (2026-12-31). Agreed TradeStation design v5 (Drive 1GH_hlahAtwWi1-FXmRwRceAljTQYUkcT), section 5 step 3 and section 6 item 2: "the simulator test checklist has passed" before a strategy's first live order. The checklist is Q4 of the round 2 review (Drive 1rEcG7TiL2PYX89glsA_nUA-YlkOoCXcfdYiMAorwiYc).
- **Date:** 2026-12-31
- **Design refs:** N965. Builds on ADR 0240 (sign-in), ADR 0242 (SIM orders).

## Context

The checklist's questions can only be answered by TradeStation's SIM itself, once the owner has a SIM key and has signed in. The owner should not have to run anything by hand, and no key or token may pass through chat, documents, logs or commits.

## Decision

1. **A button, not a script.** Settings › Trading platforms shows "Run the SIM checklist" on a signed-in TradeStation SIM platform. It asks for a run (`sim_checklist_run`, migration 0215, the owner's rows only); one run waits or runs per platform at a time.
2. **The worker runs it** in the regular session, not in the last 15 minutes, on the platform's first SIM account, with its own small share of the request budget. A definer function (`claim_sim_checklist`) claims only runs on TradeStation platforms whose environment is paper, and the runner refuses a client that is not for the SIM address.
3. **What it does,** each step saved as it goes: lists the SIM accounts; reads the account list at the live address with the SIM sign-in (counts only: does SIM sign-in open live?); reads a SPY quote; places a one-share limit buy at 80% of the last price and says whether it waited or filled at once; replaces its price and says whether the OrderID stayed; cancels it; buys one share at market; checks the position; sells back what it bought; compares cash before and after.
4. **Not run, with the reason shown:** OrderConfirmID questions (the app sends none; it keeps send records), multi-leg and option valuation (options come later), at-open prices (DAY regular-session orders only), symbols without data entitlement and SIM resets (by hand, once).
5. **It ends flat.** If the sell back fails, the run stops and says how many shares to sell by hand. Its orders are not linked to send records, so they show as orders the app did not make, like the owner's own.
6. The page says "simulated fills (instant)"; no account number is stored whole.

## Consequences

- The checklist needs the keys; until the transfer to TradeStation completes it cannot run on staging. It is tested against a stateful fake SIM (apps/worker/test/fake-tradestation-sim.ts).
- Its orders do not count as the simulator check of ADR 0245: that check wants a strategy's own SIM order on the new code.
