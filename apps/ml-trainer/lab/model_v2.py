"""v2 report: baselines, portfolios and the §5 pass bar (docs/ml/ml_model_spec_v2.md, §10 readings).

Training, refits and the holdout are lab.model's (the v2 series are ordinary ``Series`` with a
lambdarank / binary objective, rank-only features or event rows). This module adds what v2 reports:

- rank series: IC and top-10 portfolios beside −rev_ret_5_1, the v1 ``-noix`` series, the
  equal-weighted universe and SPY;
- event series: IC within event rows (days with ≥ 10 rows; a pooled IC per month as a secondary
  number) and the S00429-shaped event portfolio (top 3 a day, $2,000 each on $10,000, at most 5 open,
  picks that don't fit skipped) beside the rule taken in random order (20 seeds), the two flags and
  the deepest 1-day drop;
- the §5 pass tests on 2022-2024 alone, the §6 holdout checks when the holdout was run, and a
  summary page over the four series (``python -m lab.model_v2 summary --home …``).
"""

from __future__ import annotations

import argparse
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from lab import model as m

V1_BEST = "ml_v1-lgbm-xs5-sp500-noix"
V2_KEYS = ("ml_v2-rank-xs5-sp500", "ml_v2-rank-xs10-sp500", "ml_v2-event-hit10-sp500", "ml_v2-event-fwd5-sp500")
PASS_YEARS = ("2022", "2023", "2024")
EVENT_TOP = 3
EVENT_SLOTS = 5
EVENT_SIZE = 2000.0
EVENT_CAPITAL = 10000.0
RANDOM_SEEDS = 20
DD_LIMIT = 1.25
T_MIN = 2.0


# ---------------------------------------------------------------------------
# Daily bars (reconciled with the app's back tester, 2026-12-18)
#
# The first v2 reports booked each position's y_fwd_ret_5 label at the close of t+5, dropped
# rows without a label (halted or delisted names), allowed buying a name already held, and
# divided each year by what was left of one multi-year account. Run with S00429's rules, the
# version below reproduces the app's trades (2022: 64/64, 2023: 18/18): real bars from the lab
# store, buy at the open of t+1, sell at the open of t+6, a halted name sold at its last close,
# whole shares, cash kept, equity marked to the close every day.

LIMIT_DAY = "2024-12-31"  # no bar from the holdout is read for the walk-forward periods


@dataclass
class Bars:
    """Daily adjusted open/close per instrument on the trading calendar (NaN where no bar)."""

    calendar: np.ndarray  # datetime64[D]
    index: dict[str, int]  # instrument id -> row
    open: np.ndarray  # instruments x days
    close: np.ndarray
    last_close: np.ndarray  # close carried forward (a halted name keeps its last close)


def make_bars(calendar: np.ndarray, series: dict[str, list[tuple[str, float, float]]]) -> Bars:
    ids = sorted(series)
    O = np.full((len(ids), len(calendar)), np.nan)
    C = np.full((len(ids), len(calendar)), np.nan)
    pos = {str(d): k for k, d in enumerate(calendar)}
    for i, iid in enumerate(ids):
        for day, o, c in series[iid]:
            k = pos.get(day)
            if k is not None:
                O[i, k], C[i, k] = o, c
    L = C.copy()
    for k in range(1, L.shape[1]):
        miss = np.isnan(L[:, k])
        L[miss, k] = L[miss, k - 1]
    return Bars(calendar=calendar, index={iid: i for i, iid in enumerate(ids)}, open=O, close=C, last_close=L)


def load_bars(store_url: str | None, data: m.Data, grant: Any = None) -> Bars:
    """The lab store's daily bars (lab.bar, 1d, adjusted) for the series' instruments.

    ``grant`` (a ``lab.bars.HoldoutGrant``) lets a series whose holdout was opened read it when the
    bars come from the market store; without it the store's bars end on 2024-12-31 (N819)."""
    cal = data.calendar if data.calendar is not None else data.days
    return load_bars_for(store_url, sorted({str(x) for x in data.instrument}), cal, grant=grant)


def load_bars_for(store_url: str | None, ids: list[str], cal: np.ndarray, until: str | None = None, grant: Any = None) -> Bars:
    """Daily adjusted bars (lab.bar, 1d) for these instruments on the calendar, none after ``until``.

    With ``bar_source: market_store`` (lab.bars.settings, default lab) the same bars come from the
    market store through the sealed reader: a period ending by 2024-12-31 is read as ``validate``;
    a longer calendar is cut at the seal unless ``grant`` opens the holdout (``evaluate``)."""
    if not store_url:
        raise SystemExit("The simulators read daily bars from the lab store: pass --store-url (the companion does)")
    import psycopg  # noqa: PLC0415

    from lab import bars as lb  # noqa: PLC0415

    last = min(str(cal[-1]), until) if until else str(cal[-1])
    out: dict[str, list[tuple[str, float, float]]] = {i: [] for i in ids}
    settings = lb.load_settings()
    if settings.source_for("research") == "market_store":
        with psycopg.connect(store_url) as conn:
            source, store_conn = lb.open_source("research", conn, settings)
            try:
                read = lb.read_daily(source, "evaluate" if grant is not None else "validate", lb.lab_refs(conn, ids),
                                     str(cal[0]), last, grant=grant, truncate=grant is None)
            finally:
                if store_conn is not None:
                    store_conn.close()
        for r in read.rows:
            out[r.instrument_id].append((r.day, r.open, r.close))
        m.emit(stage="bars", bars=len(read.rows), instruments=len(ids), until=read.window.end, source="market_store",
               store_version=read.meta.get("store_version"), data_through=read.meta.get("data_through"))
        return make_bars(cal, out)
    with psycopg.connect(store_url) as conn:
        rows = conn.execute(
            "select instrument_id::text, to_char(day, 'YYYY-MM-DD'), open, close from lab.bar "
            "where bar_size = '1d' and instrument_id = any(%s::text[]::uuid[]) and day between %s::date and %s::date",
            (ids, str(cal[0]), last),
        ).fetchall()
    for iid, day, o, c in rows:
        out[iid].append((day, float(o), float(c)))
    m.emit(stage="bars", bars=len(rows), instruments=len(ids), until=last)
    return make_bars(cal, out)


