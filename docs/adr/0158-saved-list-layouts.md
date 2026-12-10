# ADR 0158: Saved list layouts, per person and per list

- **Status:** accepted
- **Date:** 2026-12-05
- **Design refs:** N590. List layouts brief v0.2 (Yong, 2026-12-04, FOR BUILD; Drive
  1S6hL--n_2gMVTuz6BZBVtY2W4hKiVIjA) §4, §5 (widths), §8 checks 1–3, 6, 7, 9; review answer Q4
  (one default per list on every device, room for device defaults later). Builds on ADR 0157.

## Context

A list drawn from its column registry (ADR 0157) can show any columns in any order at any
width. People want to keep arrangements by name, choose one that opens by default on every
device, and fall back to the shipped arrangement.

## Decision

1. **Table `list_layout`** (migration 0150): `user_id`, `list_id` (a stable list name such as
   `execution.cycles`), `name` (1–40 characters, unique per person and list), `columns` (jsonb:
   every column id in left-to-right order with `visible` and an optional dragged `width`),
   `is_default`, `scope` (`any` now; `phone` and `desktop` reserved, so device defaults later need
   no migration). A partial unique index allows one default per (person, list, scope). Row-level
   security keeps rows their owner's; the account purge deletes them (names are the person's
   words).
2. **System default is never stored.** It is the registry: shipped order, visibility and widths.
   No default row means System default opens; deleting the default layout therefore falls back to
   it. The name "System default" can't be taken.
3. **Guards in `packages/db/src/list-layouts.ts`:** at least one column visible, names unique per
   list (ignoring case), at most 10 saved layouts per list (an advisory lock per person and list
   keeps two saves from passing the cap together), widths kept between 48 and 640 px.
4. **A saved layout meets today's registry** in `resolveLayout` (`apps/web/lib/list-layout.ts`):
   columns it names keep its order; columns added since join visible at the end (amended by ADR 0187, N675: they join visible right after their neighbour in the registry, or first when none is there); columns the list
   no longer has drop out silently.
5. **The Layout control** (`apps/web/components/list/list-layouts.tsx`) sits in the list's toolbar:
   a Layout button and a picker with the current layout's name ("(default)" marks the default).
   The panel is not modal, so the list behind changes at once: a tick per column, a drag handle
   (plus Move left / Move right buttons for keyboard), Save, Save as new… (optionally as the
   default), Rename…, Make default, Delete… and Undo changes. Dragged widths go into the working
   layout. Changes are not kept until saved; System default can only be saved as a new layout.
   A layout with no column shown shows a note instead of a table and can't be saved.
6. **Server actions** (`apps/web/components/list/layout-actions.ts`) answer each change with the
   list's layouts as they now stand. Layouts don't hold filters or sorting (brief §4); the sort
   stays keyed by column id in the browser (ADR 0157), so it survives hiding and moving columns.

## Consequences

- Execution › Cycles has layouts now (`execution.cycles`); the strategy page's Trades section
  draws the same registry without the Layout control until the rollout reaches it.
- The list opens in System default for a moment until the saved layouts arrive.

## Amendment 2026-12-05 (N592, migration 0151)

Yong asked for the sort, and optionally the filters, to travel with a layout. Muse's staging
check found the sort stayed per browser:

- **Sort in the layout:** `list_layout.sort` keeps the first and second sort by column id
  (Shift+click a header, or Sort by / Then by in the panel, sets the second). Opening or picking a
  saved layout applies its sort on any browser; changing the sort marks the layout changed. On
  System default the sort stays this browser's, as before (ADR 0157).
- **Filters, opt-in:** `list_layout.filters` keeps the list's column filters when "Keep column
  filters with this layout" is ticked (Yong's choice 2026-12-05: column filters only, optional per
  layout; the top filter bar is never kept). Opening the default applies them unless the address
  brings its own; picking a layout applies them.
- **Save in reach:** actions sit at the top of the panel, and Save (or Save as new on System
  default) shows beside the picker once something changed. Columns reorder with a pointer drag on
  the handle (mouse, pen, touch) instead of the browser's own drag and drop.
- **A save that can't reach the server** (most often a page opened before the app was updated)
  keeps the unsaved changes for one reload and says to reload, instead of a bare "Try again".
- The list waits for the saved layouts before drawing, so it never shows System default first.

## Amendment 2026-12-05 (N594): lists the server pages

Orders is paged on the server (50 to a page out of thousands), so its table can't filter or sort
the rows it holds. `DataTable` takes `server` for such a list: the rows arrive as the page to show,
the pager reads the server's count, and a header filter's values are read from the server when
its panel opens. The Orders sort (two levels) and header filters go with each read
(`sort`/`dir`/`sort2`/`dir2`, `cf` as JSON); `GET /orders/values` groups one column over every
order the other filters keep, leaving out that column's own filter. Values are the stored codes
(a status, a side), shown in words through the column's `label`. The sort now lives in the layout
(or this browser on System default) as on the other lists; the address's old `sort`/`dir` is no
longer read for Orders.
