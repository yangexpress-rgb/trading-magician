# ADR 0242: TradeStation orders, with a send record for each one

- **Status:** accepted (2026-12-31). Step 3 of the agreed TradeStation design (v5, Drive 1GH_hlahAtwWi1-FXmRwRceAljTQYUkcT): SIM stocks.
- **Date:** 2026-12-31
- **Design refs:** N959. Builds on ADR 0240 (Connect) and ADR 0241 (live service and dry runs).

## Context

TradeStation keeps no client order id. If the answer to a placed order is lost, nothing at TradeStation says which of the app's orders it was, and sending again could buy twice. TradeStation also reports each order's running totals (quantity filled, average price), not single fills.

## Decision

1. **A send record per order** (`broker_send`, migration 0213). The adapter writes it in its own committed transaction before the order leaves (`sending`), and links TradeStation's OrderID after (`sent`). A refusal is kept with TradeStation's reason (`refused`), and a request that never left (no sign-in, budget full, 429, a refused token) is `not_sent` and may go again.
2. **No second send.** The same client order id again returns the linked order. A record still `sending` means the answer was lost: the next try looks among the account's orders for one with the same symbol, side and quantity, opened after the record and linked to nothing else. Exactly one is linked; none or several hold the order, and it is never sent again. (The safeguards step turns a hold into an incident the owner clears.)
3. **Fills from running totals.** A new fill is TradeStation's total less what the app already recorded on that order, named by the total, so reading the same order twice never counts it twice.
4. **What is sent.** Stocks and ETFs, whole shares, market and limit, DAY in the regular session, buy and sell; no short stock. Spending reads CashBalance; buying power is shown, never used.
5. **The owner's own orders** (no send record) are not reported as the app's; they are listed among open orders with no client order id. The safeguards step labels them.
6. **Sign-in on every route.** Runs, valuations and broker figures open a TradeStation account through the owner's sign-in (the same sessions as the platform checks). Live accounts are still reached only by the live service and only with the live switch on (ADR 0241).

## Consequences

- A strategy can run on a TradeStation SIM account like on Alpaca paper.
- A send whose answer is lost and that TradeStation never shows stays held until the safeguards step adds the owner's release.