def nav_stats(cal: np.ndarray, first: int, nav: np.ndarray, start: float) -> dict[str, Any]:
    """Annual return, volatility, Sharpe and max drawdown of a daily marked equity curve."""
    if len(nav) == 0:
        return {"annual_return": None}
    curve = np.r_[start, nav]
    ret = curve[1:] / curve[:-1] - 1
    years = len(nav) / 252
    peak = np.maximum.accumulate(curve)
    sd = ret.std()
    day_years = cal[first : first + len(nav)].astype("datetime64[Y]").astype(int) + 1970
    by_year = {}
    for y in np.unique(day_years):
        sel = np.flatnonzero(day_years == y)
        base = curve[sel[0]]
        by_year[str(int(y))] = float(nav[sel[-1]] / base - 1)
    return {
        "annual_return": float((nav[-1] / start) ** (1 / years) - 1) if years > 0 and nav[-1] > 0 else None,
        "total_return": float(nav[-1] / start - 1),
        "volatility": float(sd * np.sqrt(252)),
        "sharpe": float(ret.mean() / sd * np.sqrt(252)) if sd > 0 else None,
        "max_drawdown": float((1 - curve / peak).max()),
        "risk_from": "daily equity marked to the close",
        "by_year": by_year,
    }


def signals_by_day(data: m.Data, bars: Bars, rows: np.ndarray, score: np.ndarray) -> dict[int, np.ndarray]:
    """Rows with a score, grouped by calendar day, best score first."""
    rows = rows[np.isfinite(score[rows])]
    cix = np.searchsorted(bars.calendar, data.days[data.day_ix[rows]])
    order = np.lexsort((-score[rows], cix))
    rows, cix = rows[order], cix[order]
    out: dict[int, np.ndarray] = {}
    bounds = np.flatnonzero(np.r_[True, cix[1:] != cix[:-1], True])
    for a, b in zip(bounds[:-1], bounds[1:]):
        out[int(cix[a])] = rows[a:b]
    return out


def data_limit(cal: np.ndarray, c_to: int) -> int:
    """The last calendar day a run may read: 2024-12-31 for a period ending by then (the holdout's
    bars stay unread), else the last day."""
    if str(cal[c_to]) <= LIMIT_DAY:
        return int(np.searchsorted(cal, np.datetime64(LIMIT_DAY), side="right")) - 1
    return len(cal) - 1


def sell_price(bars: Bars, i: int, c: int) -> float:
    """The open of day c, or the last close for a name with no bar that day (halted, delisted)."""
    o = bars.open[i, c]
    return float(o) if np.isfinite(o) else float(bars.last_close[i, c - 1] if c > 0 else np.nan)


# ---------------------------------------------------------------------------
# Rank portfolio (§5: top 10 daily, overlapping sleeves) on daily bars


