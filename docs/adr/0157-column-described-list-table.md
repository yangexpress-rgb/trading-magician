# ADR 0157: A column-described list table for layouts, column filters and widths

- **Status:** accepted
- **Date:** 2026-12-05
- **Design refs:** N589. List layouts brief v0.2 (Yong, 2026-12-04, FOR BUILD; Drive
  1S6hL--n_2gMVTuz6BZBVtY2W4hKiVIjA) §1, §3, §5; Claude's review of v0.1 (Drive Doc
  1Md_2hrAh3kdvrbHfTY0tp-Y1km6duRV_IS2QnnsqlR0), accepted in full. Supersedes, list by list, the
  shared `Table`'s in-page sort (ADR 0104, N303) and its interim page/pageSize paging (N588).

## Context

The shared `Table` sorts by moving the rows already in the page and remembers a sort by column
position. Hiding or moving columns, filtering by a column's values over the whole list, and
column widths all need each column described as data and a pipeline that works on the full row
set before paging.

## Decision

1. **A registry per list** (`ListColumn<R>` in `apps/web/lib/list-table.ts`): stable id, label,
   cell renderer, sort value, filter type (`values`, `number` with optional `pnl`, `date`), an
   optional shipped width (a limit for cut text) and shipped visibility.
2. **One pipeline for every list:** filter every row (AND across columns, OR within one), sort by
   a column id (stable; blanks last), then cut the page. Value lists for a column come from every
   row the other filters keep. Pure functions, unit-tested.
3. **`DataTable`** (`apps/web/components/list/data-table.tsx`) draws a registry. The sort is
   remembered per list in the browser under `tm.listSort.<name>` as `{col: id, dir}`, so hiding or
   moving other columns never moves it. With `columnTools`, a filterable header waits 250 ms after
   a click before sorting so a double-click can open its filter instead (a slow double-click puts
   the earlier sort back); keyboard clicks and unfilterable columns sort at once; a funnel button
   and Alt+↓ open the same panel; the right edge drags or (double-click) fits the width; arrow keys
   step it.
4. **Column filters live in the page address**, one parameter per column under a list prefix
   (`cy.` Cycles, `st.` Strategies, `or.` Orders): `v:a|b`, `n:min..max`, `n:+`/`n:-` (gains,
   losses), `nv:1|2`, `d:1M`, `d:from..to`. The Execution bar keeps them when it changes; a column
   filter change goes back to page 1 and is a history entry.
5. **Widths:** a dragged width fixes the column (content cut with an ellipsis); a shipped width is
   only a limit, so System default looks as the lists did before.
6. Server-paged lists (Orders, the Stopped view) move their sort and column filters to the server
   in their own PRs; the registry and panel are the same.

## Consequences

- The Execution › Cycles list, Performance › Trades and the strategy page's Trades draw from the
  Cycles registry; only Execution › Cycles has column tools in the pilot.
- A sort remembered under the old position scheme for these tables is not carried over.
- Layout storage (visibility, order, widths per user and list) builds on this in the next PR.
