# ADR 0246: No Alpaca market data for AI tools

- **Status:** accepted (2026-12-31). Owner's decisions of 2026-12-30 (New York evening): "Block Alpaca data for both", back test results as "whole-run percentages only", "no positions at all", and Claude's own reads for studies, diagnosis and the outlook unchanged.
- **Date:** 2026-12-31
- **Design refs:** N964. Amends ADR 0092 (agent connections and MCP), ADR 0093 to 0095 (Ask AI panel) and N778 (live reads).

## Context

Every price in the app comes from Alpaca under the owner's Algo Trader Plus subscription: stock bars and quotes (SIP), option bars and chains (OPRA), and the Mac Studio's market store, which Alpaca alone feeds (ADR 0223). Paper fills are priced at Alpaca's quotes. Alpaca's Market Data MSA §9(i) limits the use of Market Data with AI tools. The owner removed the question about it from his letter to Alpaca and chose instead that the app's AI tools stop reading Alpaca data.

The MCP connection (ADR 0092) and the Ask AI chat (ADR 0094) run the same tool list, `AGENT_TOOLS`, and the Ask AI panel could send a page's text, which shows prices.

## Decision

1. **Allow-lists, not deny-lists.** Results built from market data go out only through `apps/web/lib/server/agents/no-market-data.ts`. A field added to a result later stays out until it is named there.
2. **Back tests**: status, inputs, where they ran, provenance, outcome, warning codes and counts, cycle counts, and whole-run percentages and counts (net and gross return %, max drawdown %, win rate %, average exposure %, cycles, orders, fills; per trade: closed trades, average return % and median hold days), and `vsSpy`, the trades less SPY over the same days in % a trade. No prices, dollar amounts, profit factor, Sharpe, cycle rows, legs, Why-line values, equity curve, the full comparison with the market, or data versions.
3. **Holdings**: `get_positions`, `list_orders` and `list_fills` leave the list, and `screen_stocks` with them. `get_strategy_performance` gives completed cycles, wins, losses, win rate % and average return %, with no open positions, open-cycle count or amounts. `get_paper_accounts` gives no equity; `get_reconciliation` only whether a close was flagged and whether it is final. The start checklist's budget line names no amounts.
4. **Screens**: an Ask AI screen is its address, title, heading, focus and filters; the panel no longer captures page text, the request schemas drop a `text` field, and `get_screen_context` drops one from snapshots saved before.
5. **Saying so**: tool descriptions, the MCP `instructions`, the chat's system prompt and Admin › AI agents say that prices, positions, orders and fills come from Alpaca market data, which is not shared with AI tools, and that the app shows them; results carry a `withheld` line.
6. **Out of scope**: Claude's own reads on the Mac Studio and in the database for studies, diagnosis and the outlook stay as they are (owner, 2026-12-30).

## Consequences

- An agent can still build strategies, run back tests and tell whether one did well in whole-run terms, but cannot explain a single trade, quote a price or say what an account holds; it points to the page in the app.
- Removing four tools changes the pinned tool list (N264) and the tool contracts (N789).
- If Alpaca later confirms in writing that a use is allowed, a field can be added back by naming it in the allow-list.