def sleeve_portfolio(
    data: m.Data,
    bars: Bars,
    rows: np.ndarray,
    score: np.ndarray | None,
    period: tuple[str, str],
    *,
    top_n: int = m.TOP_N,
    cost: float = m.COST_PER_SIDE,
) -> dict[str, Any]:
    """Top N each day (score None = every name: the equal-weighted universe), bought at the next
    open and sold at the open ``hold`` sessions later. Capital is ``hold`` slots of 1/hold each; a
    slot's proceeds buy the next sleeve, a name with no bar at the open stays in cash, a halted
    name is sold at its last close. Marked to the close daily."""
    hold = data.hold
    cal = bars.calendar
    if score is None:
        score = np.zeros(len(data.y))
        top_n = 10**9
    signals = signals_by_day(data, bars, rows, score)
    c0 = int(np.searchsorted(cal, np.datetime64(period[0])))
    c1 = int(np.searchsorted(cal, np.datetime64(period[1]), side="right")) - 1
    limit = data_limit(cal, c1)
    end = min(c1 + hold + 1, limit)
    slot_cash = [1.0 / hold] * hold
    slot_pos: list[tuple[np.ndarray, np.ndarray, int] | None] = [None] * hold  # (bar rows, shares, exit day)
    pending: list[np.ndarray | None] = [None] * hold
    nav = []
    for c in range(c0, end + 1):
        k = c % hold
        pos = slot_pos[k]
        if pos is not None and pos[2] == c:
            idx, sh, _ = pos
            px = np.where(np.isfinite(bars.open[idx, c]), bars.open[idx, c], bars.last_close[idx, c - 1])
            slot_cash[k] += float(np.nansum(sh * px)) * (1 - cost)
            slot_pos[k] = None
        if pending[k] is not None and slot_pos[k] is None:
            idx = pending[k]
            o = bars.open[idx, c]
            ok = np.isfinite(o) & (o > 0)
            if ok.any():
                each = slot_cash[k] / len(idx)
                sh = np.where(ok, each / (np.where(ok, o, 1.0) * (1 + cost)), 0.0)
                slot_cash[k] -= float((sh * np.where(ok, o, 0.0)).sum()) * (1 + cost)
                slot_pos[k] = (idx, sh, c + hold)
        pending[k] = None
        mark = sum(slot_cash)
        for p in slot_pos:
            if p is not None:
                mark += float(np.nansum(p[1] * bars.last_close[p[0], c]))
        nav.append(mark)
        if c > c1 or c + hold + 1 > limit:
            continue
        rws = signals.get(c)
        if rws is None:
            continue
        idx = [bars.index.get(str(data.instrument[r])) for r in rws[:top_n]]
        idx = np.array([i for i in idx if i is not None], dtype=int)
        if len(idx):
            pending[(c + 1) % hold] = idx
    return nav_stats(cal, c0, np.array(nav), 1.0)


def spy_portfolio(data: m.Data, bars: Bars, period: tuple[str, str]) -> dict[str, Any]:
    """SPY held throughout, from its daily close-to-close returns (mkt_spy_ret_1)."""
    cal = bars.calendar
    c0 = int(np.searchsorted(cal, np.datetime64(period[0])))
    c1 = int(np.searchsorted(cal, np.datetime64(period[1]), side="right")) - 1
    by_day = np.full(len(cal), np.nan)
    cix = np.searchsorted(cal, data.days[data.day_ix])
    spy = data.col("mkt_spy_ret_1")
    by_day[cix] = spy
    r = np.nan_to_num(by_day[c0 + 1 : c1 + 1])
    return nav_stats(cal, c0 + 1, np.cumprod(1 + r), 1.0)


# ---------------------------------------------------------------------------
# Event portfolio (§5, reading 4)


def event_run(
    data: m.Data,
    bars: Bars,
    signals: dict[int, np.ndarray],
    c_from: int,
    c_to: int,
    *,
    top: int = EVENT_TOP,
    slots: int = EVENT_SLOTS,
    cost: float = m.COST_PER_SIDE,
    stop_at_end: bool = False,
) -> dict[str, Any]:
    """One account on $10,000 over calendar days c_from..c_to (signals at those closes).

    Each signal close: up to ``top`` rows by score that aren't already held, while fewer than
    ``slots`` positions stay open past the next open (a position due out at the next open frees
    its slot). Fills at the next open, min($2,000, cash) in whole shares, 5 bp a side; no bar at
    that open = no fill. Exit at the open five sessions later (t+6), or the last close for a name
    with no bar that day. Signals whose exit would need a bar past the data limit (2024-12-31 for
    the walk-forward) aren't taken. Equity is marked to the close daily. ``stop_at_end``: the
    account ends at c_to's close with open positions marked there (the app's 1-year runs);
    otherwise it runs on until the last position is sold.
    """
    hold = data.hold
    cal = bars.calendar
    limit = data_limit(cal, c_to)
    end = c_to if stop_at_end else min(c_to + hold + 1, limit)
    cash = EVENT_CAPITAL
    held: dict[int, tuple[float, int]] = {}  # bar row -> (shares, exit day)
    pending: list[int] = []  # bar rows to buy at the next open
    picked: list[int] = []
    nav = []
    trades = 0
    for c in range(c_from, end + 1):
        for i in [i for i, (_, x) in held.items() if x == c]:
            shares, _ = held.pop(i)
            cash += shares * sell_price(bars, i, c) * (1 - cost)
        for i in pending:
            o = bars.open[i, c]
            if not np.isfinite(o) or o <= 0:
                continue
            shares = math.floor(min(EVENT_SIZE, cash) / (o * (1 + cost)))
            if shares <= 0:
                continue
            cash -= shares * o * (1 + cost)
            held[i] = (shares, c + hold)
            trades += 1
        pending = []
        mark = cash + sum(sh * bars.last_close[i, c] for i, (sh, _) in held.items() if np.isfinite(bars.last_close[i, c]))
        nav.append(mark)
        if c > c_to or c + hold + 1 > limit:
            continue
        rows = signals.get(c)
        if rows is None:
            continue
        open_after = sum(1 for _, x in held.values() if x > c + 1)
        room = min(top, slots - open_after)
        for r in rows:
            if room <= 0:
                break
            i = bars.index.get(str(data.instrument[r]))
            if i is None or i in held or i in pending:
                continue
            pending.append(i)
            picked.append(int(r))
            room -= 1
    stats = nav_stats(cal, c_from, np.array(nav), EVENT_CAPITAL)
    return {**stats, "trades": trades, "picked": picked}


