# ADR 0249: Read tools for Pattern Lab, discovery and the Patterns pages

- **Status:** accepted (2026-12-31). Owner's request of 2026-12-31: "please add access to you to the pattern lab and discovery results", read only, under N964's line.
- **Date:** 2026-12-31
- **Design refs:** N979. Builds on ADR 0092 (agent connections and MCP), ADR 0246 (N964, no Alpaca market data for AI tools), ADR 0205 and ADR 0248 (Pattern Lab, discovery after an event), N909 (Setup tab).

## Context

The reviewer (Claude in chat, through the MCP connection) and the Ask AI chat share one tool list, `AGENT_TOOLS`. Neither could read Pattern Lab: discovery runs and their results, saved events, the index outlook's record, model and study reports, or the Setup tab. Since N964 no AI tool returns prices or anything a price can be read back from.

## Decision

1. **Six read tools** in `apps/web/lib/server/agents/pattern-tools.ts`, added to `AGENT_TOOLS` (so Ask AI has them too): `list_discovery_runs`, `get_discovery_run`, `list_saved_events`, `get_index_outlook_record`, `get_model_and_study_reports`, `get_patterns_setup`. None starts or cancels a run, saves an event, opens a lockbox, enters a call or changes a job time.
2. **Same reads as the pages, as the person.** Runs, saved events and the outlook come from the person's tenant transaction; results, model reports and studies from the Research Store (Ask AI now gets the Research Store runner too). Setup is the owner's only, as its page is.
3. **Allow-lists on N964's line** in `pattern-shapes.ts`: verdicts, settings, counts and percentages. Left out: each candidate condition's threshold value (an indicator reading) and its yearly thresholds; an event run's list of events and a saved event's forward-record rows (per-event rows; the forward record is given as counts, average move and share positive); the size of each index move, VIX and VXN levels, the pre-market implied move and the expected range; model reports' Markdown and figures (only the verdict and the pass tests as yes/no); study tables, key-data facts and bar figures in plain numbers (percentages, ratios, t values and counts stay). Each result carries a `withheld` line.
4. **Not added:** the Daily outlook's market regime and rule-signal cards, which are index levels, VIX and per-stock indicator readings.

## Consequences

- The reviewer can read every run's verdict and figures, every candidate rule's conditions and why it failed, the event screens' sections A to E, saved events' lockbox state and forward record, and the outlook's scores, without being handed a price.
- The tool list (N264) and the tool contracts (N789) grow by six.
