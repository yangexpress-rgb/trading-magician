# ADR 0254: Size and reach for search runs

- **Status:** accepted (2026-12-31). Discovery value design v2 (agreed 2026-12-31, Drive 1yXJCHabKr2RVJpOFghv8YmmFO5cBU5ef), build B5.
- **Date:** 2026-12-31
- **Design refs:** N984. Builds on the search engine's verdicts (O322, O315) and ADR 0253 (size and reach for event runs, N983).

## Context

A search run that finds nothing says "no rule holds up", but not how large an effect it could have found. Search run 8 tried 102,832 combinations, 3,241 effective: a run like that can only confirm a large effect, and the owner cannot tell that from the run page.

## Decision

1. **Per candidate** (`candidate.smallest`): the smallest mean a day of excess its out-of-sample series could have had and still cleared both significance bars: a deflated Sharpe of 0.95 at the effective number of candidates tested out of sample, and a t above the control's 95th percentile. The series keeps its spread, length, skew and tails; only its mean moves. The deflated Sharpe bar is solved exactly (a quadratic in the Sharpe ratio); the t that mean gives is shown beside it.
2. **Per run** (`result.reach`): the effective tries, the control's bar, the best Sharpe expected of that many unskilled tries, and the candidates' median and lowest smallest mean, with the median out-of-sample events. The run page reads "the smallest effect this run could have confirmed".
3. The steadiness and missing-member checks are not in the figure: it is the size the significance bars need, the least a rule must show.

## Consequences

- Runs before N984 carry neither field; they are not rewritten.
- The figure falls as tries fall and out-of-sample days grow: a narrower named list confirms smaller effects than a search.