def event_portfolio(data: m.Data, bars: Bars, rows: np.ndarray, score: np.ndarray, period: tuple[str, str], **kw: Any) -> dict[str, Any]:
    """The continuous run over the period (annual return, risk and drawdown for the pass bar) and
    each calendar year as a fresh $10,000 run ending at the year's last close (by_year, as the
    app's 1-year back tests)."""
    signals = signals_by_day(data, bars, rows, score)
    cal = bars.calendar
    c0 = int(np.searchsorted(cal, np.datetime64(period[0])))
    c1 = int(np.searchsorted(cal, np.datetime64(period[1]), side="right")) - 1
    if c0 > c1:
        return {"trades": 0, "picked": []}
    run = event_run(data, bars, signals, c0, c1, **kw)
    run["by_year_continuous"] = run.pop("by_year")
    years: dict[str, Any] = {}
    for y in range(int(str(cal[c0])[:4]), int(str(cal[c1])[:4]) + 1):
        a = max(c0, int(np.searchsorted(cal, np.datetime64(f"{y}-01-01"))))
        b = min(c1, int(np.searchsorted(cal, np.datetime64(f"{y}-12-31"), side="right")) - 1)
        if a <= b:
            yr = event_run(data, bars, signals, a, b, stop_at_end=True, **kw)
            years[str(y)] = {"return": yr.get("total_return"), "max_drawdown": yr.get("max_drawdown"), "trades": yr["trades"]}
    run["years_fresh"] = years
    run["by_year"] = {y: v["return"] for y, v in years.items()}
    return run


def mean_portfolios(runs: list[dict[str, Any]]) -> dict[str, Any]:
    """The random-order rule: each number averaged over the seeds."""
    keys = ("annual_return", "total_return", "volatility", "sharpe", "max_drawdown", "trades")
    out: dict[str, Any] = {k: m.mean_of([r.get(k) for r in runs]) for k in keys}
    years = sorted({y for r in runs for y in r.get("by_year", {})})
    out["by_year"] = {y: m.mean_of([r.get("by_year", {}).get(y) for r in runs]) for y in years}
    out["seeds"] = len(runs)
    return out


def type_share(data: m.Data, picked: list[int]) -> dict[str, float | None]:
    """Share of each event type among the picks (a pick can be more than one type)."""
    if not picked:
        return {t: None for t in m.EVENT_TYPES}
    masks = m.event_masks(data)
    idx = np.array(picked)
    return {t: float(masks[t][idx].mean()) for t in m.EVENT_TYPES}


# ---------------------------------------------------------------------------
# IC extras (reading 6)


def monthly_pooled_ic(data: m.Data, rows: np.ndarray, score: np.ndarray, y: np.ndarray) -> dict[str, Any]:
    """All rows of a month ranked together: one IC per month (secondary to the daily IC)."""
    ok = rows[np.isfinite(score[rows]) & np.isfinite(y[rows])]
    months = data.days[data.day_ix[ok]].astype("datetime64[M]")
    ics = np.array([m.spearman(score[ok[months == mo]], y[ok[months == mo]]) for mo in np.unique(months)])
    good = ics[np.isfinite(ics)]
    return {
        "months": int(len(good)),
        "mean_ic": float(good.mean()) if len(good) else None,
        "nw_t": m.newey_west_t(good, lags=1),
        "pct_positive": float((good > 0).mean()) if len(good) else None,
    }


def ic_against(data: m.Data, rows: np.ndarray, score: np.ndarray, y: np.ndarray, label: str) -> dict[str, Any]:
    ok = rows[np.isfinite(score[rows]) & np.isfinite(y[rows])]
    _, ics, spreads = m.daily_ic(data.day_ix[ok], score[ok], y[ok])
    return {"label": label, **m.ic_summary(ics, spreads)}


# ---------------------------------------------------------------------------
# Baselines and §5


def flag_score(data: m.Data, flag: str) -> np.ndarray:
    """A 0/1 flag; ties break by the deepest 1-day drop (reading 4)."""
    return data.col(flag).astype(float) - 1e-6 * np.nan_to_num(data.col("rev_ret_1").astype(float))


def best(items: dict[str, dict[str, Any]], key: str) -> tuple[str | None, dict[str, Any] | None]:
    ok = {n: v for n, v in items.items() if v.get(key) is not None}
    if not ok:
        return None, None
    name = max(ok, key=lambda n: ok[n][key])
    return name, ok[name]


