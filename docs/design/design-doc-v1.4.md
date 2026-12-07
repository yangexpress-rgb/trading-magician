# Automated trading planning and execution app

## Functional and application design — version 1.4

**Document date:** December 6, 2026 (v1.3: November 13 to December 3, 2026; v1.2: November 6 to 13, 2026; v1.1: November 5, 2026; v1.0: October 4, 2026)
**Purpose:** One structured, current specification of the app as designed and built. It replaces reading v1.0 plus two change logs.
**Version status:** v1.4 is a documentation refresh of v1.3 (design and engineering documentation refresh brief v0.1, 2026-12-06). It describes the app **as built through December 6, 2026**, checked against the code at `main` `e3b9de0` (PR #488): rows N553 to N633, ADRs 0151 to 0168 and migrations 0146 to 0157 are folded in, and so are subsystems that were built before December 3 but never reached v1.3's body (options trading and options processes, ADRs 0123, 0126 to 0129, 0131, 0132, 0134, 0141, 0142 and 0145). It decides nothing new. Where the code and a standing decision or an ADR disagree, the point is listed in §25 for Yong and not resolved here; where a planned item is not built, the text says **design-only (not built)**. Live trading is still off: everything below runs in back tests and on paper.

The file was `docs/design/design-doc-v1.3.md`; it is now `docs/design/design-doc-v1.4.md`, and the old path holds a pointer to this file.

**Change log (v1.4, 2026-12-06)**

| Section                   | What changed                                                                                                                                                                                                                                                                   | Why                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| Header, §2                | Version 1.4, its row in the version table, and the next free numbers as one short line; the history of who took which number is no longer kept here (`docs/traceability.md` records every row)                                                                                 | Versioning; the old line had grown to about 15,000 characters of history        |
| §3.1, §3.2                | Options trading on paper is in scope and built; the deferred list now names live options and undefined-risk starts                                                                                                                                                             | v1.3 still said options are never traded (N50), which ADR 0123 onwards replaced |
| §5.7 (new)                | List layouts: whole-list sort and filter, column tools, saved layouts, reload opens the default, and the permanent exceptions                                                                                                                                                  | N588 to N602, ADRs 0157 and 0158 had no home                                    |
| §8.7.1                    | Three measures with their exact definitions: Double-EMA slope, Stochastic trend line, Days since high                                                                                                                                                                          | N628 to N630, ADR 0167                                                          |
| §8.14                     | State machines are built (no longer "in progress"): three-valued rows, the unconditional last row, the two day-count bases, close readings and the execution page                                                                                                              | N615 to N620, ADRs 0164 and 0165                                                |
| §8.15 (new)               | Options trading: option legs and combos, processes and blocks, sold leg sets, the Wheel and its exclusivity rule, the quote gate, the sold-set price walk (policy B), the credit-multiple stop, the IV-percentile gate, refusals and sit-outs, assignment, undefined-risk sets | Built since 2026-11-27; never in the body                                       |
| §11.1, §11.2, §11.4       | History depth, fill rules, batched trade rows, the daily allowance with the admin's 1,000, pre-Plus results, survivorship corrected to point-in-time S&P 500 membership                                                                                                        | N591, N609, N621, N324; v1.3 still said built-in groups use today's members     |
| §11.5 (new)               | Options and options-process back tests                                                                                                                                                                                                                                         | ADR 0123 §11, ADR 0132                                                          |
| §12.4, §12.8 (new)        | Errors and notifications as rules, entry holds, the Incidents log                                                                                                                                                                                                              | N605 to N614, ADRs 0159, 0161 to 0163                                           |
| §12.9 (new)               | The strategy execution page and cycle records                                                                                                                                                                                                                                  | N571 to N587, N615 to N617, ADR 0164                                            |
| §13                       | Closes: provisional then official from the broker (`lastday_price`), the after-hours rule, the missed-close catch-up                                                                                                                                                           | N538, N624, N627; v1.3's "first valuation after the close is final" was stale   |
| §14.4                     | The chain comes from Alpaca (OPRA since 2026-12-05), the two-sided Option chain page, daily options volume                                                                                                                                                                     | ADRs 0134, 0155, 0160; N555, N563, N564, N618; v1.3 still described CBOE files  |
| §14.7                     | Study records (STUDY-n)                                                                                                                                                                                                                                                        | N568, ADR 0156                                                                  |
| §16.2, §16.8 (new)        | Options recording source and index; market data on Alpaca Algo Trader Plus                                                                                                                                                                                                     | ADRs 0134, 0160; N609, N622                                                     |
| §17.1, §17.4, §17.5 (new) | Stack facts; the Local Companion and Track B; the local install and the production branch                                                                                                                                                                                      | N559, N625, N626, N631; ADRs 0153, 0166, 0168                                   |
| §22                       | Status on 2026-12-06; live-trading readiness, built and design-only kept apart                                                                                                                                                                                                 | Brief v0.5, ADRs 0109 and 0166                                                  |
| §17.5, §22.2, §22.3       | Deployment and environment rules: the two environments, the production profile with its enumerated research loops, the input-availability check, the evening auto-update, the promotion package and rollback                                                                   | ADR 0170; N636 to N638                                                          |
| §25                       | Points found by this refresh that need Yong's decision                                                                                                                                                                                                                         | The discrepancy list                                                            |
| Appendix A, B             | Rows N553 to N633 and ADRs 0151 to 0168 mapped; new superseded rows                                                                                                                                                                                                            | Traceability                                                                    |

**After v1.4 (2026-12-06, Yong's decisions on the four §25 refresh points):** §8.15 exclusivity counts state machines both ways (N635, ADR 0169); §20.4 and §25 narrow O45 to Cboe-sourced displays; §17.1 CI tests on Postgres 18; §11.2 back tests run before the SIP switch carry an "IEX-era data" marker (N634). Then (2026-12-07, Yong's request): §8.15 and §11.5 extend the credit-multiple stop to single sold legs (N640, ADR 0171).

**How to read v1.4**

- The body describes the app **as it is now**. A rule that a later decision replaced is not in the body; Appendix B lists the main replacements so an old reference can be followed.
- References in brackets give the trail: **Cn** is a v1.1 change-log row, **Nn** a v1.2 change-log row, **On** an open point, **ADR nnnn** an architecture decision record in `docs/adr`. The rows themselves, with their basis (approved, asked, decided, build choice), are in `design-doc-v1.2.md` (to N275) and in `docs/traceability.md` (every row; the only record of N276 onwards), and the open points in `v1.2-deviations.md` (to O303; later O numbers are recorded in the ADRs and traceability rows that raised them); the v1.2 files are kept unchanged as history.
- Appendix A maps every N-row range and ADR to the section that now holds it. `docs/traceability.md` remains the requirement-by-requirement record of code and tests.
- Words: a **theory** is an entry in the Theory Library (a described strategy idea with a T number). A **strategy** is something built in Strategy Lab (rules that back test and run, with an S number). The two are separate objects; a strategy may refer to a theory (N205, ADR 0072).

---

## 1. Product vision

Build a user-friendly web application in which an individual trader can research markets, record and compare trading ideas, define multi-asset strategies, test them, run them against live data on paper accounts (real accounts later), and review performance.

The product has five work areas, each a primary tab:

1. **Quantitative Research**: price charts, a stock screener, earnings and company data, options figures, a deals tracker and pattern discovery (§14).
2. **Trading Strategy**: the Strategy Lab (build, back test and run strategies), the Theory Library (a shared register of strategy ideas) and Sharing (§6 to §10).
3. **Orders**: orders generated by running strategies and their lifecycle (§12).
4. **Performance**: results by strategy, account, asset and period (§13).
5. **Settings**: profile, data feeds, trading platforms and accounts, AI agents, billing, notifications and security (§15).

Help (the new-user guide) follows Settings; platform admins also see Admin (§5.1). An **Ask AI** side panel is available on every signed-in page (§5.5).

### 1.1 Core product principles

1. **A strategy is not constrained to one asset.** Any condition compares expressions that each name their own instrument, and one Entry or Exit can hold orders for several assets.

   ```text
   Entry condition: SMA(30, PEP) < SMA(30, KO)
   Entry orders:    Buy/long PEP + sell/short KO
   Exit condition:  Spread or risk condition becomes true
   Exit orders:     Close PEP leg + close KO leg
   ```

2. **One definition, one implementation.** Every named computation (a return, a P/E, an implied volatility, a session VWAP) has one definition in the shared metric registry, used by conditions, rankings, the screener and back tests alike (N1, N68, ADR 0040, ADR 0049).
3. **Back test and paper share the rules.** The same evaluator, entry decision, sizing and pre-trade checks run in the back test and the paper runtime (N79, C16).
4. **Missing data is never zero.** An unknown value makes its condition false and leaves a member out of a ranking, with the reason recorded (N1, N35; one stated exception, O19).
5. **Point in time.** Filings, earnings, deals, options signals and model scores are read as they were known at each bar, never later (N34, N57, N137, N240).
6. **Backward compatible.** Saved strategies keep their results: definitions are migrated on read, never rewritten, and a regression corpus of every fixture back test re-runs identically (N15, N84, N214).
7. **Paper unless the server allows live.** Live trading is off unless the server runs with `LIVE_TRADING_ENABLED=true`; even then each real-money step is a separate deliberate action (a live key, a real-money acknowledgement, a live start confirmation, pilot caps until ended), and database checks keep every account, run and order in its platform's environment (C27, ADR 0002, ADR 0109).

---

## 2. Versioning and change control

| Version | Date                     | Summary                                                                                                                                                                                                                                                                 |
| ------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1.0     | 2026-10-04               | Initial build baseline.                                                                                                                                                                                                                                                 |
| 1.1     | 2026-11-05               | Decisions made while building Phases 0 to 6 and the first features after them (C1 to C40).                                                                                                                                                                              |
| 1.2     | 2026-11-06 to 2026-11-13 | The v1.2 change list, custom feeds, VIX, fundamentals, options data, Strategy Lab simplification, Theory Library, sharing, earnings and deals, the three-part strategy model, intraday pack, ML signals, pattern discovery, AI agents and the desktop app (N1 to N275). |
| 1.3     | 2026-11-13               | Consolidation: every v1.1 and v1.2 change folded into one body organised by tab and subsystem; superseded rules removed (Appendix B). No new decisions.                                                                                                                 |
| 1.4     | 2026-12-06               | Documentation refresh to the system as built through 2026-12-06 (N553 to N633, ADRs 0151 to 0168, and the options trading subsystem v1.3 never described); change log at the top. No new decisions.                                                                     |

Rules for later revisions:

- A change is its own pull request. A change that alters a design choice adds an ADR in `docs/adr` and updates this document **in the body**, citing a new row number in the same N series; open questions continue the O series in `v1.2-deviations.md`.
- Numbers continue from the repository head; other threads take them concurrently, so check `main` first. On 2026-12-06, after the §25 decisions, the next free numbers are **N636, O314, ADR 0170, Core migration 0158 and Research Store migration 0006**. The deployment and environment rules then took N636 to N638, ADR 0170 and Core migration 0158 (N638), so next free are **N639, O314, ADR 0171, Core migration 0159 and Research Store migration 0006**. Adjusted-contract skipping in options back tests then took N639 (no ADR, no migration), so next free are **N640, O314, ADR 0171, Core migration 0159 and Research Store migration 0006**. The credit-multiple stop on single sold legs then took N640 and ADR 0171 (no migration), so next free are **N641, O314, ADR 0172, Core migration 0159 and Research Store migration 0006**. The IV gate's move to the block's entry settings then took N641 (no ADR, no migration), so next free are **N642, O314, ADR 0172, Core migration 0159 and Research Store migration 0006**. "When it decides" moved to the top of the process editor then took N642 (no ADR, no migration), so next free are **N643, O314, ADR 0172, Core migration 0159 and Research Store migration 0006**. The process-editor save fix then took N643 (no ADR, no migration), so next free are **N644, O314, ADR 0172, Core migration 0159 and Research Store migration 0006**. Who took which number is recorded by the rows in `docs/traceability.md` and the ADRs, not here.
- **v1.x** stays for clarifications, UX changes and backward-compatible additions. **v2.0** is for a material change to the strategy model, execution model, data architecture or scope (live trading would qualify).

---

## 3. Scope

### 3.1 In scope and built (paper)

- Responsive web app, desktop first, full screen width (C7); installable as a desktop app window with in-app tabs (§5.4).
- Invite-only sign-up, authentication, profile, member IDs, subscription plans and tenant isolation (§4).
- Theory Library: a shared, numbered register of strategy ideas (§6).
- Strategy Lab: numbered strategies with What to trade, Entry and Exit; groups of assets with filter and ranking; multi-leg orders; schedules; position-value exits; risk sizing (§7, §8).
- Sharing theories and strategies between members (§10).
- On-demand back tests on daily, hourly and 5-minute bars, with results by cycle (§11).
- Paper execution on a built-in paper broker and Alpaca paper accounts; Orders and Performance (§12, §13).
- Data: Alpaca prices and bars, custom REST (JSON) price feeds, CBOE index history (VIX), SEC EDGAR filings, Alpaca option chains (OPRA since 2026-12-05; CBOE files before ADR 0134), EDGAR earnings and deals, an earnings calendar (FMP or Finnhub), FRED rates (§15.2, §16).
- Quantitative Research tools (§14), ML prediction scores (§16.6) and pattern discovery (§14.7).
- AI agents: connect an agent over MCP, an Ask AI panel (§5.5, §15.4).
- Instruments: US stocks and ETFs on NYSE, Nasdaq, NYSE Arca, NYSE American and Cboe BZX (C1); indices such as the VIX as watch-only inputs (N30). US equity options trade on paper: option legs and combos in the rules form and options processes such as the Wheel, behind the server switch `OPTIONS_TRADING_ENABLED` (§8.15; ADR 0123 onwards). Options data also feeds stock and ETF rules as signals (N50).

### 3.2 Deferred

- **Real-money trading** (Phase 7, §22.2).
- Trading futures, forex or crypto; futures roll automation; options strategy visualisation.
- Live (real-money) options (brief v0.5 D2; O303). Undefined-risk sold option sets can be built and back tested but never started, because Alpaca accepts no uncovered short options (N560).
- Quantitative Research: custom formulas, saved screens, sending assets from Research into Strategy Lab, option contracts and futures as screener rows.
- 1-minute bars (O135), point-in-time index membership (O6), per-user ML model series (O151).
- Email or push notifications (§20.3); OAuth for broker connections (§15.3).
- Mobile-native applications.

### 3.3 Non-goals

No high-frequency or ultra-low-latency trading; this is a retail and prosumer workflow. The app is a user-directed tool, not advice. Demo instruments and the demo feed exist only in automated tests (N26, N43, ADR 0046).

---

## 4. Users, tenancy, accounts and plans

### 4.1 Tenancy

Each person has a private tenant holding their profile, strategies and versions, back tests, data feeds, trading platforms and accounts, orders, fills, positions, performance, subscription and audit events. Nobody may read or change another person's records: application authorisation and Postgres row-level security both enforce it, with composite same-tenant foreign keys (C36, ADR 0003).

Shared by every tenant, written only by the worker: market reference data (instruments), company filings (N39), options recordings (N50), earnings, deals and rates (N135), ML predictions (N239) and the pattern factor store (N261). The Theory Library is a shared register that every member reads and writes (§6).

### 4.2 Sign-up, sign-in and member IDs

- Self-hosted Better Auth with email and password (12 characters minimum). Sessions last 7 days and refresh daily; a person can sign out one or all other devices; a password reset revokes every session (C2, ADR 0004).
- **No email is sent** (ADR 0036). Sign-up needs a single-use **invite code** alone (C5); password resets are done by an operator command. `SIGNUP_MODE=open` exists only for development and tests.
- Every account has a permanent **member ID**, `U0001` onwards in sign-up order, issued by a database trigger and never changed. Settings › Profile shows it; sharing names people by it (N116, ADR 0056).
- Deleting an account needs the password and a typed confirmation. The account is closed at once and purged 30 days later; order and audit records are kept without personal details (C6, ADR 0033). Purging also unlinks every theory its strategies built (N104) and removes its agent activity log (N265).

### 4.3 Platform admins

Admins are rows in `platform_admin`, granted only from the command line with the owner connection (`users:grant-admin`). They see the Admin page (§15.7), share and receive like anyone, may send to "All members", and are marked Admin on what they send; they get no extra read access to other tenants (N25, N124, ADR 0037).

Admins skip two plan limits only: **saved strategies** and **running strategies** (`ADMIN_EXEMPT` in `packages/db/src/entitlements.ts`). Back tests, accounts, feature gates, the paper risk limits and the bars cap at Start apply to them as to anyone. A plan change still pauses strategies over the new plan's running limit; an admin can resume them (N249, N251, ADR 0022 amended).

### 4.4 Plans and billing

| Plan | Saved strategies | Running strategies | Back tests | Accounts                    | Price                               |
| ---- | ---------------- | ------------------ | ---------- | --------------------------- | ----------------------------------- |
| Free | 3                | 1                  | 10 a day   | built-in paper account only | $0                                  |
| Pro  | 25               | 5                  | 100 a day  | 5, including Alpaca paper   | $20 a month (test-mode placeholder) |

- The plan catalog is a database table; a limit change takes effect without a release. A missing or malformed limit falls back to the most restrictive value. Real-trading integrations are held false by a database check (C3, ADR 0022).
- Stripe Billing in **test mode only**, with hosted Checkout and the customer portal, so card details never reach the app. Webhooks are signature-checked, stored by event id and the subscription is read back from Stripe, so replays and out-of-order events give the same result; the worker re-syncs each subscription hourly (ADR 0023).
- A failed payment starts a 7-day grace period with notices on days 0, 3 and 6, then the workspace drops to Free. A downgrade or cancel takes effect at the end of the paid period (C4, ADR 0024).
- When a plan shrinks, strategies over its limits are **paused** (newest first, and any on an outside broker account the plan no longer allows), with an audited reason and a notice. Nothing is stopped or liquidated, nothing resumes on its own after an upgrade, and a resume is checked against the current plan.
- **Platform admins (N249, N251, N621, N623).** Admins have no cap on saved or running strategies (shown as "No limit (admin)") and get 1,000 back tests a day, or the plan's figure if higher.
- Back tests run at most 2 at a time per person. Rate limits: 120 changes a minute per person, 20 back-test starts a minute, 30 order-placing calls a minute; sign-in 10, sign-up 5, reset 3 a minute (C37).

### 4.5 Controlled launch

Invite-only, up to 20 people, paper only, on Railway **staging** (`https://web-staging-737c.up.railway.app`, built from `main` and auto-deployed). Production is not yet created. The risk notice ("paper trading only, simulated orders, not financial advice") shows on sign-up and in every signed-in page's footer; Terms and Privacy are labelled placeholders until legal review (C5, ADR 0026). The pre-launch record is `docs/launch-checks.md`.

---

## 5. Information architecture and global UI

### 5.1 Navigation

The sidebar, in order:

1. **Quantitative Research** (`/research`), with tools as tabs under its title: Price charts, Stock screener, Deals, Patterns (§14).
2. **Trading Strategy**, showing the count of shares waiting for an answer. Under the page title _Trading Strategy_ sit three tabs: **Strategy Lab** (`/strategy-lab`), **Theory Library** (`/library`) and **Sharing** (`/sharing`, with the same count). The menu item opens the Lab. Pages below a section (a strategy, a theory, a share) keep the tabs above their own heading (N156, N194, O121).
3. **Orders** (`/orders`).
4. **Performance** (`/performance`).
5. **Settings** (`/settings`): Profile, Data feeds, Trading platforms and accounts, AI agents, Subscription and billing, Notifications and security.
6. **Help** (`/help`): the new-user guide video, where later help topics can join (N248, O154).
7. **Admin** (`/admin`), for platform admins only (N25).

The header holds Notifications with an unread count; the sidebar also has **Ask AI** (§5.5) and **Install desktop app** (§5.4).

- **Phones (N553, N554).** The phone's bottom bar reads Home · Sentiment · Orders · Performance · More; More lists Running strategies and each Quantitative Research tool on its own row, and the research tab strip is hidden on phones. The indices strip shows one card per index on phones. Desktop is unchanged.

### 5.2 Global UI principles

- Desktop first, then tablet, with a usable narrow layout. Pages use the full screen width; form rows wrap fields onto a new row rather than shrinking until labels overlap; base text is 17px on screens 1680px and wider (C7).
- Progressive disclosure: common fields first, advanced settings behind expansion; rarely needed sections start collapsed.
- Account mode (**Paper** or **Live**) is shown wherever it matters. Colour is never the only cue: status pairs colour with text and icons.
- Empty states explain the next action; unsaved edits are kept or warned about before navigation.
- Times are stored in UTC and shown in the person's time zone.
- Accessible labels, keyboard navigation, sufficient contrast and visible focus. Esc closes any dropdown and puts the display back as it was (N200, ADR 0071).
- In the strategy editor Entry is tinted green, Exit rose, condition groups blue and order legs amber, always with a matching text heading (C7).
- **Lists sort by any column.** In the Strategy Lab and Theory Library lists, each column header sorts ascending on the first click and descending on the next, with ▲/▼ and `aria-sort`; empty values sort last either way (N167, N168).
- **Report tables sort by any column (N303, ADR 0104).** Every other list built on the shared table (Performance, Orders, back test results, research panels, admin and settings lists) sorts by any labelled column header: low to high on the first click, high to low on the next, back to the list's own order on the third, with ▲/▼ and `aria-sort`, remembered in the browser for each list. Numbers sort by value, dates by date, text in natural order; blanks go last both ways. Tables that read top to bottom (annual financials, plan comparison) keep their order.
- **Filters are compact pills** (TradingView style) in the Theory Library, Strategy Lab and stock screener: a pill opens a small popover and applies at once (no Apply button); a few filters are pinned, the rest wait in "+ Filter"; a set pill shows its value and ×; "Clear filters (n)" removes all; filters live in the address (N195; `components/filters/filter-bar.tsx`, `url-filter-bar.tsx`). New list filters use `FilterBar`.
- The design system is hand-written accessible primitives on Tailwind CSS v4 tokens (light and dark), SVG charts, a nonce-based CSP and no third-party origins (C29, ADR 0005).

### 5.3 Content and interface text

Content (what the person entered and what the app produced: names, descriptions, rules, parameters, results, orders, dates, amounts) looks different from the interface (titles, headings, labels, table headers, buttons, help) (N126 to N134, ADR 0057):

- **Content** uses `text-content`: the content colour `--tm-content` (deep slate-blue `#1e3a5f` in light mode, `#a9c6e8` in dark; at least 9:1 contrast on every surface), medium weight, tabular figures, the system sans. The one primary figure on a card or page uses `text-content-strong`. No webfont (O101).
- **Interface** keeps the neutral ink; field labels are muted, small and semibold; table headers muted uppercase.
- Every table cell is content. Numeric columns and inputs are right-aligned; every dollar amount shows "$" and every percentage "%" on the value itself ("−$1,081.98", "−2.8%"), and headers name the figure without a unit ("Net P/L", "Return") (N284, ADR 0098; supersedes O102). A figure that can gain or lose (P/L, returns, changes, surprises) is green above zero and red below, keeping its "+" or "−"; a drawdown reads red once there is one; a number never wraps, so its sign stays with it (N289). A missing value shows `—`, never `0`. Monospace is for identifiers only (numbers, member IDs, hashes, tickers).
- Typed text in fields is content, so it looks like the saved text; selects keep the interface ink.
- Detail pages use one reading scale: 30px title with the number as a small muted mono line above it, 18px card headings, 14px muted sentence-case labels, 16px values and paragraphs; long text uses `text-prose` (regular weight, proportional figures, 1.625 leading) (N134).
- The content styles sit in the CSS components layer, so a status colour, muted tone or heavier weight on the same element still wins (O105). Components: `Td`/`Th numeric`, `TdNumeric`, `DataValue`, `Stat` in `§tm/ui`.

### 5.4 Desktop app and in-app tabs

- The web app has a manifest (name "Trading Magician", standalone display, start page `/tabs`), icons and an Apple touch icon, so Chrome or Edge **Install** and Safari **Add to Dock** open it in its own window. Manifest and icons load without signing in. There is **no service worker** and nothing is cached offline: prices and orders always come live from the server. It is not a native app (N250, ADR 0089).
- The sidebar's **Install desktop app** button opens the browser's install prompt in Chrome and Edge, and shows the menu steps elsewhere; it is hidden inside the installed app (N252).
- The icon is "Candles + spark" (candlesticks climbing to a spark) on the orange-to-pink "Sunrise" gradient, served from `/icons/v3/`; each icon change moves to a new `/icons/vN/` path so browsers notice it, and a re-install refreshes it (N252, ADR 0089 amended).
- **Tabs inside the app.** The installed app opens into its own tab bar (`/tabs`, `components/tabs/tab-host.tsx`): each tab runs a page with its sidebar and keeps its state; Cmd/Ctrl-click, middle-click or **right-click** on a link to another app page opens a new foreground tab (Shift-right-click shows the usual menu); "+" opens Strategy Lab; × or middle-click closes; up to 12 tabs, restored next time. The listeners run in the frame window's capture phase so a browser add-on cannot take the click. Only the app may frame its pages (`X-Frame-Options: SAMEORIGIN`, `frame-ancestors 'self'`) (N253, N258, N259).

### 5.5 Ask AI panel

An **Ask AI** button in the sidebar opens a panel on the right of every signed-in page (beside the page on wide screens, over it on narrow ones; open or closed is remembered per browser). It reads the screen: page heading and title, focus chips from the address (strategy, theory, pattern, scan, symbol, back test) and the page text, which the person can leave out or trim (N272, ADR 0093).

What the panel does depends on the person's **agent for Ask AI**, chosen in Settings › AI agents (§15.4):

- **Claude (my claude.ai plan)**, the default: one **Ask Claude** button opens `claude.ai/new?q=` with the question and the screen; the answer appears in claude.ai. With an active Claude connection the prompt carries a screen-snapshot code instead of the screen text (N275, ADR 0095, O176).
- **Claude (API key)**, **ChatGPT** or **Another AI service** (OpenAI-compatible): the panel is a chat ("Ask Claude", messages, Send, New chat; Enter sends). Each message goes with the screen to `POST /api/v1/ask-ai/chat`, which runs the agent with the agent tool catalogue (§19.3) as the signed-in person, at most 8 tool rounds, and returns the answer with the tools used shown in plain words; calls are logged in Activity as "Ask AI panel". The chat lasts for the browser tab; 12 messages a minute (N274, ADR 0094).
- **Muse**: one **Ask Muse** button (`muse.ai/?prompt=`); Muse has no API (O174).
- No agent: the panel points to Settings.

**Screen snapshots.** For a connected agent the panel saves a `screen_snapshot` (the owner's only, kept 24 hours, an 8-character code) and the prompt names the code; the agent reads it with the read tool `get_screen_context`. For an agent that is not connected the screen goes into the prompt (page text capped at 2,500 characters in a link, 20,000 in Copy prompt). Nothing is sent to an outside agent until the person sends it there.

### 5.6 Safety-oriented action placement

Start is not a prominent global control: it lives in the strategy page's **Execution** section, after **Back test** (§8.1), which reinforces define → test → review → start. Stop stays easy to reach on a running strategy and in Orders. Live accounts (Phase 7) will need a confirmation summarising strategy, account, market, legs, maximum exposure and existing positions; paper uses a lighter confirmation.

### 5.7 List layouts

Lists of records are drawn from a column registry and carry saved layouts (list layouts brief v0.2; N588 to N602; ADRs 0157 and 0158).

- **Whole-list sort and filter (N588, N589).** A list filters every row, sorts by column id (a first and a second sort; Shift+click adds the second), then pages, so a sort never reorders only the rows on screen. Lists that hold every row sort in the browser (Execution › Cycles, the Stopped view of Execution › Strategies); Execution › Orders sorts and filters on the server (`GET /orders` with `cf`, `sort`/`dir`, `sort2`/`dir2`; a column's filter values from `GET /orders/values`, at most 500) (N594). Strategy Lab loads up to 2,000 strategies the top filter bar keeps before cutting the page of 50 (N597); other read caps are back test history 200, Deals 2,000, Pattern scans 500 and Agent activity 1,000 (N601).
- **Column tools (N589).** Header funnels (Alt+↓ from the keyboard); a filterable header's click waits 250 ms so a double-click opens its filter without sorting; numbers as at least / at most or up to 12 ticked values, Gains / Losses on P/L; dates as 1D to YTD / All or From/To; header filters live in the address under the list's prefix (`cy.`, `st.`, `or.`, `po.`, `sl.`, …); a column's right edge drags to a width or double-clicks to fit.
- **Saved layouts (N590, N592).** Per person and per list, on the server (`list_layout`, migrations 0150 and 0151): column visibility, order and widths, the first and second sort, and the column filters only when "Keep column filters with this layout" is ticked (never the top filter bar). Save, Save as new, Rename, Delete, Make default; at most 10 per list; one default per list on every device (`scope` reserved for device defaults). **System default** is the registry itself, never stored or edited; under it the sort is the browser's own (`tm.listSort.<list>`). New columns join visible at the end. The Layout button and picker sit at the end of the page's filter row where there is one (N602).
- **Reload opens the default.** Opening or reloading a list applies its default layout (or System default) on any browser; changes not saved to a layout do not survive a reload, except a save that could not reach the server, which is kept for one reload. Yong settled this on 2026-12-05 (list layouts pilot acceptance).
- **Where it applies (N593 to N600).** Execution (Strategies, Orders, Cycles, Positions, Waiting on timing, Incidents), Performance (Trades, Contribution by strategy and by asset, Open positions, Differences), Strategy Lab, Theory Library, Sharing, the strategy page's tables (Trades, Back test history, Sales, Share trades, Campaigns, Process moves) and back test results' Contribution by instrument and process tables, Research (Deals, Pattern scans, Coverage, a pattern's windows and occurrences, Earnings releases), Settings (Agent activity, Active sessions) and Admin (Users, Invite codes).
- **Permanent exceptions (Yong, 2026-12-05).** No layouts on: F1 the Audit log; F2 the Stock screener (its own column picker in the address); F3 the back test Cycles grid; F4 study tables; F5 small detail tables inside one item; F6 the Watch list (its own hand-set row order and per-section sort); the Option chain (§14.4); and statement-style tables (company financials).
- **Wide tables (N567).** A wide table scrolls sideways inside its own box, never the page.

---

## 6. Theory Library

The Theory Library (`/library`, under Trading Strategy) is a shared register of strategy ideas ("theories"): what each one is, how it trades, the evidence for it, and whether anyone has built it. It is a register, not a builder: it has no condition editors, run controls or order paths. Every signed-in member sees every theory and may register or edit one (N86, N180, ADR 0051). The interface says **theory** throughout; URLs, code names and tables keep "library" and "strategy" (O133).

### 6.1 Theory numbers

- **Format (convention v3).** Record type **T**, a five-digit global sequence, a hyphen, then the asset-class letter and the timeframe letter: `T00001-SD` is theory 1, stocks, days (N107, N181, ADR 0055, ADR 0064).
  - Timeframe, the decision timescale: S seconds, N minutes, H hours, D days, W weeks, M months, Q quarters, Y years.
  - Asset class traded: S stocks, E ETFs, F futures, U funds, O options, B bonds, C crypto, G commodities, A multi-asset.
- **One counter for the whole register**, whatever the letters; past 99999 it grows without re-padding (O82).
- **Issued once, at save, never reused.** The database issues the number in the insert trigger from one locked counter row, in the same transaction as the theory, so concurrent saves get different numbers and a failed save skips none. The app cannot choose a number, registrant or seed key. The Register form shows a live preview ("This will be registered as T00064-SD if saved now"), refreshed as the letters change and every 15 seconds, without reserving it (N89).
- **Never changed.** Number, convention version, letters and registrant are fixed (database triggers; no delete grant). A wrong letter is fixed by retiring the theory and registering it again, linked as related (O66). The only exempt path is the one-off renumbering function `strategy_library_renumber`, a `SECURITY DEFINER` function not granted to the app login (N110).
- **Versioned conventions.** Code tables live in `convention_versions` (label, effective date, layout, minimum digits, the code tables), never edited or deleted. Each theory stores the version that issued its number and is read through it for ever. History: v1 letters-first (`SDS-0001`, 2026-11-07), v2 sequence-first with S (`S00001-SD`, 2026-11-08), v3 with T (2026-11-09) (N87, N88, N107, N181).
- **Former numbers still open the theory.** `former_numbers` keeps every earlier number (unique across the register). A former number redirects the theory page (and its edit page) to the current one and resolves in the API, Library search, the related-theories field and Strategy Lab's theory search. Pages do not print former numbers; the history keeps the renumbering note (N109). Old **S** theory numbers open theories on Library pages; in Strategy Lab an S number is a strategy (§7.1, O134).

### 6.2 The theory record

| Group                | Fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity             | Number, name (a duplicate warns but does not block), category (14 primary categories), tags, short description (≤ 280 characters), long description.                                                                                                                                                                                                                                                                                                                                                                      |
| Rules in prose       | Assets, data requirements (text), entry and exit (a small Markdown subset, rendered without HTML).                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Strategy profile     | Direction (long only, short only, long and short, market neutral, or Not specified); up to 10 parameters (name, value, unit); position sizing, stop loss, rebalance schedule and universe (each a kind from a fixed list plus a detail ≤ 500 characters); maturity (Researched, Back tested, Paper trading, Live; required, default Researched); key risks (≤ 4,000 characters); data needs (daily bars, intraday bars, fundamentals, option chains, earnings consensus, news, level 2 / tick, short borrow, index data). |
| Timing               | Frequency and turnaround as structured durations (value and unit, optional range; frequency may be a count per period; only turnaround may be Unknown).                                                                                                                                                                                                                                                                                                                                                                   |
| Evidence             | Prior users, each with an evidence level and a required source ("No known prior use recorded" when none); track record; back test summary; sources (a link or a citation each); related theories (numbers that must exist).                                                                                                                                                                                                                                                                                               |
| Links and provenance | Built strategies (§7.2); `copied_from` for a shared copy (§10); pattern link for a promoted pattern (§14.7).                                                                                                                                                                                                                                                                                                                                                                                                              |

Database checks mirror the domain rules (N90, N112, ADR 0055). A value never shows blank, only "Not specified" (N113).

### 6.3 Pages

- **List.** One row per theory: number, name, short description, asset class, timeframe, category, maturity, built or not, status. Pill filters for asset class, timeframe, category, built, status, direction, maturity, data needs, "Registered by me" and "Shared with me", and a search over number (current or former), name, descriptions, assets and tags. Sorted by number by default; every column header sorts (Maturity by stage, text columns by the words shown; ties keep number order). A tick box on each row and in the header selects theories to share (N113, N121, N125, N168).
- **Theory page.** The number first, what its letters mean under the convention that issued it, the strategy profile (Parameters table, Risk & sizing, Operations, Evidence & maturity with badges, Data needs as chips), provenance with each evidence level, sources, related theories, the strategies that build it, who registered and last changed it, and the history of edits and retirement (N113, N199).
- **Register.** Every required field with the live number preview; the Strategy profile card holds direction, maturity, parameters, method-and-detail pairs, key risks and data needs (N114).
- **Edit.** Every field except the number and convention version, with a required change note; edits are checked against the version the editor opened and kept in an append-only history naming the fields changed, the editor and time. An edit from an older client that leaves the profile fields out keeps what is stored (N91, N114, PR #101).
- **Retire.** With a reason; a retired theory stays listed, badged Retired, with its number, and is never revived (N91).
- **People without names.** Pages show "you", "another member", "a former member" or "the seed catalogue", so no name or email crosses workspaces (N93, O65); the one exception is a share's sender and recipient (§10).

### 6.4 Built status

A theory is **Built** while any of the member's strategies refers to it, and its page lists them as "Built strategies". Any number of strategies, in any member's Lab, may refer to one theory; only a retired theory refuses a new reference (N199, ADR 0071). When the member holding the built link stops referring, the theory reads Not built even if another member's strategies still refer to it, because the server cannot read that workspace on their behalf (O140). Deleting a strategy or an account removes its references, with a history note; the theory and its number stay (N104).

### 6.5 Seed catalogue

31 researched theories are registered in catalogue order right after migrating, in one transaction that checks every number against the seed table and rolls back on any difference; migrating again leaves them alone. The first 18 come from the Strategy Library design document; 19 to 31 are Yong's short-term extension (intraday momentum to triangular arbitrage). Seed prose follows the design documents and published sources; no performance figures are recorded; prior users are named only with a source (N94, N111, O62).

The nine profile fields can be filled by `pnpm --filter §tm/db library:backfill-v2` (dry-run report, then `--apply`), from the seed prose and worked examples only; Yong chose to **skip** this backfill on staging (2026-11-08), so the fields stay empty there until filled by hand (N115).

### 6.6 Library API

`GET/POST /api/v1/library`, `GET/PATCH /api/v1/library/{number}`, `POST /api/v1/library/{number}/retire`, `GET /api/v1/library/next-number` (the preview) and `GET /api/v1/library/conventions`; list filters `side`, `maturity`, `data`. Bodies are validated with the same schemas the database layer checks again (N95, N114).

---

## 7. Strategy Lab: strategies, numbers and versions

### 7.1 Strategy numbers

- Every strategy has its own number with record type **S**, laid out as theory numbers are (sequence-first, five digits, asset-class then timeframe letters): `S00001-SD`. The Lab's counter is separate from the theory counter, starts at 1 and is shared by all workspaces; numbers are gapless and never reused (N182, N183, ADR 0065, ADR 0066).
- **Issued at creation**, fixtures and empty drafts included. A draft that trades nothing yet gets provisional letters **SD**; the first save with instruments settles the letters once (S00005-SD may become S00005-ED); the digits never change (N186, ADR 0068, O136).
- **Letters.** Asset class: one traded class takes its letter (stocks S, ETFs E); several, A; a stock group counts as stocks; a list group takes its members' classes; watch-only indices do not count. Timeframe: a calendar schedule wins (week W, month M, quarter Q, year Y); otherwise the bars the conditions read (minute bars N, hourly H, weekly W, daily D); mixed or none, D (N101, O73, O79).
- **Shown wherever a strategy is named** (N285, ADR 0098): in its own Number column where a table lists strategies (Performance), and before the name everywhere else ("S00039-SD Earnings breakout"): Orders, pickers and filters, theory pages, notifications, and feed, route and broker warnings.
- `/strategy-lab/S00032-SD` opens a strategy; `/library/S…` also opens it for its owner. Lab search matches strategy numbers and theories' current and former numbers (N182, N183).

### 7.2 Strategy and theory

A strategy has its own S number and an **optional reference to any theory**. Saving, copying or accepting a strategy never creates a theory. The theory a strategy refers to shows on a line under its name ("Theory T00002-SM Name", or "Theory none referred") and in the list's Theory column (linked, sortable). Double-clicking the line (or F2) opens the theory search; a pick is saved at once; "No theory" removes the reference. A running strategy keeps its theory until stopped (N187, N191, N192, N205, ADR 0072, O138).

Records auto-created from strategies before N205 stay in the register with their links, and each such strategy shows that record as its theory (O141).

### 7.3 The Strategy Lab list

- Columns: Number, Name, Theory, Status, Assets, Version, Account, Latest back test %, Updated; sorted by strategy number ascending by default (page and list API); every header sorts (N167, N187, N188).
- Pill filters for text, status, asset, updated date, archived and Shared; the search finds strategies by S number and by theory number (N103, N121, N195).
- A tick box on each numbered strategy selects it for sharing (N125).
- **Numbered pages (N399; Yong 2026-11-28).** The list shows 50 strategies to a page, with "Showing 51–64 of 64 strategies", Previous, the page numbers and Next above it, in place of the plain count (moved from under the list at Yong's request, 2026-12-01; a list that fits one page still shows "N strategies"); the page is in the address (`page=`), and a filter, search or sort starts again from page 1. The Updated header reads "Updated" with the time zone in its tooltip, and the Name column is wide enough that names wrap less, so the whole table fits a laptop window. Before N399 the list loaded only the first 50 strategies, with no way to reach the rest.
- A strategy whose paper run is paused shows **Paused** beside its status, with the pause reason and a link to resume it in Orders. The status stays Actively executing; the pause is read from the run, the same record the Orders page and the pause notification use. The strategy page shows the same badge in its header, and its Execution section reads "Paused on paper" with the reason and a Resume button (N288).
- New strategy (blank or a copy of any strategy, archived included), Make a copy, Rename, Archive and Delete (C8).
- **What each door is for (N442; Yong's strategy creation brief v0.1, 2026-11-29).** New strategy keeps its four choices in order, each with a grey line under it in the dialog's hint style: "A blank strategy" and "A blank state machine" are "For stock & ETF trading" (O304), "An options process" is "For options trading" (its label no longer says "(Wheel preset)"; it still opens on the Wheel preset's two blocks, and the preset keeps its name in the editor), and "A copy of an existing strategy" has none, since a copy's type follows the strategy copied.
- **Options in the rules form (N443).** A strategy built in the rules form with any options leg, Entry or Exit, alone or beside shares, shows one warning on the Orders list of its first options leg, and the same warning in the Start checks to acknowledge: "This strategy trades options, which are usually built as an options process, where the legs are managed together as one position. You can keep this strategy as it is: it will still run." (O305). It shows as soon as a leg is set to trade options, which always names a right (O306). It never blocks: such strategies save, start and run as before. Options processes (their Asset blocks included), state machines and stock-only strategies never show it; a copy warns exactly when its source does. The Type tag still marks these strategies Options.

Users can create, save, open, rename, copy, archive and delete strategies. **Rename** also works by double-clicking the name (or F2) on the strategy page or in the list: Enter or leaving the field saves, Esc cancels, an empty name is refused; a single click in the list still opens the strategy. Only the name changes, so a running strategy can be renamed (N190, O138).

A **copy** takes the source's rules, orders, timing and risk settings and refers to the same theory; it gets its own S number, and back tests, versions and run history stay behind (C8, N199, N205). **Delete** is a soft delete: the strategy disappears everywhere while its versions and history stay linked to past orders (C8, ADR 0006).

### 7.4 Identity and versions

- A strategy has a stable identity and immutable published versions. Starting a strategy snapshots the draft as a new version unless it equals the current one. After a strategy has run once, every rule change publishes a new version at once. Rules cannot change while it is running; name, description and tags can (C9, ADR 0006).
- Every change carries the row version the client last saw; a stale one is refused, not overwritten.
- Metadata: S number, name, description, tags, owner, status, current version, theory reference, base currency (USD), time zone, timestamps, latest back test summary, legs' accounts.
- The definition is one validated JSON document per version (C34). **Schema 5** is current. Stored drafts and versions are never rewritten: older documents are converted on every read (`parseDefinition` runs `migrateV1` to `migrateV4` in turn) and draft hashes are kept, so nothing reads as changed since its back test. `pnpm --filter §tm/db strategies:migration-report` lists every converted strategy and what each conversion did (N84, N214, N217, N221; ADR 0049, 0073, 0074, 0076).
- Each strategy has a version history page.

### 7.5 Lifecycle

Business status: **Created** (draft; not monitored), **Under testing**, **Actively executing** (the runtime monitors data and may submit orders, on paper) and **Off**.

```text
Created <--> Under testing
Under testing --> Actively executing
Actively executing --> Off
Off --> Under testing
Off --> Actively executing, after validation and confirmation
```

Runtime health is separate from status: Starting, Monitoring, Waiting for entry, Entry pending, Position open, Waiting for exit, Exit pending, Paused, Error, Stopped. A running strategy can also be **paused** (by the person, a plan change or an automatic risk pause) and resumed on purpose (§12.4).

---

## 8. Strategy definition (the builder)

### 8.1 The strategy page

The strategy page is one full-width column in three numbered sections, each with a large heading and one line on what it holds (N171, ADR 0062, O129):

1. **Strategy**: What to trade, Entry, Exit, entry groups, Order handling, Risk limits, Validation, in that order. Order handling and risk limits sit here because the back test simulates them (O128); Validation is last because it checks everything above it and gates both the back test and Start (N173, O130).
2. **Back test**: one "Run a back test" card (end date and period, members, capital, costs and fills, Run, the latest back test against the current draft, a running test and the history), followed by the results (§11) (N175).
3. **Execution**: a **Ready to start** card (status, saved, validation and latest back test, each with a mark, and the status buttons with the start and stop dialogs); an **On paper** card (how legs are sent, what happens if a leg fails, accounts, latest back test, links to Orders and Performance filtered to this strategy); then Versions and status history. While the strategy runs the first card is titled **Running on paper** and holds Stop (N176).

The sticky save bar has a jump link per section with its state: Strategy (unsaved changes, or the problem and warning counts), Back test (not tested, matches latest, changed since latest), Execution (status). Sections have the ids `strategy`, `back-test` and `execution` (N172, N177).

The header shows the S number, the name (double-click to rename) and the theory line (§7.2).

### 8.2 What to trade

The **What to trade** card is the only place instruments are chosen (`trade` in the definition; N206, ADR 0073):

- **Specific assets** (`{kind: 'assets'}`): any stocks or ETFs, named by the Entry legs. Two or more are entered and exited together as one position (pairs, hedges) (O142).
- **A group of assets** (`{kind: 'group', universe, filter?, ranking?, splitTotal?}`):
  - **Group (members).** A built-in stock group, or the person's own list of up to 600 instruments. Built-in groups: S&P 500, Nasdaq 100, Dow 30, S&P MidCap 400, S&P SmallCap 600 and the eleven S&P 500 sectors; Russell 1000 and 2000 are defined but hidden until their member lists are loaded (N231, ADR 0080). Members are **today's** members for the whole test period, so back tests carry survivorship bias and say so (N14, O6), except the **S&P 500**, whose back tests read the members on each day from an imported history (N324, ADR 0112); former members no feed lists are left out (O208). The screener, paper and live runs and the ML trainer use today's members (O206).
  - **Filter** (optional): a condition on each member, where "this stock" means the member being checked.
  - **Ranking** (optional): a registry metric, highest or lowest first, top N or top N % (rounded down, at least 1). Ties break by symbol A to Z.
  - Filter and ranking run in that order at each **Check Entry**; there is no separate refresh schedule (N207, O143).
  - **Without a ranking**, every member that passes is a candidate, in symbol order, up to **Max instruments held**, which such a group must set (`group_needs_max_held`, O147).
  - **Amount per pick.** The group's Entry leg amount is per pick ("$2,000 for each pick") by default; "A total, split equally across the picks" (`splitTotal`) is an option (N212, O146).
  - **Sell a pick when it leaves the group** (the `leftGroup` rule): a holding that no longer passes the filter or falls out of the ranking is sold at the next Entry check (exit reason "Left the group: no longer selected"). Without it, each pick is kept until its own Exit when, so more than N may be held, each new pick still entering at its own amount; the strategy's risk limits still apply (N211, N222, O116).
- An index (the VIX) can be read in conditions but never traded: a leg, list or group refuses it with a note (N30, N193).

**Any symbol, anywhere.** Every instrument picker ends with "Another stock, ETF or index…", which opens a symbol box; a ticker or company name typed there is looked up through the person's data feed and joins every picker. Nothing has to be added beforehand (N193, ADR 0069).

**Kept as saved.** Strategies saved before the three-part model that used **per-leg conditions** or a **Selection group of these legs** (ranked legs) keep running exactly as saved (`entry.rankedLegs`, leg conditions), shown with a note in What to trade; the builder no longer offers them for new strategies (N213, O148).

### 8.3 Entry

- **Enter when**: one condition tree. With a group it is checked for each candidate and may use "this stock"; a condition on a named symbol gates every candidate (a regime filter such as "SPY above its 200-day average"). With specific assets it decides when the position opens. An empty Enter when is allowed for a group (every check rebalances) and for timed entries (§8.10); otherwise Entry needs at least one condition (`empty_condition`) (N210, N29).
- **Check Entry**: when Enter when, the filter and the ranking are evaluated (§8.4).
- **Fire when** (§9.2).
- **Legs**: the Entry orders (§8.8).
- **Risk distance**: one ATR period and multiple per Entry, entered once in the Entry card, read by risk sizing and by the ATR exit; the ATR exit's own distance is an explicit override (N67, O49).
- **Direction** is derived from the legs (Buy is long, Sell short is short) and shown, never stored (N77, O58).
- **Entry groups.** A strategy may have up to three more entry groups, each with a name and its own Entry and Exit (for example a long breakout and a short breakdown). Each further group shows one summary row (name, direction, leg counts) that opens to its cards. A new group starts in the opposite direction with group 1's legs mirrored. The strategy holds **one position at a time** and never flips it: groups are checked in order and one enters only while no position of any group is open (first to qualify wins a tie). Groups need re-entry "One cycle at a time" (`groups_single_position`) and specific assets (`groups_fixed_legs_only`); a stated direction must match the legs (`direction_side_mismatch`) (N41, N83, ADR 0044).

### 8.4 Check Entry and Check Exit schedules

Entry and Exit each have a schedule (`entry.schedule`, `exit.schedule`), edited as three boxes (N208, N209, N227, ADR 0078):

| Box      | Choices                                                                                         |
| -------- | ----------------------------------------------------------------------------------------------- |
| Which    | Every bar, 1st bar, 2nd bar, Last bar, Before the open                                          |
| Bar size | 1 minute, 5 minutes, 30 minutes, 1 hour, 1 day                                                  |
| Days     | Every trading day, or the last trading day of each week, month, quarter or year (NYSE calendar) |

- "Every 1-day bar" is once a day after the close; on daily bars 1st, 2nd and Last mean the same.
- **Before the open** is meant to check one bar (at most an hour) before 09:30 in paper runs and at the prior close in back tests: same data, same fill at the open (Yong's reading of "before", 2026-11-11). **Known deviation (N227, not yet fixed):** the paper runtime has no upper bound on that window (`apps/worker/src/runtime.ts`, the `beforeOpen` branch fires whenever data exists), so a runtime that starts mid-session still fires the check that day. Back tests behave as designed. A code fix is owed (§25).
- Every bar of a size can be limited to calendar days (for example every hourly bar on month-end days).
- Back tests check at the first run bar ending at least that long after the open and warn when the run steps on coarser bars; paper runs check when that bar is in, or by the clock when the rules read only daily bars (N226).
- Picking 1st, 2nd or Last from "every bar the run steps on" or on daily bars sets the bar size to 5 minutes in one step. "Last" only times when Exit when is checked; it closes nothing by itself (N257; flatten is §8.6).
- **No 1-minute feed exists yet**, so 1-minute checks run on 5-minute bars, with a back-test warning (O135).
- Saved schedules (`frequency`, `at`, the N184 bar cadences) read as the same checks through `scheduleFrom`; nothing is rewritten.
- **Absent Check Exit** means every bar the run steps on, which reproduces every saved strategy's results. A new group gets Check Exit = Check Entry, or once a day when Check Entry is a week, month, quarter or year end (O145).
- Exit when is checked only when Check Exit is due; positions, fills and the stops' best closes keep updating on every bar. Back tests warn when Check Exit is finer than the bars (`exit_schedule_finer_than_bars`) or is a calendar period (`exit_schedule_calendar`).
- Back test results show both schedules in words (N220, N227).

### 8.5 Exit

- **Exit when**: one condition tree, combined by OR across its top-level parts. It may read position values (§8.7), which is how every stop and holding-period exit is expressed: the builder's buttons under Exit when ("Add to Exit when: + Trailing stop, + Holding period, + ATR stop, + Expected move") add the matching condition by OR (N217, N221, N222, ADR 0074, ADR 0076).
- **Check Exit** (§8.4).
- **Legs**: the Exit orders (§8.8), with the **Mirror Entry legs** switch.
- A back test names which part of Exit when held: "Why it exited: Exit condition (trailing stop)" (N223).
- Exit when may be empty when Left the group or Flatten at session end closes positions (N256).
- **Exit rules kept as saved.** Strategies saved with the earlier exit rules (time stop, ATR stop, expected-move exit, trailing stop) are converted on read into the equivalent Exit when conditions where the results stay identical (Exit's Fire when "while true" with no confirmation or cooldown); elsewhere (another Fire when, or per-leg / ranked-leg strategies) the rules are kept as saved, listed under Exit when, and keep their own exit labels. Exit holds up to 6 rules (N211, N217, N221).

### 8.6 Order handling

- **Multi-leg policy.** Submit concurrently (default), sequentially in a chosen order, or the next leg only after the prior fill. A leg rejected or still unfilled after the **60-second leg timeout** cancels the remaining legs and flags the imbalance (default); the other choices flatten what filled, or leave it and alert. The timeout runs from the broker's acceptance of the order (from the send while no acceptance is known), never from the open for an order queued while the market was closed; a market order gets at least 180 s, and an order never sent is canceled at the close of the session it waited for (N475, ADR 0141). State machines' rebalance orders use the same clock. A held order that waits for its release logs why (N476). A new run never takes over positions an earlier, stopped run of the strategy still holds; Start names them and says so (N477). The UI never implies atomic fills. The timeout shows only when a phase sends several legs (C13, N78).
- **When the market is closed**: queue to the next regular NYSE session (default; rule-based NYSE calendar with holidays, weekend observance, 1 pm early closes and announced closures), cancel, or extended hours if the account supports them. This one strategy setting decides; legs have no extended-hours box of their own (C14, N75, ADR 0032).
- **Re-entry**: one cycle at a time (default), pyramiding up to a cap, or independent cycles (C15).
- **Exit waits for the full Entry fill** by default; a partly filled Entry leg at the timeout keeps the filled part open and Exit sizes to what is held (C13).
- **Allow timed entries without conditions** (§8.10).
- **Flatten at session end** (`flattenAtSessionEnd`, off by default; intraday strategies only): at the last bar of each NYSE session (13:00 on early closes), after Exit when, whatever a cycle holds is closed and its working orders canceled; exit reason "Session end". Back tests close at that bar's close less slippage; paper flattens with market orders on its passes in the session's last five minutes (from 15:55, or 12:55). Yong accepted this asymmetry as designed (O156). A daily-only strategy refuses it ("Flatten at session end needs an intraday bar size") (N256, ADR 0090).

### 8.7 Conditions and expressions

A condition compares two independently configured expressions: `left  operator  right`. Conditions nest in **All of these** / **Any of these** groups with NOT; the builder makes grouping visible and lets the person add, remove, reorder and duplicate conditions, groups and legs. Duplicating gives the copy and everything inside it new ids, and a duplicated leg is named "<leg> copy", "<leg> copy 2" (N154, ADR 0060). **Each side picks its own instrument**; nothing inherits a global symbol. When What to trade names a stock or ETF, new conditions, values and legs start on it (N273).

**Operators:** `<`, `<=`, `>`, `>=`, `=`, `!=`; crosses above, crosses below; between, outside; is available, is stale; and **Not needed** (`is_true`) for yes/no metrics, which holds when the metric says yes and is unknown without data (`not_needed_needs_yes_no` elsewhere). A crossing is true on one bar only (N216).

**Value types** (the builder's Type list):

| Type                                              | What it reads                                                                                                                                                                                                                                                                                                                                                                                                     | Refs                    |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Fixed number                                      | A constant.                                                                                                                                                                                                                                                                                                                                                                                                       | v1.0                    |
| Market data                                       | A field (last, bid, ask, mid, open, high, low, close, volume, VWAP) of any instrument at a bar interval, with a bar offset ("Bars ago", 0 = latest completed bar, up to 500). Back tests read quote fields from the bar close and VWAP from the typical price, and say so.                                                                                                                                        | C11                     |
| Indicator                                         | SMA, EMA (seeded with an SMA), ATR (Wilder), Highest value, Lowest value, rate of change. **Highest/Lowest** cover the Period bars ending "Bars ago" bars before the bar checked; the builder starts Bars ago at 1, so "close above HIGHEST(high, 20, offset 1)" is the textbook breakout; at 0 it warns `breakout_includes_current_bar`. RSI and Bollinger bands are offered as a metric and statistics instead. | C11, N40, N68, ADR 0049 |
| Calculation                                       | Add, subtract, multiply, divide, negate, absolute value, min, max of other expressions (for example the PEP − KO spread).                                                                                                                                                                                                                                                                                         | C11                     |
| Statistic                                         | Of any expression over N bars (2 to 500, optional offset): `STDDEV`, `ZSCORE` (sample deviation, n − 1; unknown when the deviation is 0), `BB_UPPER`, `BB_MIDDLE`, `BB_LOWER` and `BANDWIDTH` ((upper − lower) ÷ middle). Bollinger statistics use the population deviation so they match the BBANDS indicator (O2).                                                                                              | N8, N9, N33             |
| Metric (price-based)                              | Registry price metrics (§8.7.1).                                                                                                                                                                                                                                                                                                                                                                                  | N1                      |
| Fundamental metric (company filings)              | Registry fundamental metrics, point in time; needs a company data feed (`missing_company_feed`).                                                                                                                                                                                                                                                                                                                  | N34 to N36              |
| Options metric (end-of-day)                       | Registry options metrics from the daily options recording; offers only recorded underlyings and shows each one's latest signal date; needs an options data feed (`missing_options_feed`).                                                                                                                                                                                                                         | N55, N56                |
| Earnings, deals and rates (EDGAR, FRED)           | Registry event metrics, starting on Days since earnings.                                                                                                                                                                                                                                                                                                                                                          | N145                    |
| Session (intraday): VWAP, high/low, opening range | Registry session metrics.                                                                                                                                                                                                                                                                                                                                                                                         | N254                    |
| Machine learning (model scores)                   | `ml.score` of a registered model series.                                                                                                                                                                                                                                                                                                                                                                          | N240                    |
| Position value                                    | Values of the current cycle (Exit when and Exit order prices only; §8.7.2).                                                                                                                                                                                                                                                                                                                                       | C10, N217, N221, N255   |

Bar intervals include 5 minutes, 1 hour and 1 day (4-hour reads as hourly for the bar plan); indices give daily bars and the close only (`index_daily_only`) (N30, N179).

#### 8.7.1 The metric registry

One definition per metric (`packages/domain/src/strategy/metrics.ts` and its siblings) serves conditions, group ranking, the screener and the pattern factor store. Values are fractions (0.12 is 12%). Each metric lists the asset classes it can be computed for; too little history gives unknown, never 0 (N1, ADR 0040).

| Category               | Metrics                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Price                  | **Return** (close ÷ close N bars ago − 1 on daily bars; 1, 3, 6 or 12 months at 21 bars a month, optional skip of the latest month); **Return vs. benchmark** (own return minus the benchmark's, benchmark from the strategy's instruments, SPY by default); **Moving-average distance** (close ÷ SMA − 1); **Volatility** (sample SD of daily returns × √252); **RSI** (Wilder, with an interval and bars ago); **Above 52-week low** / **From 52-week high** (split-adjusted close ÷ the lowest daily low or highest daily high of the last 252 bars, today's included, − 1) and **Days since 52-week low / high** (trading days since the bar that set it: 0 when today's bar did; a tie counts from the latest day; stocks and ETFs only, N290). Other price metrics also accept indices. **MA slope** (SMA(period) now ÷ SMA(period) `bars` bars earlier − 1; MA20 against the bar before by default, N381); **Relative volume** (today's volume ÷ the mean volume of the `window` bars before today, today left out; 60 by default; stocks and ETFs only, and on IEX bars it measures IEX's share of volume, N382); **Drawdown from high** (close ÷ the highest close − 1, 0 on a new high: over the last `window` bars, today's included, or with window 0 over all loaded history, which makes back tests and paper runs load from the data start, up to 20 years, N383). |
| Fundamental            | P/E (price ÷ diluted EPS TTM; unknown when EPS ≤ 0); earnings yield; dividend yield (cash dividends declared per share TTM ÷ price; 0 for a company whose filings show earnings but no dividends paid in 15 months; unknown when it pays without a per-share figure); price-to-book (unknown when equity ≤ 0); EV/EBITDA (unknown when EBITDA ≤ 0; missing debt, preferred and minority interest count as zero, O19; EBITDA = operating income + D&A, O23); dividend-growth streak (fiscal years, O21); revenue, net income and EPS (TTM). Market cap = price × cover-page shares. Per-share figures are put on today's share basis using raw and split-adjusted closes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Options                | `options.iv30`, `options.atm_iv`, `options.expected_move_1d_pct` / `_1d_usd` / `_5d_pct` / `_5d_usd` (IV30 × √(N ÷ 365)), `options.straddle_move_pct`, `options.iv_rank_252d`, `options.iv_percentile_252d` (unknown under 120 days of IV30 history), `options.iv_rv_ratio`, `options.skew_30d` (25-delta put minus call IV), `options.term_structure`, `options.put_call_volume`, `options.put_call_oi`, `options.call_gex`, `options.put_gex`, `options.net_gex` (dollars per 1% move, assuming dealers short every put and long every call). No parameters. A rule reads the latest signal whose session had closed by the bar, at most 5 trading days old (O38).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Earnings, deals, rates | `earnings.days_since_earnings` and `earnings.next_earnings_days` (NYSE trading days: 0 on the release day; a Friday release is 1 on Monday); `earnings.sue_ts` (time-series SUE: (EPS − EPS a year earlier) ÷ population SD of the last 8 such differences; unknown under 8); `earnings.surprise_pct`; **Earnings window** (yes/no: 1 when the bar date is within From…To trading days of a release, −20 to +20); `deals.spread_pct` ((offer − close) ÷ close for the target's active cash deal read with high confidence; unknown otherwise or once closed or withdrawn); `rates.tbill_3m` (FRED DTB3 as a fraction); `rates.credit_spread_ig`, `rates.credit_spread_hy` (ICE BofA option-adjusted spreads), `rates.term_spread_10y2y`, `rates.ust_10y`, `rates.ust_2y` (fractions, as currently published by FRED; N322); `short.shares`, `short.days_to_cover`, `short.change_pct` (FINRA consolidated short interest, read from FINRA's publication date about seven trading days after settlement, carried forward; N323). Each reads the latest record on or before the bar; a release counts from its 8-K acceptance time. Event entries should use Fire when "once per cycle" (O112).                                                                                                                                                                                     |
| Session (intraday)     | `session.vwap` (Σ typical price × volume ÷ Σ volume since the open), `session.high`, `session.low`, `session.opening_high`, `session.opening_low` (bars starting before open + range minutes; presets 5, 15, 30, 60, any 1 to 390; running during the window, then fixed). A session is the NYSE regular session of the bar's date (09:30 to 16:00, 13:00 on early closes); a value uses only that session's bars that have ended. Worked out at evaluation from the finest loaded intraday series, adding no bar series; unknown before the first session bar ends and on daily bars. Bars ago is an error on them. Saving warns "Session values need an intraday bar size in this strategy" on a daily-only strategy, and, when the only intraday piece is a check cadence, that paper runs need an intraday series in the rules (`session_needs_rule_series`, O157).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Machine learning       | `ml.score`: the latest prediction of a registered model series dated on or before the bar (visible from that date's close); unknown when over 45 calendar days old or when the member has none (§16.6).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

**Measures added 2026-12-06 (N628 to N630, ADR 0167).** All three read daily bars and are unknown, never 0, until their history exists:

- **Double-EMA slope** (`double_ema_slope`, category price, parameter EMA period 2 to 250, default 13): D = EMA(EMA(close, period), period) with the library `ema()` on daily closes adjusted for splits and dividends; value = 1000 × (D today − D one bar earlier) ÷ D one bar earlier, per mille a day (2 is 0.2% a day). Unknown until both EMAs and the prior bar exist.
- **Stochastic trend line** (`stochastic_trend`, stocks and ETFs only because it needs highs and lows; parameters Window 2 to 500, default 55; K smoothing 1 to 50, default 5; D smoothing 1 to 50, default 3; J line EMA 1 to 50, default 3): RSV = (close − lowest low) ÷ (highest high − lowest low) × 100 over the window, 0 when the two are equal; K = SMA(RSV, k, 1); D = SMA(K, d, 1), where SMA(x, n, 1) is the TongDaXin SMA, the same recursion as `wilder()` with the library's seeding; J = 3K − 2D; value = EMA(J, smooth). It reads about 0 to 100 and can overshoot both ends.
- **Days since high** (`days_since_high`, stocks and ETFs; parameter Window 2 bars up to all history, default 500, presets 252, 500, 1,260): trading days since the highest split-adjusted daily high of the last `window` bars, today included; 0 when today set it; a tie counts from the latest day; unknown until `window` bars exist. Days since 52-week high is the same measure with a window of 252 and is unchanged.

**Flow measures (N556, N557, ADR 0152; 2026-12-03).** **Close location** = (close − low) ÷ (high − low) of the daily bar, unknown when high = low; **Relative volume** has an Average choice, mean (the default, unchanged) or median. The factor store adds `abnormal_volume` (the day's volume ÷ the median of the 50 prior stored volumes, the day itself never in it; unknown under 50 days, with a missing volume or a zero median) and `close_location`; rows stored before N556 were filled once on the companion (N558). Both were computed from IEX bars until 2026-12-05 (§16.8).

Ranking accepts every category; a member without a value is left out as "no value" (N64).

#### 8.7.2 Position values

Allowed only in Exit when and Exit order limit or stop prices, only for instruments an Entry leg trades, and not with crossing operators. With no Entry fill yet a position value is unknown, so its condition does not hold (C10, ADR 0027).

| Position value                                     | Meaning                                                                                                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry price, Gain %, Unrealized P&L, Quantity      | Average Entry fill; gain positive when winning (also for shorts); marked at the latest Check Exit close.                                                                                                      |
| Off best close since entry % (`off_peak_pct`)      | How far the close is below the best close since entry (above the lowest, for a short). "> 5" is a 5% trailing stop. The best close starts at the entry price.                                                 |
| Trading days held (`days_held`)                    | Trading days from the day Entry first filled, that day included; "≥ 5" holds five closes. Counts trading days on intraday bars too.                                                                           |
| Minutes held (`minutes_held`)                      | Whole minutes from the earliest Entry fill to the evaluation (the bar's end in back tests, the pass time on paper). A 09:40 fill makes "≥ 30" first true at the bar ending 10:10.                             |
| Below entry, in ATRs at entry (`atrs_below_entry`) | (Entry − close) ÷ ATR, with the ATR (daily, Wilder, its own period) fixed when Entry is decided; "> 2" is a 2-ATR stop.                                                                                       |
| Move since entry, in 1-day / 5-day expected moves  | The move since entry in units of the first Entry leg's options expected move captured when Entry is decided; positive in the holding's favour, so "> 1" and "< −1" are the two sides. Needs the options feed. |

Closes for these values are read at the **Check Exit bar size** (5-minute closes for every 5-minute or 1-minute check, hourly for hourly, daily otherwise; the ATR stays daily), and **no close from before Entry first filled** is read (N215, N225, O144). The cycle keeps the best close, the ATR and the expected move with it, in back tests and on paper (N148).

### 8.8 Orders (legs)

Entry and Exit each hold order legs. Every leg defines its instrument (or "each pick" for a group), side (buy, sell, sell short, buy to cover, close), quantity, order type, limit or stop expression, time in force, trading account and timing (§8.9).

- **Quantity types**: units; cash amount; % of equity; **Risk**: an amount (dollars or % of equity) over a distance (the leg's stop price, or the Entry's ATR distance) (N73). With the ATR distance: quantity = floor((equity × risk % ÷ 100) ÷ (ATR × multiple)), using equity to the cent and the daily Wilder ATR to 4 decimals as of the decision bar, exactly as the results show them. No ATR or a quantity of 0 places nothing, with the reason recorded. The quantity is then lowered to fit buying power, the maximum order size and the maximum exposure, naming the limit; sizing never overrides a limit. Risk sizing is for Entry legs (`risk_atr_entry_only`) (N42, N67).
- **Rounding**: **Up, at least 1 unit** (default for new legs: any size above zero buys at least one unit), down, or to nearest. No fractional shares. A saved leg with no rounding reads as down (N273, C16).
- **Order types**: Entry legs market, limit, stop or stop-limit; **Exit legs market, limit or close** (stops are expressed in Exit when; saved stop Exit legs keep working as saved) (N80, O51).
- **Time in force**: day, GTC, IOC, FOK.
- **Accounts**: a new leg starts on a broker's paper account (Alpaca paper) when one is connected, the default first, otherwise on the built-in paper account; never a live account (N28). Capabilities (order types, time in force, sides, extended hours, short selling, shortability) drive validation (C20).
- **Mirror Entry legs** (on by default for new strategies): each Entry leg has an Exit leg on the same instrument and account with the opposite side and quantity, at market, regenerated on every Entry edit and not editable. A leg sized by cash, % or risk becomes a Close. Off: Exit legs are built by hand (N74).
- A group has one Entry leg trading each pick and Exit legs that close it (N2).

### 8.9 Timing

Each leg has one timing mode: **immediate** (when its phase qualifies), **exact date/time** (zoned; a time without a zone is invalid; a past time is refused), or **relative delay** (an amount in seconds, minutes, hours or days after a durable reference event: Entry trigger, Entry submitted, partly filled, fully filled, position opened, or another named leg submitted or filled). Relative timing references a durable event id, and scheduled actions survive restarts without duplicate submission. With a group (or kept-as-saved per-leg strategies) only immediate and phase-relative timing are offered (N76).

### 8.10 Timed entries without conditions

"Allow timed entries without conditions" (in Order handling) lets a timed leg go on its timing alone, so an Entry leg at an exact time opens a cycle by itself; off, timed legs also wait for their phase's conditions. Not available with a group (`slots_timing_only`) (N79).

### 8.11 Risk limits

Required before Start and simulated in back tests: max order notional, max strategy exposure, max active orders, daily loss limit and price collar. Optional: maximum drawdown and **Maximum instruments held** (`maxInstrumentsHeld`, instruments with a position). Also optional, but 1% on new and existing strategies: the **Trailing stop** (`trailingStopPct`): once the strategy holds positions, every position closes with market orders when the strategy's equity falls more than that % of the money in its positions (the largest gross position value while holding) below its best since it went from flat to holding; no new Entry until flat again, the strategy is not paused, and it is a trigger level, not a guaranteed maximum loss (N291, ADR 0100). On paper it is judged on the strategy's own bars: every pass for a strategy with an intraday rule, otherwise when a new daily bar has closed, as in back tests (N306, ADR 0105). Paper defaults: $10,000 per order, $25,000 strategy exposure, 10 active orders, $1,000 daily loss, 5% price collar, 60 s stale data. No leverage: exposure may not exceed strategy equity (C16, N82). The checks themselves are in §12.3.

### 8.12 Validation

The draft always saves; validation problems block back tests and Start, and warnings are acknowledged. Blocking checks include: an invalid, removed or untradable instrument (`removed_instrument`, `instrument_not_tradable`); an unsupported indicator or parameters; missing feed coverage (`missing_company_feed`, `missing_options_feed`); a missing, inactive or incapable account (order type, time in force, short selling, `not_shortable`); invalid quantities, timestamps or relative references; circular timing; an Exit that would sell without a long or cover without a short; position values outside Exit; missing required risk limits; a crossing with confirmation bars (`cross_with_confirmation`); a group without a ranking and without Max instruments held; Left the group without a group or twice; "Not needed" on a non-yes/no metric; Flatten at session end on a daily-only strategy; Bars ago on a session value; group and direction rules (§8.3). Warnings include non-atomic multi-leg execution, extended-hours limits, a breakout window that includes the current bar, session values without intraday series, stale or missing back tests, coarser back-test bars than the checks, and one ATR distance watching the first leg of several (C16, N29, N40, N56, N71, N207, N211, N216, N254, N256, N260).

### 8.13 Builder defaults

New strategies, entry groups and assets start with Fire when **Immediately**, legs rounding **up**, new conditions and legs on the What to trade asset, and Mirror Entry legs on. Saved strategies keep their stored choices (N273).

### 8.14 State-machine strategies

A second definition form beside the rules form (state-machine brief v1.4, ADR 0124), built in phases P1 to P3b (all built). The definition has `form: "state_machine"` and its own `machineVersion` (1): `trade` (the instruments the rules read), `machine` (states and ordered rows), `execution` and `risk`, and no Entry or Exit. Only the code that parses, stores and lists definitions sees both forms (`parseAnyDefinition`); every reader of Entry and Exit gets rules-form documents only, and a state-machine document never passes through the rules form's migrations (N384).

- **States** have a name and a target portfolio: up to 10 stocks or ETFs, long weights of 0–100% of equity adding up to at most 100%, the rest cash; no instruments is all cash.
- **Rows** are tested from the top at each daily close and the first true row decides the day: go to a named state, or **stay**. Only the last row may have no rule, and it must name a state: the run starts there (warm-up) and lands there when nothing else is true. If any row above the first true row is unknown, the day is a stay, so a missing bar never lets a lower row win (N386).
- **State operands**, in state rules only: the current or prior state is one of a set; days in the current state (the entry day is day 1); days in any of a set of states, counted across moves within the set. They are never inside a statistic or a calculation and never read bars ago (O261). A row may reuse another row's rule by reference, also inside OR or NOT; references may not loop (N385).
- **Validation** (N385): rows read daily bars of the listed signal instruments only, with no position or session values; targets are stocks or ETFs with a price feed; notional limits are % of equity (100% by default) and warn below the largest target; there is no strategy trailing stop on this form (O262 for the daily loss limit).
- **Evaluation** (N386): one pure evaluator serves the back test, paper and Start's replay; days are derived from the switches, never a stored counter.
- **Rebalancing** (N387): a switch decided at a close trades at the next open toward the new state's weights, per instrument held or targeted. A leg under 0.5% of equity is not traded; if every leg is under 5%, the state changes with no orders. Sells go first and buys are sized from the cash they leave, in whole lots, never past the cash.
- **Completion** (N388): an unfinished transition (a partial fill, a cancelled order) is tried again on the next closes, for up to 5 trading days after the transition day (O264), then marked stuck; a new switch supersedes it. Completion only finishes the transition; holdings that drift with prices are never repaired. A drawdown or daily-loss halt skips buys and lets sells go.
- **Back test results** (N389): the state path is replayed from the first loaded bar with no orders, and the run's first day moves to the replayed state, as Start does on paper. The result keeps each transition (deciding row, its checks, outcome, attempts) and the time and return in each state; win rate and other cycle figures are not applicable. The builder and the app's back test job follow in P3b (O265, O267).
- **Saving** (N390): a state machine is saved, versioned, numbered (timeframe D, the targets' asset class), copied and shared like a rules strategy; a save of the other form is refused. Its page shows the states, rows and risk read only until the builder (P3b).
- **Paper** (N391): each pass decides every close not yet decided with the same evaluator as the back test. At Start the run replays from the feed's first daily bar with no orders (O268), then shows the replayed state, since when, and the rebalance it would place; nothing trades until the person confirms. Each transition is kept with its deciding row, Why lines, outcome and rounds.
- **Transitions on paper** (N392): sells go first, then buys sized from the cash they leave; an incomplete transition gets a new round at each later close for up to 5 trading days, then is stuck and the person is told; a newer switch supersedes it and cancels its working orders. The % of equity limits become dollar limits at each order, with the account limits and the price collar; a paused run keeps deciding and places nothing. Start warns when another run on the same account trades one of the targets. Days in a state count NYSE trading days (O266).
- **Back tests in the app** (N393, N394): Run back test sends a state machine to the machine engine on daily bars, at most 5 years, over the whole signal set. The results show a States section (time, share and return in each state), every transition with its deciding row and Why lines, and every stay; win rate, profit factor and cycles read "Not applicable".
- **Run view and Performance** (N395, N396): the run shows its state and day count, the last transition with its Why lines, its transitions and its stays since Start. Performance shows a States card for a state machine, and its cycle figures read "Not applicable". Stays on paper report P/L in dollars (O269).
- **Why on order details** (N523, ADR 0147): a state-machine order's details show the decision behind it from the stored transition its cycle belongs to, in place of a leg's conditions and trigger: Decided (the close), State (before → after, or Start in a state), Rule (the row), Round (which round of the rebalance, and that an earlier round did not finish), Outcome, and the row's values read at that close, worded as the run view's Why lines and named from the order's own version. A Start transition also records how the replay entered its state: the close of the replay's last switch, the state it left, the row and that row's checks (or the fallback state when nothing had switched); runs started before N523 say plainly that this was not recorded. Nothing is recomputed at display time. Leg-based orders are unchanged.
- **Builder** (N397): signals; state cards with holdings in words and where each state is entered or read; rows in priority order with up and down, each reading "when ... → go to ⟨state⟩ / stay" with its rule folded below; state operands and row references in the condition editor; risk and execution collapsed; one Save for the whole document. New strategy offers "A blank state machine".
- **Rows decide with three values (N386).** Each row's rule is true, false or unknown (a missing bar, a metric without a value, a reference that would loop). Rows are tested from the top and the first true row decides; an unknown row above it makes the close a stay recorded with the reason "unknown", so a row that cannot be decided blocks every row below it and a missing bar never lets a lower row win (`decideDay` in `packages/domain/src/strategy/machine-evaluate.ts`). Stay reasons are kept as `row` (a stay row won), `same_state` (the winning row names the state already held), `unknown` and `no_row`.
- **The starting state.** The last row has no rule and names a state; validation refuses any other shape for it. It is true on every close, so the machine lands there when nothing above it is true, and the Start replay and the back test both begin in its state on the first loaded day (`fallbackStateId`, `replayMachine`).
- **Two day-count bases, kept apart (N616).** Days in a state are always derived from the switches, never from a stored counter, so pauses and missed passes cannot change them. (1) What a day is: back tests and the Start replay count the sessions in the loaded bar list, so the path never depends on a calendar outside the bars; the paper runtime counts NYSE trading days (`machineView` with `tradingDaysBetween`, O266). (2) Where the count starts: the run's "day N in it" runs from when the state was chosen, the replay before Start included; **Time in each state since Start** counts only days since Start. The execution page labels the two and says so.
- **Close readings: "Why this state?" (N619, N620, ADR 0165).** For each close the paper worker decides it stores one `machine_close_decision` row (migration 0155): the state coming in and after, switch or stay with the stay's reason, the deciding row, and every row tested from the top with its truth and each check's values, up to the deciding row (all rows when none was true). It uses the same `rowTruth` and condition checks as the decision itself. Recording is forward-only: a close already kept is never rewritten, and closes decided before the table existed stay "Not recorded". The one exception is Start: the first pass replays the whole history and keeps only its newest 10 closes (`KEEP_CLOSES`), so a new run has readings for its last 10 replayed closes. The execution page's **Why this state?** has a Close picker (newest first) and one closed **Row by row** section in which each row collapses to its truth, number, outcome and Decided mark and opens to its conditions in words with the values compared; the last transition's record follows. Wording uses the strategy's current definition. Back tests are unchanged and keep their own transition and stay records.
- **The execution page (N616, ADR 0164).** A state machine's execution page (§12.9) shows, per run, **Current state** (state, since, day N in it, the last close decided, what the state holds, Why this state?), then **Time in each state since Start** (State, Stays, Days, Share, P/L in state) in place of cycle results, the Cycles list, and **Transitions** (Decided, Change, Row, State, Outcome, Attempts, Why); Row is the deciding row's number, or for a Start the replay's entering row, and "—" when not recorded (N620). It reads the same data as Strategy Lab's State card (`machineRunsOf`). Execution's "See States" links open it.

### 8.15 Options trading (paper)

US equity options trade on paper since late November 2026 (options trading brief v0.2 and its build, ADR 0123; options process brief v0.1, ADRs 0127 to 0129, 0131, 0132; Wheel brief v0.5, ADR 0126). Everything here is paper only: live options are outside the first live scope (brief v0.5 D2) and wait for O303 (§22.2).

**Switches and accounts (N356, N357).** The server's `OPTIONS_TRADING_ENABLED=true` on web and worker turns options on; with it off every options leg fails validation with a plain reason, no options run starts and no options job runs (`docs/deploy.md`). An options run needs an Alpaca paper account (never the built-in simulator) whose options level, read from the broker with the account's balances and never assumed, covers its legs: 1 for covered calls and cash-secured puts, 3 for spreads and other combos. Accounts are kept apart both ways: an account with an options run takes no stock or ETF runs, and the reverse (`strategy_runtime.trades_options`).

**Option legs in the rules form (N354, N355, N358, N443).** A leg's optional `option` field names the right, a strike rule (at the money, % moneyness, or a delta, N370) and an expiry rule (target or minimum days to expiry). Contracts are Core instruments registered only by the worker (`register_option_contract`, keyed by OCC symbol and the stock or ETF underlying). Sizing, pre-trade risk, books, exposure and equity limits use price × multiplier (100), the same arithmetic as before when the multiplier is 1. A rules-form strategy with any options leg shows one warning in the builder and in the Start checks, which the person acknowledges.

- **Combos (N368, N369).** Up to 4 legs, one expiry, whole contracts, net calls and puts held never below zero (so no naked short leg), level 3 to start. Max loss and buying power come from the width at pricing time. A combo is placed as one multi-leg order at the net mid, re-priced once together and canceled together; it closes as one order, or leg by leg with short legs first when that close is refused or times out. Held options count what they can still lose (a combo its max loss), per run, never paired across runs (N379).
- **The option reserve (N470, ADR 0139).** One rule says what an options position sets aside: full spread width plus any debit (credits ignored); a lone sold put strike × 100; a covered call nothing. Combos, sold option risk, sold leg sets, the Wheel's working cash, back tests and the Accounts card all use it.
- **Cash-secured puts and rolls (N375, N376).** A put sold to open alone needs level 1 and counts strike less premium × 100 as its order size and exposure, and strike × 100 as the buying power an assignment would need. The roll rule (`optionRoll`, calendar days to expiry, below the Entry's minimum days to expiry) closes the cycle's contracts, short legs first, and opens the Entry's options legs again on later contracts in the same cycle; shares stay held.
- **Exits (N364).** `optionTarget` (% of premium) and `optionDte` at Check Exit. On expiry day positions are closed from 15:00 at the mid and from 15:20 at the touch, never canceled; a contract out of the money at expiry settles at 0 with an `expiry` fill before reconciliation.

**Options processes (N417 to N427, ADRs 0127, 0128).** A process is a strategy made of blocks instead of Entry and Exit: `definition.process = { units, blocks }`, at most 6 blocks, one underlying (a stock or ETF) and one account, no strategy-wide exits, no trailing stop and no session flatten.

- **Blocks.** An options block has an action (Sell or Buy), a kind (put or call), its strike and expiry rules, an optional cost floor (Sell Call only: the call's strike is raised to at least the unit's share cost), its own exits (profit target, days to expiry, roll) and an outcome map: **Expired**, **Closed early** and, on Sell blocks, **Assigned** (a sold put assigned or a sold call called away), each leading to repeat, another block, or End. An **Asset block** buys one lot or sells all of the unit's lots of the underlying at market, with the outcome Filled (N426, N427).
- **Units and tracks.** Each of the `units` runs through the blocks on its own track, with its own lot ledger. A Sell Call is placed only for a unit holding its own lot; an Asset Buy only when cash covers the whole lot plus 5 bps; a part fill's remainder goes at the next decision.
- **Checks (N418).** Every outcome has a target, no target leads to a removed block, each exit is set once. Warnings from walking every path a unit can take: End reached while holding shares, a Sell Call reachable with no shares, a Sell Put reachable while holding shares.
- **Leg sets (N425).** A block may hold 2 to 4 legs opened at one attempt. A bought set's outcome comes once every leg has closed; a set that fills partly holds its filled legs and tops up the others on the held expiry at the next decision.
- **The decision.** A process decides once a trading day at its Entry check time in the regular session (the editor shows this "When it decides" section first, above the blocks, N642); each move of a unit is a `strategy_transition` row of kind `process` (N422). A placement that ends unfilled (every order canceled or expired, nothing filled) ends that day's entries, and the strategy page says so with the New York time the last order ended (N575, N576).

**Sold leg sets (N431 to N435, ADR 0129).** A set that sells legs is accepted only when it is **defined risk**: for each right it sells no more legs than it buys (errors `process_set_naked_call`, `process_set_naked_put`); every leg keeps the first leg's expiry, and the set needs level 3.

- **One order.** A sold set opens and closes as one multi-leg order through the combo path, so it is never half filled; if the close is refused or not filled, that unit's legs are closed one by one, short legs first.
- **Before expiry.** From 15:00 on expiry day the set closes as one order; from 15:00 the session before, it closes while a short leg is within 2% of the price. Both read "Closed before expiry", which counts as Expired.
- **Assignment.** The outcome order is Assigned over Closed early over Expired. An assigned leg breaks the set: the next pass closes the rest, short legs first; a put's delivered shares are sold at market (`assignedShares: sell`, the default) or kept as the unit's lot (`hold`, which then reserves strike × 100 for each short put); shares an assigned call takes are always bought back, so a process never holds short stock. The unit moves on Assigned once the set is closed and the shares are settled.
- **Cash.** Each unit's set reserves its buying power (full width plus any debit) until it closes; its short legs never count against lots, cover or put cash.
- **Net floor (N507, N569).** A credit set at the mids must take at least max($0.10, 20% of its width) for a single credit spread, or max($0.10, 10% of the widest constituent width) for two or more spreads (an iron condor); otherwise it is refused `option_net_floor` with its figures. A refused set with every leg priced keeps its true max loss and buying power (N570).
- **Price walk, policy B (N574, ADR 0145 amended 2026-12-04).** A credit set with a floor, at entry, walks from the net it was sent at to its floor in **4 equal steps, 90 seconds apart**, the last step being the floor, never through it; a fill at any step ends the walk; the set is canceled once the floor has worked **120 seconds** unfilled (8 minutes in all). Each step is one broker replace, recorded on every leg as `option_reprice` with the set's net and step, and its leg quotes are read in one request. Single-leg orders, debit sets and closes keep the one re-price at 120 s and the cancel 120 s after it (N363).
- **Credit-multiple stop (N565, N640, ADR 0171).** A block exit `optionStop` with a multiple M > 1 on any block whose position is sold: a single Sell Put or Sell Call block (a cash-secured put, either Wheel block, a single sold call) or a sold set. It fires when the buy-back cost reaches M × the credit taken (inclusive), a net loss of (M − 1) × credit, labelled as such; a single leg closes its contract as one order through the normal single-leg close path, a set closes as one set order; either way the block's Closed early transition follows. The value is read as the profit target reads it: mids on paper, closes in back tests. A bought block refuses it (`process_stop_not_sold_set`, "the stop at a multiple of the credit is for a block that sells options"); a debit-based stop for bought blocks is a separate, undecided rule.
- **Undefined-risk sets (N560, N561, ADR 0154).** A block may set `allowUndefinedRisk` (off by default; off keeps N431's errors word for word). On, the builder, validation and summary show a standing warning, the set counts at its stress loss (intrinsic payoff at ±15%, the worse side, credit not counted) for back-test buying power and suggested limits, and it can be back tested; **Start is refused** ("Alpaca does not accept uncovered short options"). The one-time broker probe (N561) is armed only by the worker's `UNCOVERED_PROBE_ACCOUNT` and `UNCOVERED_PROBE_DATE`.

**The Wheel (N402 to N411, ADR 0126; N417, schema 7).** The Wheel is the process preset with two Sell blocks: Block 1 sells a put and Block 2 a covered call, Assigned moving between them and Expired and Closed early repeating, with the cost floor on Block 2. Its plain form is planned by `planWheel`: calls for uncovered lots, puts only with no shares and as many as available cash covers, up to the units. Sales are kept as `wheel_sale` rows rebuilt from the run's fills every pass, and a run's sales split into campaigns (N585, N586, §12.9).

- **Exclusivity (O276).** Start refuses an options process (a Wheel or any other) on an account where another active run trades the same stock, and refuses any run on an account where an options process already trades that stock: "an options process (a Wheel) must be the only run there that does" (`wheelAccountProblem` in `packages/db/src/options-trading.ts`, checked at Start for both strategy forms). State-machine runs count on both sides: a state machine trades the instruments its states hold (not the ones it only reads as signals), so Start refuses a state machine holding an options process's stock on that account, and an options process on an account where a state machine holds its stock (N635, ADR 0169, Yong 2026-12-06; ADR 0169 also supersedes ADR 0126's "share-holding run" wording with "the only run trading its stock"). The account split (options runs and stock/ETF runs never share an account, ADR 0123) usually refuses these first, with its own words.

**The quote gate and recorded refusals (N362, N479, N507 to N511, N577; ADRs 0123, 0142, 0145).** An options order is sent only on a two-sided quote **no more than 60 seconds old** during market hours and with a spread **no wider than 30% of the mid** (`OPTIONS_MAX_SPREAD_PCT`, default 30); quotes are read on the options budget class at most every 15 s. A sold set's wing (a bought protective leg) needs only a fresh two-sided quote; sold legs keep the 30% test.

- **Refusals** are recorded on the order with their reason (`option_quote_missing`, `option_quote_stale`, `option_spread_wide`, `option_net_floor`) and the bid, ask, quote time and age; a combo quotes every leg before refusing. They are retried at later passes the same day.
- **Deferrals.** A leg with no price at all waits instead of being skipped: without limit outside the session, 10 minutes inside it, then a recorded `no_price` refusal, which never counts toward the rejections pause (N577). A pick may step to a later expiry on a second band-wide read (at most two tried, monthly first, at most target + 21 days, `expiryStep` on the order, N509).
- **Sit-outs.** A band wide or stale across every strike on two reads 25 or more minutes apart sits the day out (`option_sit_out` row; no more retries; the day's quote refusals not counted); a pick that finds nothing is an `option_no_pick` row retried like a quote refusal (N510). From the third sit-out day rule 1.7 notifies (§12.8). Start of an options process warns, never blocks, when every strike near the pick on its target expiry is wider than the limit (N511).

**The IV-percentile gate (N566).** A process block may set `ivGate.minPercentile`. At the decision it reads the stored `options.iv_percentile_252d` by its signal date (the latest closed day, at most 5 trading days old); unknown, or below the minimum, sits the day out, recorded in back tests (Why line and the report's `ivGate`) and on paper (an `option_sit_out` row and the `ivSitOuts` tally; rule 1.8 notifies from 3 days). The strategy page shows the gate and the latest reading. In the block editor the gate sits with the block's entry settings, beside the strike and expiry rules, since it only sits an entry out and never closes a position; the collapsed section below holds only exits and is titled "Exits" (N641).

**Assignment and dividends on paper (N371, N372).** The app never exercises a bought option. Assignment is inferred before reconciliation from the broker's holdings and recorded as `assignment` fills of the contract and the shares in the cycle; the rest of a combo and the shares are closed in the regular session; the next morning Alpaca's activities confirm it, or it is flagged. A Wheel waits while an assignment is unconfirmed. A short call in the money with less time value than tomorrow's dividend closes its combo (`option_dividend` from Alpaca's corporate-action announcements). How live accounts should handle early assignment is O303 and is **design-only (not built)**.

**Order-time snapshots (N583).** Every options Entry, Exit and close the worker prices keeps `optionDetail.underlyingPrice` (price, time, source) from the pass's own quote, and an Entry keeps `optionDetail.ivPercentile` (value, as of); a value the app cannot read is left out and never stops the order.

---

## 9. Evaluation and the cycle lifecycle

### 9.1 Evaluation pass

For each due check: resolve every expression's data; check freshness and lookback; compute indicators without lookahead; evaluate comparisons and the condition tree; apply Fire when; record a durable trigger event once per bar, so a retried pass never fires twice (C27).

### 9.2 Fire when

One control sets the trigger mode and confirmation (N70, N71, N273):

- **Immediately** (default for new strategies): fires on every check the condition is true, with no confirmation or cooldown (stored as "while true", 0 and 0).
- **As soon as it becomes true**: only when false turns true.
- **After it has been true for N bars**.
- **Repeatedly while true**, with a cooldown counted in bars (evaluations): a cooldown of N lets it fire again N evaluations after it last fired.
- **Once per cycle**: does not re-enter until the cycle exits; re-armed when the cycle closes or is aborted, in back tests and on paper. Pausing keeps the trigger; stopping and starting a strategy starts a fresh one (O53).

Exit when on a group fires on every check it is true (no trigger) (N72).

### 9.3 Cycle lifecycle

```text
Waiting for Entry
--> Entry qualifies at a Check Entry
--> Entry order intents created from the legs, validated, submitted
--> Acknowledgements and fills tracked; position opens
--> Exit monitoring begins (default: after the full Entry fill)
--> Exit when holds at a Check Exit (or Left the group, or session end)
--> Exit orders created, submitted and reconciled
--> Cycle closes; performance calculated
```

One entry decision (`planEntry`) serves back tests and paper runs (N79). Each strategy holds one open cycle at a time by default (C15).

### 9.4 Groups

At each Check Entry every member's filter and ranking metric are computed as of that bar's close; members failing the filter, with an unknown filter or without a metric value are left out with the reason recorded. Selected members not held are entered; held members no longer selected are sold if Left the group is on (once their Entry has filled); held members still selected are kept without selling and buying back. Fewer passing members than N: only those are held; none: cash. Each pick runs its own cycle (N3, N7, N211).

---

## 10. Sharing

Members can share theories and strategies with each other (`/sharing`, under Trading Strategy; ADR 0056).

- **What a share is.** A snapshot of what was shared (the theory, and for a strategy share the strategy), with the sender and recipient as named then (name and member ID), a note of up to 500 characters and a **30-day expiry**. The preview and the copy read only the snapshot; a copy never follows later changes, and sharing again makes a new copy (N117, O98).
- **Who.** Any member may share a registered theory or a numbered strategy of their own (not a fixture), never with themselves or a locked or deleted account. The admin can pick "All members". **No limits** on people per send, items per send, shares pending or sends an hour (O104).
- **Several at once.** Tick boxes on the Library and Lab lists select items; "Share selected (n)" sends each item to each person as its own share, all or nothing, and a refusal names the number (N125).
- **Answers.** A pending share is accepted or declined by the recipient, withdrawn by the sender, or expires; only pending changes, once; a repeated accept returns the first copy. "Shared with me" answers several at once ("Accept selected", "Decline selected" after a confirm, "Accept all"), each on its own with a running count, listing any that failed and why (N120, N155, O120).
- **Accepting a theory** registers a new theory by the recipient with the next T number, every person-written field (maturity as written), the tag `shared`, `copied_from` and a history note naming the source and the sender's member ID (N118, O97).
- **Accepting a strategy** creates it in the recipient's Lab (Created, no versions, back tests or runs) with its own S number, referring to the same theory, with every leg on the recipient's paper account (a placeholder, and a prompt, when they have none) (N119, N205, O96).
- **Provenance.** A received copy shows "Shared by name (U…) on date, from …" to the share's two people and "Copied from …" to others; the Lab has a Shared badge and filter (N121, O95).
- **Notifications.** `share_received`, `share_accepted`, `share_declined`, one per share; the Trading Strategy menu item and the Sharing tab count pending shares (N122, N156). The Sharing page lists the latest 1,000 shares.

---

## 11. Back test

A back test belongs to the selected strategy and runs only when the person chooses **Run back test** (the former "Sample trigger check"). Results are estimates, not guarantees, and the assumptions are shown beside them.

### 11.1 Inputs

- **Strategy version**: the saved draft at the time of the run.
- **End date and look-back period.** An end date (today by default) and a period back from it: 1 or 2 weeks; 1, 3 or 6 months; 1, 2, 3 or 5 years. Periods longer than the strategy's bar size allows are greyed out. A run ending today reads up to the previous close. Runs store from, to and the period (N234, ADR 0082).
- **Bar size from the strategy.** There is no Bars choice: Check Entry, Check Exit and the conditions set it (5-minute when anything reads bars under an hour, hourly for hourly or 4-hour, daily otherwise), shown in words. The server sets it from the saved rules whatever a request sends (N233). Longest ranges: 5 years on daily bars, 1 year on hourly, **31 days on 5-minute** (O132). There are no tick or 1-minute runs.
- **Members.** For a group, the whole group (default) or only some members, typed as symbols or clicked from the list; the worker narrows the group before loading bars, so filter, ranking and Left the group read only those (N235).
- **Capital and costs.** Initial capital; market orders fill at the next bar's open plus **5 bps** slippage; limits and stops fill when a later bar trades through them; no commission by default (per-share with a minimum available); at most 10% of a bar's volume per fill; **1% a year** short-borrow cost charged at each close, kept for shorts (O26). No leverage; margin calls and forced buy-ins are not modelled (C18, N41).
- **Data.** Bars through the person's routed price feed (or the admin's shared feeds, §15.2). Custom-feed bars are used as the provider gives them (the app's split and dividend setting is not applied, and results say so) (N22).
- Runs are limited by plan (§4.4) and to 2 at a time per person.

### 11.2 Engine

- The **same rule definitions, entry decision, sizing and pre-trade checks** as paper execution; no lookahead; timestamps aligned across assets; multi-leg timing, partial fills and sequencing simulated; each result records the strategy version, data versions, assumptions and **engine version** (bumped whenever simulation semantics change).
- Asynchronous, with status queued, running, completed, failed or canceled; runs live in Postgres queue tables with leases (§17.1). The simulation starts on a **10-minute lease** because it cannot renew while it runs (N232).
- **Sized up front.** A run whose price data would pass about **1.2 million bars** is refused at start with the size and what drives it; the worker checks again before loading any bar. Stale data is checked once per step, not once per member (S&P 500 daily runs take seconds) (N232, ADR 0081).
- **Bars that fail.** A failed run names the instrument and the feed's own reason, never a key ("Bars for SPY could not be loaded: Alpaca is over its request limit for this key"). A group member whose bars fail is left out with a warning naming it; any other instrument's failure stops the run (N44).
- **Rate limits.** Back tests wait out a feed's request limit (Retry-After or reset time, up to 8 tries per request) instead of failing. Their bar loads are background work inside each Alpaca key's request budget, with a floor of 10 background requests a minute so a 5-minute back test still progresses while paper strategies use the key (N44, N178, ADR 0052 amended).
- **Point-in-time data.** Filings are synced before the run (a company is fetched again after a day) and read as filed (N37). Options signals: a daily bar reads that day's signal, an intraday bar the previous session's; a run entirely before an underlying's first signal fails by name ("No options data for SPY before …"), and rebuilt history is approximate and counted (N57). Earnings, deals and the T-bill rate are read as of each bar; a run ending before the first record fails by name (N143). Before the earnings calendar first listed a stock, the Earnings window's days before a release use the actual EDGAR release date (O137, open). Model scores load like options signals, outside the bar plan; a run ending before a model's first score is refused, one starting before it warns (N240).
- **Index bars** (VIX) line up with NYSE sessions and never set the back-test clock (N32).
- **Survivorship.** The S&P 500 is read with its members as of each day from the stored membership history (N324, §16.4); other built-in groups use today's members. Members not yet known to the app are registered from the feed's asset list, and any it cannot find are named (N14).
- **History depth and comparability (N609, ADR 0160).** Since 2026-12-05 stock and ETF bars come from Alpaca's consolidated SIP feed, which Alpaca documents as starting 2016-01-04 (`ALPACA_FIRST_DAY`; taken from Alpaca's documentation, not measured by the app); the back test form warns when a run starts earlier, and does not clamp it. The free IEX feed used before had daily history only from 2020-07-27. The state-machine Start replay asks for every bar the feed has (from 1990-01-02, `MACHINE_REPLAY_FROM`), so its depth is the feed's. Back tests run before the switch read IEX volumes and IEX-era bars and are **not comparable** with later ones. Such a run carries an **"IEX-era data"** marker wherever its results are shown: the back test results heading, its row in Back test history, Strategy Lab's Latest back test column, and `dataEra: "iex"` with a note in the API and the agent tools (N634, Yong 2026-12-06). The run record keeps no feed of its own (its data versions read `alpaca-iex-…` in both eras, a provider id kept on purpose), so the marker is keyed on the run's **creation time**: before 2026-12-05 14:46:17 UTC, when the SIP worker deploy replaced the IEX one on staging (`SIP_SWITCH_AT`, `backtestDataEra` in `packages/backtest/src/data-era.ts`).
- **Fills (C18, `packages/backtest/src/fills.ts`).** A market order fills at the next bar's open plus 5 bps slippage (minus for a sell). A limit fills at the open when the open is already at or better than the limit, otherwise at the limit itself when the bar touches it, **with no slippage**. A stop triggers when the bar reaches it and fills at the stop, or at the open if the bar gapped past it, plus slippage; a stop-limit triggers like a stop and then behaves as a limit.
- **Trade rows in batches (N591).** A run's trade rows are saved 1,000 to a statement (a 16,418-row insert once overflowed the stack).
- **Daily allowance (N621, ADR 0022 amended).** Back tests per day follow the plan (Free 10, Pro 100); a platform admin gets the higher of 1,000 and the plan's, a raised allowance rather than an exemption. Settings › Subscription and billing shows the admin's use of 1,000 with an Admin allowance badge.

### 11.3 Results

The results sit under the Back test section of the strategy page (O125):

- **Run summary** (collapsed; its title shows the net return): version, dates and bars, finish time, engine and data versions, the figure tiles (net and gross return, maximum drawdown, win rate, profit factor, Sharpe-like ratio with its method, cycles and orders), equity and exposure charts, and the assumptions, including what each position value in Exit when means. Failed and canceled runs show their message (N170, N223).
- **Cycles** (the main view): one row per cycle (cycle number, instruments with direction and group, Entry and Exit fill times and prices, days held, exit reason, net P/L, return), including cycles whose Entry never filled or was still pending. Filters (All, Won, Lost, Open or not filled; exit reason; instrument), sort (cycle number, net P/L, return worst first, days held), 25 rows at a time, cycle 1 first and none open unless `?cycle=N` names one (N157, N161, O122, O123, O127).
- **The cycle card**, opened inline under its row, follows the strategy's three parts (N158 to N160, N218 to N220, N224, N241):
  - **What to trade** across the top: the assets, or for a group the universe, when the stock was picked, how many members were checked, the filter as it read for this stock (passed by N of M) and the ranking (value, order, rank, top N kept).
  - **Entry beside Exit.** Each shows its schedule ("Check Entry …", "Check Exit …" or "Every bar the run stepped on"), its signal (the bar that fired, each condition as a tree, "All of these" / "Any of these" with its result, and under each comparison the data it read with values, the bar each came from when not the bar checked, and a **Why** line such as "52.96 ≥ 52.91"; earnings, deal, options and model records named in words, e.g. "ML score 0.83 — model mf-ranker-ridge, run 14, trained through Aug 29, 2026, score dated Sep 30, 2026"), then **Key data** (checks since the previous signal, how many were true, false or without data, when the conditions first turned true and when they fired; timing from signal close to fill; for each order the last close against the fill, slippage, commission and best price while working), then one box per leg (order, decided, could fill, filled, result and why). Risk sizing ("Sized from risk % of equity") sits on the Entry side.
  - **Legs**: each instrument's Entry legs against its Exit legs with signed quantity, average fills, gross P/L, costs and net P/L, with a cycle total; a flatten after a failed leg is named.
  - **While open** (collapsed): the Exit checks of that cycle and the stop figures in force (ATR or expected move at entry, best close, close checked).
  - **Why it exited** names the part of Exit when that held (e.g. "Exit condition (trailing stop)"), "Left the group: no longer selected", "Session end", or a kept-as-saved rule's own label.
  - Previous and Next move between cycles.
- **Signals that opened nothing**: a line counting Entry firings that did not open a cycle, by reason (a cycle already open, daily loss limit, drawdown) (N163).
- **Rules and full logs** (collapsed; its title shows the warning count): Entry and Exit conditions with their counts and bar-by-bar logs (up to 2,500 bars per phase; a condition with no recorded check shows `—`), every order, selection rounds for groups (each evaluation's ranking table, up to 400 rounds, downloadable as CSV), contribution by instrument, and warnings (C19, N12, N164, O124).
- **Downloads**: "Download cycles and legs (CSV)" (one row per instrument per cycle) and the trades CSV (with direction, group, sizing, stop figures and `exit_reason`) (N12, N42, N165).
- The engine stores each cycle's records (cycle numbers on Entry bars, per-instrument P/L, stop checks, the pick, `ConditionCheck.inputs`) in the run's result, with the run's `plan` (what it traded and both schedules) so the card reads without the version; none of this changes a decision and the regression fingerprints leave it out. Runs from before show what they recorded, with a note to run again (N166, N219, N220).

Marking cycles on the equity chart is a later follow-up (O126).

### 11.4 Back test and Start

A back test is **not required to start on paper**: a missing or out-of-date one is a warning the person acknowledges in the Ready to start card, which shows the latest back test against the current rules (C18, N176). The live activation policy (brief v0.5 D4: a current back test of the exact version and two weeks of paper) is decided but **design-only (not built)** (§22.2).

### 11.5 Options and options-process back tests

- **Rules-form options (N365, ADR 0123 §11).** A strategy whose legs trade options is tested on Alpaca's contract list (active and expired) and each contract's **daily trade bars**, which Alpaca has from February 2024. Picks are point in time: on a decision date the resolver sees only contracts that had traded by then and expire after it. Fills are the contract's next daily open, standing in for the mid, ± the options slippage (`OPTIONS_FILL_SLIPPAGE_PCT`, default 5% of premium). On expiry day whatever is held closes at that day's close, or with no trade that day settles at intrinsic value on the underlying's close ("Expired worthless" or "Exercised"). Results say they are priced from trade prices, not quotes.
- **Options processes (ADR 0132, N447 to N450, engine `process@1`).** Each scheduled day's close decides on that day's closes and contract list, and orders fill at the next open (contracts ± the options slippage, shares ± the run's bps), never at prices the decision could not see. A contract with no bar on its fill day leaves its order waiting up to 5 trading days, then it lapses; nothing new is decided while an order waits. Exits read each day's contract closes and fill at the next open. Results show a Process section (sales, share trades, moves, undone decisions, final tracks, lapsed orders) in place of Cycles; win rate and cycle tiles read Not applicable.
- **Assignment in back tests.** Early assignment is not simulated. On expiry day a lone sold contract (a cash-secured put, a Wheel's put or covered call) in the money by any amount on the underlying's close is assigned or called away; out of the money it expires worthless; a bought contract closes at that day's close. **A sold set is never assigned in a back test**: it closes before expiry (§8.15), so it ends Expired (closed before expiry) or Closed early, and the run's assumptions say so (`process_sold_set_never_assigned`).
- The IV-percentile gate and the credit-multiple stop run in back tests on daily closes (N565, N566), the stop on single sold legs as on sold sets (N640).
- **Adjusted contracts never fail a run (N639).** Alpaca's contract list includes adjusted contracts (after a split or special dividend) whose symbol root carries a digit, such as `1SPY250117P00370010`; its data endpoints refuse such a symbol and refuse the whole request with it. Back tests (rules form and processes) leave these symbols out of every bars request: they get no bars and are never traded (the resolver already never picks a non-standard contract, §5.3), and the run's warnings name them (`option_symbol_skipped`, with the count). The same filter guards paper's quote and delta requests and the options history rebuild, which only ever needed standard contracts, so nothing else changes.

---

## 12. Paper execution and Orders

### 12.1 Start and stop

- **Start** (from the Execution section) validates the strategy, snapshots the version, creates a runtime and links to Orders with the new run highlighted. Start refuses a strategy whose bars would exceed **400,000** (`MAX_PAPER_BARS`), naming what drives the size (N245). Built-in groups and lists of any length can run on paper (N13, N245). Removing the old S&P 500 back-test-only cap still needs Yong's confirmation (O17, open, §25).
- **Runs on accounts (N308, ADR 0106).** A run is one strategy, pinned to one version, trading on one account: every order of the run goes to that account, whatever account the legs name, and the stored rules are not changed. Start asks one question up front, **Which account?** (paper accounts first, live accounts in their own group; the legs' account is preselected), and validates the rules as that account would trade them. A running strategy offers **Start on another account**, which adds an independent run on the same version; each run has its own **Stop this run**, and stopping the last run turns the strategy Off. One active run per strategy and account. Migration 0103 bound every earlier run to the account its legs named, with its full history.
- **Stop** stops new strategy orders. It offers two separate choices, both off by default: cancel working orders, and close positions. It never silently cancels or liquidates (C33).
- **Kill switch** (Orders): pauses every running strategy and cancels nothing; cancel-all is a second, separately confirmed action; releasing the switch resumes nothing, and each strategy is resumed on purpose.
- **Closing a position by hand** creates a user-sourced market order and is allowed only once the strategy is stopped, because a running strategy's Exit owns its positions.

### 12.2 The runtime

- A runtime pass is one tenant transaction: lock the paper broker, advance it, send cancels, submit ready intents, sync broker updates, reload and plan. Any failure rolls the whole pass back and the next pass repeats it. A lease ensures one worker owns a runtime (C27).
- **Bars between passes.** A runtime loads each series once, then asks the feed only when a bar of that size can have ended (plus 20 s, or 5 minutes for daily bars). Alpaca answers up to 100 symbols per request, so a whole group takes a few requests. Series are shared by runtimes on the same feeds and dropped 15 minutes after the last reader. Built-in group members are looked up once a day; events, filings, options signals and model scores reload on a new bar or after a minute (N245, ADR 0087).
- A running strategy reads the latest stored options signal on each pass, so an options condition changes at most once a day (N57). A pass that cannot get filings leaves fundamental metrics unknown and logs it (N37).
- Paper fills come from the built-in paper broker (simulated, at the person's feed prices, on real US listings; the "Built-in paper broker" / "Paper account") or from Alpaca's paper API. Broker updates are read by polling (order list and fill activities by cursor) plus reconciliation; no broker streams or webhooks (C32).

### 12.3 Pre-trade risk checks

Risk checks run immediately before each submission, by the same function in back tests and on paper, and every check's limit and value are stored on the order intent. Order: stale data; active orders; then for orders that open or add risk: order size, strategy exposure, buying power (no leverage), daily loss, drawdown and instruments held; then the price collar. Closing orders skip the exposure checks. Strategy exposure and buying power count the unfilled part of the strategy's working Entry orders and of opening orders placed earlier in the same pass (N278). The stale-price watch covers only members held or with a working order, but a stale price still refuses a new pick (C16, N245). While the feed is live (some price it gave this pass is fresh, or a SPY heartbeat is), a quiet instrument's unchanged price counts as current for the stale-data check (N276, ADR 0096).

The price collar guards the seconds between deciding (or releasing) an order and sending it, never the market's move across sessions (N325, ADR 0113). For a limit order it compares the limit with the price at the moment of the check. An opening market order decided while the regular session is closed is held as Ready until the open; it is then released against a **release snapshot**, the freshest price the worker has, which must be from the session it is sent in (a Friday close or a pre-market quote never qualifies: the order waits for a current price), and the price read again from the feed at the send attempt must be within the collar of it. The price the order was decided at plays no part. A block cancels the order with a reason naming both prices, when each was sampled and the anchor ("Not sent: the price moved 6.0% while the order was being sent, from $50.00 at 9:30:01 AM ET (release snapshot) to $53.00 at 9:30:03 AM ET (at the send attempt). The price collar allows 5%.") and is audited (`order.collar_blocked`). Back tests anchor the same way: within the session an order was decided in, the last close when it was decided; in any later session, the first price of that session the order sees, so an order decided at a close fills at the next open whatever the gap.

Strategy exposure and the daily loss limit are per run, so a strategy running on two accounts is checked on each separately (N308).

- **Account limits (N311 to N313, ADR 0107; closes the account part of D4).** An account can carry its own **maximum total exposure** and **daily loss limit**, set in Settings › Accounts (**Set limits**), above every strategy's own. They are optional; an account without them trades as before. Account exposure (`risk_account_exposure`) is checked after strategy exposure for orders that open or add risk: the order plus everything the app holds on the account across every run, plus every run's unfilled Entry orders there. It is a capacity refusal (N300). The account's loss for the New York day is judged on each account valuation (every 5 minutes, O181): reaching the limit halts the account for the rest of the day, pausing every run on it with an **Account daily loss** incident and a notification; positions stay. The **account kill switch** pauses every run on one account and cancels its working orders until **Release halt**. A halted account starts and resumes nothing, automatic resumes included; releasing resumes nothing. Other accounts are never touched.

- **Pilot mode on live accounts (N318, ADR 0109).** A new live account trades under hard caps, $500 per order and $2,500 total exposure by default, changeable within $5,000 and $25,000 (**Pilot caps** in Settings › Accounts) until the owner chooses **End pilot mode**. Openings above a cap are refused before the broker with the plain reason ("Pilot cap per order: $5,000, limit $500"); closes are not held to the caps (O190).

Not yet built and required before real trading: per-symbol and per-asset-class limits (v1.1 deviation D4).

### 12.4 Automatic pauses

A strategy pauses itself after 3 rejected or failed orders in a row since the last resume (refusals only because the strategy is full, for exposure, active orders, buying power or open positions, do not count, N300), one instrument's price stale or missing 60 s past the threshold (each instrument timed on its own; an unchanged price on a live feed is not stale, N276), the broker not answering for 60 s, a reconciliation mismatch, or a daily loss or drawdown hit. Each pause is audited and notified; resolving an incident never resumes a strategy (C17). Order notifications name the order's actual outcome (N287): refused by the risk check (with the check and its figures, e.g. "Active orders: 20 already working, limit 20"), rejected by the broker, not sent, or canceled by the app with its reason (the price collar at the open; kind `order_canceled`, migration 0097). A person's own cancel is not notified. Alpaca's "too many requests" answer is throttling, not silence: it pauses only after 5 minutes (N282). A pause for broker silence, throttling or lost live prices lifts itself once the cause has been clear for 30 s, after 1, 3 then 10 minutes, at most 3 times a New York day, audited and notified; a pause whose reason has changed waits for a person (N283, ADR 0097). A reconciliation-mismatch pause resumes the same way once a later reconciliation of its account comes back clean (which resolves the incident); a repeated-rejects pause retries at the next regular session's open, at most twice in a row with nothing filled in between, then stays paused and says so (N301, ADR 0103). Each automatic resume is audited and notified; an open mismatch on its accounts holds any of them. Since N614 these pauses are shown, and their waits edited, as group 2 rules (§12.8); the pausing itself is still this code.

Live prices come from one shared place in the worker (N328, ADR 0114): a feed is asked at most once every 2 s for every symbol any running strategy watches, and each pass reads from that. A price that is missing says why: Alpaca refused the request as over the key's limit, the feed did not answer in time, it failed, or it answered without the symbol. A symbol the feed keeps answering for, while other prices move, but with no new trade or quote past the threshold is "subscribed but silent": listed as its own incident ("Silent prices"), without refusing orders (N276) or notifying (O210). A price incident closes itself once the strategy's prices have been current for 30 s, recording how long it lasted; Orders lists such incidents for 4 hours with their duration and has no "Mark resolved" for them. A price outage is notified at most 4 times however many strategies it touches: prices stale, prices lost (naming what paused; no separate per-strategy pause notice, O211), resumed, and prices current again.

### 12.5 Order intents and states

When a trigger and timing qualify, each leg becomes an immutable **order intent** recording user, strategy, version, cycle, phase, leg, trigger event and values, timing event, account, instrument, requested fields, risk-check result and an idempotency key (`tm1-` plus 32 hex characters from runtime, cycle, phase, leg and attempt, sent as the broker's client order id). Broker ids, acknowledgements, updates, fills, fees and rejection reasons are appended, never overwritten (C27, ADR 0010).

- **Safety closes say why (N306, ADR 0105).** A closing order the app places on its own ("Safety close": the strategy trailing stop, Flatten at session end, or a failed multi-leg plan that closes filled legs) records its reason in words; one without a reason is refused. The reason shows on the order details and under the order in the list, and each pass that places safety closes logs a **Safety close** incident naming the strategy, the symbols and the reason, with a notification. It pauses nothing; a newer one for the same strategy resolves the older one.
- **The live gate (N317, N319 to N321, ADR 0109).** Live trading needs the server's `LIVE_TRADING_ENABLED=true` (off by default; with it off nothing changes). An account's mode is its platform's environment, a run's its account's and an order's its run's, checked by the database; at the broker adapter the run's account's environment picks the endpoint, and the Alpaca live host is allowed only for a live account with the flag on and a live key. Adding a live platform needs a live key, a platform admin and the real-money acknowledgement (O192). Starting a run on a live account has its own confirmation (**Start on real money?**: the strategy, the account, its limits and pilot caps, and a real-money checkbox), needs a real-time feed among the account's chain or routes ("This account's data is delayed — live trading needs a real-time feed."), and each refused live start is audited. A live account shows the broker's day-trade count for 5 days, and an intraday start on a live margin account under $25,000 warns: "This account is under $25,000 — the broker limits it to 3 day trades in 5 days." (N320, O194, O195).
- **An order goes only to its own run's account (N310, ADR 0106).** Recording an intent for another account is refused, the database refuses it too (`order_intent_run_account`), and the runtime refuses and audits any ready order whose account is not its run's before it reaches the broker adapter.
- **Strategies sharing an Alpaca account (N307, ADR 0105).** Alpaca keeps one net position per symbol per account and refuses an order that would take it through zero, while the app keeps one book per strategy. Such an order goes in two parts under one intent: what the account holds now, then the rest once that has filled, so each strategy can always close its own full position even while another holds the opposite side.

```text
Planned --> Scheduled --> Pending risk check --> Ready
--> Submitted --> Acknowledged --> Partially filled --> Filled
```

Terminal alternatives: Canceled, Rejected, Expired, Failed. Broker statuses normalise into this model and the raw status is kept.

### 12.6 Reconciliation

Each pass reads the broker's new orders and fills; strategies on the same account share one such sync every 5 seconds (N282). Every 60 seconds, and at once when the broker reports an unknown order, reconciliation compares app orders, broker orders, fills and positions. Updates it finds are applied and audited as healed; missing orders (a just-sent order the broker has not yet taken is looked at again: missing only after 60 s for a broker "no such order", or 10 minutes with nothing reported, N299), differing positions that working orders still to fill cannot explain (N277), and unknown orders open a mismatch incident (one per kind, runtime and account) and pause the affected strategies. Data incidents resolve themselves; a mismatch resolves itself when a later reconciliation is clean and repeated rejects when the strategy retries (N301), and a person can resolve either from the Orders banner (C17, ADR 0014).

### 12.7 The Orders tab

- **Strategies in execution** cards: each strategy's S number and name, with the run status (Running, Paused, Stopped) and "Just started" on a line under them (N246, N247). Under "Started … · N working orders", one line counts the run's cycles: **completed** (Entry filled and Exit closed the position), **active** (Entry filled, position open or exiting) and **rejected** (ended with nothing filled: refused by a risk limit, rejected, canceled by the collar or expired), plus **entering** when Entry orders are still working (N280). Each count is a larger bold figure above a small label, in its own colour: completed green, active blue, rejected red, entering amber; a zero stays grey (N281).
- **Strategies in execution list (N304, ADR 0104 amended).** The section opens as a list (one row per run) with a **List / Cards** switch remembered in the browser. Columns: Number, Strategy, Status (with the pause reason under Paused), Started, Last entry (when the latest cycle's Entry fired, or None yet), Working orders, Completed, Active, Rejected, Entering, Realized P/L (sum of the run's completed cycles, green gain, red loss) and Win rate (completed cycles closed with a gain, %), then an Orders button that shows the run's orders. Every header sorts (N303) and has a funnel under its label that filters the rows: text contains (Number, Strategy), a choice (Status; Started and Last entry by last 24 hours, 7 days, 30 days or over 30 days ago, plus No entry yet) or at least / at most (the figures; $ and % may be typed). A filled funnel marks a set filter; "Showing n of m" and Clear filters sit above the list. Filters last for the visit; the sort is remembered.
- **Figures list what they count (N305).** Double-clicking a figure in the list (or Enter on it) opens a wide dialog listing what it counts: Working orders lists the run's working orders; Completed, Realized P/L and Win rate list every order of the completed cycles; Active, Rejected and Entering list every order of those cycles. Each row shows the cycle number, its result (with when it ended and any note) and P/L, then the order's phase, leg, instrument, side, filled / quantity, type, status (with reason), submitted, filled and average price; a cycle with no orders still gets a row. Columns sort; an order's name opens its details. The newest 300 cycles are shown, with a note when there are more.
- **Today on Strategies in execution (N326, N327; Yong 2026-11-23).** The list no longer has a Working orders column (the kill switch's "Cancel all working orders" and the cards still count them). **Completed today** counts the run's cycles that Exit closed in today's NYSE session (the session under way, or the last one before the open, as on Performance, N296), by their New York close date; a single click (or double-click, or Enter) lists those cycles with all their orders and P/L. **Today's return** is realized plus unrealized P/L over that session, in dollars with its % beneath (P/L over the capital at work that session); hovering shows the realized and unrealized parts. It is measured from the stored valuations (every 5 minutes) exactly as the Performance Today column measures a strategy, so the two agree; double-clicking it lists the cycles behind it (completed today, or still holding a position). Both columns sort and filter. **Rejected today (N329)** counts the run's cycles that ended with nothing filled in that session (by New York end date); a click lists them with their orders. Column order from Last entry: Completed today, Active, Rejected today, Today's return, then Completed, Rejected, Entering, Realized P/L, Win rate.
- **Prices on order tables (N330; Yong 2026-11-23).** Every order table (the Orders list and the dialog behind a figure) shows **Entry price** (the fill price of an entry leg), **Exit price** (the fill price of an exit or close leg) and **Last price** (the instrument's latest price; hovering shows when it traded) in place of the former Avg price column. While a person has Orders open (`order_price_view`, touched by each Orders read, about every 30 seconds) the worker's watch-list pricing (N292, ADR 0101) also prices the stock and ETF instruments of their orders from runs not yet stopped and of any order from the last 7 days, through the same feed and request batching; Last price reads those stored prices (`watch_quote`), using the after-hours trade when it is newer. Migration 0110.
- **Account switcher (N309, ADR 0106).** The header's Account select offers All accounts, then each account by name with PAPER or LIVE in words (live accounts in their own group); it narrows the orders, Strategies in execution and positions and is kept in the address (`?account=`). Every run, order and position row shows its account with that label (an Account column in the list, a line on each card), and the paused banner names the account.
- **Compact Execution filters (N485; Yong 2026-12-01, beyond brief v0.3).** On the Strategies tab the **List / Cards** switch sits in the tab row, before the Paper badge. The filter bar has no All accounts button: with no account pressed it shows every account, and clicking the pressed account (or its chip's ×) goes back to all. Account, Type, Strategy, Status and Active today share one row.
- **Accounts in the tab row (N486; Yong 2026-12-02).** On all three Execution tabs the Account buttons sit in the tab row, before List / Cards (Strategies only), the Paper badge, Live updates and Pause all trading. On the Orders tab the date presets, From, To, Phase and Instrument follow Type and Strategy on one row; the order views with their counts are on the row below.
- **Account buttons follow the accounts turned on (N487; Yong 2026-12-02).** On Execution and Performance an account gets a filter button only while it and its platform are turned on (as Settings › Platforms shows them); a new account gets one as soon as it is on, and a chosen account stays visible so its filter can be cleared. Buttons read `PAPER-Alpaca ****4BD4`: PAPER or LIVE, a hyphen, then the name without the words paper or live, its mask as stars. Execution's tab row has no Paper badge (live accounts are coming), and its live-updates note reads "Live updates **On**", the On bold and highlighted: the page refreshes on its own as orders, fills and prices change.
- **Orders filters in two rows (N488; Yong 2026-12-02).** Row one: Type, Strategy, Instrument, From, To, Phase. Row two: the order views with their counts, the date presets (Today, Yesterday, Last 7 days, All time), then the active filter chips and Clear all.
- **Order table: Number column, one-line orders (N489; Yong 2026-12-02).** The Orders list has a **Number** column with the strategy's S number (linked, its name on hover) and its cycle, in place of the Strategy name column; a strategy without a number shows its name cut to one line. The **Order** cell is one line: a long order name is cut with an ellipsis, and the full name, its source and any close reason show on hover and in the order drawer.
- **Quick date ranges on Performance › Results (N491; Yong 2026-12-02).** In the tab row, before the Account buttons, joined buttons styled like Price charts' Range: **1D 1W 1M 3M 6M YTD 1Y All**. Each sets From to the same calendar date one period back in the profile's time zone (1D today, YTD 1 January) and clears To, so the range runs to now; All clears both. The button matching From/To is pressed; a hand-picked From/To presses none. The From and To fields stay and the dates stay in the address.
- **All accounts means the selectable ones (N503; Yong 2026-12-02).** With no account chosen, Performance combines only the accounts that get an Account button (the account and its platform both on, N487). An account that cannot be chosen, such as the built-in demo account on a deployment or an account whose platform is off, never adds to Equity, Return, Max drawdown, P/L, trades or any other figure. A real account's first valuation still counts as money brought in; a chosen account's own view is unchanged.
- **Orders date ranges and Status dropdown (N493; Yong 2026-12-02).** The Orders tab's date range is the same 1D 1W 1M 3M 6M YTD 1Y All buttons as Performance › Results (N491), in the tab row before the Account buttons; each sets From one period back with To open, and Orders opens on 1D. The Today / Yesterday / Last 7 days / All time buttons are gone. The order views (All, Working, Filled, Canceled or rejected, Scheduled, each with its count) are one **Status** dropdown after Phase. Instrument is narrow so that the whole row, Status included, fits on one line at 1780 px.
- **Orders without chips, Live updates or Pause all trading (N494; Yong 2026-12-02).** The Orders tab shows no active-filter chips and no Clear all; each filter is read and changed in its own control, and Any strategy lifts a drill-in from Strategies. Its tab row holds only the date range and Account buttons, beside the tab names: Live updates is read out to screen readers only, and Pause all trading is not shown there. The kill switch stays on the Strategies and Positions tabs, and each account keeps its own kill switch in Settings › Accounts.
- **Positions at their last price (N513; Yong 2026-12-02).** The Positions list (desktop table and phone cards) shows each position's Last price, with the time it is from, and its Market value: quantity × last price × the contract's multiplier (100 for a standard option), signed like the quantity. The price is the latest one the valuation marked the instrument at (`book_valuation.mark`, every 5 minutes in session; after the close it is the session's last price); when there is no fresh mark, the broker's own price from its last positions report is used, which covers options the feed does not price. A position without either shows "no price yet" and no value. The phone's run cards add each holding's value.
- **Gain on what was paid (N515; Yong 2026-12-02).** Each row of the Positions list (desktop and phone) and of an account's Holdings list shows Gain $ (market value less what was paid: average cost × quantity × multiplier, both signed, so a short gains as the price falls) and Gain % (that amount as a % of what was paid), green above zero and red below, "—" without a price or cost.
- **Positions in one line (N516; Yong 2026-12-02).** The Positions table has a Number column with the strategy's S number, then the strategy name on one line, cut with "..." (the whole name on hover); the Account cell is one line, the last 4 characters of the account number as on Orders (N492), with the full name on hover. To keep the row on one line, the last price's time and the last fill's time move to hover.
- **Run money on Execution › Strategies (N543; Yong 2026-12-03).** The Strategies list has Initial capital, Holdings, Cash, Current equity and Gain % columns, before Realized P/L, for the run in each row: the same figures as the strategy rows of Performance › Results (N519), from the run's starting capital and its book (holdings at the last price, cost where none). The strategy cards (Cards view and phone) show the same five figures and no Positions button; the list keeps its Positions button.
- **Strategy cards by Gain % (N544; Yong 2026-12-03).** On the strategy cards (Cards view and phone) each of the five figures sits right under its label, in two rows (Initial capital, Holdings, Cash; then Current equity, Gain %), and the cards are sorted by Gain %, highest first, with runs that have none last. The list keeps its own column sort.
- **Execution tabs without counts (N495; Yong 2026-12-02).** The Strategies, Orders and Positions tab names show no number beside them; the running, working and open counts are read out to screen readers only.
- **Two-line Strategy and Account cells (N496; Yong 2026-12-02).** In the Strategies in execution list, the strategy name and the account show at most two lines, then "...", with the full text in the tooltip. The account reads like its filter button, for example PAPER-Alpaca \*\*\*\*5899, so PAPER or LIVE stays in words without a separate tag.
- **Short Order and Account cells (N492; Yong 2026-12-02).** In the Orders list the Order cell shows the order name's first 3 words then "...", and the Account cell shows "..." and the last 4 characters of the account number ("...4BD4") with no PAPER tag; both are one line, with the full text on hover. The Mode column still says Paper or Live.
- Views: all, working, filled, canceled or rejected, scheduled, with counts; filters by strategy, run, cycle, phase, instrument, account and dates in the viewer's time zone, kept in the address so a view can be bookmarked (saved views are bookmarks, D7).
- **Numbered pages (N399; Yong 2026-11-28).** The order table shows 50 orders to a page, newest first, with "Showing 1–50 of 812 orders", Previous, the page numbers (the first, the last and those around the current one) and Next under it; the page is in the address (`page=`), and any change of view, filter or account starts again from page 1. Before N399 it showed only the newest 200 orders. The list API takes `offset`.
- A dense order table, a scheduled-legs table, a positions table with manual close (stopped strategies only), the kill switch, and a banner for paused strategies and open incidents with Resolve.
- The order drawer shows the full event timeline, the source rule, trigger values and the broker's raw status.
- Wherever Orders names a strategy (cards, banner, tables, positions, drawer, Strategy filter), its S number comes before the name (N246).
- Updates stream by server-sent events from `pg_notify`, and the tab also refreshes every 30 s; no manual "process next feed update" is needed (C27).

### 12.8 Errors, notifications and the Incidents log

Errors and notifications are **rules** (error and notification rules brief v0.2; N605 to N614; ADRs 0159, 0161 to 0163). The approved inventory sorts every behaviour into three groups: configured rules (group 1), safety pauses judged in code but shown and partly edited as rules (group 2), and read-only built-ins (group 3).

- **Rule shape.** A rule has a **Notification** condition set and a **Hard error** condition set. Conditions in a set are ANDed (a reading, `>` or `<`, a number), with an optional "held for N seconds". Hard wins over Notification. The consequence of a Hard error is **hold entries** or **pause runs**; auto-close is per rule. Readings carry their source (broker figures, the close, a platform or feed check, the storage check, a run's options decision day, a state-machine move) and a rule is judged when its source reports; one rule cannot mix sources.
- **Subjects and incidents.** A rule judges an account, a run, a platform or feed, or the person (a system rule, admin only, notify only). Each incident records its subject (`execution_incident.subject_id`), so a rule keeps at most one open incident per subject.
- **Seed rules** (inserted once per person, only the missing ones): 1.1 **Books over the account** (Notification when Invested > 50% and Books > 200%; Hard when Invested > 80% and Books > 150%; hold entries; no auto-close), where Books % is active (not stopped) runs' current book equity ÷ the broker's equity and Invested % is (|long| + |short| market value) ÷ the broker's equity; 1.2 Orders not yet sent exceed buying power; 1.3 Exposure above 2× equity; 1.5 Account differs from the broker at the close; 1.6 Database storage past 80% (admin); 1.7 Options sat out as too wide to trade (≥ 3 days); 1.8 Options sat out on the IV gate (≥ 3 days); 1.9 Broker platform or data feed not responding; 2.7 State-machine rebalance stuck. 1.2 to 2.7 notify only and close on their own. The Margin badge stays for an account above 1× (1.4).
- **Entry hold, not a pause (N606).** An open Hard incident whose consequence is hold entries holds its account: Start is refused (`account_held`), the worker makes no new entry decisions, the `account_hold` risk check refuses only orders that add exposure (exits, stops and covered calls pass), and entry intents are refused at send. Working entry orders are left alone, Resume is allowed, and hold refusals never count toward the rejections pause. **A hold-entries Hard error never pauses a run.** A person can choose pause runs as a rule's consequence instead; the seeded configured rules all hold entries or only notify.
- **Hysteresis (N605).** A dismissed Notification re-arms only after its band has read None on 2 evaluations in a row (`REARM_EVALUATIONS`); escalation to Hard always opens. Resolving a Hard rule incident re-reads its conditions first and is refused (recorded as `resolve_refused` with readings, HTTP 409) while they still hold (N607).
- **When rules are judged.** Account rules after each broker-figures poll (every 300 s in session, 900 s outside) and at once after a run starts or stops on the account (N611); others when their source reports. Broker figures older than 10 minutes in session or 30 minutes outside make every reading unknown: the rule is skipped and nothing changes.
- **Safety pauses (group 2, N614).** Broker silent, Alpaca throttling, Prices stale, Live prices lost, Every account feed stopped and Account daily loss limit are still judged by the existing pause code (§12.4); each is a seeded "code-driven" rule whose wait (10 s to 60 min) the person may edit where it is editable, its incident keeps its old kind and carries the rule and band, and its resume terms are stated in words. Their consequence is to pause runs.
- **Settings › Errors and notifications (N612).** Lists the person's rules in plain language (both bands as sentences, consequence, auto-close, open incidents) and edits them (bands, conditions, durations, consequence, auto-close; reading sources under Advanced); group 3 built-ins are listed read-only. An edit changes future evaluations only, is audit-logged before and after, and is judged at once.
- **Execution › Incidents (N610, ADR 0161).** Every incident from the first stored one, open first then history, newest first: Incident, Band, Status (Open, Escalated, Resolved, Dismissed, Auto-closed, Closed by upgrade), Account, Scope, Opened, Readings, Closed, Closed by (list `execution.incidents`, header filters under `in.`). A detail shows the rule's conditions as sentences and the whole event history from `incident_event` (opened, escalated, dismissed, resolve_refused, resolved, reopened, auto_closed, closed_by_upgrade, paused, auto_resumed, retry_scheduled, gave_up, entries_held, note) with actor, time and readings; resolving with a note works from the detail and the banner.
- **Logged hardcoded behaviours (N608).** Pause incidents carry paused, retry, auto-resume and give-up events; a strategy daily-loss or drawdown stop is a run-scoped log entry with no notification; feed failover opens a per-person entry, closed when no route is on its fallback.

### 12.9 The strategy execution page and cycle records

- **The execution page (N615, N617, ADR 0164).** `/execution/strategy/{id}` (an S number redirects) opens from the strategy's number in Execution › Strategies and from an Execution button on the Strategy Lab page. It shows where the strategy runs, Results over every run's cycles (cycles, completed, open, win rate, wins and losses, realised net P/L, averages, best and worst, profit factor, average held; state-machine cycles left out), Current position, an options process's units and Sales, and all its cycles. Positions, Process, Sales and Trades left the Strategy Lab page; run controls stay there. Execution's tabs are Strategies, Cycles, Orders, Positions and Incidents. With any status, Execution › Strategies lists every strategy that has run, the ones with no active run by their latest stopped run. A state machine's page is described in §8.14.
- **Cycle records (N578 to N582).** One record shared by Performance › Trades, the strategy page and Execution › Cycles: number, strategy cycle, run and account, asset, entry and exit (action, quantity, average price as cash flow, time, cost or proceeds) or Open, days held in NYSE trading days counting the opening day, net P/L after every fee with gross and fees, return and Reason. How a cycle ended comes from stored evidence only, through one resolver (fill kind, who placed the close, options lifecycle or roll, a system close's reason, a state machine's switch, a Wheel sale's outcome, the Exit reason or trigger), else "Not recorded".
- **Counts read the ledger (N572, N573).** Execution's cycle counts, Realized P/L, win rate and Completed list read the FIFO ledger: a cycle is Completed when every lot it opened has closed; Realized P/L is the ledger net after fill and broker fees, as in Performance. State-machine runs show "See States". An open trade has no realised figures; a partly closed one shows "realized so far".
- **Options trade story (N583 to N587).** An options cycle record names the structure, DTE at entry, credit or debit, the exit cash flow, max loss at order time or the debit paid, a cash-secured put's cash set aside, the underlying at entry and exit, and the IV percentile at entry, each "at order time" or Not recorded. A Wheel run's sales split into **campaigns**, from one put sale until no shares are held and nothing is open; campaign totals add up to the run's realised P/L, net of every fee. A post-cycle review strip per options strategy shows completed cycles, win rate, average net P/L, average days held and net P/L by how each ended.

---

## 13. Performance

Performance comes from reconciled fills and account data, not from app-submitted orders. The method is also explained in the app at `/performance/methodology` (C25, ADRs 0019 to 0021).

- **Views and filters**: dates (NYSE sessions, inclusive), account, strategy, version, asset class (only the classes the person has traded, N43), mode (Live is empty until live trading). KPI cards, equity and drawdown charts, strategy and asset contribution, the trade/cycle table, and data-quality notes. A strategy's page links here filtered to it.
- **Matching**: fills are matched first in, first out within a book (one runtime, account and instrument). One trade is one strategy cycle, with each leg's contribution inside it.
- **Valuation**: every account is valued every 5 minutes at the last price from the tenant's routed feed; a mark older than 60 s is stale and counted. The first valuation at or after the 4:00 pm New York close is provisional; the day becomes final from the broker's official close (below).
- **Today** (N296): a Today tile leads the KPI cards and Contribution by strategy has a Today column, each P/L in $ and %, green or red by sign. Today is the current NYSE session (the last one before the 9:30 am open) whatever the date range; other filters apply. The account % is that session's time-weighted equity change; a strategy's or a narrowed view's % is P/L over the capital at work that session (ADR 0021 amended).
- **Compact headline figures** (N302): the KPI cards are one strip of the four numbers checked first (Today, Net P/L, Return on peak capital when filtered, Equity; the account Return figure was removed by N517) and three short label and value lists, Returns (realized / unrealized, average gain / loss, profit factor), Risk (max drawdown, Sharpe, exposure) and Trading (trades, win rate, turnover), each detail in grey beside its value. Same figures and colours as before; about 40% of the old height (Yong picked layout A, 2026-11-18).
- **Per account (N309, ADR 0106).** The Account filter labels each account PAPER or LIVE. Contribution by strategy has one row per strategy and account, with an Account column, so a strategy running on two accounts never shows as one blended row. Account equity, P/L and win rate are each account's own.
- **Tabs as the heading** (N484): on every page with tabs (Quantitative Research, Trading Strategy, Execution, Performance, Settings, Admin) the tab names are the page's largest text and stand in for its heading; there is no title or description line above them, the title is read by screen readers only, and the page's buttons sit at the right end of the tab row. Pages without tabs keep a smaller title and no description line.
- **Account holdings (N514; Yong 2026-12-02).** Each card on Performance › Accounts has a Holdings section, open by default: a bar and a line of cash, long and short as dollars and as % of the broker's equity, then one row per position (instrument in words, position, average cost, price, value and % of the account), largest value first. The list is the broker's: the broker-figures poll and the valuation keep its positions report on the account (`trading_account.broker_positions`, migration 0140), at the broker's price and value. An "App's fills" column sets beside each row what the app's own fills hold on the account across every run, and a warning counts the rows where the two differ (the broker's figures are the ones that count). Before the broker has reported, the list is the app's own holdings at the valuation's prices. The built-in demo account still gets no card.
- **No account Return or Contribution by type (N517, N518; Yong 2026-12-02).** Performance › Results shows no time-weighted account Return figure (N517). It has no Contribution by type list either, because the Type filter covers it (N518). Contribution by strategy takes the full width, with Contribution by asset below it at full width.
- **Strategy money columns (N519; Yong 2026-12-03).** Contribution by strategy shows, for the strategy's latest run on that account, Initial equity (the starting capital it went into Execution with), Holdings (current value: marked, else at cost), Cash, Equity (holdings plus cash) and Change (% from initial equity). They are figures for now, whatever dates are chosen; Net P/L still covers every run in range.
- **Short strategy and account cells (N520; Yong 2026-12-03).** In Contribution by strategy the strategy name stays on one line, cut with "..." (full name on hover), and the account shows only its masked number (••••4BD4) with no PAPER badge.
- **Contribution cards (N548; Yong 2026-12-03).** Contribution by strategy has a **Table | Cards** switch beside its title. Cards show one card per row, laid out like the running-strategy cards on Execution › Strategies (N543, N544): number and name, type and account, then every figure of the row (Initial equity, Holdings, Cash, Equity, Change, Closed trades, Today, Net P/L, Return on peak capital) label over value, three to a row, sorted by Change, highest first; Show its performance (or a double-click) opens the strategy's own view (N297). The choice is remembered per browser, apart for a phone and a computer; a phone opens on Cards, a computer on Table.
- **Dated charts (N521; Yong 2026-12-03).** The Equity (or Profit and loss) and Drawdown charts plot by session date with up to seven dated ticks; a tick writes the month, and the year, only where it changes from the tick before. Equity draws the money put in as a dashed line (the initial equity, stepping up when an account joins); Profit and loss and Drawdown draw zero dashed. Each chart shows its end figure: equity in dollars with the change in $ and % on the money put in; P/L in dollars with its return on peak capital; the deepest drawdown in % and $ with its date.
- **No Version filter (N522; Yong 2026-12-03).** Performance › Results has no Version filter; a `version=` address parameter is ignored.
- **Two tabs** (N483): Performance has a Results tab (`/performance`, everything in this section) and an Accounts tab (`/performance/accounts`) holding the account monitoring cards (N468, ADR 0139), with its own Paper/Live choice. The account buttons beside the title (N473) are on both tabs, and switching tab keeps the chosen account and mode. Account alerts and the Execution account status line link to the account's card on the Accounts tab.
- **Strategy drill-down** (N297): double-clicking a row in Contribution by strategy (or Enter on it) opens Performance filtered to that strategy, as a new address (`?strategy=<id>`), so Back returns to all strategies.
- **Returns**: account drawdown and Sharpe are measured on a daily time-weighted index of equity (the index is not shown as a return: N517; Yong 2026-12-02, who did not find it meaningful), with Sharpe annualised over 252 sessions at a zero risk-free rate (not shown under 20 sessions). Filtered views show P&L in dollars, drawdown in dollars and return on peak capital.
- **Fees** as the broker reports them per fill, plus the broker's regulatory fees (N541, ADR 0149): Alpaca's SEC (REG) and CAT fees, posted the morning after each trade date, are recorded once each and shared over that day's fills (REG over the sells by proceeds, CAT evenly), so the runs that traded carry them; a fee for a day the app did not trade is kept on the account and charged to no run; one recorded late is marked catch-up. The built-in paper broker charges none. USD only, labelled.
- **Provisional and final closes** (N538, ADR 0149): the first valuation after the 4:00 pm close is provisional and labelled so; before the next open, once the broker's official close for that session is out (Alpaca's `last_equity` with `balance_asof` on the session, and each position's `lastday_price`), the day is valued again at those prices and becomes final, never to change. Weekends and holidays have no close: the final figure belongs to the last trading session (Friday's is made final on Monday morning). If the app sold that day, finalising waits for the SEC fee until 10 minutes before the open. A missed official close keeps the provisional read as final; the built-in paper broker's 4:00 pm read is final at once.
- **Official close from the broker (N538, ADR 0149).** The official close values each position at the broker's own close for the session (Alpaca's `lastday_price` per position) and takes the account's equity from Alpaca's `last_equity` once `balance_asof` names the session; until then the day stays provisional, and a provisional row the broker's figures have moved past is kept as `provisional_kept`.
- **After-hours prints never mark a close (N627, ADR 0149 amended).** SIP's latest trade includes after-hours prints. A read after 4:00 pm New York (the provisional read, a simulator account's final read, any read before the next open) values a holding whose latest trade came after 4:00 pm at the session's regular close from the daily bar instead; if that bar cannot be read the latest trade stands and the worker logs "session close could not be read". Reads during the session and the next morning's official close are unchanged.
- **A missed close is caught up, never silent (N624, ADR 0149 amended).** When the 4:00 pm read never happened (the worker did not run between that close and the next open), the next valuation pass closes that session: at each holding's daily close for the day and the broker's last equity where Alpaca still reports that day (`close_source` `caught_up`), or, when the day's closes cannot be read by the time the following session closes, on its last intraday valuation (`missed`). Either way the day is final, an account notification names it, **Performance › Differences** lists it ("Close missed: valued later at the day's closing prices" or "Close missed: last valuation of the day kept"), and the account card says so. It applies to sessions from 2026-12-07 on.
- **Where a difference comes from** (N539, N540): each close stores the app's account-level cash and, at an official close, a line per instrument (app quantity and price against the broker's quantity and close price); the cash difference and the lines add up to the equity difference, shown under each flagged close in Differences and as cash figures on the account card.
- **Starting-figure corrections** (N542): the account owner records money that moved at the broker outside the app as a dated, labelled correction; it counts in every close from its date and is listed on the account card. Nothing is adjusted silently.
- **Broker differences**: at each close both sides' positions are snapshotted; any quantity difference, or equity more than $1.00 apart, is flagged with an always-shown notice and the broker's equity is the figure that counts. Positions the app cannot explain appear under "Outside the app".
- Each run has its own starting capital, chosen in the Start dialog (default $10,000; runs started before 2026-11-28 keep $100,000). Its sizing and its strategy limits read the run's equity: that capital plus its own fills (N400, ADR 0125). Once a run is started its starting capital cannot change (migration 0123).
- The amount is the strategy's own initial capital (N533, ADR 0148): a field in What to trade, part of every version, default $10,000. The Start dialog opens on it; starting at another amount writes that amount back as a new version marked as an initial capital change, which the run binds, also beside live runs, which keep their version and capital (N535). While a strategy runs, the editor can change only this amount, saved at once as a new version. Legs sized as "% of initial capital" are that share of it in dollars, fixed for the run and sized at the fill price like dollar legs (N534, stock and ETF legs only, not state machines). Maximum order size and Maximum strategy exposure default to 100% and 250% of it and follow it until the person sets them (N536). Back tests run at the version's amount; neither the form nor the agent tool chooses one (N537).
- The built-in paper account starts at $100,000. Deposits and withdrawals at a real broker are not tracked yet and show as equity differences.

---

## 14. Quantitative Research

Research's tools are tabs under its title: Price charts (`/research`), Stock screener (`/research/screener`), Deals (`/research/deals`) and Patterns (`/research/patterns`).

### 14.1 Price charts

- **Picking a symbol.** There is no stock card beside the chart, so the chart takes the full width. Double-clicking the charted symbol in the chart's title (or ▾ beside it) opens the search by ticker or company name over the chart; with no stock charted yet the picker shows in the chart card. Search filters known instruments and, through the person's Alpaca feed, every active US equity (list cached 6 hours). Searching "VIX" registers the index itself (N31, N201).
- **Ranges and bars.** 1D, 1W, 1M, 3M, 6M, 1Y, 5Y; 5-minute bars for 1D and 1W, hourly for 1D to 3M, daily from 1W up. Stocks and ETFs open as a **line** on 1D 5-minute bars (N497; Yong 2026-12-02, replacing N203's candles); picking 1W switches to hourly; Candles is one click away and the address carries `style=candles` only when candles are chosen, so a bookmarked `style=candles` still opens as candles. An index opens on 5 years of daily bars as a line, with intraday bars disabled and no company section (N31, N203).
- **Layout.** Controls on two rows: Range, Bars, Chart and Compare; then Date and the bar readout (time, OHLC, volume). Price pane above a volume pane; hollow rising and filled falling candles; crosshair by pointer or arrow keys; the same values in a table; the answering feed named under the chart (N204).
- **Moving through time.** ‹ and › step one range back or forward (1D by trading day), a date box goes to any day, Latest returns to today (`date=` in the address). The chart drags, swipes, scrolls with Shift and the wheel, or moves with ‹ Earlier / Later › and the arrow keys; Ctrl/⌘ with the wheel, a pinch or − / + zoom (10 to 2,000 bars). Older bars are fetched as the view nears the start (a week of 5-minute, three months of hourly or a year of daily bars at a time). The price scale fits the bars in view; Reset view returns to the range (N196, N197, ADR 0070).
- **Compare.** Up to four other stocks, ETFs or indices; every line, the main one included, then shows percent change from its first close in view, each in its colour slot with a legend and axis label; volume stays the main symbol's; `compare=` in the address; compared symbols stay when the main symbol changes. An index has daily bars only, so it shows "no prices" beside intraday charts; there is no second price axis (N198, O139).
- **Opens where you left off.** Without a symbol in the address, the page opens on the symbol last charted in this browser, with the symbols it was compared with; an address symbol (`instrument=`) still wins, and range and bars start at their defaults (N279).
- The chart shows only the selected instrument: while another loads or after it failed, the previous chart is not shown under the new name (N153).
- **52-week low and high** under the symbol's name: each with its date, trading days since and the price's distance from it ("52-week low $48.50 on Jun 2, 2026, 117 trading days ago (+35.20% above it)"). The stored figures (§14.2), rolled forward with today's bars while the chart runs to today; a stock first looked up gets them within minutes, one with under a year of prices gets none (N290).
- **Expected-move cone** on daily charts (latest view only): ± one standard deviation from the last close at each expiry's ATM IV, out to 60 days (N62, O46).
- **Sections under the chart**: Options (§14.4), Earnings (§14.5) and Company (§14.3) start closed, open from their titles, and each browser remembers which are open; their header facts stay in sight and data still loads, so the cone shows with Options closed (N202).

### 14.1a Watch list

- **Watch list (N292, ADR 0101).** The first Research tab, before Price charts (N293): the person's groups of symbols (new lists start with Indices: SPY, QQQ, DIA, IWM, VIX; and Stocks: AAPL, TSLA, NFLX, NKE), each row with Last, Chg and Chg% since the previous close, refreshed every few seconds while the page is open. Groups fold, rename, move and delete; symbols are added by ticker or company name, moved and removed; all saved per person. The large indices are followed through their ETFs (Alpaca has no index quotes); the VIX is Cboe's daily close, marked D and shown in points. The worker prices only lists open in the last 30 seconds, through each person's own or the admin's shared feed, one request per 100 symbols every 5 seconds from 4 AM to 8 PM New York (once a minute otherwise). A row opens the symbol's price chart.
- **Sections (N293).** Each group is its own named section (a card): fold, rename (double-click the name or the ⋯ menu), move, delete, and a + at its top right that opens a ticker or company-name box for that section; + New section sits above the sections, beside the Ext hours button (N298). Every column header (Symbol, Last, Chg, Chg%) sorts low to high, then high to low, then back to the saved order, the same for every section and remembered in the browser; rows without a price stay last.
- **Layout and entry (N294, N295).** Sections sit side by side, as many columns (at least 30rem each) as the screen fits, one on a phone. The sidebar's Quantitative Research link reopens the Research tab last viewed when that was within 30 minutes and in the same sign-in; after a longer break or a new sign-in it opens the Watch list (per-browser cookie `tm_research_tab`).
- **Regular session and extended hours (N298).** Last, Chg and Chg% show the regular session (9:30 AM to 4 PM New York) by default: the latest trade while the market is open, else the latest regular close measured from the close before it. An **Ext hours** button (off whenever the page opens) shows the latest pre-market or after-hours trade instead, tagged Pre or Post and measured from the latest regular close; rows with no such trade keep their regular values. The worker keeps that trade apart in `watch_quote.ext_last`/`ext_at` (migration 0101); the regular close comes from Alpaca's daily bar, built from regular-hours trades. Daily closes such as the VIX have no extended hours.

- **FNG and stuck lookups (N632, N633).** A lookup of FNG registers CNN's Fear & Greed index, and its row shows CNN's score against CNN's previous close as a daily value, never a stock feed's unrelated ticker FNG. A lookup that breaks is logged, does not stop its batch and is marked failed once its attempts are spent; there is no cap on pending lookups.

### 14.2 Stock screener

- **Stock group**: S&P 500 (default; opens with every member listed and no filters), the other built-in groups of §8.2, or all US stocks and ETFs on the five exchanges (about 11,000; no OTC). Member lists ship with the app and are refreshed monthly by a GitHub workflow (Wikipedia, Nasdaq and iShares holdings); a group without a loaded list is hidden; the screen shows the list's date (N231).
- **Columns**: 20 price columns (last, change, open, high, low, volume, dollar volume, previous close and change, gap, range, 5-day and 1-month change, 1-month high and low and distance from each, average and relative volume), Sector; company columns (market cap, P/E TTM, revenue, revenue growth, net income, net margin, diluted EPS, dividend yield, price-to-book, EV/EBITDA, computed by the registry over point-in-time filings at the screen's last price, assuming no split since the latest filing, O20); options columns for recorded underlyings (IV30 %, IV rank, Expected move 1 week %, IV / realised vol, Skew, Term structure, Put/call OI; blank elsewhere and hidden until a row has one) (N38, N63). 52-week columns, all shown by default: 52-week low, Above 52-week low %, Days since 52-week low, 52-week high, From 52-week high %, Days since 52-week high (N290).
- **Tools**: filter pills (range pills such as "Last price ≥ 1M"), sort on every column, ready-made screens in a menu (gainers, losers, most active, unusual volume, gaps, 1-month highs, within 5% of the 52-week low), column picker, CSV download, 100 or 1,000 rows a page, everything in the address. A symbol opens its chart (N195).
- **Stored 52-week figures (N290, ADR 0099).** After each close (30 minutes after, so the feed's daily bar is final) the worker works out every registered US stock's and ETF's 52-week low and high and the trading days since each from 252 sessions of split-adjusted daily bars, through the sharing admin's feeds, and stores one row per stock (`price_range_52w`, replaced each session). Members: every built-in group's members plus any stock someone has looked up or charted; under a year of prices gives none, as the strategy metrics give none. While the market is open the screener and Price charts roll the stored figures forward with today's high, low and last price (the oldest session leaves the window), so a new low today shows at once with 0 days. Worker switch `PRICE_RANGES` (on by default).
- A batch the feed cannot answer is left blank with a warning; a screen syncs filings for up to a minute and says how many are still loading (O24).

### 14.3 Company financials

With a company data feed (SEC EDGAR): profile (industry, headquarters, incorporation, fiscal year end, exchanges, filer category, website, former names), five fiscal years from 10-K filings (revenue, gross profit, operating income, net income, diluted EPS, dividends, shares, cash flow, capital spending, cash, assets, liabilities, debt, equity), recent filings with links, and valuation from the last price (market cap, P/E, P/S, P/B, margins, ROE, debt to equity, free cash flow, dividend yield). Gaps: no business description or CEO, no ETFs, sparse data for 20-F filers; some companies' tagging leaves figures unknown (SPGI FY2024 EPS, EXC, HSY, BRK.B) (C22, N49).

### 14.4 Options

For stocks and ETFs, with an options data feed (ADR 0048):

- **Live chain on demand.** Opening a symbol asks the worker for its chain from Alpaca (`/v1beta1/options/snapshots`, feed `opra` since 2026-12-05, earlier `indicative`; ADRs 0134 and 0160); the worker prices every contract with the app's own model against the underlying price, the FRED rate and the dividend yield, derives the figures and keeps the view for 15 minutes for everyone (`option_live_chain`); Refresh asks again after that. The underlying is priced from Alpaca's real-time SIP, then delayed SIP, then IEX, each labelled (N609). Any US stock or ETF can be shown; asking does not add it to the daily recording (N60, O42 to O44).
- **Figures row**: IV30, IV rank and percentile, expected move (1 and 5 days, % and $), straddle move, IV / realised volatility, skew, term structure, put/call volume and OI ratios, net gamma exposure, call wall, put wall and max pain, each with its registry help.
- **Charts**: for a chosen expiry, the IV smile and the chain table (the app's computed IV, delta and gamma with open interest and volume; strikes within 30% of the price; ATM row shaded); term structure; open interest and gamma by strike (one expiry or all); recorded IV30 history with rebuilt days lighter. Every chart has a table view and keyboard readout (N61).
- Under it: the feed, the chain time, pricing inputs and the source's attribution. The source's own IVs and greeks are never shown (N65). Showing CBOE's open interest and volume is not yet confirmed by Yong and is on the launch gate (O45, open, §20.4).

- **Option chain page (N563, N564, N618, ADR 0155).** Research › Option chain shows a two-sided chain: calls left and puts right of the strike, each side centre-out Open int · Volume (Vol/OI beneath) · Distance · Bid × Ask · Theo price · IV · Breakeven · Gamma · Delta; a spot divider under the greatest strike at or below the priced-at price, ITM cells shaded; an expiry select with a DTE badge; strikes ±$10 (the default above $200), ±6 (the default otherwise), ±12, ±24 or All; Calls, Puts or both (phones open on Calls). A contract without a usable quote dashes the quote and every figure from it; 0-DTE model figures dash. The chain is priced at the underlying's latest trade on the delayed consolidated feed when that trade is inside the chain day's regular session, else the chain's own price or the last close, and the page names the basis with its time. It keeps its own columns and has no saved layouts (§5.7).
- **Daily options volume (N555, ADR 0151).** Once per trading day after the evening recording, each underlying's call, put and total volume is summed from that day's own stored chain, with the contract count and the stock's daily volume, one row per underlying and day in `option_volume_daily`, labelled with the chain's feed; a re-run replaces the day and no day is filled from another day's chain. Capture only; nothing reads it for trading yet.

### 14.5 Earnings

A stock's Earnings section lists releases with EPS, year-ago EPS, SUE, surprise and the 8-K linked, and the next scheduled date (from the earnings calendar) or the EDGAR-only notice when no calendar key is set (N144).

### 14.6 Deals

The Deals page lists active deals (or all) with target, acquirer, offer, latest close (the target's latest daily close from Alpaca bars, the close back tests read), spread (cash offers read with high confidence only; "—" otherwise), status and the filing linked; low confidence is labelled. One deal found through several filings shows once, with each extra filing as a link; merged ids stay reserved and hidden (N144, N151, N152, O117).

### 14.7 Patterns (pattern discovery)

Pattern discovery searches the point-in-time factor store for simple rules that preceded large moves, and verifies them out of sample (ADR 0091):

- **New scan** form: universe, spike or plunge, move X %, horizon H trading days, factor categories, depth, minimum support, optional date range. The web app writes the `pattern_scan` row; the miner claims it at its next batch run (daily, so a scan can wait up to a day) (N268, O170).
- **Labels and atoms.** Every (day, instrument) is labelled by whether the price reached +X % (spike) or −X % (plunge) within H trading days from that close, from daily highs and lows chained from stored bar ratios (O160). Atoms are top or bottom quintile across the universe (with 50+ known values that day) or own-history 90th/10th percentile (252 trailing known values, 120+ required). Options factors and the T-bill rate offer own-history atoms only (O163) (N266).
- **Search.** Beam search over conjunctions up to the chosen depth (beam 200 by Wilson lower bound; a child kept only when it beats its best parent). The 50 best finalists, after dropping any sharing 80 %+ occurrences with a better one, are written with every occurrence in one transaction (N266).
- **Verification gate.** The range is split 70/30 by trading days; an occurrence counts in a window only when its whole horizon lies inside it. **Verified** needs holdout n ≥ 15, a holdout hit-rate Wilson 95 % lower bound above the holdout base rate, lift ≥ 1.25, and a one-sided binomial p-value surviving Benjamini–Hochberg at q = 0.10 across the scan's finalists; otherwise **Candidate** with the failed checks listed. Rules tested is shown beside every pattern. A scan that verifies nothing is a valid result. The p-value assumes independent occurrences, so the 10 % false-discovery rate is a floor, and the pages say so (N267, O171).
- **Pages.** The scan page shows rules tested, finalists, verified, the discovery and holdout ranges and base rates, and patterns in plain words with hit rate, base rate and lift. The pattern page shows evidence by window (holdout, since verification, re-verification, discovery), an event study (mean move from −10 to H+5 days, ±1 standard error), the occurrences, and the survivorship and mass-testing notes. The Patterns tab also shows the factor **coverage report** (N261, N268).
- **Promote to the Theory Library.** One button creates one theory (T, daily, stocks; category multi-factor; maturity Researched) whose name is the rule in words and whose description carries the evidence; the pattern links to it. A Candidate can be promoted after a confirmation. A pattern is promoted once; no strategy is created (O159) (N269).
- **Decay monitoring.** Each batch run re-scores every Verified pattern not scored in 7 days on occurrences after its holdout: with 10+ fresh occurrences it is **Broken** (fresh hit rate at or below the base rate), **Weakening** (beats the base rate but its Wilson bound does not, or lift < 1.1) or **Holding**. "Re-verify now" runs the gate on everything after the discovery window. Stored evidence is never rewritten; re-verification is stored beside it (N270, O172).

- **Study records (N568, ADR 0156).** A study is registered before its results exist and kept with its result. Two companion uploads: `study_register` (the cloud stamps the next **STUDY-n** and the time, and the study's bar is locked by `study_guard`) and `study_results` (refused unless the cloud's own recomputed verdict, condition flags and post-registration lines agree with the upload; a newer upload supersedes). Bar rules are threshold, ratio or direction, within and across scopes. Patterns › Studies and `/research/patterns/studies/<n>` show each study with its verdict recomputed on view (Bar met or Bar not met). `study` and `study_result` live in the cloud only (left out of the companion data move by `CLOUD_ONLY_TABLES`); STUDY-1 was backfilled by a migration.

The factor store and miner are described in §16.7.

---

## 15. Settings and integrations

Settings has six pages: Profile, Data feeds, Trading platforms and accounts, AI agents, Subscription and billing, Notifications and security.

### 15.1 Profile

Display name, email, **member ID** (§4.2), time zone, base currency (USD only), locale and date/number format with a live example, notification preferences and the billing link. Notifications are in-app only; each kind can be muted except risk pauses, reconciliation mismatches, disconnects and billing notices (C24).

**Sidebar text (N490; Yong 2026-12-02).** Settings › Profile › Appearance › Fonts and text sizes has a sixth kind, **Sidebar**, after Interface, with Font and Size selects, a sample, and Normally / Now lines like the others. Until it is given its own font the sidebar uses the Interface font (that font is marked "(normal)"); its size multiplies the Interface size, and the sidebar's width grows and shrinks with it. Saved in `profile.text_style` like the other kinds, so no migration.

**Text colours (N545; Yong 2026-12-03).** Fonts and text sizes is now **Fonts, text sizes and colours**: Interface, Titles and headings (section titles), Content and values, and Reading text each have a **Colour** select beside Font and Size: Normal, Black / white, Grey, Slate blue, Navy, Indigo, Teal, Brown or Plum. Each colour is a pair of shades, a darker one used in Light and Warm light and a lighter one in Dim and Dark (and in Match my computer, whichever the computer is), each at least 7:1 against every page, card and panel background of those themes, so text stays readable whatever the theme. Red and green are not offered: they mean losses and gains. Reading text has its own colour token, which follows Content until given its own. Saved in `profile.text_style`; ADR 0150.

**Appearance on phones (N546; Yong 2026-12-03).** The Appearance card has a **Settings for: Computer | Phone** switch; it opens on Phone when looked at on a phone. Phone settings are a theme ("Same as computer" first, then the five themes) and the same text kinds less Sidebar, where every Font, Size and Colour starts at "Same as computer". They apply only where the phone layout is (the `phone:` query) and never change computers; anything left at Same as computer follows the computer's choice. The browser bar colour and the iPhone status bar follow the phone's theme on phones. "All same as computer" clears them. Saved in `profile.phone_appearance` (migration 0145); ADR 0150.

**Phone bottom bar (N547; Yong 2026-12-03).** The phone's Appearance has a **Bottom bar** section: Text and icon size (85% to 150%, normally 11 px labels and 20 px icons), Colour (the same colours as text, as light/dark pairs; normally the Interface colours) and Distance from bottom edge (touching, 4, 8, 12, 15, 20, 28, 36 or 48 px; normally 15 px, measured from the screen's edge on iPhones with a home indicator too). Page content keeps clear of a raised or larger bar. Saved in `profile.phone_appearance.bottomBar`, so no migration; ADR 0150.

### 15.2 Data feeds

Settings › Data feeds lists feeds by kind, each with its name, provider, coverage, health and last success, active toggle and Test. Secrets are captured through the sealed write-only flow (§20.1) and never shown again.

**Price feeds** (routed):

| Provider                   | What it gives                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Refs                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Alpaca                     | Free IEX real-time prices; daily, hourly and 5-minute bars (up to 100 symbols per request); the instrument search and asset list (with shortability); the same paper key as the Alpaca broker.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | C21, N41, N245          |
| Custom REST (JSON)         | Any JSON price API, described by the person with no code: an https base URL on a public host (no localhost, private, link-local or reserved addresses, checked again after DNS; no redirects; answers over 5 MB dropped), sign-in (none, key in a header or query parameter, bearer token; sent only to that host and shown as ••••), daily-bars and latest-quote URL templates (`{symbol}`, `{from}`, `{to}`, `{apikey}`), JSON paths (`data.bars[].close`, `results[0].price`; ISO dates or Unix seconds), limits (the provider's documented requests a minute, the app's share starting at 30 and never above it or 300, an optional daily limit, a 1 to 10 s timeout). **Test** fetches about a month of bars and a quote for one symbol (SPY by default) and shows them or the exact failure; a feed saves only after a test of exactly those settings passes (good for an hour; 10 tests a minute). Only the worker fetches; answers are cached in the database (bars 12 hours once a range has ended, 15 minutes while it reaches today; quotes 15 s). Daily bars only; it finds no instruments. The form says the person is responsible for the provider's terms. | N17 to N24, ADR 0041    |
| CBOE index history (daily) | Free, keyless VIX history (`CBOE_HISTORY_URL`, reused six hours across tenants), routed for index bars only. Falls back to FRED VIXCLS (`FRED_CSV_URL`, closes only, flat bars with a warning and a `fred-` data version). Impossible candles are refused and counted. Bars align to NYSE sessions; a day without a value reads the latest close on or before it. Every VIX series carries "Source: Cboe Global Markets".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | N31, N32, N45, ADR 0042 |

**Routes** belong to their primary price feed and are listed under it. Adding a price feed creates its bars and live-price routes where none exist, or becomes the backup of existing ones ("Make primary" moves a route). Removing a feed deletes its routes, refused only while a running strategy uses one. A primary with no quote, or one older than 60 s, fails over to the backup and switches back after 5 minutes healthy, both audited and notified; **bars routes fall back too** when the primary cannot give bars, and the series names the source and why. Each active feed is checked every minute (every 15 minutes for a custom feed with a daily limit under 3,000) and when Test is pressed; raw provider errors are logged, never shown (C21, N21, N24, N27, ADR 0038).

**Each account's own feeds (N314 to N316, ADR 0108).** An account can list its own price feeds in order in Settings › Accounts (**Data feeds**): the first is its primary, the rest fallbacks, up to five. Runs on it price from that chain instead of the routes; an account without feeds uses the routes as before. **If the data feed stops** is "Use the next fallback feed" (the default on paper) or "Pause this account's runs" (the default for live accounts). The chain is judged once per run pass on the first instrument asked for (O185): a feed is down with no quote, or one older than 60 s while the market is open. On a switch the account moves to the next feed that answers, opens an **Account data feed** incident with a notification, and its runs show "Now pricing from the fallback feed …"; it moves back after the primary has been healthy for 5 minutes (O188). In pause mode its runs pause instead and wait for a person. Every order records the feed that priced it (`priced_by_feed_id`). Bars still come through the routes (O186); valuations read the feed in use without switching it (O187).

**Company data feeds**: SEC EDGAR (free, no key; its only credential is a contact email, sealed like a key and sent only to the SEC in its User-Agent; under the SEC's 10 requests a second). Not routed, not behind the plan's live-data limit (C22, ADR 0031).

**Options data feeds**: CBOE delayed options (daily), free and keyless, no routes. Turning it on lets the person's strategies read options metrics and turns on Research › Options and the screener's options columns; the recording itself runs once for everyone (§16.2) (N51, ADR 0047).

**Earnings calendar**: providers FMP and Finnhub (a free key, sealed). The worker fetches 90 days of dates nightly (FMP first, Finnhub as fallback) with keys from `FMP_API_KEY` / `FINNHUB_API_KEY` or the oldest admin's feed; `EARNINGS_CALENDAR_PROVIDER` (`fmp` default, `finnhub`, `none`) is the kill switch. With no key the app runs EDGAR-only and says so (N138, O106). The evening pass fetches the calendar before any job that reads Alpaca bars, and the deal closes stop after 10 minutes, so a busy shared Alpaca key cannot hold the calendar back; a stale calendar feed says when the last fetch worked (N286).

**Shared admin feeds.** A member with no active feed of a kind (prices, company data, options data) uses the active feeds of that kind of the oldest admin who shares, so testers need not register their own. Kinds are separate, and a member's own feed of a kind replaces the admin's for that kind. Members see the shared feeds' names and providers, never keys or settings; the worker opens the admin's keys in the admin's tenant, so the admin's limits, caches and failover apply. On by default; the admin turns it off with "Share my data feeds with all members" (audited) (N237, ADR 0084).

**Configuration rules.** Turning off a feed, platform or account that running or paused strategies use is refused until the person chooses to move the routes to another fitting feed (any provider) or to pause those strategies with a reason naming what was turned off. A feed still used by routes, or a route a strategy is pinned to, cannot be deleted. Switching a primary is audited. Moving strategies to a new default account leaves running ones alone and counts them (v1.1, N21).

### 15.3 Trading platforms and accounts

- Platforms: the **built-in paper broker** (always present, cannot be removed) and **Alpaca paper**. Accounts are discovered from the key and matched on the provider's id; capabilities (order types, time in force, sides, extended hours, short selling, coverage) drive validation. Platforms are checked every five minutes. A platform with order history can be turned off but not removed (C20, ADR 0018).
- Connection is by pasting a paper API key and secret into a write-only form; OAuth comes later. People see a label, provider, the last four characters and where a key is used, can replace a value in place, and can remove it once unused. A database check keeps every credential and account on paper; the Alpaca client refuses any host but the paper endpoint (C23).

### 15.4 AI agents

Settings › AI agents lets a person connect their own AI agent to the app over MCP, and choose their agent for the Ask AI panel (§5.5). The page is layered so connecting never needs technical words (N262, N271, ADR 0092):

- **Layer 1, one row per agent** (Muse, Claude, ChatGPT, Claude Code, Another AI agent): its name, one plain line, one Connect or Disconnect button and its status ("Can view" / "Can view and make changes"). Errors say what happened and what to do next; codes stay in Activity.
  - **Connect Muse** opens Muse's hosted connect page (`agent.meta.ai/connect/oauth`) with a spec built server-side from the app's origin (credential name `custom.trading-magician`); Muse registers itself and returns through the consent screen. An OAuth client whose redirect host is `agent.meta.ai` is attributed to Muse. The spec format is undocumented and was read from Muse's code (O173).
  - **Claude and ChatGPT**: Connect copies the endpoint address and opens their connector settings; sign-in and consent happen in the flow.
  - **Key agents** (Claude Code, others): Connect asks what the agent may do and shows once what to run or paste (`claude mcp add --transport http …`, or a JSON MCP configuration).
- **Layer 2, Connection details** (collapsed): dates, capability, Disconnect, Activity link.
- **Layer 3, Advanced** (collapsed): endpoint URL, token minting (name; scope Read only (default) or Read and operate; expiry 90 days (default), 1 year or never, O169), technical steps.
- **Your connections**: each connection with agent, name, how it connects (token hint `tma_…abcd` or sign-in), scope, created, last used, status, and **Revoke** (immediate).
- **Activity**: every tool call an agent made, refused ones included (§20.2).
- **Your agent for Ask AI**: Claude (my claude.ai plan) (default; stores no key), Claude (API key; model optional, default `claude-opus-5-5`), ChatGPT (OpenAI key and model), Another AI service (OpenAI-compatible address, key and model) or Muse. A key is stored sealed with a key derived from the web app's secret (`ai_assistant`), never shown again; saving without a key keeps it; Remove forgets agent and key. Use is billed to the person's own key (N274, N275, O175).

The MCP endpoint itself, sign-in and the tool catalogue are in §19.3. `AGENT_API_ENABLED` turns the endpoint on (off by default; on in staging).

### 15.5 Subscription and billing

The plan, usage against each limit, and Checkout or customer-portal buttons (§4.4).

### 15.6 Notifications and security

Sessions (sign out one or all others), stored API keys (label, provider, last four, where used), notification preferences and account deletion (C22, C23).

### 15.7 Admin page

`/admin`, for platform admins (N25, ADR 0037):

- **Overview**: system health (database, worker heartbeat, queues).
- **Users**: lock and unlock access (locking signs the person out and refuses sign-in while their paper strategies keep running), and password reset (the only way to reset, since no email is sent).
- **Invite codes**: create, revoke and release; the list shows each **whole code** (stored encrypted with AES-256-GCM, key derived from the web app's secret, so it can be copied again), who created it ("Command line" for CLI mints) and who used it. The hash still decides sign-up, so a leaked row alone cannot be redeemed. Codes from before show their first four characters or "Not kept" (N236, N238, ADR 0083, ADR 0085).
- **Audit log**.

Admin actions run through audited `SECURITY DEFINER` functions; the web app keeps its ordinary database roles.

---

## 16. Data sources and background jobs

All of these are global public data, written only by the worker's login and read by the app where noted.

### 16.1 Market data and instruments

Instruments are canonical records (symbol and venue, asset class, currency, provider ids, `kind` `tradable` or `indicator_only`; indices have asset class `index` and are always indicator-only), never keyed by ticker alone; option and futures fields exist in the schema for later. Shortability is stored from Alpaca at lookup (unknown for older lookups, O27) (N30, N41). The app keeps no bar store: bars come from the feeds on demand, cached per runtime (§12.2) and in short-lived caches (`price_chart`, custom-feed cache) (O152).

### 16.2 Options recording

- **Universe**: the seed list (SPY, QQQ, DIA, IWM, AAPL, MSFT, NVDA, AMZN, META, GOOGL, TSLA, AMD, NFLX, AVGO, and SPYM since 2026-12-01 so a Wheel's cash-secured put fits a $10,000 book, N481) plus every US stock or ETF a saved strategy uses; nobody adds one by hand. Saving a strategy adds its stocks and ETFs; their data starts with the next recorded session (N50, N56).
- **Recording**: from 16:45 New York on each NYSE day, the worker fetches each underlying's chain from Alpaca with the platform admin's key inside its background budget (`alpacaChainSource`, ADR 0134; `OPTIONS_CHAIN_SOURCE=alpaca`, the default; the CBOE file source remains for tests and fake deployments). Since 2026-12-05 the chain is requested on the `opra` feed and rows are tagged `opra`; rows stored earlier keep `alpaca_indicative` (ADR 0160). A day not recorded before the next session opens is missed for good and reported, never filled. A chain stamped before the previous session's close is refused; one before the day's own close is stored with a note (O33). Rows with impossible values are skipped and counted (N51). Since ADR 0134 the universe is the S&P 500 plus the seed list above.
- **Finding recent days (N622).** The recording and volume-capture loops ask each minute which recent days already have chains through a date-first index, `option_chain_snapshot_date_idx (as_of_date, underlying_id, fetched_at)`, in Core and Research (migrations 0156 and Research 0005), reading the last 10 days from the index instead of scanning every stored chain row (4.6 million on staging), which had kept the whole table in the Research database's memory. It is the standing example of the query-shape rule (as the documentation refresh brief of 2026-12-06 names it): a loop that runs every minute reads through an index shaped like its question, never a scan that grows with stored history.
- **Pricing**: the app computes its own IV and greeks: Black–Scholes–Merton with a continuous dividend yield, forward F = S·e^((r−q)T), calendar days ÷ 365, IV by Newton's method from the Brenner–Subrahmanyam estimate with a bisection fallback on 0.0001 to 5, out-of-the-money quotes only (bid > 0, ask > bid, spread ≤ 40 % of the mid), ATM strike nearest the forward, inputs the Alpaca daily close, FRED DTB3 and the stock's point-in-time dividend yield (0 for ETFs). CBOE's IV and greeks are stored, never used. Signals wait (up to 10 days) for the close and rate (N52, `packages/domain/src/options`).
- **History rebuild**: once per underlying, daily signals back to February 2024 from Alpaca's daily option bars (Friday and monthly expiries, strikes within 15 % of the close, contracts that traded 10+ times that day), stored as `rebuilt` (feed `alpaca_bars`), approximate, without open-interest, quote or volume signals (N54, O34).
- **Retention** 400 days (`OPTIONS_HISTORY_DAYS`). **Health**: Down once no underlying has been stored for 3 trading days.
- **Key**: `OPTIONS_ALPACA_KEY_ID` / `OPTIONS_ALPACA_SECRET_KEY`, else the oldest platform admin's active Alpaca paper feed key (read at start); never a member's key. `OPTIONS_RECORDING=off` stops it (N59, N85, ADR 0050, O61).

### 16.3 Company filings

Every value a company's filings support is stored as a point-in-time observation (company CIK, field, value, period end, available from the EDGAR acceptance time, accession, form; 17:30 New York on the filing date when the time is unknown), as originally filed: a restatement is a new observation, nothing is overwritten. A bar at D reads the latest observation available by D, and none when its period ended over 15 months before. Observations are built by replaying each company's 10-K and 10-Q filings in acceptance order (TTM = the fiscal year just ended, else the last four quarters). Splits in filings are confirmed by the cover-page share count; tagging gaps are worked around as recorded in N49 (a missing dividend quarter, payment-date dividends, EPS from net income ÷ shares, balance-sheet shares, share-class siblings). Filings are fetched on demand and refreshed after a day; the derived fields `ocf_ttm` and `capex_ttm` feed the pattern factors (N34, N39, N46, N48, N49, N261, ADR 0043).

### 16.4 Earnings, deals and rates

- **Earnings releases** (`earnings_release`, `earnings_sue`): each evening after 18:30 New York the worker reads new 8-K Item 2.02 filings for the S&P 500 plus the stocks a strategy uses, stores the release at its acceptance time, and completes EPS and SUE from the 10-Q or 10-K once filed (looked for 120 days). EDGAR is the record; a calendar feed never overwrites a release. A one-off rebuild back to 1 February 2024 marks rows `rebuilt`. 10 requests a second with a contact User-Agent (`SEC_CONTACT_EMAIL` or the admin's SEC EDGAR feed) (N135, N136, N139, O111).
- **Earnings calendar** (`earnings_calendar`): scheduled dates from FMP or Finnhub, first and last seen (§15.2).
- **Deal tracker** (`deal_event`, ids D00001… gapless in announcement order; append-only `deal_status_history`; `deal_filing`): found from EDGAR full-text search for merger agreements in 8-Ks and tender offers (SC 14D9); status from the target's later filings (proxy or 425 → pending; 8-K Item 2.01 or delisting → closed; Item 1.02 terminating → withdrawn; closed and withdrawn are final). Rows sharing the target, announcement date and offer are one deal; the higher-confidence parse is kept and the other merged into it. The worker stores each active deal's latest daily close once a day and after the evening close (N140, N151, N152, O113, O118).
- **Rates** (`rates_daily`): each DTB3 value the options inputs already fetch, as a fraction (N142); and, one nullable column each, the IG and HY credit spreads (BAMLC0A0CM, BAMLH0A0HYM2), T10Y2Y, DGS10 and DGS2, fetched from the same keyless FRED route every six hours and kept from 2016-01-01 or the series' first published day (the ICE spreads only from 2023-11-21: FRED publishes their last three years, O198). Latest vintage only; the job logs a coverage report per series (N322, ADR 0110).
- **Short interest** (`short_interest`, `short_interest_settlement`): FINRA's consolidated short interest per settlement date from December 2017, read from the Query API with an optional credential (`FINRA_CLIENT_ID`, `FINRA_CLIENT_SECRET`; kill switch `SHORT_INTEREST_ENABLED`; without the credential the job logs "not configured" and does nothing). Each row carries its publication date (`available_date`, settlement + 7 trading days, FINRA's schedule), and every read resolves by it; revisions keep the first publication date. Symbols FINRA lists that match no instrument are counted and listed per settlement (N323, ADR 0111).
- **Index membership** (`group_membership_period`): the S&P 500's members as periods per symbol from 1996, imported from fja05680/sp500's history file by `pnpm --filter @tm/domain groups:history --file <csv>` (never fetched by the app) and stored by the worker on start and daily. A period resolves through its company's current symbol (FB and META are one instrument); periods before the price feed's history (2016-01-04) or whose symbol no feed lists are kept with no instrument. `membersAsOf(groupId, date)` answers membership on a day (N324, ADR 0112).
- `event_scan_state` records how far each job has read.

### 16.5 Alpaca request budget

Every Alpaca client in the worker counts requests per key over the last minute. Foreground work (strategies, screens, charts, searches) goes at once. Background work (the options recording and closes, 5-minute back-test bar loads) waits until it has sent fewer than 60 in the minute, the key fewer than 120 (80 of Alpaca's 200 kept for foreground), and any 429 on the key has passed; a floor of 10 background requests a minute still goes while the key is under 200. The budget is per worker process (O70) (N96, ADR 0052).

### 16.6 ML prediction signals

- **Model series** (`ml_model`; first `mf-ranker-ridge` on the S&P 500) are trained outside the request path; each refit (`ml_model_run`) serves one monthly prediction date and writes one score per member (`ml_prediction`). Predictions are immutable (triggers refuse update and delete); a bad run is superseded and replaced, and superseded runs are never read. A series may name a theory; saving or copying a strategy never creates a model. Series are platform-wide (per-user series are open, O151) (N239, ADR 0086).
- **Feature snapshots and labels** (worker job, on unless `ML_SNAPSHOTS=off`): for each prediction date (the last trading day of each month), resolve the universe as a back test would and compute the eleven v1 features as of that close through the back test's own market view (registry metrics on daily bars, the EDGAR replay, the events store), so a feature equals what a condition read that day. Missing means null. Each feature is winsorised at the 1st/99th percentile and z-scored (sample SD); the earliest date with 90 % coverage is reported per feature (O150). Once a date's 21 trading days have passed, each member's realised forward return is stored (`ml_label`, O152). Uses the sharing admin's feeds; chunks of 24 dates; resumable; RSI history always loads from the model's first date (O153) (N242).
- **Trainer** (`apps/ml-trainer`, Python and scikit-learn, off unless `ML_TRAINER_ENABLED=on`, run by Railway cron, O149): for every prediction date T, ridge regression on the z-scored features → label (21-day forward return minus the universe median), using only cross-sections whose label window ended before T (an embargo), from the latest feature-availability date, expanding window, at least 18 cross-sections; alpha from {0.1, 1, 10, 100} by the best mean Spearman IC on the last six eligible cross-sections. Each refit records its window, `max_label_end`, alpha and coefficients; members with a null feature get no score. One command catches every model up date by date, so backfill and the monthly run are the same (N243, N244).
- **Evaluation**: once labels realise, rank IC, decile spread and coverage are stored (`ml_evaluation`), and a Markdown report per series (`ml_report`) gives the monthly IC series, decile spread, coverage, the binding feature, the latest coefficients and the survivorship caveat (N244). Yong's review of the first results (the report and the S00035-SM experiment, 2026-11-13) is still owed; until then the model keeps scoring monthly on its own (§25).
- **Use**: the `ml.score` metric (§8.7.1) with model provenance on the cycle card (§11.3).

### 16.7 Pattern factor store and miner

- **Factor store** (`factor_snapshot`, insert-only except the market-level fill: the regime factors of N322 are added to rows stored before them, only keys a row lacks, O199): for every member of the snapshot groups (S&P 500, Nasdaq 100, Dow 30, S&P 400, S&P 600) and the options universe, one row per trading day from `PATTERN_SNAPSHOT_FROM` (default 2016-01-04), then each day after the close: raw factor values (unknown ones left out) and the day's bar as ratios to the previous adjusted close. Values come only from the back test's market view as of that close: registry metrics, filings as filed (plus `revenue_growth_yoy`, `fcf_margin`), events, options signals, and session values from 5-minute bars for the options universe only (O158). Daily passes load 800 days of bars (O162). Catalogue v1: `packages/domain/src/patterns/factors.ts`; each factor declares its atom modes. `factor_coverage` keeps known values per factor and day. Kill switch `PATTERN_SNAPSHOT_ENABLED` (unset means on in Railway staging only, O161) (N261, ADR 0091).
- **Miner** (`apps/ml-trainer`, `miner/`): claims queued `pattern_scan` rows (skip-locked), labels, searches, verifies and writes `pattern` and `pattern_occurrence` rows (§14.7). Kill switch `PATTERN_MINER_ENABLED` (off until the backfill review) (N266).

### 16.8 Market data on Alpaca Algo Trader Plus

Since 2026-12-05 the Alpaca account that owns the app's keys is on Algo Trader Plus (N609, ADR 0160; amends ADRs 0017 and 0134):

- **Stocks and ETFs on SIP.** Every snapshot, screen and bar request uses the consolidated `sip` feed (`ALPACA_DATA_FEED`, a code constant). Prices, quotes and bars are real time. Volumes are the whole market's (about 15 to 50 times the IEX figures), so the screener presets use the consolidated 100,000-share floor and the IEX volume note is gone. The provider id stays `alpaca-iex` on stored quotes and data versions: it names the provider, not the feed. A member's own free-plan Alpaca key is refused recent SIP data (403) and should use the shared admin feed (§15.2).
- **Options on OPRA.** Option chains, option quotes and the deltas used for order picks are requested on `opra`, real time.
- **What stays delayed.** The live option chain's underlying asks real-time SIP first, then delayed SIP, then IEX, and labels which one answered; the Option chain page is priced on the delayed consolidated trade (§14.4); the indices strip reads Cboe's delayed SPX, NDX and VIX quotes once a minute (N525); the Fear & Greed index is CNN's daily value.
- **No streaming.** The app polls; it opens no market-data stream. Live prices come from the worker's shared price service, which asks a feed at most once every 2 s per watched symbol (N328, §12.4). **Top-of-book streaming is not built.**
- **Smallest bar: 5 minutes.** The Alpaca adapter loads 5-minute, hourly and daily bars only; 1-minute bars have no feed in the app (O135), so 5 minutes is the floor for strategies and back tests. SIP trades and quotes are fetched only for the Track B study (§17.4).
- **History.** SIP daily history starts 2016-01-04 per Alpaca's documentation (§11.2); IEX had it from 2020-07-27.
- **A series break in stored factor history.** Factor snapshots and other stored readings made before 2026-12-05 used IEX bars; later ones use SIP. Ratio readings (relative volume, volume ratio, abnormal volume) stay roughly comparable (IEX abnormal volume ran about 1.15 × SIP in the flow-signals check), share counts do not, and nothing in the store marks the switch: readers that span 2026-12-05 must treat it as a break.

---

## 17. Architecture

### 17.1 Stack as built

| Concern             | Choice                                                                                                                                                                                                                                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository          | pnpm workspaces and Turborepo: `apps/web` (Next.js), `apps/worker` (Node), `apps/ml-trainer` (Python batch service: ML trainer and pattern miner), shared `packages/*`; `@tm/domain` is pure TypeScript shared by the builder, back tests and runtime. Strategy pages live under `apps/web/app/(app)/(trading)/`. |
| Database and ORM    | PostgreSQL 18 (CI test jobs, the local install, the backup image and the planned production; CI moved from 16 on 2026-12-06 at Yong's decision) with Drizzle and hand-reviewed SQL migrations (Core latest 0157, Research Store latest 0005).                                                                     |
| Queue and scheduler | Postgres tables claimed by `SECURITY DEFINER` functions with `FOR UPDATE SKIP LOCKED` and leases (back tests, runtimes, feed and broker checks, lookups, charts, screens, company reports, valuations, billing syncs, option chains, pattern scans); durable `scheduled_action` rows for timing. No Redis (C27).  |
| Streaming           | Server-sent events from the web app, fed by `pg_notify('tm_execution', user_id)`; tabs also refresh every 30 s.                                                                                                                                                                                                   |
| Object storage      | Not used by the app; back-test results are JSON in Postgres and CSVs are generated on request. Nightly backups to Cloudflare R2 are designed and configured (C28, `deploy/railway/backup.json`) but not yet running: they need Yong's R2 and Railway accounts (§21.3).                                            |
| Design system       | Hand-written accessible primitives in `packages/ui` on Tailwind CSS v4 tokens, SVG charts, nonce-based CSP with no third-party origins (C29).                                                                                                                                                                     |
| Auth                | Better Auth, self-hosted; agent OAuth 2.1 server for MCP (§19.3).                                                                                                                                                                                                                                                 |
| Billing             | Stripe Billing over its REST API, test mode only.                                                                                                                                                                                                                                                                 |
| Observability       | pino JSON logs with redaction, Sentry over its HTTP API (`SENTRY_DSN`), `/api/health/system` with a worker heartbeat (C30).                                                                                                                                                                                       |
| Hosting             | Railway staging runs web, worker and ml-trainer from `main` with auto-deploy and is the app in use until the D6 cutover; after it, a local Docker Compose install on Yong's Mac takes its place and Railway hosts production only, deployed from the `production` branch (§17.5, ADR 0166).                       |

Provider interfaces in `@tm/domain` (`HistoricalDataProvider`, `LiveQuoteProvider`, `BrokerAdapter`, the company-data client, …) keep market data, brokers, auth, billing, queueing and storage replaceable; adapters (`@tm/alpaca`, `@tm/broker`, `@tm/sec`, `@tm/billing`, the custom REST adapter, CBOE clients) each have a contract suite or fake.

### 17.2 Separation of concerns

The rule engine evaluates normalised data and definitions; feed adapters translate provider data into a canonical model; broker adapters translate intents and normalise updates; the execution orchestrator owns cycle state and timing; the risk engine approves or rejects each outbound order; the order ledger is the source of truth for app-side order history; the performance engine consumes reconciled fills and positions. Back tests and paper share rule semantics with separate clocks and data sources.

### 17.3 Reliability

Durable state survives worker restarts; exactly-once submission is approximated by idempotency keys and reconciliation; leases give one worker per runtime; state transitions are persisted before external side effects where practical; handlers tolerate replay; degraded feed, broker or database health fails safe by pausing new submissions.

### 17.4 Core Store and Research Store

Data lives in two Postgres databases, each on its own volume (N331, ADR 0115). The **Core Store** holds everything a running strategy, an order or the Orders page reads; the **Research Store** holds the bulky research data execution never reads: factor snapshots and coverage, option contracts and raw chains, pattern scans, patterns and occurrences, ML feature snapshots, labels, evaluations and reports, frozen-date markers, and back test trades (`RESEARCH_TABLES`). A back test run's summary, figures and cycles stay in Core. The small reference data a strategy reads whole (fundamentals, earnings, deals, rates, short interest, options signals, ML predictions) stays whole in Core (O212). Trading code names no research table or connection, so with Research stopped strategies still evaluate, orders still flow and Orders still loads; research pages and back tests that cannot reach Research say "Research storage is not reachable right now: research results are paused. Trading is unaffected." Without `RESEARCH_*` URLs the tables in Core answer. `research:move` copies Core's research rows over (repeatable, verified by a pass that copies nothing); `research:clear-core` empties Core's copies only after that and Yong's go-ahead.

**Local Companion (S2, N335 to N338, ADR 0116).** A companion on the user's own computer pairs through an agent connection of scope `research_sync` (Settings › Local research storage) and uses `/api/companion/v1` only. In `RESEARCH_MODE=companion`, research pages say "Local research storage isn't connected — ML training and pattern mining are paused. Trading is unaffected." when the producer's companion (the platform admin's, O216) has not said hello for 48 hours. The companion itself (`apps/companion`, N338) runs its own Postgres on the user's computer, listening on 127.0.0.1 only, with the same Research Store migrations as the cloud; it says hello every 15 minutes, pulls instruments and membership at start and daily, and stops when its pairing is removed. It trains the ML models locally against a mirror of the cloud's model registry and pushes each new run with its predictions, evaluations and reports into an inbox that the worker applies for the producer's pairing only, never rewriting a served date; the builder names where the latest scores were made (N339 to N341, ADR 0117). It also writes the ML feature snapshots and labels into its own store with the cloud's snapshot job, asking the cloud for members, bars, filings and earnings, which the worker answers through the person's feeds; dates the cloud already served are never written locally (N342, N343, ADR 0118; producer only, O217). Pattern discovery's factor store is written there the same way (N344, ADR 0119), and the companion claims queued pattern scans, mines them locally and pushes each result, which the cloud writes for whoever queued the scan (N345, ADR 0120). One switch, `RESEARCH_MODE=companion` on the web app, worker and trainer, hands research over: the cloud stops its own ML, factor and mining jobs, the companion scores decay on the cloud's due patterns and pushes each score, and a scan left running 48 hours goes back in the queue (N346 to N348, ADR 0121, O218). Before the switch, `tm-companion move-data` copies the cloud's research history (all but back test trades) into the companion and verifies it with a second pass; the cloud's copies stay until Yong says to drop them (N349, ADR 0122). What the move copied is marked as already sent, and big scan results go up in parts (N350).

**The cloud's factor store copy (N499, ADR 0143).** While research runs on the companion the cloud never reads its own copy of the factor store, so that copy can be dropped on Yong's go-ahead: each pattern occurrence keeps its own event-study path (`pattern_occurrence.path`, offsets −9 to the horizon + 5; the worker fills it once from the cloud's copy, the companion sends it with each scan), the Patterns coverage report is the one the companion sends hourly (`factor_coverage_report`), and the S&P 500 membership log leaves out coverage by year.

**Retention (N332).** Once a New York day: notifications older than 180 days and audit events older than 365 days are deleted; raw option chains older than 90 days are deleted (signals kept); position snapshots older than 30 days are thinned to one per account, instrument, source and day (O214). **Storage alert (N333).** Every 15 minutes each database is measured against its own volume (`CORE_VOLUME_MB`, `RESEARCH_VOLUME_MB`, O215); at 80% the admin is notified once a day per store.

**The Local Companion's role, as of 2026-12-06.** The companion is where research storage and heavy research work live: the local Research Store, ML training (ADR 0117), pattern mining and decay scoring (N347), the flow-factor fill (N558, ADR 0152), study registration and results uploads (§14.7), and the Track B order-flow study. It reaches the cloud only through `/api/companion/v1` and the data-request channel; the cloud never reads the companion's files.

**Track B: SIP ingestion to Parquet (N559, N631, ADRs 0153 and 0168).** For the intraday order-flow study (SPY, then QQQ paired to SPY's days) the cloud worker fetches SIP trades, quotes and the raw daily bar one page at a time with the admin's key (`trackb_sip`, admins only, SPY and QQQ only, inside the key's background budget) and hands each page to the companion; the key never leaves the cloud. The sample is drawn once (`tm-companion trackb-plan`): a seeded, VIX-stratified set of 144 full trading days with reserves. Each day is all or nothing: the companion writes the final tape (canceled and incorrect trades removed and kept aside, corrections kept), quotes, and session and auction flags as Parquet, and **ties the tape out to the SIP daily bar** (§3.4 of the Track B brief): the counted volume and trade count must match the bar exactly, with conditions M, Q and 9 excluded per Alpaca's daily-bar rules (`tie_rule: exact`), or the residual must equal exactly that day's Texas Stock Exchange (venue F) volume and trade count, for days before Alpaca's bar included TXSE (`tie_rule: bar_omits_txse`, Yong 2026-12-04). A failed tie-out is retried whole up to three times, never spliced, then the day is replaced from its stratum's reserves. A storage checkpoint after the first stratum cuts later strata to 32 days if the projection passes 60 GB. S2 adds per-minute features on the companion (trade signing, imbalance, order-flow imbalance, spreads, forward returns; N631). SIP data stays on the Mac and is never committed or sent elsewhere.

### 17.5 The local install and the production branch

- **Local install (N625, ADR 0166; brief v0.5 D6).** Everything that is not real trading (back tests, paper trading, research, trying new commits of `main`) is to run on a local install on Yong's Mac: the production `Dockerfile` under Docker Compose (`deploy/local/compose.yml`) with Core and Research on Postgres 18, a one-shot migrate step, web on `localhost:3000`, the worker and a nightly backup of both databases (2:30 AM New York, 14 days kept). `deploy/local/tm` gives Open, Stop and Update (Update asks for `update` to be typed during 9:25 AM to 4:05 PM New York on weekdays), plus setup, status, logs, backup, restore and row counts for the cutover. Open stops with a plain message naming whatever already holds port 3000 (a Docker container or a program), and recreates the web container if it started without its port mapping. The local install is paper only: no live keys and never `LIVE_TRADING_ENABLED`. Paper keys are re-entered by hand. The steps are in `docs/local-install.md`.
- **Cutover (not started).** Railway staging keeps running until the cutover and the parity gate (brief v0.5 §3.6). The cutover evening is Yong's call (after 8:15 PM ET); the order is: stop staging's worker first so no paper account is driven by two installs, copy Core and Research, restore locally, compare row counts, re-enter keys, start the local worker. Until then staging remains the app in use, auto-deployed from `main`.
- **Production branch (N626, ADR 0166).** Production deploys from the `production` branch, never `main`. Promotion is a pull request fast-forwarding `production` to a commit the local install ran for at least one full trading day, approved by Yong in words (auto-merge never on), with migrations merged only in the evening. Production is built from scratch with its own secrets, Core only and the research loops off. The branch exists; the production environment's build is described in `docs/deploy.md`.
- **Deployment and environment rules (ADR 0170; Yong, 2026-12-06).** Two environments only: local for everything that is not live trading, production for live trading only (A1). Production is Core-only, with research **absent** (no service, variable or volume), not merely unused (A2); research surfaces are hidden there, back tests included (A3); a version runs live only if every input it reads is available in production (A4); data flows one way (A5). Changes: the local install updates itself every evening (B1, superseding ADR 0166 decision 5 and brief v0.5 §3.6's by-hand update); a promotion is a package of the fast-forward PR and a one-page note (`docs/templates/promotion-note.md`) that Yong reads and merges (B2); production deploys itself from `production` (B3); rollback needs only Yong's approval (B4); nothing is edited on production (B5); secrets stay put (B6). The rules take effect with the migration after the Dec 11 cutover; the builds below land after it completes. **Design-only (not built) until then.**
- **The production profile (N636, ADR 0170).** `DEPLOY_PROFILE=production` on web and worker. Web, worker and the migrate step refuse to start when `RESEARCH_DATABASE_URL`, `RESEARCH_DATABASE_APP_URL`, `RESEARCH_DATABASE_WORKER_URL` or `RESEARCH_MODE` is set; migrate applies Core migrations only. The worker never starts these research loops: the back-test queue, options chain recording (with options volume and the history rebuild), live chains, events recording (EDGAR, earnings calendar, DTB3, FRED series), short interest, Fear & Greed, the index strip, 52-week ranges, group membership sync, ML snapshots, pattern snapshots, event paths, the companion inbox, companion fetch (incl. Track B SIP pages), stock screens, price charts, watch-list quotes, company reports and the uncovered probe. It still runs the paper and live runtimes, feed checks, broker checks, valuations, billing, heartbeat, instrument lookups, Core storage upkeep and the traffic log, and logs the list (`worker jobs`) on start; `/healthz` reports it. The ml-trainer service is not created. Web hides and answers 404 for Quantitative Research, Settings › Local research storage, the strategy page's Back test section, the back test, research and screen APIs and the companion API, refuses companion pairing, and refuses the agent tools that run or read back tests or screens. The table is in `docs/deploy.md`.
- **The local evening auto-update (N638, ADR 0170 B1).** A LaunchAgent runs `./tm update --auto` every 15 minutes; from 8:15 PM to 11:59 PM New York, once an evening, it applies `main`'s latest commit through the same path as `./tm update`, refusing during market hours, and records an in-app notification (kind `install_update`) and a log line with the from and to commits and the result. A failure leaves the previous version running. Manual update is unchanged; `./tm auto-update off|on|status`.

---

## 18. Data model

UUIDs throughout; tenant tables carry `user_id`, timestamps and row versions, have row-level security forced on and composite same-tenant foreign keys. Append-only tables are enforced by triggers.

| Area                       | Tables                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity and billing       | `user`, `account`, `session`, `verification` (Better Auth); `profile` (incl. member ID, `guide_video_done_at`); `member_code_sequence`; `platform_admin`; `invite`; `plan`, `entitlement`, `subscription`, `billing_event`                                                                                                                                             |
| Strategies                 | `strategy` (draft definition, projected fields, S number, theory reference), `strategy_version` (immutable), `strategy_instrument`, `strategy_status_change`, `strategy_lab_sequence`; the definition document holds conditions, expressions, legs, timing, schedules and risk (schema 5)                                                                              |
| Theory Library and sharing | `strategy_library_entries` (theories, with `former_numbers`), `strategy_library_revisions` (append-only history), `strategy_library_sequence`, `convention_versions`; `strategy_share`                                                                                                                                                                                 |
| Back tests and runtime     | `backtest_run` (result JSON), `backtest_trade`; `strategy_runtime`, `strategy_cycle`, `trigger_event`, `scheduled_action`, `execution_control` (kill switch), `execution_incident`                                                                                                                                                                                     |
| Integrations               | `data_feed_connection` (price, company, options and calendar feeds; custom feed `config`), `data_route`, `custom_feed_cache`, `custom_feed_test`, `custom_feed_usage`; `broker_connection`, `broker_sync`, `trading_account`; `credential` (sealed)                                                                                                                    |
| Orders and positions       | `order_intent` (append-only), `broker_order`, `order_event` (append-only), `fill` (append-only); the paper broker's `paper_order`, `paper_position`, `paper_update`; `position_snapshot`                                                                                                                                                                               |
| Performance                | `account_valuation`, `book_valuation` (one row per session, final after the close); trades and metrics computed on read from fills                                                                                                                                                                                                                                     |
| Market and public data     | `instrument`, `instrument_lookup`; `fundamental_company`, `fundamental_observation`; `option_universe`, `option_contract`, `option_chain_snapshot`, `option_daily_signal`, `option_expiry_signal`, `option_live_chain`; `earnings_release`, `earnings_sue`, `earnings_calendar`, `deal_event`, `deal_status_history`, `deal_filing`, `rates_daily`, `event_scan_state` |
| ML and patterns            | `ml_model`, `ml_model_run`, `ml_prediction`, `ml_feature_snapshot`, `ml_label`, `ml_evaluation`, `ml_report`; `factor_snapshot`, `factor_coverage`, `pattern_scan`, `pattern`, `pattern_occurrence`                                                                                                                                                                    |
| AI agents                  | `agent_connection`, `agent_credential`, `agent_oauth_client`, `agent_oauth_code`, `agent_call_log`, `screen_snapshot`, `ai_assistant`, `research_companion`                                                                                                                                                                                                            |
| Operations                 | `audit_event` (append-only), `notification`, `price_chart`, `stock_screen`, `company_report` (short-lived caches), `api_rate_limit`, `rate_limit`, `service_heartbeat`                                                                                                                                                                                                 |

Contracts, chain snapshots and fundamentals are readable by the worker only; signals, events, model scores and patterns by the app too.

---

## 19. API surface

### 19.1 REST API

All routes are under `/api/v1`. Errors share one body, `{ error: { code, message, issues?, details? } }`; plan limits answer `403 plan_limit`; mutating requests must carry the app's own Origin and the row version last seen.

```text
Strategies   GET/POST /strategies, GET/PATCH/DELETE /strategies/{id},
             POST /strategies/{id}/versions, /duplicate, /validate, /start, /stop,
             GET /strategies/{id}/versions/{versionNo}, GET /strategies/{id}/backtests
Back tests   POST /strategies/{id}/backtests, GET /backtests/{runId},
             POST /backtests/{runId}/cancel, GET /backtests/{runId}/trades, /export
Orders       GET /orders, GET /orders/{id}, POST /orders/{id}/cancel, POST /orders/cancel-all,
             GET /orders/stream (SSE), GET /positions, POST /positions/close
Execution    GET /execution, POST /execution/kill-switch,
             POST /execution/runtimes/{id}/resume, POST /execution/incidents/{id}/resolve
Performance  GET /performance/summary, /timeseries, /trades
Settings     GET/POST/PATCH/DELETE /data-feeds, POST /data-feeds/{id}/test, /active;
             GET/POST/PATCH/DELETE /data-routes, /brokers; POST /brokers/{id}/connect, /test, /active;
             GET /brokers/{id}/accounts; PATCH /trading-accounts/{id};
             GET/POST /credentials, PATCH/DELETE /credentials/{id}, POST /credentials/{id}/rotate
Research     POST /instrument-lookups, GET /instrument-lookups/{id};
             POST /research/price-charts, /stock-screens, /company-reports; GET each /{id};
             GET /research/stock-screens/{id}/rows
Library      GET/POST /library, GET/PATCH /library/{number}, POST /library/{number}/retire,
             GET /library/next-number, GET /library/conventions
Ask AI       POST /ask-ai/chat
Other        GET /notifications, POST /notifications/read, GET/PUT /notifications/preferences;
             GET /plans, /entitlement; POST /billing/checkout-session, /billing/portal-session;
             POST /webhooks/billing; GET /api/health, /api/health/system
```

The profile is saved by a server action; sharing, theory references and renames go through the app's server actions and the same database functions. Broker webhooks are not built (C32).

### 19.2 Manual actions

Manual cancel and close need confirmation and are recorded as user-sourced, distinct from strategy-generated actions.

### 19.3 MCP endpoint for AI agents

- `/api/mcp` serves MCP over Streamable HTTP with stateless JSON replies (`initialize`, `ping`, `tools/list`, `tools/call`), behind `AGENT_API_ENABLED` (N263, ADR 0092).
- **Credentials**: `Authorization: Bearer` with an agent token (`tma_…`, 256 bits, SHA-256 hash stored, optional expiry) or an OAuth access token. OAuth 2.1 per the MCP authorization spec: protected-resource and authorization-server metadata under `/.well-known/`, dynamic client registration, `/oauth/authorize` behind the normal sign-in, a consent screen naming the agent with Read only (default) or Read and operate (only if asked for), authorization code + PKCE S256, 1-hour access tokens, rotating 30-day refresh tokens, revocation. Unknown, revoked, expired or closed-account credentials get 401 with a JSON-RPC error. 60 calls a minute per connection.
- **Read tools**: `search_theories`, `get_theory`, `list_strategies`, `get_strategy` (definition, plain-words summary, validation), `list_backtests`, `get_backtest` (metrics, cycles with Why lines), `screen_stocks` (waits up to 20 s, else returns `pending` with the screen id, O168), `get_paper_accounts`, `get_screen_context` (the Ask AI snapshot).
- **Operate tools**: `create_strategy` (the builder's save path; returns the S number and validation; an invalid definition creates nothing and returns the app's errors), `update_strategy`, `run_backtest`, `create_theory` (registers at once, since the Library has no drafts, O165). A read connection sees them but gets `insufficient_scope` with a message on how to reconnect (O166).
- **Boundary**: no tool, at any scope, starts or stops execution, touches orders, shares, billing, credentials, data feeds, invites or users, or deletes anything; a snapshot test pins the list (N264).

---

## 20. Security, privacy and compliance

### 20.1 Security

- TLS in transit, managed encryption at rest, strict tenant isolation (§4.1) and least-privilege roles: owner (migrations), `tm_app` (under row-level security), `tm_auth` (auth tables only), and `tm_secrets`, held only by the worker's login, for sealed credentials and global data writes (C36).
- **Credentials** are sealed in Postgres: a fresh AES-256-GCM key per secret, wrapped with an RSA-OAEP public key whose private half is held in **AWS KMS** and used only by the worker; the web app refuses to start with a private key; the web role can write sealed columns but never read them (C23, ADR 0015, ADR 0035). Invite codes and Ask AI agent keys are sealed with a key derived from the web app's own secret instead, because the web app must open them; rotating that secret makes everyone re-enter agent keys (ADR 0085, O175).
- CSRF defence: SameSite=Lax cookies plus an Origin check on every mutating request. Rate limits shared through Postgres (§4.4). Better Auth's trusted proxies are set (D5).
- Custom REST feeds may reach only public https hosts (§15.2). Only the app may frame its pages (§5.4).
- CI runs `pnpm audit --prod`, Gitleaks over the repository and its history, and Trivy over the runtime image and deploy files. Stripe keys must be test keys; the Alpaca client refuses any host but the paper endpoint. `docs/security-review.md` lists what protects each boundary and the accepted risks.

### 20.2 Audit

Append-only, secrets redacted. Audited: strategy create, edit, version and status changes; back-test starts and provenance; feed, route and broker changes, failovers and switch-backs; credential saves (by fingerprint, never value); start, stop, pauses and resumes; triggers that generate orders; risk approvals and rejections; order submission, cancellation and reconciliation; incidents; billing and plan changes; invite use, minting and release (count and note, never the code); admin actions (lock, unlock, password reset, invites); shared-feeds switch; agent connections created and revoked (C24, N16, N25, N237, N265).

**Agent activity** (`agent_call_log`): every tool call an agent made, refused ones included, with time, connection, tool, an argument summary (secret-looking fields left out), outcome and error class, and duration; shown in Settings › AI agents › Activity, kept 90 days, removed by the account purge. Calls with an unknown credential name no person and are not logged (O167).

### 20.3 Notifications

In-app only, each with a dedupe key and a link to where to look: strategy start and stop, triggers, rejections, partial and full fills, disconnects, stale data, risk pauses, reconciliation mismatches, feed down, failover and switch-back, plan changes and grace reminders, closing-time broker differences, and sharing (received, accepted, declined). Since N605 to N614 the incidents behind them are governed by rules and listed in Execution › Incidents (§12.8). Email and push are not built (C24, N122).

### 20.4 Compliance posture and the launch gate

The app states that it is a user-directed trading tool and that back tests do not guarantee results (sign-up, every page's footer, the top of the placeholder Terms); Terms and Privacy say no lawyer has reviewed them. Before public launch or real money, the launch gate (`docs/launch-checks.md`) requires:

- Legal review of brokerage API terms, market-data licensing, disclosures, record retention, regional availability and any advisory obligations.
- Cboe's display terms for the VIX (`CBOE_DISPLAY_TERMS`) and for options data (`CBOE_OPTIONS_DISPLAY_TERMS`, covering Research's computed chain) for a paid service (N45, N58, N65).
- Whether Alpaca's terms allow values computed through the app's or admin's key (options rebuild, shared admin feeds) to be shown to other users; a separate app key before public launch (O36, O61, N237).
- FMP and Finnhub terms re-checked before charging subscribers, or the calendar set to `none` (O110).
- Custom feeds: each person is responsible for their provider's terms (N23).

Raw CBOE quotes, IVs and greeks never leave the worker; Research shows the app's computed values with open interest and volume (N65). **O45 stays on the launch gate with a narrowed scope** (Yong, 2026-12-06): it covers Cboe-sourced data displays only, which are the indices strip (Cboe's delayed SPX, NDX and VIX quotes) and any display of CBOE open interest or volume. Option chain data from Alpaca on OPRA (ADRs 0134, 0160) is out of O45's scope; its display terms are the separate Alpaca options launch check (`ALPACA_OPTIONS_DISPLAY_TERMS`).

---

## 21. Non-functional requirements

### 21.1 Correctness

Money uses decimal arithmetic (decimal.js and Postgres `numeric`, carried as strings); research chart prices are plain numbers because they are only drawn. Quantities obey instrument precision. External events keep provider time, receipt time and source. Definitions are versioned with migration on read. Calculations are deterministic for identical versioned inputs; back-test results carry an engine version. The regression corpus re-runs every fixture back test (the three SPY strategies Trend SMA200, Mean Reversion RSI-2 and Breakout Donchian 20/10, a two-leg strategy, and every acceptance fixture) through every schema migration with identical decisions, orders, fills and metrics (N15, N84, N214).

### 21.2 Performance

Load target (approved 2026-10-05): 20 users with 5 running strategies each and 10 back tests at once; pages p95 under 1 s; orders placed within 5 s of their trigger. A k6 script is in `load/`; it has not yet been run against staging. Back tests are sized up front (§11.2); paper runs keep bars between passes (§12.2). No high-frequency trading.

### 21.3 Availability and recovery

Designed, not yet running: nightly `pg_dump` to Cloudflare R2 at 07:30 UTC, kept 30 days, with `restore-check.sh` as a monthly runbook step. Recovery objectives: **RPO 24 hours, RTO 4 hours** (`docs/deploy.md`). Runbooks in `docs/runbooks`: incidents, backups and restore, key rotation, billing webhooks, a stuck worker, feed or broker trouble. The R2 backups, restore drill and uptime monitor on staging wait on Yong's accounts (`docs/launch-checks.md`).

### 21.4 Testing

Unit tests for expressions, indicators, grouping, timing, sizing and risk; property tests for order states and numeric edges; integration tests for the database, queues, webhooks and adapter contracts; end-to-end tests for sign-up through Performance, with axe accessibility checks (WCAG 2 A/AA) on every page and a layout test at 1440, 1728 and 1920 px. Adapters are tested against fakes transcribed from each provider's API reference (Alpaca, Stripe, SEC EDGAR, CBOE, FRED, OpenAI-compatible), checked against fixtures; the broker contract suite also runs with injected duplicates, reordering, lost replies and disconnects; a manual check with a real key confirms each provider (C38, D10). Automated tests run on the invented DEMO-\* instruments and demo feed, switched on only by `DEMO_DATA=on` on a local test server (ignored on Railway or any non-local URL) (N43, O31). Paper trading must pass a sustained validation period before live trading.

---

## 22. Delivery status and working agreement

### 22.1 Status on 2026-12-06

Phases 0 to 6 of the v1.0 plan are built (PRs #1 to #35), followed by every change through PR #488 (rows to N633). Phase 7's capability work (P0 to P3: accounts and runs, the account risk layer, account feeds, the live gate; N306 to N321, ADRs 0105 to 0109) is built with `LIVE_TRADING_ENABLED` off everywhere. `main` holds the whole project; Railway staging deploys it automatically and is the app in use until the D6 cutover (§17.5). `docs/traceability.md` is the requirement-by-requirement record.

### 22.2 Live-trading readiness: built and design-only

Live-trading readiness brief v0.5 (2026-12-05) is the plan. Yong decided D1 to D5 on 2026-12-01 and D6 on 2026-12-05, as the brief records. Built and design-only parts are kept apart here; nothing below is switched on.

**Built**

- **The live gate and pilot caps (N317 to N321, ADR 0109).** `LIVE_TRADING_ENABLED=true` on the server is the only switch (off by default and on every deployment today); with it off no live key, platform or account can be added and no live run starts, resumes or reaches the broker. Database checks keep every account, run and order in its platform's environment. Adding a live platform needs a live key, a platform admin and the real-money acknowledgement. A new live account trades in **pilot mode** under hard caps, $500 per order and $2,500 total exposure by default, raisable to at most $5,000 and $25,000 (O191) until a person ends pilot mode. A live start needs a real-time feed. These are built in code but have never been exercised with the flag on; the brief's A1 to A8 acceptance rehearsal (§3.1) has not run.
- **The missed-close catch-up and the provisional-close rule** (N624, N627; §13).
- **The local install and the production branch with its promotion flow** (N625, N626, ADR 0166; §17.5). The cutover has not started.

**Design-only (not built)**

- **D1 production deployment.** The production branch exists; the production Railway environment and its first promotion were not verified in this refresh, and the cutover that retires staging has not happened.
- **D2 first-live scope** (stocks and ETFs, one state machine, pilot caps), **D3 personal account first** and **D5 funding of at least $25,000** are decisions about how to go live; nothing in the code enforces D2, D3 or D5.
- **D4 live activation policy** and the **per-version promotion mechanism** (brief §3.5: Promote and Demote acts, evidence snapshot, Live-eligible stage, the live Start checking the promotion): not built. Today a live Start checks only the gate, the account and a real-time feed. Of the D4 Start checks, one is being built (below); the rest stay design-only (ADR 0170).
- **The input-availability check (N637, ADR 0170 A4): design-only (not built); the build lands after the Dec 11 cutover.** Every measure and input in the catalog is marked production-available (broker bars and quotes: market fields, indicators, position values, price and intraday-session metrics) or research-only (fundamental, options, earnings, deals, rates, short-interest and ML metrics, a process's IV-percentile gate, and index instruments, whose bars are recorded from Cboe or CNN). From a version's definition (rules form or state machine) the check computes its input set; one research-only input makes it **ineligible for live**. The strategy page shows a plain-language eligibility readout, and a live Start of an ineligible version is refused with that reason. Paper and back tests are unaffected.
- **Gap builds** (brief §3.3): an account-level daily loss limit that pages for live accounts beyond today's account daily loss halt (N312); O303 exercise and assignment for live options; the live options data source label; Stop always canceling working orders on live accounts (O256 live edition); the live reconciliation bar (O-013).
- **Operations** (D9): the k6 load test, a restore drill on production, an uptime monitor, Sentry DSN and backups leaving the deployment (R2).
- The launch-gate reviews of §20.4.

### 22.3 Working agreement

- Each change is its own pull request. When its checks pass it is merged without waiting for Yong (standing rule, 2026-11-03).
- Staging on Railway auto-deploys from `main`; Yong uses the Railway web app. Once the D6 cutover happens, the local install replaces it and updates itself every evening after 8:15 PM New York (ADR 0170 B1, which supersedes the by-hand Update of brief v0.5, 2026-12-05, itself replacing the 2026-11-08 rule); manual Update stays. The cutover's timing is Yong's call.
- Paper-only and staging-only. Database jobs on staging use a temporary port only with Yong's explicit OK.
- Each feature that changes a design choice gets an ADR, updates this document's body, and adds a row to `docs/traceability.md`.
- Engineering rules from v1.0 stand: never collapse a strategy to one symbol; store a validated expression tree, not display text; no secrets in `.env` examples; strategy status is not runtime health; no broker order without a durable intent, a risk check and idempotency; performance from reconciled fills; no live trading as part of any milestone; schema and APIs versioned; keep the traceability matrix.

---

## 23. Acceptance criteria for v1

Every criterion below is marked Done in `docs/traceability.md` with its tests; acceptance tests use DEMO-A and DEMO-B in place of PEP and KO, because seed data is generic.

- **Strategies**: a signed-in user can create, save, reopen, rename, copy, archive and delete strategies; they persist across sessions and devices; nobody can reach another user's strategy through the UI or API; a running strategy keeps the exact immutable version that generated each order.
- **Multi-asset rules**: a condition can compare an indicator for PEP with one for KO, or with a fixed value; nested AND/OR/NOT logic saves, reloads, validates and evaluates consistently; different assets may use different fields, intervals and parameters.
- **Multi-asset orders**: one Entry can long one asset and short another; each leg stores instrument, account, side, quantity, type and timing; unsupported broker capabilities block Start with a useful message; partial fills and one-leg failures are represented and auditable.
- **Timing**: immediate, exact zoned time, or a delay from a durable reference event; "five minutes after Entry order submitted" survives a restart; a retry cannot duplicate a broker order; market-closed handling follows the strategy's policy.
- **Back test**: runs only on request; identifies version, data range, assumptions and engine version; aligns assets without lookahead; shows overall and per-leg outcomes; warns when the strategy changed after the latest test.
- **Execution and Orders**: Start sits after Back test with mode-appropriate confirmation; running paper strategies consume feed data automatically; Entry legs become intents only after Entry qualifies; Exit follows the Entry milestone; orders show source strategy, version, cycle, phase, trigger and broker timeline; Stop never silently cancels or liquidates.
- **Settings**: feeds can be viewed, added, tested, turned on and off and removed; routes name primary and backup; several platforms and paper accounts can be connected; secrets never return to the browser; turning off an in-use integration pauses or reroutes safely.
- **Multi-user subscription**: sign-up, subscribe and plan-gated features; webhook replays change nothing twice; limits enforced on the server; plan changes never create unsafe, silent execution.

Later features carry their own acceptance checks in their briefs and ADRs (for example the Theory Library's A1 to A10, the intraday pack's three strategies S00032-EN ORB, S00033-EN VWAP and S00034-ED gap, and the AI-agent live acceptance), recorded in `v1.2-deviations.md` and `docs/traceability.md`.

**Definition of done for the first usable production release**: a subscriber can securely sign in, create and keep multi-asset strategies, run reproducible back tests, configure a data feed and paper account, start a tested strategy, watch Entry and Exit orders generated automatically with timing rules, inspect the full order lifecycle and review performance, with tenant isolation, audit, risk controls and restart recovery. All of this is built on paper; what remains is production hosting and the launch gate (§22.2).

---

## 24. Decisions from the v1.0 list

| #   | Decision                                 | Status                                                                                                                                                                                                |
| --- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Market-data providers                    | Decided: Alpaca IEX; custom REST (JSON); CBOE index history with FRED fallback; SEC EDGAR; CBOE delayed options; EDGAR earnings and deals; FMP/Finnhub calendar; FRED rates. Demo feed in tests only. |
| 2   | Paper and live broker                    | Paper decided: built-in paper broker and Alpaca paper; new legs on Alpaca paper when connected. Live broker open (Phase 7).                                                                           |
| 3   | Launch region and exchanges              | Partly: US stocks and ETFs on the five main US exchanges; indices watch-only. Launch region open.                                                                                                     |
| 4   | Plans and limits                         | Decided (§4.4), with admin exemptions.                                                                                                                                                                |
| 5   | Data resolution and back-test range      | Decided: bar size from the strategy; 5 years daily, 1 year hourly, 31 days 5-minute; 1.2M-bar cap; no 1-minute bars yet (O135).                                                                       |
| 6   | Fill model, fees, slippage, short borrow | Decided: next-bar open plus 5 bps; trade-through for limits and stops; no commission by default; 10 % of bar volume; 1 % a year borrow.                                                               |
| 7   | Multi-leg default                        | Decided: concurrent.                                                                                                                                                                                  |
| 8   | Partial fills and timeout                | Decided: 60 s; full Entry fill before Exit.                                                                                                                                                           |
| 9   | Re-entry and pyramiding                  | Decided: one open cycle.                                                                                                                                                                              |
| 10  | Market hours and holidays                | Decided: queue to the next NYSE session.                                                                                                                                                              |
| 11  | Risk limits                              | Paper decided (§8.11); live open.                                                                                                                                                                     |
| 12  | Back test mandatory for activation       | Paper: no, a warning; live open.                                                                                                                                                                      |
| 13  | Notification channels                    | In-app only.                                                                                                                                                                                          |
| 14  | Data retention and deletion              | Decided and built (30-day purge, records kept without personal details); legal review open.                                                                                                           |
| 15  | Legal disclosures and live eligibility   | Open: placeholder pages and the risk notice; launch-gate reviews (§20.4).                                                                                                                             |

Until decided, the defaults stand: paper-only execution, no live-account enablement, one open cycle per strategy, full Entry fill before Exit, conservative limits.

---

## 25. Open points

Every open point O1 to O232 is listed with its proposal and outcome in `v1.2-deviations.md`; most are accepted or confirmed. These are still open:

**Waiting on Yong's decision**

- Options trading O1 (N361 to N366): O231 (should options strategies start with the strategy trailing stop off), O232 (Alpaca's real options behaviour, pending the options account).
- Feature writer on the companion (N342, N343): O217 (only the research producer's companion may ask the cloud for data).
- Hand-over to the companion (N348): O218 (a scan left running 48 hours goes back in the queue).

- Research Store split (N331 to N333): O213 (`pattern` lives in Research with its occurrences), O214 (retention periods: notifications 180 days, audit 365 days, intraday position snapshots 30 days), O215 (volume sizes come from variables).

- Shared live prices (N328): O210 (a subscribed-but-silent incident is listed but not notified), O211 (a price outage's pauses are told in its one notice, not per strategy).

- FRED regime series (N322): O197 (same-day reads of next-day publications), O199 (the market-level fill of older snapshot rows).
- Point-in-time S&P 500 membership (N324): O206 (who keeps today's list; ML trainer next), O207 (history ends 2026-08-18 until re-imported), O208 (delisted former members left out), O209 (factor store snapshots former members).
- FINRA short interest (N323): O200 (consolidated dataset), O201 (anonymous reads), O202 to O205; B2 waits for Yong's FINRA credential.
- Phase 7 P3 review (N317 to N321): O191 (pilot cap ceiling $5,000 per order and $25,000 in total), O192 (live platforms for platform admins only), O193 (no plan check for live platforms), O194 (what counts as intraday for the PDT warning), O195 (day trades and equity are the broker's figures, every 5 minutes), O196 (a live account is never the default for new legs). Live stays off on staging until Yong sets `LIVE_TRADING_ENABLED=true`.
- Phase 7 P2 review (N314 to N316): O185 (the account's chain is judged on the first instrument a pass asks for), O186 (bars still come through the routes), O187 (valuations never switch the chain), O188 (prices move back to the primary after 5 healthy minutes; paused runs wait for a person), O189 (the dialog saves an explicit choice).

- O17: removing the S&P 500 back-test-only cap on paper. The capability is built (N245, ADR 0087), but Yong has not confirmed it.
- O45: whether Cboe-sourced data may be shown to members. Scope narrowed by Yong on 2026-12-06 to Cboe-sourced displays only: the indices strip and any display of CBOE open interest or volume. OPRA chain data from Alpaca is out of its scope. Stays on the launch gate (§20.4, `docs/launch-checks.md`).
- ML first results (§16.6): Yong's review of the report and the S00035-SM experiment, with the asks it raised (more months of data or feature set v2, the S00035-SM loss limit, O149 to O153).

**Found by the 2026-12-06 documentation refresh (decided by Yong 2026-12-06)**

- **Options-process exclusivity and state machines: decided, built.** State-machine runs now count on both sides, and the rule reads "the only run trading its stock on the account" (§8.15; N635, ADR 0169, which supersedes ADR 0126's O276 wording).
- **O45 after the source change: decided.** O45 stays on the launch gate, narrowed to Cboe-sourced displays (the indices strip and any display of CBOE open interest or volume); OPRA chain data is out of its scope (§20.4).
- **Pre-Plus back tests: decided, built.** Runs created before the SIP switch show an "IEX-era data" marker wherever their results are shown, keyed on creation time because the run record has no feed field (§11.2; N634).
- **Postgres versions: decided, built.** CI test jobs run on Postgres 18, matching the local install, the backup image and the planned production (§17.1).
- **ADR status lines behind the code.** ADR 0132's status still says PB2 (sold sets) waits for review, though PB2 was built (N450, its own amendment); ADRs are history, so this is recorded in `docs/adr/README.md`, not edited. (ADR 0126's O276 wording is now superseded by ADR 0169; its status line gained only that pointer, as amended ADRs do.)

**Fixes owed**

- N227 before-open check: the paper runtime fires it with no upper bound, so a runtime started mid-session still fires it that day (§8.4). A code fix is owed.

- O137: Earnings window look-ahead in back tests (the actual release date stands in before the calendar listed a stock) — confirm, or keep pre-release windows unknown.
- O138: renaming a running strategy is allowed while its theory cannot change until stopped — confirm.
- O135: add 1-minute bars to the Alpaca feed and back tests, if wanted.
- O88 to O90: theory-profile conventions (No stop vs Not specified, no intraday schedule value, data needs without a list value).
- O73 to O79 build choices on strategy letters (schedule wins over bars, fixtures, letters fixed, W and indices) — confirm.
- O151: per-user ML model series.
- O132: the 31-day cap on 5-minute back tests, if a longer one is wanted.

**Checks not yet run**

- O12: a custom REST feed against a real free API (needs a key from a provider Yong picks).
- O155: the guide video in Safari (desktop and iPhone).
- O164: ChatGPT and Claude Code connections live on staging; O175/O176: Ask AI with a real Claude or OpenAI key, and the claude.ai round trip through the connector.
- O150: the earliest usable fundamentals date, from the staging ML backfill.
- O149: whether the trainer stays a Railway cron service.
- The pattern backfill review before scans are switched on (`PATTERN_MINER_ENABLED`, O161).
- k6 load test, restore drill, uptime monitor, R2 nightly backups (§22.2).

**Known limitations, accepted for now**

Survivorship bias in built-in groups (O6); custom feeds give daily bars only and find no instruments (O14, O15); the screener assumes no split since the latest filing (O20); options coverage is limited to the recording (O41, O47); the Alpaca budget is per worker process (O70); intraday session factors only for the options universe (O158); pattern p-values assume independence (O171); Muse's connect spec is undocumented (O173); agent prefill links are the agents' own, not APIs (O174).

---

## Appendix A. Where each change now lives

### A.1 v1.1 rows (C1 to C40)

| Rows                    | Section in v1.3                             |
| ----------------------- | ------------------------------------------- |
| C1                      | §3.1, §16.1                                 |
| C2, C5, C6              | §4.2, §4.5                                  |
| C3, C4, C37             | §4.4                                        |
| C7, C29                 | §5.2, §17.1                                 |
| C8, C9, C34             | §7.3, §7.4, §18                             |
| C10, C11                | §8.7                                        |
| C12                     | §8.8 (as the Mirror Entry legs switch, N74) |
| C13, C14, C15           | §8.6                                        |
| C16, C17                | §8.11, §12.3, §12.4, §12.6                  |
| C18, C19                | §11                                         |
| C20, C21, C22, C23      | §15.2, §15.3, §20.1                         |
| C24                     | §15.1, §20.3                                |
| C25                     | §13                                         |
| C26                     | §14                                         |
| C27, C28, C30, C31, C32 | §12.2, §17.1                                |
| C33                     | §12.1, §12.7                                |
| C35                     | §19.1                                       |
| C36                     | §4.1, §20.1                                 |
| C38                     | §21.4                                       |
| C39                     | §22.3                                       |
| C40                     | §24                                         |

### A.2 v1.2 rows (N1 to N275)

| Rows                                               | Topic                                                                      | Section in v1.4                                |
| -------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------- |
| N1, N8, N9, N33, N68                               | Metric registry, statistics, one computation per name                      | §8.7, §8.7.1                                   |
| N2 to N7, N12 to N14                               | Selection groups, per-leg conditions, rounds, S&P 500                      | §8.2, §9.4, §11 (superseded parts: Appendix B) |
| N10, N11                                           | Schedules, time stop                                                       | §8.4, §8.7.2                                   |
| N15                                                | Backward compatibility                                                     | §1.1, §21.1                                    |
| N16, N25                                           | Invite audit, Admin page                                                   | §15.7, §20.2                                   |
| N17 to N24                                         | Custom REST (JSON) feeds                                                   | §15.2                                          |
| N26, N27, N43                                      | No demo data in deployments, routes under feeds                            | §3.3, §15.2, §21.4                             |
| N28                                                | New legs on Alpaca paper                                                   | §8.8                                           |
| N29                                                | Optional shared Entry condition                                            | §8.3                                           |
| N30 to N32, N45                                    | Indices, CBOE feed, VIX sources                                            | §8.2, §15.2, §16.1                             |
| N34 to N39, N46, N48, N49                          | Point-in-time fundamentals                                                 | §8.7.1, §14.2, §16.3                           |
| N40                                                | Highest/Lowest window                                                      | §8.7                                           |
| N41, N47, N83                                      | Entry groups, long and short                                               | §8.3                                           |
| N42, N67, N73                                      | Risk sizing, risk distance                                                 | §8.3, §8.8                                     |
| N44                                                | Back-test failures and rate limits                                         | §11.2                                          |
| N50 to N59, N85, N96                               | Options recording, pricing, signals, key, budget                           | §8.7.1, §16.2, §16.5, §20.4                    |
| N60 to N65                                         | Research Options, cone, screener columns, ranking                          | §14.1, §14.2, §14.4                            |
| N66, N97                                           | Expected-move exit                                                         | §8.7.2                                         |
| N69 to N82, N84                                    | Strategy Lab simplification                                                | §8, §9.2, §7.4                                 |
| N86 to N95                                         | Theory Library                                                             | §6                                             |
| N98 to N106                                        | Library numbering of Lab strategies                                        | §6.4, §7.2 (superseded parts: Appendix B)      |
| N107 to N115                                       | Convention v2, profile fields, backfill                                    | §6.1, §6.2, §6.5                               |
| N116 to N125, N155                                 | Member IDs and sharing                                                     | §4.2, §10                                      |
| N126 to N134                                       | Content and interface text, reading scale                                  | §5.3                                           |
| N135 to N146, N185, N189                           | Earnings, deals, rates                                                     | §8.7.1, §14.5, §14.6, §16.4                    |
| N147 to N150                                       | Trailing stop, kept picks                                                  | §8.2, §8.7.2                                   |
| N151 to N154                                       | Deal closes and merging, chart fix, fresh ids                              | §8.7, §14.1, §14.6                             |
| N156, N180, N194                                   | Trading Strategy tab, theories                                             | §5.1, §6                                       |
| N157 to N166, N169, N170, N218 to N220, N223, N224 | Back-test results by cycle                                                 | §11.3                                          |
| N167, N168                                         | Sort lists by any column                                                   | §5.2, §6.3, §7.3                               |
| N303                                               | Report tables sort by any column                                           | §4                                             |
| N171 to N177                                       | Strategy page in three sections                                            | §8.1                                           |
| N178, N179, N232 to N235                           | Back-test bars, size cap, dates, members                                   | §11.1, §11.2                                   |
| N181 to N183, N186 to N188                         | Theory and strategy numbers                                                | §6.1, §7.1                                     |
| N184, N208, N209, N226, N227, N257                 | Check Entry and Check Exit                                                 | §8.4                                           |
| N190 to N192, N199, N205                           | Rename, theory line, strategies and theories separate                      | §7.2, §7.3                                     |
| N193                                               | Any symbol in the builder                                                  | §8.2                                           |
| N195, N200                                         | Filter pills, Esc                                                          | §5.2                                           |
| N196 to N198, N201 to N204                         | Price charts                                                               | §14.1                                          |
| N206, N207, N210 to N213                           | What to trade, groups, Enter/Exit when, Left the group                     | §8.2, §8.3, §8.5                               |
| N214, N217, N221, N222                             | Schema 3 to 5, exits in Exit when                                          | §7.4, §8.5, §8.7.2                             |
| N215, N225                                         | Stops at the Check Exit bar size, no close before fill                     | §8.7.2                                         |
| N216                                               | "Not needed" for yes/no metrics                                            | §8.7                                           |
| N231                                               | Built-in stock groups                                                      | §8.2, §14.2                                    |
| N236, N238                                         | Invite codes in the admin list                                             | §15.7                                          |
| N237                                               | Shared admin feeds                                                         | §15.2                                          |
| N239 to N244                                       | ML prediction signals                                                      | §8.7.1, §11.3, §16.6                           |
| N245                                               | Paper runs keep bars                                                       | §12.1, §12.2                                   |
| N246, N247                                         | Orders show S numbers                                                      | §12.7                                          |
| N248                                               | Guide video and Help                                                       | §5.1                                           |
| N249, N251                                         | Admin plan exemptions                                                      | §4.3                                           |
| N250, N252, N253, N258, N259                       | Desktop app and tabs                                                       | §5.4                                           |
| N254 to N256, N260                                 | Intraday pack                                                              | §8.6, §8.7.1, §8.7.2                           |
| N261, N266 to N270                                 | Pattern discovery                                                          | §14.7, §16.7                                   |
| N262 to N265, N271                                 | AI agents and MCP                                                          | §15.4, §19.3, §20.2                            |
| N272, N274, N275                                   | Ask AI panel                                                               | §5.5, §15.4                                    |
| N273                                               | Builder defaults                                                           | §8.13                                          |
| N280, N281                                         | Cycle counts on Strategies in execution cards                              | §12.7                                          |
| N304                                               | Strategies in execution list with column filters                           | §12.7                                          |
| N305                                               | Strategies in execution figures list what they count                       | §12.7                                          |
| N306                                               | Safety closes state their reason; trailing stop on the strategy's bars     | §8.11, §12.7                                   |
| N307                                               | Orders that cross zero on a shared Alpaca account go in two parts          | §9.3                                           |
| N308 to N310                                       | Runs on accounts, account switcher and labels, cross-account safety        | §12.1, §12.5, §12.7, §13                       |
| N311 to N313                                       | Account exposure limit, account daily-loss halt, account kill switch       | §12.3                                          |
| N314 to N316                                       | Account feed chain, its failover or pause, the feed stamped on each order  | §15.2                                          |
| N317 to N321                                       | Live gate: server flag, live platforms, pilot caps, PDT, live start        | §1, §12.3, §12.5                               |
| N322                                               | FRED market-regime series (credit spreads, curve, 10y and 2y)              | §8.2, §16.4, §16.7                             |
| N323                                               | FINRA short interest, read by publication date                             | §8.2, §16.4, §16.7                             |
| N324                                               | Point-in-time S&P 500 membership                                           | §8.2, §16.4                                    |
| N328                                               | Shared live prices, named price failures, self-closing price incidents     | §12.4, §15.2                                   |
| N331 to N333                                       | Research Store split, retention trims, storage alert per volume            | §17.4, §20.2, §20.3                            |
| N335 to N345                                       | Local Companion pairing, API, status, core, ML, factor store, mining       | §17.4                                          |
| N284, N285, N289                                   | Units on values, gain/loss colours; S numbers wherever a strategy is named | §5.1, §12.7, §13                               |

N228 to N230 were not used (renumbered to N233 to N235).

**Rows N553 to N633 (v1.4).** Rows of the options trading build (N354 to N379, N402 to N450), Wheel and liquidity rows (N479, N507 to N511) and account alerts (N469 to N471) are placed here too, since v1.3's body did not hold them.

| Rows                                         | Topic                                                                                                        | Section in v1.4     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------- |
| N354 to N379                                 | Option legs, combos, cash-secured puts, rolls, assignment, dividends, options back tests                     | §8.15, §11.5        |
| N402 to N450                                 | The Wheel, options processes, leg sets, Asset blocks, sold sets, process back tests                          | §8.15, §11.5, §12.9 |
| N469 to N471                                 | Account alerts, the option reserve, Run's buying power                                                       | §8.15, §12.8        |
| N479, N507 to N511, N569, N570, N574 to N577 | Options refusals, liquidity-aware entry, net floor, sold-set walk, placement wording, no-price waits         | §8.15               |
| N553, N554                                   | Phone bottom bar, indices strip on phones                                                                    | §5.1                |
| N555, N563, N564, N618                       | Daily options volume, Option chain page                                                                      | §14.4               |
| N556 to N558, N562                           | Flow-signal factors, metrics, fill, P2 evaluation                                                            | §8.7.1, §17.4       |
| N559, N631                                   | Track B S1 and S2                                                                                            | §17.4               |
| N560, N561, N565, N566                       | Undefined-risk sets, broker probe, credit-multiple stop, IV-percentile gate                                  | §8.15, §11.5        |
| N567, N588 to N602                           | Table scroll, whole-list sort, column registry, saved layouts, rollout                                       | §5.7                |
| N568                                         | Study records                                                                                                | §14.7               |
| N571 to N587                                 | Stopped runs, ledger counts, cycle records, options trade story, campaigns, review strip                     | §12.9               |
| N591                                         | No default strategy trailing stop; back test trade rows in batches                                           | §8.11, §11.2        |
| N605 to N608, N610 to N614                   | Error and notification rules, entry hold, incident history, Incidents, rule settings, conversions            | §12.8               |
| N609                                         | Alpaca Algo Trader Plus (SIP, OPRA)                                                                          | §16.8, §14.4, §16.2 |
| N615 to N617, N619, N620                     | Strategy execution page; state machines' current state, close readings                                       | §12.9, §8.14        |
| N621, N623                                   | Admin back test allowance; admin limits shown as No limit                                                    | §11.2, §4.4         |
| N622                                         | Date-first chain index                                                                                       | §16.2               |
| N624, N627                                   | Missed-close catch-up; after-hours prints never mark a close                                                 | §13                 |
| N625, N626                                   | Local install; production branch                                                                             | §17.5, §22.2        |
| N628 to N630                                 | Double-EMA slope, Stochastic trend line, Days since high                                                     | §8.7.1              |
| N632, N633                                   | Instrument lookups never stuck; Watch list FNG row                                                           | §14.1a              |
| N634, N635                                   | IEX-era marker on pre-SIP back tests; options-process exclusivity counts state machines                      | §11.2, §8.15        |
| N639                                         | Adjusted option contracts skipped in back tests, named in the warnings                                       | §11.5               |
| N640                                         | Credit-multiple stop on single sold legs as well as sold sets                                                | §8.15, §11.5        |
| N641                                         | IV gate with the block's entry settings; the editor's exit section titled "Exits"                            | §8.15               |
| N642                                         | "When it decides" first in the options process editor                                                        | §8.15               |
| N643                                         | A block takes all four exits; the save banner names every problem; no daily loss limit required on a process | §8.15, §5           |

N603 and N604 were not used. N618 (the Option chain's opening strike range, PR #465) has no row of its own: it is recorded inside N563's row.

### A.3 ADRs

| ADRs               | Section              | ADRs               | Section            |
| ------------------ | -------------------- | ------------------ | ------------------ |
| 0001 to 0005       | §17, §20, §4.2, §5.2 | 0051, 0055         | §6                 |
| 0006               | §7.4                 | 0052               | §16.5              |
| 0007 to 0009       | §11, §17.1           | 0053               | §8.7.2             |
| 0010 to 0014       | §12                  | 0054               | Appendix B         |
| 0015, 0035         | §20.1                | 0056               | §10                |
| 0016 to 0018, 0038 | §15.2, §15.3         | 0057               | §5.3               |
| 0019 to 0021       | §13                  | 0058, 0060         | §16.4, §14.6       |
| 0022 to 0024       | §4.4, §4.3           | 0059, 0074, 0076   | §8.5, §8.7.2       |
| 0025, 0026         | §17, §4.5, §21.3     | 0061, 0075         | §11.3              |
| 0027, 0028         | §8.7.2, §8.8         | 0062               | §8.1               |
| 0029, 0030, 0070   | §14.1, §14.2         | 0063, 0081, 0082   | §11.1, §11.2       |
| 0031, 0043         | §15.2, §16.3         | 0064 to 0066, 0068 | §6.1, §7.1         |
| 0032               | §8.6                 | 0067, 0077, 0078   | §8.4               |
| 0033               | §4.2                 | 0069               | §8.2               |
| 0034, 0037         | §15.7, §20.2         | 0071, 0072         | §7.2, §6.4         |
| 0036               | §4.2                 | 0073               | §8.2 to §8.5       |
| 0039, 0046         | §3.3, §21.4          | 0080               | §8.2, §14.2        |
| 0040               | §8.7.1               | 0083 to 0085       | §15.7, §15.2       |
| 0041               | §15.2                | 0086               | §16.6              |
| 0042               | §15.2, §16.1         | 0087               | §12.2              |
| 0044               | §8.3                 | 0088               | §5.1               |
| 0045               | §8.8                 | 0089               | §5.4               |
| 0047, 0048, 0050   | §16.2, §14.4         | 0090               | §8.6, §8.7.1       |
| 0049               | §8, §7.4             | 0091               | §14.7, §16.7       |
|                    |                      | 0092 to 0095       | §15.4, §19.3, §5.5 |
|                    |                      | 0110, 0111         | §16.4, §16.7       |

There is no ADR 0079.
**ADRs 0096 to 0168.** v1.3's table above stops at 0095 (plus 0110 and 0111). The ADRs added since are listed with their status in `docs/adr/README.md`; those this refresh folds into the body map as follows: 0123, 0126 to 0129, 0131, 0141, 0142, 0145, 0154 → §8.15; 0132 → §11.5; 0124, 0147, 0164, 0165 → §8.14, §12.9; 0109 → §12.5, §22.2; 0139, 0159, 0161 to 0163 → §12.8; 0149 → §13; 0134, 0151, 0155, 0160 → §14.4, §16.2, §16.8; 0156 → §14.7; 0157, 0158 → §5.7; 0115 to 0117, 0143, 0152, 0153, 0168 → §17.4; 0166 → §17.5; 0167 → §8.7.1. There are no ADRs 0079 and 0137 (the numbers were skipped).

---

## Appendix B. Superseded decisions

The body no longer describes these; each was replaced by the decision named. Strategies saved under an older rule keep working through migration on read unless stated.

| Earlier decision                                                                                             | Replaced by                                                                                                               |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Demo instruments and the DEMO feed in the product (C1, C18, C21)                                             | Test-only demo data; the built-in paper broker trades real listings (N26, N43)                                            |
| Hosting on Yong's Mac, updated after each merge (C31, C39)                                                   | Railway staging, auto-deployed from `main`; the Mac install is shut down (2026-11-08)                                     |
| Exit follows Entry until edited; "Match Entry orders" button (C12, ADR 0028)                                 | The Mirror Entry legs switch (N74)                                                                                        |
| Per-leg "Allow extended hours" box                                                                           | One "When the market is closed" policy (N75)                                                                              |
| Per-leg "Timing only" box                                                                                    | "Allow timed entries without conditions" (N79)                                                                            |
| Fire mode "best by metric" (N5, N64)                                                                         | Ranked legs (N69), then removed from the builder; kept as saved (N213)                                                    |
| Cooldown in seconds                                                                                          | Cooldown in bars (N78)                                                                                                    |
| Separate trigger mode and confirmation fields                                                                | One Fire when control (N71), with Immediately as the default (N273)                                                       |
| Risk-sized (dollars to stop) and Risk % stop-in-ATRs quantity types (N42)                                    | One Risk quantity over a distance (N73), with one risk distance per Entry (N67)                                           |
| Stop and stop-limit Exit legs                                                                                | Exit legs market, limit or close; stops in Exit when (N80)                                                                |
| RSI and Bollinger as indicators                                                                              | RSI metric and Bollinger statistics (N68)                                                                                 |
| Exit rules list: time stop, ATR stop, expected-move exit, trailing stop (N11, N42, N97, N147)                | Position values in Exit when (N217, N221); the Exits section removed (N222)                                               |
| Entry's "What Entry trades" and `entry.selection` (N2); Entry trigger and Regime gate names (N77)            | What to trade with Group, Filter, Ranking; Enter when (N206, N207, N210)                                                  |
| Selection group "Keep each pick until its own exit" (N149)                                                   | Left the group rule; without it picks are kept (N211)                                                                     |
| Group template quantity "Total amount (split equally)"                                                       | Amount per pick by default; split total as an option (N212)                                                               |
| Per-leg conditions and ranked legs in the builder (N5, N69)                                                  | Removed for new strategies; kept as saved (N213)                                                                          |
| Top-level `schedule.frequency` (N10); bar-cadence Entry schedule (N184); `schedule.at` (N226)                | Check Entry / Check Exit in three boxes (N208, N209, N227); old forms read as the same checks                             |
| S&P 500 back test only; paper lists up to 50 (N13)                                                           | Built-in groups and any list run on paper (N245)                                                                          |
| Back-test Bars choice (C18, N178, N179) and date range                                                       | Bar size from the strategy; end date and look-back period (N233, N234)                                                    |
| Back-test results as Entry/Exit report cards and a Trades table                                              | Results by cycle (N157 onward)                                                                                            |
| Strategy page with a side column; "Execution" card name                                                      | Three sections; "Order handling" (N171, N173)                                                                             |
| Instrument finder card in the builder (N174)                                                                 | Any symbol from every picker (N193)                                                                                       |
| Strategy Library and Strategy Lab as separate tabs; Sharing link (N86, ADR 0056)                             | One Trading Strategy tab with three sub-tabs (N156, N194)                                                                 |
| Library numbers `SDS-0001` (v1, N87), then `S00001-SD` (v2, N107)                                            | Theory numbers `T00001-SD` (v3, N181); old numbers resolve as former numbers                                              |
| Every Lab strategy is one Library record; auto-created records; one build per entry (N98 to N106, ADR 0054)  | Strategies have their own S numbers and an optional theory reference; many strategies per theory (N182, N183, N199, N205) |
| Lab S numbers starting above theory sequences (N182)                                                         | Separate range from S00001 (N183)                                                                                         |
| Strategy numbered on first save with instruments                                                             | Numbered at creation with provisional letters (N186)                                                                      |
| Builder Library entry card (N99)                                                                             | Theory line under the name (N191, N192)                                                                                   |
| Sharing limits (O99, O100)                                                                                   | No limits (O104)                                                                                                          |
| Options: only derived values shown (N58)                                                                     | Computed chains shown; CBOE quotes never (N65)                                                                            |
| Options key only from worker variables (N59)                                                                 | Admin's Alpaca feed as fallback (N85)                                                                                     |
| Deals list close from the options recording                                                                  | Latest daily close from Alpaca bars (N151)                                                                                |
| Earnings day counts in calendar days (N137)                                                                  | NYSE trading days (N185)                                                                                                  |
| Invite codes never shown again                                                                               | First four characters (N236), then whole codes encrypted (N238)                                                           |
| Ask AI panel listing prefill agents (N272)                                                                   | One chosen agent: chat by API key, or claude.ai plan / Muse buttons (N274, N275)                                          |
| App icon in `/icons/` and `/icons/v2/`                                                                       | "Sunrise" icon at `/icons/v3/`                                                                                            |
| "Theory" record type S in Library numbers                                                                    | T (N181)                                                                                                                  |
| Research price chart with a stock card beside it, line by default                                            | Picker from the chart title, line by default (N201; N203's candles reversed by N497)                                      |
| Options are inputs to stock and ETF rules only, never traded (N50)                                           | Options trading on paper: legs, combos, processes, the Wheel (ADR 0123 onwards, §8.15)                                    |
| CBOE delayed chain files as the options source                                                               | Alpaca indicative chains (ADR 0134), then OPRA (ADR 0160)                                                                 |
| Alpaca's free IEX feed for stocks and ETFs (ADR 0017)                                                        | SIP on Algo Trader Plus (N609, ADR 0160)                                                                                  |
| The first valuation after 4:00 pm is final                                                                   | Provisional, then final from the broker's official close (N538); missed closes caught up (N624)                           |
| Built-in groups use today's members in back tests                                                            | Point-in-time S&P 500 membership (N324); other groups still use today's members                                           |
| Account oversubscribed alert at 125% of equity                                                               | Rule 1.1 Books over the account (N605)                                                                                    |
| One re-price at 120 s for a sold set                                                                         | The walk to the floor in 4 steps of 90 s (N574)                                                                           |
| New strategies start with a 1% strategy trailing stop                                                        | No trailing stop by default (N591)                                                                                        |
| Positions, Process, Sales and Trades on the Strategy Lab page                                                | The strategy execution page (N615)                                                                                        |
| Page-local header sort; sort kept by column index                                                            | Whole-list sort by column id, saved layouts (N588 to N592)                                                                |
| Hosting on Railway staging with the Mac shut down (2026-11-08)                                               | Local install for everything but real trading, production from the `production` branch (ADR 0166; cutover pending)        |
| One share-holding run per underlying per account beside a Wheel (O276, ADR 0126); state machines not counted | An options process is the only run trading its stock on the account, state machines included (N635, ADR 0169)             |
| Pre-SIP back tests unmarked, the run date the only tell                                                      | "IEX-era data" marker keyed on creation time (N634)                                                                       |
| Credit-multiple stop on sold sets only (N565)                                                                | On any sold block, a single sold leg too (N640, ADR 0171)                                                                 |
