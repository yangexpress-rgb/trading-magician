# Pattern Lab UI — Spec v1 ("What matters today")

For: Claude Code, Trading Magician (staging)
Builds on: ADR 0205/0209 (Pattern Lab), ADR 0210 (ml_v1 store), ADR 0086 (ml_prediction, ml.score),
ml_model_spec_v1/v2, ml_meta_label_spec_v1, ml_regime_timing_spec_v1.

Problem: Pattern Lab today shows host health, a data summary and a list of discovery runs. I can't see
the key data, today's signals or model scores without opening reports. Bring the most useful few
items to the page, with links to the detail.

Rules:

- Read-only. Nothing here places orders or changes strategies.
- ADR 0210 still holds: raw vendor prices stay on the Mac. The Mac pushes only small, derived
  summaries (top-N rows, rule signals, scores, regime numbers) with its status push; the page reads
  those. Keep each push small (target < 200 KB).
- Every number shows its "as of" date. A card whose data is older than 2 trading days shows a
  "stale" badge.
- Plain words on the page (no internal column names unless in a tooltip).

---

## 1. Page order (top to bottom)

1. Host status line (as now).
2. **Market regime** card (§2).
3. **Today's rule signals** card (§3).
4. **Model scorecard** card (§4).
5. **Top scores today** card (§5).
6. **Stock lookup** (§6).
7. Data (as now, collapsed to one line with "details").
8. Discovery runs (as now) plus the top findings (§7).

## 2. Market regime card

One row of tiles, each with value, change and a 60-day sparkline:

- SPY vs its 200-day average (% above/below) and vs 1.02 × SMA200.
- VIX close and VIX / 20-day average.
- Breadth: % of S&P 500 members above their 200-day average.
- SPY 20-day return (prior 20 sessions, skipping today).
  Below the tiles, gate lights (green/red), one per rule we use:
- "S00181 filter: SPY ≥ 1.02×SMA200 and VIX ≤ 30".
- "Capitulation market conditions: SPY 20-day ≤ −3.5% and SPY down today".
- "Pullback market condition: SPY ≥ 1.05×SMA200".
- When regime-v1 models exist: their probability and on/off versus their frozen threshold, marked
  "experimental" until promoted.

## 3. Today's rule signals card

From the signal generator (meta-label spec §1), for the latest completed session:

- One tab per rule: S00429 capitulation (S&P 500), S00431 capitulation (Nasdaq-100),
  S00402 pullback (S&P 500, with its top-20% filter).
- Table (top 10 by the strategy's own ranking): symbol, sector, 1-day return, prior 5-day return,
  60-day return or 200-day distance (whichever the rule uses), RSI(2), relative volume, and
  "conditions met" (5/5, 4/5 …). Rows that meet all conditions first; then up to 5 "near misses"
  (one condition short) in grey, saying which condition missed.
- If meta-label scores exist: a "take?" column with the probability and the frozen threshold,
  marked "experimental" until promoted.
- A line per rule: "N signals today · M would be funded given current exposure" (read the live
  strategy's open positions from the app for M).
- Link per symbol to the stock lookup (§6) and to the strategy page.

## 4. Model scorecard card

One row per ML series ever trained (v1, v2, meta, regime):

- Series name in plain words, status badge (promoted / experimental / not promoted), trained on
  (date), feature version.
- Walk-forward IC and t (2019–2024 and 2022–2024), portfolio return and max drawdown 2022–2024,
  best baseline's return, pass bar result (✓/✗ per test), holdout: sealed / scored.
- Link to its report in the Drive folder.
  Sorted: promoted first, then by 2022–2024 portfolio return.

## 5. Top scores today card

For each series that publishes daily scores (promoted or experimental):

- Top 10 and bottom 10 stocks today: symbol, sector, score, score's percentile, and the three
  features that pushed the score most (SHAP), e.g. "RSI(2) very low ↑, 1-day drop −6% ↑,
  VIX high ↓".
- A selector for the series and universe.
- If no series publishes daily scores (today's case, since nothing is promoted), show the latest
  walk-forward day available with an "experimental — not promoted" banner, or "No promoted model
  yet" with a link to the scorecard.

## 6. Stock lookup

Search a symbol (current and former members):

- Membership periods (S&P 500 / Nasdaq-100) and sector.
- Latest features grouped by family with each one's percentile among today's members and a 60-day
  sparkline for a handful (price vs SMA50/200, RSI(2), 20-day volatility, relative volume).
- Rule signals for that stock in the last 90 days, with their 5-day outcome once known.
- Latest model scores and their top three drivers.

## 7. Discovery runs: top findings

Under the runs table, for the latest finished run of each objective:

- The top 5 patterns found: their plain-words rule, number of cases, hit rate or mean return vs the
  base rate, and whether they held up out of sample (✓/✗).
- Failed runs show their error line.

## 8. Push format and storage

- Extend the host status push with an `mlSummary` block: regime numbers and sparklines, rule
  signals (top 10 + near misses per rule), scorecard rows, top/bottom 10 per scoring series, the
  latest discovery run's top 5. Stored in Core as the latest summary plus a 30-day history for
  sparklines and signal outcomes.
- Stock lookup (§6) is answered by the Mac on request (like price charts), not pushed; if the host
  is offline, show the last cached answer with its date.

## 9. Acceptance

- Each card renders with real data on staging from the Mac's next pass, and shows "as of" dates.
- Today's S00429 signals in §3 match what S00429's live run evaluated that day (same symbols).
- Scorecard numbers match the v1/v2 reports (reconciled versions).
- The page loads in under 2 s; the push stays under 200 KB.
- Mobile: cards stack, tables scroll sideways.

## 10. Out of scope

Editing strategies from these cards, alerts/notifications (later), intraday updates.

---

## 11. Readings agreed with Yong (2026-12-18)

1. §5 Top scores shows "No promoted model yet" with a link to the scorecard until a series passes
   (daily scores from a series that hasn't passed would score the sealed holdout).
2. Score drivers (§5, §6) start with the first series that passes (v1/v2 kept scores, not models).
3. §6 lookups: the Mac checks for lookup requests about every 15 seconds.
4. §6 signal outcomes in the last 90 days are shown, marked "information only" (holdout period).
5. The daily summary (`mlSummary`) rides on the status push but is checked and stored on its own
   (`lab_artifact` kind `ml_summary`, one per session and content), so a fault in it never hides
   the host status. The web side ships before the Mac sends it.
6. Sparklines carry 60 sessions on every push.
7. "M would be funded" is worked out in the app from the live strategy's open positions.
8. The scorecard takes each series' status from its report verdict; the registry stage of the two
   v1 series is set to `not_promoted` to match (Core migration 0184). v1 portfolio numbers are
   labelled "older method" and not ranked against v2. Report links are kept in the app.