def pass_tests(block: dict[str, Any]) -> dict[str, Any]:
    """§5 on one period (2022-2024 alone), with reading 7 (best baseline per test) and reading 8."""
    model_ic, model_pf = block["model"], block["portfolio"]["model"]
    ic_name, ic_best = best(block["baselines"], "mean_ic")
    pf_name, pf_best = best({k: v for k, v in block["portfolio"].items() if k != "model"}, "annual_return")
    t1 = (
        model_ic.get("mean_ic") is not None
        and ic_best is not None
        and model_ic["mean_ic"] > ic_best["mean_ic"]
        and (model_ic.get("nw_t") or -np.inf) >= T_MIN
    )
    a, dd = model_pf.get("annual_return"), model_pf.get("max_drawdown")
    t2 = (
        a is not None
        and pf_best is not None
        and a > pf_best["annual_return"]
        and dd is not None
        and pf_best.get("max_drawdown") is not None
        and dd <= DD_LIMIT * pf_best["max_drawdown"]
    )
    years = {y: model_pf.get("by_year", {}).get(y) for y in PASS_YEARS}
    t3 = sum(1 for v in years.values() if v is not None and v > 0) >= 2
    return {
        "ic": {"passed": bool(t1), "model": model_ic.get("mean_ic"), "nw_t": model_ic.get("nw_t"), "best_baseline": ic_name, "baseline_ic": ic_best and ic_best["mean_ic"]},
        "portfolio": {"passed": bool(t2), "model": a, "model_max_drawdown": dd, "best_baseline": pf_name,
                      "baseline_annual": pf_best and pf_best["annual_return"], "baseline_max_drawdown": pf_best and pf_best.get("max_drawdown")},
        "years": {"passed": bool(t3), "by_year": years},
        "passed": bool(t1 and t2 and t3),
    }


CAP_FLAG = "ix_capitulation flag (3 of S00429's 5 entry conditions)"
OVERSOLD_FLAG = "ix_oversold_uptrend (S00402-style flag)"
DEEPEST = "−rev_ret_1 (deepest drop first)"
S00429_RULE = "S00429 rule (5 conditions, by 1-month return ascending; information only)"


def s00429_rows(data: m.Data, rows: np.ndarray) -> np.ndarray:
    """S00429's entry: the capitulation flag plus a 60-day fall of 14% and SPY down on the day."""
    with np.errstate(invalid="ignore"):
        ok = (data.col("ix_capitulation")[rows] == 1) & (data.col("rev_ret_60_1")[rows] <= -0.14) & (data.col("mkt_spy_ret_1")[rows] < 0)
    return rows[ok]


def period_block(
    data: m.Data,
    series: m.Series,
    rows: np.ndarray,
    sim_rows: np.ndarray,
    period: tuple[str, str],
    score: np.ndarray,
    home: Path,
    bars: Bars,
) -> dict[str, Any]:
    """IC on ``rows`` (labelled, as v1); portfolios on ``sim_rows`` (every row of the period on or
    before the data limit, labelled or not: a halted name still trades as the app would)."""
    scored = rows[np.isfinite(score[rows])]
    sim_scored = sim_rows[np.isfinite(score[sim_rows])]
    block: dict[str, Any] = {"model": m.evaluate(data, scored, score, series.key), "baselines": {}, "portfolio": {}, "portfolio_info": {}, "extra": {}}
    if series.events_only:
        baselines = {
            CAP_FLAG: flag_score(data, "ix_capitulation"),
            OVERSOLD_FLAG: flag_score(data, "ix_oversold_uptrend"),
            DEEPEST: -data.col("rev_ret_1").astype(float),
        }
        for name, b in baselines.items():
            block["baselines"][name] = m.evaluate(data, rows[np.isfinite(b[rows])], b, name)
        pf = event_portfolio(data, bars, sim_scored, score, period)
        block["event_types_in_picks"] = type_share(data, pf.pop("picked", []))
        block["portfolio"]["model"] = pf
        rng_runs = []
        for seed in range(RANDOM_SEEDS):
            rnd = np.random.default_rng(m.SEED + seed).random(len(data.y))
            r = event_portfolio(data, bars, sim_rows, rnd, period)
            r.pop("picked", None)
            rng_runs.append(r)
        block["portfolio"]["all event rows, random order (20 seeds)"] = mean_portfolios(rng_runs)
        for name, b in baselines.items():
            sel = sim_rows
            if name in (CAP_FLAG, OVERSOLD_FLAG):
                # A flag as a strategy buys only flagged rows.
                col = "ix_capitulation" if name == CAP_FLAG else "ix_oversold_uptrend"
                sel = sim_rows[data.col(col)[sim_rows] == 1]
            r = event_portfolio(data, bars, sel, b, period)
            r.pop("picked", None)
            block["portfolio"][name] = r
        r = event_portfolio(data, bars, s00429_rows(data, sim_rows), -data.col("mom_ret_21").astype(float), period, top=EVENT_SLOTS)
        r.pop("picked", None)
        block["portfolio_info"][S00429_RULE] = r
        block["extra"]["monthly_pooled_ic"] = monthly_pooled_ic(data, scored, score, data.y)
        for name, col in m.SECONDARY.items():
            if series.target == name:
                for c in col:
                    block["extra"][f"ic_vs_{c}"] = ic_against(data, scored, score, data.col(c), c)
        return block
    rev = -data.col("rev_ret_5_1").astype(float)
    v1 = m.stored_scores(home, m.SERIES[V1_BEST], data)
    baselines = {"−rev_ret_5_1 (reversal)": rev}
    if np.isfinite(v1[rows]).any():
        baselines[f"{V1_BEST} (v1 best)"] = v1
    for name, b in baselines.items():
        block["baselines"][name] = m.evaluate(data, rows[np.isfinite(b[rows])], b, name)
    block["portfolio"]["model"] = sleeve_portfolio(data, bars, sim_scored, score, period)
    for name, b in baselines.items():
        block["portfolio"][f"top10 by {name}"] = sleeve_portfolio(data, bars, sim_rows[np.isfinite(b[sim_rows])], b, period)
    block["portfolio"]["equal-weighted universe"] = sleeve_portfolio(data, bars, sim_rows, None, period)
    block["portfolio"]["SPY"] = spy_portfolio(data, bars, period)
    return block


