# ADR 0178: The Alpaca request budget follows the limit Alpaca reports

- **Status:** accepted
- **Date:** 2026-12-09
- **Design refs:** Yong's ask 2026-12-09 ("check any data we can get from alpaca but we haven't
  leveraged yet", then "yes please start"); review "Alpaca Plus data not yet used" (Drive,
  2026-12-09), item 1; N658. Amends ADR 0052 and ADR 0123; follows ADR 0160 (Algo Trader Plus).

## Context

ADR 0052 sized each key's request budget for Alpaca's free plan: 200 requests a minute, 80 kept
for foreground work, at most 60 background and 40 options requests a minute. Since 2026-12-05
the app's key is on Algo Trader Plus (ADR 0160), whose market-data limit is 10,000 a minute; the
trading API stays at 200 on every plan. Members' own keys may still be on the free plan. The
budget also counted market data and trading in one minute, though Alpaca limits them apart.

## Decision

1. **Two minutes per key.** Market-data requests count in the key's data minute
   (`dataBucket(keyId)`), trading requests in its trading minute. A 429 holds back only the
   minute it came from.
2. **Learn the limit from replies.** Every Alpaca reply carries `X-RateLimit-Limit`. The client
   passes it to the budget (`learnLimit`). When it is above the default 200, every share of that
   minute (total, background, options, both reserves, the background floor) grows in proportion,
   sized to 90% of the reported limit: for 10,000, 9,000 a minute in all, 2,700 background,
   1,800 options. A missing header, the free plan's 200 or anything lower keeps the defaults; the
   budget never shrinks below them. No setting is needed per key, and a member's free key stays
   at 200 on its own.
3. **Visible.** The once-a-minute `alpaca.traffic` log adds `dataLimit` (the reported data limit)
   for each key that reported one, so staging shows which keys run on the larger budget.

## Consequences

- The options recording, history rebuilds, option quotes and 5-minute back-test bar loads on the
  app's key no longer wait behind the free plan's shares.
- Foreground requests were never held by the budget and still are not.
- Background trading requests (option contract lists) keep the 200-a-minute trading shares.
- The Track B and extended-hours fetches are paced by the Local Companion (90 calls a minute, ADR 0153) and the cloud's companion limit, not by this budget, so they do not speed up from this
  change alone.