def sim_periods(data: m.Data, holdout_ok: bool) -> dict[str, tuple[np.ndarray, tuple[str, str]]]:
    """Each report period's portfolio rows and dates: every row of the period (labelled or not),
    the walk-forward periods ending at the data limit."""
    d = data.days[data.day_ix]
    last = str(data.days[-1])
    spans = {"walk_2019_2024": (m.WALK_REPORT_FROM, LIMIT_DAY), "walk_2022_2024": (m.RECENT_FROM, LIMIT_DAY)}
    if holdout_ok:
        spans["holdout"] = (m.HOLDOUT_FROM, last)
    return {k: (np.nonzero((d >= np.datetime64(a)) & (d <= np.datetime64(b)))[0], (a, b)) for k, (a, b) in spans.items()}


def event_counts(data: m.Data) -> dict[str, dict[str, int]]:
    d = data.days[data.day_ix]
    before = d < np.datetime64(m.HOLDOUT_FROM)
    years = d.astype("datetime64[Y]").astype(int) + 1970
    masks = m.event_masks(data)
    any_event = m.event_rows(data)
    out = {}
    for y in np.unique(years[before]):
        sel = before & (years == y)
        out[str(int(y))] = {"event_rows": int((any_event & sel).sum()), **{t: int((masks[t] & sel).sum()) for t in m.EVENT_TYPES}}
    return out


def holdout_checks(report: dict[str, Any]) -> dict[str, Any]:
    """§6: the holdout keeps at least half the 2022-2024 IC and keeps beating the best baseline portfolio."""
    recent, hold = report["periods"]["walk_2022_2024"], report["periods"]["holdout"]
    ric, hic = recent["model"].get("mean_ic"), hold["model"].get("mean_ic")
    ic_ok = ric is not None and hic is not None and hic >= ric / 2
    name, pf_best = best({k: v for k, v in hold["portfolio"].items() if k != "model"}, "annual_return")
    a = hold["portfolio"]["model"].get("annual_return")
    pf_ok = a is not None and pf_best is not None and a > pf_best["annual_return"]
    return {"ic": {"passed": bool(ic_ok), "holdout": hic, "recent": ric}, "portfolio": {"passed": bool(pf_ok), "model": a, "best_baseline": name,
            "baseline_annual": pf_best and pf_best["annual_return"]}, "passed": bool(ic_ok and pf_ok)}


def stage_report_v2(home: Path, series: m.Series, store_url: str | None = None) -> dict[str, Any]:
    settings = m.frozen_settings(home, series)
    holdout = m.models_dir(home, series.key) / "holdout.json"
    holdout_done = holdout.exists() and "finished_at" in json.loads(holdout.read_text())
    lgb = m.lightgbm()
    data = m.load(home, series)
    score = m.stored_scores(home, series, data)
    sets = m.periods(data, holdout_done)
    sims = sim_periods(data, holdout_done)
    # The opened holdout is read only by a series whose holdout was scored (N819 seals).
    grant = None
    if holdout_done:
        from lab.bars import HoldoutGrant  # noqa: PLC0415

        grant = HoldoutGrant.from_marker(series.key, holdout)
    bars = load_bars(store_url, data, grant)
    report: dict[str, Any] = {
        "series": series.key,
        "spec": "v2",
        "settings": {k: settings.get(k) for k in ("params", "trees", "cv_trees", "min_trees_applied", "frozen_at", "chosen_by")},
        "grid": settings["grid"],
        "files": data.files,
        "event_counts": event_counts(data) if series.events_only else None,
        "portfolio_method": "daily bars from the lab store: buy next open, sell at the open after the hold, halted names at their last close, marked to the close daily (reconciled with the app's back tester 2026-12-18)",
        "periods": {},
    }
    for name, rows in sets.items():
        sim_rows, span = sims[name]
        report["periods"][name] = period_block(data, series, rows, sim_rows, span, score, home, bars)
        m.emit(stage="report", period=name, ic=report["periods"][name]["model"]["mean_ic"])
    report["pass"] = pass_tests(report["periods"]["walk_2022_2024"])
    walk_end = int(np.searchsorted(data.days, np.datetime64(m.HOLDOUT_FROM))) - 1
    report["importance"] = m.importance(lgb, data, series, settings, walk_end)
    if holdout_done:
        report["holdout_checks"] = holdout_checks(report)
        report["holdout_run"] = json.loads(holdout.read_text())
    promoted = report["pass"]["passed"] and holdout_done and report["holdout_checks"]["passed"]
    if not report["pass"]["passed"]:
        why = "failed §5 on 2022-2024; holdout not scored (§6)"
    elif not holdout_done:
        why = "passed §5 on 2022-2024; holdout not scored yet (§6)"
    else:
        why = "holdout checks " + ("passed" if promoted else "failed") + " (§6)"
    report["verdict"] = {"promoted": bool(promoted), "why": why}
    out_dir = m.models_dir(home, series.key)
    m.write_json(out_dir / "report.json", report)
    (out_dir / "report.md").write_text(markdown_v2(report))
    m.emit(stage="report", done=True, verdict=report["verdict"], passed=report["pass"]["passed"])
    return report


# ---------------------------------------------------------------------------
# Markdown


def ok(x: bool) -> str:
    return "PASS" if x else "FAIL"


def markdown_v2(r: dict[str, Any]) -> str:
    f, p = m.fmt, m.pct
    v = r["verdict"]
    lines = [f"# {r['series']} — v2 report", "", f"**Verdict: {'promoted' if v['promoted'] else 'not promoted'}** — {v['why']}.", ""]
    s = r["settings"]
    params = s["params"]
    keys = [k for k in ("objective", "num_leaves", "min_data_in_leaf", "learning_rate", "lambda_l2", "feature_fraction", "bagging_fraction") if k in params]
    lines += ["## Settings (frozen before 2022-2024 was looked at)", "",
              f"Frozen {s['frozen_at']}; {s['trees']} trees" + (f" (CV chose {s['cv_trees']}; the 50-tree floor applied)" if s.get("min_trees_applied") else "") + "; "
              + ", ".join(f"{k} {params[k]}" for k in keys) + f". Chosen by {s['chosen_by']}.", ""]
    gkeys = [k for k in r["grid"][0] if k not in ("folds", "mean_ic", "mean_auc")]
    metric = "mean_auc" if "mean_auc" in r["grid"][0] else "mean_ic"
    lines += ["| " + " | ".join(gkeys) + " | 2019 | 2020 | 2021 | " + ("mean AUC" if metric == "mean_auc" else "mean IC") + " |", "|" + "---|" * (len(gkeys) + 4)]
    for g in r["grid"]:
        folds = {x["year"]: x.get("auc" if metric == "mean_auc" else "mean_ic") for x in g["folds"]}
        lines.append("| " + " | ".join(str(g[k]) for k in gkeys) + f" | {f(folds.get(2019), 4)} | {f(folds.get(2020), 4)} | {f(folds.get(2021), 4)} | {f(g.get(metric), 4)} |")
    if r.get("event_counts"):
        lines += ["", "## Event rows per year (§4)", "", "| Year | Event rows | " + " | ".join(m.EVENT_TYPES) + " |", "|" + "---|" * (len(m.EVENT_TYPES) + 2)]
        for y, c in r["event_counts"].items():
            lines.append(f"| {y} | {c['event_rows']:,} | " + " | ".join(f"{c[t]:,}" for t in m.EVENT_TYPES) + " |")
    lines += ["", "## Rank IC" + (" within event rows (days with ≥ 10 rows)" if r.get("event_counts") else ""), "", "| Period | Scores | Days | Mean IC | NW t | % days > 0 |", "|---|---|---|---|---|---|"]
    for name, b in r["periods"].items():
        for lab, e in [(r["series"], b["model"]), *b["baselines"].items()]:
            lines.append(f"| {name} | {lab} | {e['days']} | {f(e['mean_ic'], 4)} | {f(e['nw_t'], 2)} | {p(e['pct_positive'])} |")
    extra_lines = []
    for name, b in r["periods"].items():
        mp = b["extra"].get("monthly_pooled_ic")
        if mp:
            extra_lines.append(f"| {name} | pooled per month | {mp['months']} months | {f(mp['mean_ic'], 4)} | {f(mp['nw_t'], 2)} |")
        for k, e in b["extra"].items():
            if k.startswith("ic_vs_"):
                extra_lines.append(f"| {name} | daily, against {e['label']} | {e['days']} days | {f(e['mean_ic'], 4)} | {f(e['nw_t'], 2)} |")
    if extra_lines:
        lines += ["", "Secondary IC numbers (not used by the pass bar):", "", "| Period | IC | Count | Mean IC | NW t |", "|---|---|---|---|---|", *extra_lines]
    title = "event portfolio: top 3 a day, $2,000 each on $10,000, at most 5 open, 5-day hold" if r.get("event_counts") else "top 10 daily, overlapping sleeves"
    lines += ["", f"## Portfolio, {title}, 5 bp a side", "",
              "Daily bars from the lab store: buy at the next open, sell at the open after the hold, a halted name at its last close, marked to the close daily. "
              + ("Years are fresh $10,000 runs, as the app's 1-year back tests; Annual, Vol, Sharpe and Max DD are the continuous run. " if r.get("event_counts") else "")
              + "The information row is not a baseline for the pass bar.", "", "| Period | Portfolio | Annual | Vol | Sharpe | Max DD | 2022 | 2023 | 2024 |", "|---|---|---|---|---|---|---|---|---|"]
    for name, b in r["periods"].items():
        for lab, pf in [*b["portfolio"].items(), *b.get("portfolio_info", {}).items()]:
            by = pf.get("by_year", {})
            lines.append(f"| {name} | {r['series'] if lab == 'model' else lab} | {p(pf.get('annual_return'))} | {p(pf.get('volatility'))} | {f(pf.get('sharpe'), 2)} | {p(pf.get('max_drawdown'))} | {p(by.get('2022'))} | {p(by.get('2023'))} | {p(by.get('2024'))} |")
    if r.get("event_counts"):
        lines += ["", "## Event types among the model's picks", "", "| Period | " + " | ".join(m.EVENT_TYPES) + " |", "|" + "---|" * (len(m.EVENT_TYPES) + 1)]
        for name, b in r["periods"].items():
            sh = b.get("event_types_in_picks", {})
            lines.append(f"| {name} | " + " | ".join(p(sh.get(t)) for t in m.EVENT_TYPES) + " |")
    w = r["periods"].get("walk_2019_2024")
    if w:
        lines += ["", "## IC by year (walk-forward)", "", "| Year | Mean IC | NW t |", "|---|---|---|"]
        for y, e in w["model"]["by_year"].items():
            lines.append(f"| {y} | {f(e['mean_ic'], 4)} | {f(e['nw_t'], 2)} |")
        lines += ["", "## IC by regime (walk-forward)", "", "| Regime | Days | Mean IC | NW t |", "|---|---|---|---|"]
        for k, e in w["model"]["by_regime"].items():
            lines.append(f"| {k} | {e['days']} | {f(e['mean_ic'], 4)} | {f(e['nw_t'], 2)} |")
    imp = r["importance"]
    lines += ["", f"## Top 20 features (refit {imp['refit']})", "", "| # | By gain | Share | By SHAP | Mean abs |", "|---|---|---|---|---|"]
    for i, (g, sh) in enumerate(zip(imp["gain_top20"], imp["shap_top20"]), start=1):
        lines.append(f"| {i} | {g[0]} | {p(g[1])} | {sh[0]} | {f(sh[1], 5)} |")
    t = r["pass"]
    lines += ["", "## §5 pass bar (2022-2024 alone)", "",
              f"1. IC: {ok(t['ic']['passed'])} — {f(t['ic']['model'], 4)} (NW t {f(t['ic']['nw_t'], 2)}) vs best baseline {t['ic']['best_baseline']} {f(t['ic']['baseline_ic'], 4)}; needs higher and t ≥ 2.0.",
              f"2. Portfolio: {ok(t['portfolio']['passed'])} — {p(t['portfolio']['model'])} a year, max DD {p(t['portfolio']['model_max_drawdown'])} vs best baseline {t['portfolio']['best_baseline']} {p(t['portfolio']['baseline_annual'])}, max DD {p(t['portfolio']['baseline_max_drawdown'])}; needs higher return and DD ≤ 1.25×.",
              f"3. Years: {ok(t['years']['passed'])} — " + ", ".join(f"{y} {p(x)}" for y, x in t["years"]["by_year"].items()) + "; needs 2 of 3 positive.",
              "", f"**§5: {'PASSED' if t['passed'] else 'FAILED'}.**"]
    if "holdout_checks" in r:
        h = r["holdout_checks"]
        lines += ["", "## Holdout (§6)", "",
                  f"- IC kept at least half: {ok(h['ic']['passed'])} — holdout {f(h['ic']['holdout'], 4)} vs 2022-2024 {f(h['ic']['recent'], 4)}.",
                  f"- Portfolio still beats the best baseline: {ok(h['portfolio']['passed'])} — {p(h['portfolio']['model'])} vs {h['portfolio']['best_baseline']} {p(h['portfolio']['baseline_annual'])}."]
    return "\n".join(lines) + "\n"


def summary(home: Path) -> str:
    """One page over the four v2 series (§7)."""
    f, p = m.fmt, m.pct
    lines = ["# ML v2 — summary", "", "| Series | §5 IC | §5 portfolio | §5 years | §5 | Holdout | Verdict |", "|---|---|---|---|---|---|---|"]
    for key in V2_KEYS:
        path = m.models_dir(home, key) / "report.json"
        if not path.exists():
            lines.append(f"| {key} | — | — | — | not run | — | — |")
            continue
        r = json.loads(path.read_text())
        t = r["pass"]
        lines.append(
            f"| {key} | {ok(t['ic']['passed'])} ({f(t['ic']['model'], 4)}, t {f(t['ic']['nw_t'], 2)}) | {ok(t['portfolio']['passed'])} ({p(t['portfolio']['model'])}) "
            f"| {ok(t['years']['passed'])} | {'PASSED' if t['passed'] else 'FAILED'} | {'run' if 'holdout_checks' in r else 'not scored'} "
            f"| {'promoted' if r['verdict']['promoted'] else 'not promoted'} |"
        )
    text = "\n".join(lines) + "\n"
    out = m.models_dir(home, "ml_v2-summary.md").parent / "ml_v2-summary.md"
    out.write_text(text)
    m.emit(stage="summary", path=str(out))
    return text


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m lab.model_v2")
    ap.add_argument("stage", choices=["summary"])
    ap.add_argument("--home", required=True)
    a = ap.parse_args(argv)
    summary(Path(a.home))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
