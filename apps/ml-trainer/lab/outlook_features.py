"""Index outlook Phase 2, step 1: the section 5 feature table for every session since 2016.

One row per index and session ``t`` (the session predicted). Every evening column is known at
the close of ``t-1``; the pre-open columns add what is known at 09:05 on ``t`` (members'
pre-market summaries and the earnings releases out by then). Labels (cc, oc, co) come from
session ``t`` itself and are never read by a feature. Each column carries a family tag (spec
section 5) and the snapshot it is available in, so the report can show each family's gain.

`python -m lab.outlook_features build --home H --events FILE [--check N]` writes
`<home>/lab/ml/outlook/features/<version>/features.parquet` and `manifest.json` (column list,
families, rows by year, missing share per column, and a hash of the data). `--check N` is the
no-lookahead test on real data: N sessions are rebuilt from the store cut at their own prior
close (and 09:05 pre-market) and compared with the full build, column by column.
"""

from __future__ import annotations

import argparse
import bisect
import datetime as dt
import hashlib
import json
import math
import os
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable

import numpy as np

from lab import outlook as ol

#: outlook-model 4 (Drive spec "new-data version" v1, reading 52): version 2 adds the after-hours
#: family (evening) and the sentiment family (Cboe SKEW, VIX futures term structure). Version 1's
#: table stays where it is: outlook-model 3, its live file and its parity test read v1.
FEATURE_VERSION = "outlook-features 2"
VERSION_DIR = "v2"
FIRST_SESSION = dt.date(2016, 1, 5)  # the lake starts 2016-01-04; a session needs its prior close
CROSS_ASSET = ("TLT", "HYG", "LQD", "GLD", "UUP", "USO")
SERIES = ("spx", "ndx", "vix", "vix9d", "vix3m", "vvix", "vxn", "vxn_fred", "baa10y", "t10y2y", "skew")
SECTORS = (
    "Information Technology",
    "Health Care",
    "Financials",
    "Consumer Discretionary",
    "Communication Services",
    "Industrials",
    "Consumer Staples",
    "Energy",
    "Utilities",
    "Real Estate",
    "Materials",
)
SECTOR_KEY = {s: s.lower().replace(" ", "_") for s in SECTORS}
GICS_2018_FROM = dt.date(2018, 9, 24)
GICS_2023_FROM = dt.date(2023, 3, 17)
PREMARKET_CUTOFF = dt.time(9, 5)
FAMILIES = ("own", "vol", "members", "cross", "calendar", "setups", "premarket", "earnings", "afterhours", "sentiment")
#: The after-hours window (reading 52): trades from 16:05 (13:05 on a half day), so the closing
#: auction's prints in the 16:00 bar are never read as after-hours trading, to 20:00.
AFTERHOURS_TO = dt.time(20, 0)
LABELS = ("cc", "oc", "co")
#: The member-free history before the members' bars (reading 6): index-level columns and the
#: official close-to-close label from here to the session before FIRST_SESSION.
HISTORY_FROM = dt.date(1990, 1, 2)
#: The FOMC/CPI/NFP table (packages/domain macro-events) starts in January 2016.
EVENTS_FROM = dt.date(2016, 1, 1)
EVENT_COLUMNS = ("cal_fomc", "cal_fomc_after", "cal_cpi", "cal_nfp")


# ---------------------------------------------------------------------------
# NYSE calendar (holidays and early closes from the exchange's rules), so calendar features
# never depend on which sessions the data happens to hold.


def _easter(y: int) -> dt.date:
    a, b, c = y % 19, y // 100, y % 100
    d, e = b // 4, b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    return dt.date(y, month, ((h + l - 7 * m + 114) % 31) + 1)


def _nth(y: int, month: int, weekday: int, n: int) -> dt.date:
    d = dt.date(y, month, 1)
    d += dt.timedelta(days=(weekday - d.weekday()) % 7)
    return d + dt.timedelta(weeks=n - 1)


def _last(y: int, month: int, weekday: int) -> dt.date:
    d = dt.date(y + (month == 12), month % 12 + 1, 1) - dt.timedelta(days=1)
    return d - dt.timedelta(days=(d.weekday() - weekday) % 7)


def _observed(d: dt.date) -> dt.date | None:
    if d.weekday() == 5:
        return None if d.month == 1 and d.day == 1 else d - dt.timedelta(days=1)
    return d + dt.timedelta(days=1) if d.weekday() == 6 else d


SPECIAL_CLOSURES = {dt.date(2018, 12, 5), dt.date(2025, 1, 9)}


def nyse_holidays(y: int) -> set[dt.date]:
    days = {
        _observed(dt.date(y, 1, 1)),
        _nth(y, 1, 0, 3),
        _nth(y, 2, 0, 3),
        _easter(y) - dt.timedelta(days=2),
        _last(y, 5, 0),
        _observed(dt.date(y, 7, 4)),
        _nth(y, 9, 0, 1),
        _nth(y, 11, 3, 4),
        _observed(dt.date(y, 12, 25)),
    }
    if y >= 2022:
        days.add(_observed(dt.date(y, 6, 19)))
    # A Saturday New Year falls back to the Friday only in some years; NYSE stays open then.
    days |= {d for d in SPECIAL_CLOSURES if d.year == y}
    return {d for d in days if d is not None}


def is_session(d: dt.date) -> bool:
    return d.weekday() < 5 and d not in nyse_holidays(d.year)


def early_close(d: dt.date) -> bool:
    """13:00 closes: July 3, the day after Thanksgiving, December 24 (when sessions)."""
    if not is_session(d):
        return False
    if d == _nth(d.year, 11, 3, 4) + dt.timedelta(days=1):
        return True
    if d.month == 12 and d.day == 24:
        return True
    return d.month == 7 and d.day == 3 and is_session(dt.date(d.year, 7, 3))


def next_session(d: dt.date) -> dt.date:
    d += dt.timedelta(days=1)
    while not is_session(d):
        d += dt.timedelta(days=1)
    return d


def prev_session(d: dt.date) -> dt.date:
    d -= dt.timedelta(days=1)
    while not is_session(d):
        d -= dt.timedelta(days=1)
    return d


def monthly_opex(y: int, month: int) -> dt.date:
    d = _nth(y, month, 4, 3)
    return d if is_session(d) else prev_session(d)


def vx_expiry(y: int, month: int) -> dt.date:
    """A monthly VIX future's final settlement date (Cboe's rule, reading 52): 30 days before the
    next month's SPX expiry Friday (that Friday moved to the session before when it is a holiday,
    as ``monthly_opex``), moved to the session before when it is a holiday itself. Real early
    ones: 2019-03-19, 2022-03-15, 2024-06-18, 2025-03-18, 2026-05-19."""
    ny, nm = (y + 1, 1) if month == 12 else (y, month + 1)
    d = monthly_opex(ny, nm) - dt.timedelta(days=30)
    return d if is_session(d) else prev_session(d)


def vx_pair(day: dt.date) -> tuple[dt.date, dt.date]:
    """The front and second monthly VIX futures on ``day``: the next two monthly expiries after
    it (a contract on its own final settlement day is no longer the front month)."""
    y, m = day.year, day.month
    if vx_expiry(y, m) <= day:
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    y2, m2 = (y + 1, 1) if m == 12 else (y, m + 1)
    return vx_expiry(y, m), vx_expiry(y2, m2)


def calendar_features(day: dt.date, events: dict[str, set[dt.date]]) -> dict[str, float]:
    """What the calendar says about session ``day`` (known long before it)."""
    prev, nxt = prev_session(day), next_session(day)
    first3 = day.month != prev.month or day.month != prev_session(prev).month or day.month != prev_session(prev_session(prev)).month
    opex = monthly_opex(day.year, day.month)
    monday = day - dt.timedelta(days=day.weekday())
    out = {f"cal_dow_{k}": float(day.weekday() == k) for k in range(5)}
    out |= {
        "cal_month_last": float(nxt.month != day.month),
        "cal_month_first3": float(first3),
        "cal_opex_day": float(day == opex),
        "cal_opex_week": float(monday <= opex <= monday + dt.timedelta(days=4)),
        "cal_fomc": float(day in events.get("FOMC", ())),
        "cal_fomc_after": float(prev in events.get("FOMC", ())),
        "cal_cpi": float(day in events.get("CPI", ())),
        "cal_nfp": float(day in events.get("NFP", ())),
        "cal_half_day": float(early_close(day)),
        "cal_after_holiday": float(any(is_session(prev + dt.timedelta(days=k)) is False and (prev + dt.timedelta(days=k)).weekday() < 5 for k in range(1, (day - prev).days))),
    }
    return out


def grid_calendar_features(grid: list[dt.date], g: int, events: dict[str, set[dt.date]]) -> dict[str, float]:
    """``calendar_features`` read from a list of sessions instead of the NYSE rules: the
    member-free history before 2016, whose sessions are the index files' weekdays. The rules
    are wrong there (Martin Luther King Day closed the market only from 1998; the closures of
    1994-04-27, 2001-09-11..14, 2004-06-11, 2007-01-02 and 2012-10-29/30 are not rules), so the
    day before and after, the first and last days of the month, the day after a closure and
    the expiry Friday (or the session before it) come from the list (owner's review of PR 714).
    Half days stay rule-based; the event columns are empty before 2016 anyway."""
    day = grid[g]
    back = [grid[g - k] if g - k >= 0 else None for k in (1, 2, 3)]
    prev = back[0] or prev_session(day)
    nxt = grid[g + 1] if g + 1 < len(grid) else next_session(day)
    first3 = any(b is None or b.month != day.month for b in back)
    third = _nth(day.year, day.month, 4, 3)
    k = bisect.bisect_right(grid, third) - 1
    opex = grid[k] if k >= 0 and grid[k].month == third.month else third
    monday = day - dt.timedelta(days=day.weekday())
    out = {f"cal_dow_{j}": float(day.weekday() == j) for j in range(5)}
    out |= {
        "cal_month_last": float(nxt.month != day.month),
        "cal_month_first3": float(first3),
        "cal_opex_day": float(day == opex),
        "cal_opex_week": float(monday <= opex <= monday + dt.timedelta(days=4)),
        "cal_fomc": float(day in events.get("FOMC", ())),
        "cal_fomc_after": float(prev in events.get("FOMC", ())),
        "cal_cpi": float(day in events.get("CPI", ())),
        "cal_nfp": float(day in events.get("NFP", ())),
        "cal_half_day": float(early_close(day)),
        "cal_after_holiday": float(any((prev + dt.timedelta(days=j)).weekday() < 5 for j in range(1, (day - prev).days))),
    }
    return out


# ---------------------------------------------------------------------------
# Inputs


@dataclass
class Inputs:
    lake: ol.Lake
    series: dict[str, dict[dt.date, float]]
    premarket: dict[dt.date, dict[str, tuple[int, float | None, float | None]]]
    etf: dict[str, dict[dt.date, float]]
    sector: dict[str, tuple[str | None, str | None, str | None]]  # id -> (now, before 2023, before 2018)
    # id, day, session, at, source, confidence; None when built without earnings (--no-earnings)
    earnings: list[tuple[str, dt.date, str, dt.datetime | None, str, str]] | None
    events: dict[str, set[dt.date]] = field(default_factory=dict)
    # Publishers' rows dated on a day the NYSE was closed, left out by ol.load_series.
    closed_rows: dict[str, list[dt.date]] = field(default_factory=dict)
    # Members' after-hours on each day: symbol -> (bars, last price by 20:00, trades) (reading 52).
    afterhours: dict[dt.date, dict[str, tuple[int, float | None, int]]] = field(default_factory=dict)
    # VIX futures per settlement day: each monthly contract's settlement by its final settlement date.
    vx: dict[dt.date, dict[dt.date, float]] = field(default_factory=dict)


def filed_counts_only(lake: ol.Lake) -> ol.Lake:
    """A member has no share count, so no weight, before its first count was filed.

    Phase 1 carries a company's first count back to its earlier days ("backfilled"), which
    reads a filing from after the day; a build cut at a prior close then sees a different
    weight (the Mac's real-data check, 2026-12-18: BKR 2019-2020, TEAM 2021, AVGO 2016).
    The feature table and its labels leave such days without the member instead, which keeps
    every year's rebuild check passing. Estimates and stale or weighted counts are unchanged."""
    SH = lake.SH.copy()
    SH[lake.SRC == ol.SRC_BACKFILLED] = np.nan
    return replace(lake, SH=SH)


def context_closes(conn: Any) -> list[tuple[str, dt.date, float]]:
    """The cross-asset context tickers' daily closes (lab.context_symbol) from DATA_FROM.

    A live run's come from the source settled for it (``lab.outlook_source``); else lab.bar unless
    ``outlook_bar_source: market_store`` (N819): the outlook never follows ``bar_source``."""
    from lab import bars as lb  # noqa: PLC0415
    from lab import outlook_source

    run = outlook_source.current()
    if run is not None and run.source == "market_store":
        return run.context
    settings = lb.load_settings() if run is None else None
    if settings is None or settings.source_for("outlook") != "market_store":
        return conn.execute(
            "select c.symbol, b.day, b.close from lab.context_symbol c join lab.bar b on b.instrument_id = c.instrument_id "
            "and b.bar_size = '1d' where c.symbol = any(%s) and b.day >= %s::date",
            (list(CROSS_ASSET), ol.DATA_FROM),
        ).fetchall()
    ids = dict(conn.execute(
        "select instrument_id::text, symbol from lab.context_symbol where symbol = any(%s)", (list(CROSS_ASSET),)
    ).fetchall())
    if not ids:
        return []
    source, store_conn = lb.open_source("outlook", conn, settings)
    try:
        rows = lb.read_lab_shape(source, "live", lb.lab_refs(conn, sorted(ids)), ol.DATA_FROM, lb.sources.ny_today(), ("day", "close"),
                                 grant=lb.live_grant(settings.outlook_bar_source))
    finally:
        if store_conn is not None:
            store_conn.close()
    return [(ids[i], d, c) for i, d, c in rows]


def load_inputs(
    conn: Any,
    events: dict[str, set[dt.date]],
    through: dt.date | None = None,
    next_day: dt.date | None = None,
    *,
    quotes: bool = False,
    earnings: bool = True,
    correct: Callable[..., None] | None = None,
) -> Inputs:
    """Everything the build reads from the companion's store, cut at ``through`` when given
    (and the pre-market summaries at ``next_day``, the session the cut build is for).

    History is built from the publishers' rows only (``quotes`` off): a day held only as the
    app's quote is a missing close here, and the columns that would span it stay empty. The
    live run (Phase 2 step 6) reads its newest close the way the Phase 1 live run does:
    publisher, else the app's quote, else the rebuilt close, marked on the record (reading 11).

    Earnings come from ``lab.earnings_release``; a store without it stops the build unless
    ``earnings`` is off, and then the earnings columns are empty, never zero. ``correct`` puts
    corrected member bars in the lake (``ol.load_lake``; ``outlook_inputs.load_inputs``)."""
    lake = filed_counts_only(ol.load_lake(conn, str(through) if through else None, next_day=next_day, **({"correct": correct} if correct else {})))
    closed: dict[str, list[dt.date]] = {}
    series = ol.load_series(conn, SERIES, quotes=quotes, closed=closed)
    premarket = ol.load_premarket(conn, str(next_day or through) if (next_day or through) else None)
    etf: dict[str, dict[dt.date, float]] = {s: {} for s in CROSS_ASSET}
    for sym, d, c in context_closes(conn):
        etf[sym][d] = float(c)
    sector = {
        i: (a, b, c)
        for i, a, b, c in conn.execute(
            "select instrument_id::text, sector, sector_before_2023, sector_before_2018 from lab.ml_instrument"
        ).fetchall()
    }
    rows: list[tuple[str, dt.date, str, dt.datetime | None, str, str]] | None = None
    if earnings:
        if not conn.execute("select to_regclass('lab.earnings_release') is not null").fetchone()[0]:
            raise SystemExit("lab.earnings_release is missing: run `tm-companion lab-earnings fetch` first, or build with --no-earnings")
        rows = [
            (i, d, s, at, src, conf)
            for i, d, s, at, src, conf in conn.execute(
                "select instrument_id::text, day, session, announced_at, source, confidence from lab.earnings_release"
            ).fetchall()
        ]
        if not rows:
            raise SystemExit("lab.earnings_release is empty: run `tm-companion lab-earnings fetch` first, or build with --no-earnings")
        if through is not None:
            rows = [r for r in rows if r[1] <= (next_day or through)]
    if through is not None:
        series = {k: {d: v for d, v in s.items() if d <= through} for k, s in series.items()}
        etf = {k: {d: v for d, v in s.items() if d <= through} for k, s in etf.items()}
    # After-hours and VIX futures are of the prior close's own day and before: cut at ``through``.
    # A one-session build (live, the no-lookahead check) needs only its 20 sessions before.
    since = str(through - dt.timedelta(days=60)) if (through and next_day) else None
    afterhours = ol.load_afterhours(conn, str(through) if through else None, since=since)
    vx = ol.load_vx(conn, str(through) if through else None)
    return Inputs(lake, series, premarket, etf, sector, rows, events, closed, afterhours, vx)


# ---------------------------------------------------------------------------
# Small array helpers (all backward-looking: value at l reads l and before)


def _aligned(values: dict[dt.date, float], dates: list[dt.date]) -> np.ndarray:
    return np.array([values.get(d, np.nan) for d in dates], dtype=float)


def _ret(p: np.ndarray, n: int) -> np.ndarray:
    out = np.full(len(p), np.nan)
    out[n:] = p[n:] / p[:-n] - 1
    return out


def _mean(p: np.ndarray, n: int) -> np.ndarray:
    """Mean of the last ``n`` values; NaN only where that window has a missing value."""
    out = np.full(len(p), np.nan)
    if len(p) >= n:
        fin = np.isfinite(p)
        c = np.cumsum(np.r_[0.0, np.where(fin, p, 0.0)])
        k = np.cumsum(np.r_[0, fin.astype(int)])
        full = (k[n:] - k[:-n]) == n
        out[n - 1 :] = np.where(full, (c[n:] - c[:-n]) / n, np.nan)
    return out


def _std(x: np.ndarray, n: int) -> np.ndarray:
    out = np.full(len(x), np.nan)
    if len(x) >= n:
        w = np.lib.stride_tricks.sliding_window_view(x, n)
        out[n - 1 :] = w.std(axis=1, ddof=1)
    return out


def _streak(p: np.ndarray) -> np.ndarray:
    """Up days (+) or down days (-, a flat day counts as down) in a row. A missing close
    leaves the streak unknown there and it starts again after it."""
    out = np.full(len(p), np.nan)
    for k in range(1, len(p)):
        if not (np.isfinite(p[k]) and np.isfinite(p[k - 1])):
            continue
        up = p[k] > p[k - 1]
        prev = out[k - 1] if np.isfinite(out[k - 1]) else 0.0
        out[k] = (prev + 1 if prev > 0 else 1) if up else (prev - 1 if prev < 0 else -1)
    return out


def _rsi_rows(C: np.ndarray, n: int, restart: bool = False) -> np.ndarray:
    """Wilder's RSI per row. A member's missing days are skipped (its finite closes read as
    consecutive); with ``restart`` (the index's own closes on the session grid) a missing close
    ends the series and the RSI starts again after it, so no change spans two sessions."""
    N, T = C.shape
    out = np.full((N, T), np.nan)
    last = np.full(N, np.nan)
    a = np.zeros(N)
    b = np.zeros(N)
    steps = np.zeros(N, int)
    for t in range(T):
        c = C[:, t]
        ok = np.isfinite(c)
        if restart:
            last = np.where(ok, last, np.nan)
            steps = np.where(ok, steps, 0)
            a = np.where(ok, a, 0.0)
            b = np.where(ok, b, 0.0)
        has = ok & np.isfinite(last)
        d = np.where(has, c - np.nan_to_num(last), 0.0)
        up, dn = np.maximum(d, 0), np.maximum(-d, 0)
        steps = steps + has
        seed = has & (steps <= n)
        a = np.where(seed, a + up / n, np.where(has, (a * (n - 1) + up) / n, a))
        b = np.where(seed, b + dn / n, np.where(has, (b * (n - 1) + dn) / n, b))
        ready = has & (steps >= n)
        val = np.where(a + b > 0, 100 * a / np.where(a + b > 0, a + b, 1), 50.0)
        out[ready, t] = val[ready]
        last = np.where(ok, c, last)
    return out


def _lagged(obs: dict[dt.date, float], dates: list[dt.date], sessions: int = 20) -> tuple[np.ndarray, np.ndarray]:
    """A daily FRED series as usable at each close of ``dates`` (consecutive sessions): the
    observation dated the session before (``ol.fred_as_of``, reading 5; on a bond-market holiday
    the last one published) and its change over ``sessions`` observations; empty where that
    observation is not held."""
    level = np.full(len(dates), np.nan)
    change = np.full(len(dates), np.nan)
    if not obs:
        return level, change
    keys = sorted(obs)
    pos = {d: k for k, d in enumerate(keys)}
    vals = np.array([obs[k] for k in keys])
    for l in range(1, len(dates)):
        k = ol.fred_index(keys, pos, dates[l - 1])
        if k is None:
            continue
        level[l] = vals[k]
        if k >= sessions:
            change[l] = vals[k] - vals[k - sessions]
    return level, change


# ---------------------------------------------------------------------------
# The build


@dataclass
class Built:
    days: list[dt.date]
    columns: dict[str, dict[str, np.ndarray]]  # index -> column -> values per session
    families: dict[str, tuple[str, str]]  # column -> (family, snapshot: close|preopen)


#: Inputs the ``--check`` rebuild does not cut at the prior close, so it cannot see hindsight
#: in them (owner's review of PR 709). Each is point in time by construction or noted here.
NOT_CUT_BY_CHECK = (
    "share counts: clean_counts compares each count with its neighbours, including later filings; "
    "dated estimates are joined by straight lines between fixed points, some after the day (weight "
    "per year below); a member has no weight before its first filed count (members_before_first_count)",
    "earnings releases: the whole table is read; a release counts only from its own time, but the "
    "table's coverage (members found, foreign dates checked by hand in 2026) is today's",
    "sectors: a member without a recorded earlier sector falls back to today's sector",
    "membership: index changes as recorded today (point-in-time lists, reading 16/27)",
)


def _year_of(days: list[dt.date]) -> np.ndarray:
    return np.array([d.year for d in days])


def model4_inputs(inp: Inputs, built: Built) -> dict[str, Any]:
    """What the manifest says about version 2's new inputs (reading 52): sessions per year with and
    without the members' after-hours, median after-hours coverage by index weight per year
    (coverage grows over the years, so a model reading ``ah_coverage`` may read the year: the CV
    report says whether any does), and the SKEW and VIX futures' first day and sessions missing
    per year from it."""
    out: dict[str, Any] = {}
    for index in ol.INDEXES:
        c = built.columns[index]
        yrs = _year_of(built.days)
        cov = np.asarray(c.get("ah_coverage", np.full(len(built.days), np.nan)), float)
        per: dict[str, Any] = {}
        for y in sorted(set(yrs.tolist())):
            k = yrs == y
            ok = np.isfinite(cov[k])
            per[str(y)] = {
                "sessions": int(k.sum()),
                "without_afterhours": int((~ok).sum()),
                "median_coverage_pct": round(100 * float(np.median(cov[k][ok])), 2) if ok.any() else None,
            }
        out[f"afterhours_{index}"] = per
    S = index_series(inp)
    gyr = _year_of(S.grid)
    vx_held = np.array([_vx_at(inp.vx, S.grid, g) is not None for g in range(len(S.grid))])
    for name, held in (("skew", np.isfinite(S.V["skew"])), ("vx_front_and_second", vx_held)):
        fin = np.flatnonzero(held)
        if not len(fin):
            out[name] = "not held"
            continue
        live = (np.arange(len(S.grid)) >= fin[0]) & (gyr >= FIRST_SESSION.year)
        out[name] = {
            "first_day": str(S.grid[fin[0]]),
            "missing_sessions_by_year": {str(y): int((~held & live & (gyr == y)).sum()) for y in sorted(set(gyr[live].tolist()))},
        }
    return out


#: The freezes a column must be in hand by (reading 38): the evening at 21:30 on the day of the
#: value, the pre-open at 09:10 on the next session.
FREEZE_EVENING = dt.time(21, 30)
#: The evening's releases count when out by 21:25, the time the live evening refresh starts from
#: (companion EVENING_REFRESH_AFTER_OPEN_MIN): one cut on both sides, as the pre-open's 09:05.
EVENING_RELEASE_CUT = dt.time(21, 25)
HALF_DAY_CLOSE = dt.time(13, 0)
FREEZE_PREOPEN = dt.time(9, 10)


# The live arrival log's first day (companion ARRIVAL_LOG_FROM): days before it were loaded by
# backfills, never seen as they were posted.
AVAILABILITY_FROM = dt.date(2026, 12, 21)


def availability(conn: Any) -> dict[str, Any]:
    """When this computer first held each day's SKEW, VIX futures and after-hours (reading 52):
    only days from ``AVAILABILITY_FROM`` (the arrival log's first live day) first seen within three
    days of their date count (a backfill's first_seen is the fetch time, not the posting time, and
    a backfill run within three days of a date would otherwise count as seen live). Per input, how
    many such days and the share in hand by the evening freeze (21:30 that day) and by the
    pre-open freeze (09:10 the next session)."""
    tz = _ny()
    out: dict[str, Any] = {}
    queries = {
        "skew": "select day, first_seen from lab.index_series where series = 'skew'",
        "vx_settlement": "select day, min(first_seen) from lab.vx_settlement group by day",
        "afterhours": "select day, fetched_at from lab.afterhours_day",
    }
    for name, q in queries.items():
        table = {"skew": "lab.index_series", "vx_settlement": "lab.vx_settlement", "afterhours": "lab.afterhours_day"}[name]
        if not conn.execute("select to_regclass(%s) is not null", (table,)).fetchone()[0]:
            out[name] = "not held"
            continue
        seen = []
        for d, at in conn.execute(q).fetchall():
            local = at.astimezone(tz)
            if d >= AVAILABILITY_FROM and (local.date() - d).days <= 3:
                seen.append((d, local))
        evening = sum(1 for d, at in seen if at <= dt.datetime.combine(d, FREEZE_EVENING, tz))
        preopen = sum(1 for d, at in seen if at <= dt.datetime.combine(next_session(d), FREEZE_PREOPEN, tz))
        out[name] = {
            "days_seen_live": len(seen),
            "in_hand_by_2130_pct": round(100 * evening / len(seen), 1) if seen else None,
            "in_hand_by_0910_next_pct": round(100 * preopen / len(seen), 1) if seen else None,
        }
    return out


def describe(inp: Inputs, built: Built) -> dict[str, Any]:
    """What the manifest says about the inputs behind the table (owner's review of PR 709)."""
    lake = inp.lake
    dates = lake.dates
    yr = _year_of(dates)
    years = sorted(set(yr.tolist()))
    S = index_series(inp)
    gyr = _year_of(S.grid)
    out: dict[str, Any] = {"not_cut_by_check": list(NOT_CUT_BY_CHECK)}
    # 1. Sessions of the grid without a publisher's value, per year, from each series' first value.
    gaps: dict[str, dict[str, int]] = {}
    for name, arr in (("spx", S.P["spx"]), ("ndx", S.P["ndx"]), ("vix", S.V["vix"]), ("vxn", S.vxn)):
        fin = np.flatnonzero(np.isfinite(arr))
        if not len(fin):
            continue
        live = np.arange(len(arr)) >= fin[0]
        gaps[name] = {str(y): int((~np.isfinite(arr) & live & (gyr == y)).sum()) for y in sorted(set(gyr[live].tolist()))}
    out["missing_official_sessions"] = gaps
    out["model4_inputs"] = model4_inputs(inp, built)
    # Publishers' rows dated on a day the NYSE was closed (weekends always, from 2016 the NYSE
    # calendar's holidays too): left out when the series are loaded, so no reader sees them.
    out["official_rows_on_closed_days"] = {
        name: sorted(str(d) for d in set(inp.closed_rows.get(name, ())) | {d for d in inp.series.get(name, {}) if ol.closed_day(d)})
        for name in SERIES
        if name not in ol.BOND_SERIES
    }
    # Before 2016, weekdays with a close in one of the two index files only (owner's re-review of
    # PR 715): sessions or not, by the rule of index_grid.
    spx_d = {d for d in inp.series.get("spx", {}) if d < ol.NYSE_CALENDAR_FROM}
    ndx_d = {d for d in inp.series.get("ndx", {}) if d < ol.NYSE_CALENDAR_FROM}
    both_from = max(min(spx_d, default=ol.NYSE_CALENDAR_FROM), min(ndx_d, default=ol.NYSE_CALENDAR_FROM))
    ndx_alone = {d for d in ndx_d - spx_d if d >= both_from and d.weekday() < 5} | {
        d for d in inp.closed_rows.get("ndx", ()) if both_from <= d < ol.NYSE_CALENDAR_FROM and d.weekday() < 5
    }
    out["one_index_weekdays_before_2016"] = {
        "spx_only_sessions": sorted(str(d) for d in spx_d - ndx_d if d >= both_from and d.weekday() < 5),
        "ndx_only_sessions": sorted(str(d) for d in ndx_alone if d in ol.SESSIONS_WITHOUT_SPX_BEFORE_2016),
        "ndx_only_not_sessions": sorted(str(d) for d in ndx_alone if d not in ol.SESSIONS_WITHOUT_SPX_BEFORE_2016),
    }
    out["events_note"] = (
        "cal_fomc holds scheduled FOMC meetings only (the unscheduled 2020-03-03 and 2020-03-15 cuts are "
        "left out). cal_cpi and cal_nfp are the days the releases came out, as recorded; they were not "
        "checked against the schedules published in advance (owner's re-review of PR 709)."
    )
    out["grid_note"] = (
        "Before 2016 the grid is the S&P 500 file's weekdays plus 1999-12-31 (the Nasdaq-100 alone has a close; "
        "S&P 500 and VIX left missing); the Nasdaq-100 rows of the holidays 1998-07-03 and 2001-01-01 are left "
        "out as closed-day rows (one_index_weekdays_before_2016 lists every weekday with one index alone). A day "
        "missing from the S&P 500 file cannot show there, and the history's calendar columns (day after a closure, first and last days "
        "of the month, expiry day and week) are read from that list of sessions, not the NYSE rules; "
        "half days stay rule-based. From 2016 the NYSE calendar adds every session."
    )
    # 2. Weight resting on share counts that are not as filed, and the label checks.
    lagged = np.zeros_like(lake.SRC)
    lagged[:, 1:] = lake.SRC[:, :-1]
    P = ol.member_returns(lake.C, lake.R)
    sources: dict[str, Any] = {}
    labels: dict[str, Any] = {}
    coverage: dict[str, Any] = {}
    by_id: dict[str, set[tuple[int, str]]] = {}
    for iid, d, _s, _at, src, _c in inp.earnings or []:
        by_id.setdefault(iid, set()).add((d.year, src))
    for index in ol.INDEXES:
        W = ol.weights(lake, index, prior_only=True)
        live = W.sum(0) > 0
        sources[index] = {
            str(y): {name: round(100 * float((W[:, (yr == y) & live] * (lagged[:, (yr == y) & live] == code)).sum(0).mean()), 2)
                     for name, code in ol.SOURCE_NAMES if code not in (ol.SRC_FILED, ol.SRC_NONE)}
            for y in years if ((yr == y) & live).any()
        }
        px = inp.series.get(index, {})
        official = np.array([np.nan] + [px[b] / px[a] - 1 if a in px and b in px else np.nan for a, b in zip(dates[:-1], dates[1:])])
        rebuilt = (W * P).sum(0)
        cols = built.columns[index]
        bidx = {d: k for k, d in enumerate(built.days)}
        chained = np.full(len(dates), np.nan)
        for t, d in enumerate(dates):
            k = bidx.get(d)
            if k is not None:
                chained[t] = (1 + cols["label_co"][k]) * (1 + cols["label_oc"][k]) - 1
        rows = []
        for y in years:
            row: dict[str, Any] = {"year": int(y)}
            for name, x in (("prior_weights_close_to_close", rebuilt), ("overnight_times_session", chained)):
                k = (yr == y) & np.isfinite(official) & np.isfinite(x) & live
                if k.sum() < 20:
                    continue
                a, b = x[k], official[k]
                c = float(np.corrcoef(a, b)[0, 1])
                agree = float(((a > 0) == (b > 0)).mean())
                row[name] = {"days": int(k.sum()), "correlation": round(c, 4), "agreement": round(100 * agree, 1),
                             "passes": bool(c >= 0.995 and agree >= 0.97)}
            rows.append(row)
        labels[index] = rows
        if inp.earnings is not None:
            ids = lake.ids
            cov = {}
            for y in years:
                cols_y = np.flatnonzero((yr == y) & live)
                if not len(cols_y):
                    continue
                entry = {}
                for name, pick in (("any", None), ("edgar_8k", "edgar_8k"), ("foreign", "foreign")):
                    has = np.array([any(yy == y and (pick is None or src == pick) for yy, src in by_id.get(i, ())) for i in ids])
                    entry[name] = round(100 * float((W[:, cols_y] * has[:, None]).sum(0).mean()), 2)
                cov[str(y)] = entry
            coverage[index] = cov
    out["share_count_weight_not_filed_pct"] = sources
    # Members left without weight before their first filed count (filed_counts_only).
    before: dict[str, Any] = {}
    for index in ol.INDEXES:
        M = lake.member[index]
        gone = M & (lagged == ol.SRC_BACKFILLED)
        per_year = {}
        for y in years:
            cols_y = yr == y
            if not gone[:, cols_y].any():
                continue
            rows_y = np.flatnonzero(gone[:, cols_y].any(1))
            per_year[str(y)] = {
                "members": sorted(lake.symbol[k] for k in rows_y),
                "member_days": int(gone[:, cols_y].sum()),
            }
        before[index] = per_year
    out["members_before_first_count"] = before
    # Member-days whose weight rests on an estimate carried back before the filing of its first
    # point (owner's review of PR 716: should be none). The weight on a day uses the count of the
    # session before, in force from the day after the filing.
    day_no = np.array(dates, dtype="datetime64[D]")
    carried: dict[str, dict[str, int]] = {}
    for index in ol.INDEXES:
        M = lake.member[index]
        per: dict[str, int] = {}
        for k in range(M.shape[0]):
            pts = ol.ESTIMATED_COUNTS.get(lake.symbol[k])
            if not pts or not M[k].any():
                continue
            first = np.datetime64(min(d for d, *_ in pts), "D")
            used = M[k, 1:] & (lake.SRC[k, :-1] == ol.SRC_ESTIMATE) & (day_no[:-1] <= first)
            if used.any():
                per[lake.symbol[k]] = int(used.sum())
        carried[index] = per
    out["member_days_on_carried_back_estimates"] = carried
    out["label_check"] = labels
    if inp.earnings is None:
        out["earnings"] = "left out (--no-earnings): earnings columns are empty"
    else:
        counts: dict[str, int] = {}
        null_at: dict[str, int] = {}
        for _i, _d, session, at, src, conf in inp.earnings:
            key = f"{src}/{conf}/{session}"
            counts[key] = counts.get(key, 0) + 1
            if at is None:
                null_at[f"{src}/{session}"] = null_at.get(f"{src}/{session}", 0) + 1
        out["earnings"] = {
            "rows": len(inp.earnings),
            "by_source_confidence_session": dict(sorted(counts.items())),
            "without_time_by_source_session": dict(sorted(null_at.items())),
            "member_weight_with_a_release_in_year_pct": coverage,
        }
    return out


def _sector_of(inp: Inputs, ids: list[str]) -> list[tuple[str | None, str | None, str | None]]:
    return [inp.sector.get(i, (None, None, None)) for i in ids]


def index_grid(inp: Inputs) -> list[dt.date]:
    """The session grid of the index-level series: every session with an official S&P 500 or
    Nasdaq-100 close (the history from 1990; before 2016 by the rule below) and every day of the members' bars. The index, volatility,
    credit and cross-asset columns read this grid, so their 200-day and 60-day windows are
    full from the first session of 2016 instead of filling up from the members' first bar."""
    lake_days = inp.lake.dates
    # From 2016 the grid is NYSE sessions only: a publisher's row on a closed day (Cboe's SPX
    # file held Sunday 2026-12-06, a copy of Friday's close; Mac, 2026-12-18) is not a session.
    # The rows are left out when loaded (ol.load_series); this keeps an Inputs built by hand right too.
    # Before 2016 the sessions are the S&P 500 file's weekdays plus the sessions it lacks, named
    # (1999-12-31: a Nasdaq-100 close and none for the S&P 500 or the VIX); a weekday with a
    # Nasdaq-100 row alone is otherwise not a session (1998-07-03 and 2001-01-01 were holidays
    # with a repeated close; Mac, 2026-12-19). The manifest lists every one-index weekday.
    official = {d for d in inp.series.get("spx", {}) if not ol.closed_day(d)} | {
        d
        for d in inp.series.get("ndx", {})
        if not ol.closed_day(d) and (d >= ol.NYSE_CALENDAR_FROM or d in ol.SESSIONS_WITHOUT_SPX_BEFORE_2016)
    }
    days = official | set(lake_days)
    if lake_days:
        # From the members' first bar on, the NYSE calendar also says which sessions there were,
        # so a session missing from every source still shows as a gap.
        d, last = max(FIRST_SESSION - dt.timedelta(days=1), lake_days[0]), lake_days[-1]
        while d <= last:
            if is_session(d):
                days.add(d)
            d += dt.timedelta(days=1)
    return sorted(days)


@dataclass
class IndexSeries:
    """Index-level series on ``grid`` (each value as of that day's close)."""

    grid: list[dt.date]
    at: dict[dt.date, int]
    P: dict[str, np.ndarray]  # spx, ndx official closes (raw)
    V: dict[str, np.ndarray]  # vix, vix9d, vix3m, vvix, skew
    vxn: np.ndarray
    baa: np.ndarray
    baa20: np.ndarray
    t10: np.ndarray
    t10_20: np.ndarray
    etf_r: dict[str, tuple[np.ndarray, np.ndarray]]


def index_series(inp: Inputs) -> IndexSeries:
    grid = index_grid(inp)
    vxn = _aligned(inp.series.get("vxn", {}), grid)
    vxn = np.where(np.isfinite(vxn), vxn, _aligned(inp.series.get("vxn_fred", {}), grid))
    baa, baa20 = _lagged(inp.series.get("baa10y", {}), grid)
    t10, t10_20 = _lagged(inp.series.get("t10y2y", {}), grid)
    return IndexSeries(
        grid,
        {d: g for g, d in enumerate(grid)},
        {k: _aligned(inp.series.get(k, {}), grid) for k in ("spx", "ndx")},
        {k: _aligned(inp.series.get(k, {}), grid) for k in ("vix", "vix9d", "vix3m", "vvix", "skew")},
        vxn,
        baa,
        baa20,
        t10,
        t10_20,
        {s: (_ret(_aligned(inp.etf[s], grid), 1), _ret(_aligned(inp.etf[s], grid), 5)) for s in CROSS_ASSET},
    )


def index_columns(s: IndexSeries, index: str, rows: list[int], events: dict[str, set[dt.date]]) -> dict[str, tuple[str, np.ndarray]]:
    """The member-free columns (own index, volatility, cross-asset, calendar) of the sessions
    ``s.grid[g]`` for g in ``rows``, each read at the prior session's close ``s.grid[g - 1]``.
    One definition for the 2016+ table and the history before it (reading 6)."""
    other = "ndx" if index == "spx" else "spx"
    # The publishers' closes as held: a session without one leaves every column that would
    # span it empty (a return never silently covers two sessions).
    p, q = s.P[index], s.P[other]
    n_grid = len(s.grid)
    rsi2, rsi14 = _rsi_rows(p[None, :], 2, restart=True)[0], _rsi_rows(p[None, :], 14, restart=True)[0]
    lr = np.full(n_grid, np.nan)
    lr[1:] = np.log(p[1:] / p[:-1])
    rv5, rv20 = _std(lr, 5), _std(lr, 20)
    spread5 = _ret(s.P["ndx"], 5) - _ret(s.P["spx"], 5)
    streak = _streak(p)
    rets = {n: _ret(p, n) for n in (1, 2, 5, 10, 20, 60)}
    smas = {n: p / _mean(p, n) - 1 for n in (10, 20, 50, 200)}
    other_r = {n: _ret(q, n) for n in (1, 5)}
    vix = s.V["vix"]
    vix_ma20 = _mean(vix, 20)
    L = np.array(rows, dtype=int) - 1
    ok = L >= 0
    Lc = np.where(ok, L, 0)

    def at(a: np.ndarray, back: int = 0) -> np.ndarray:
        j = Lc - back
        return np.where(ok & (j >= 0), a[np.maximum(j, 0)], np.nan)

    out: dict[str, tuple[str, np.ndarray]] = {}
    for n, r in rets.items():
        out[f"own_ret_{n}"] = ("own", at(r))
    for n, sm in smas.items():
        out[f"own_sma_dist_{n}"] = ("own", at(sm))
    out["own_rsi2"] = ("own", at(rsi2))
    out["own_rsi14"] = ("own", at(rsi14))
    out["own_rv5"] = ("own", at(rv5))
    out["own_rv20"] = ("own", at(rv20))
    out["own_streak"] = ("own", at(streak))
    out["own_other_ret_1"] = ("own", at(other_r[1]))
    out["own_other_ret_5"] = ("own", at(other_r[5]))
    out["own_ndx_spx_spread_5"] = ("own", at(spread5))
    with np.errstate(all="ignore"):
        out["vol_vix"] = ("vol", at(vix))
        out["vol_vix_chg_1"] = ("vol", at(vix) / at(vix, 1) - 1)
        out["vol_vix_chg_5"] = ("vol", at(vix) / at(vix, 5) - 1)
        out["vol_vix_vs_ma20"] = ("vol", at(vix) / at(vix_ma20) - 1)
        out["vol_vix9d_ratio"] = ("vol", at(s.V["vix9d"]) / at(vix))
        out["vol_vix3m_ratio"] = ("vol", at(vix) / at(s.V["vix3m"]))
        out["vol_vvix"] = ("vol", at(s.V["vvix"]))
        out["vol_vxn"] = ("vol", at(s.vxn))
        out["vol_vxn_vix_ratio"] = ("vol", at(s.vxn) / at(vix))
        for e in CROSS_ASSET:
            out[f"x_{e.lower()}_1"] = ("cross", at(s.etf_r[e][0]))
            out[f"x_{e.lower()}_5"] = ("cross", at(s.etf_r[e][1]))
        out["x_hyg_minus_lqd_5"] = ("cross", at(s.etf_r["HYG"][1]) - at(s.etf_r["LQD"][1]))
    out["x_baa10y"] = ("cross", at(s.baa))
    out["x_baa10y_chg_20"] = ("cross", at(s.baa20))
    out["x_t10y2y"] = ("cross", at(s.t10))
    out["x_t10y2y_chg_20"] = ("cross", at(s.t10_20))
    # Before 2016 the sessions are the S&P 500 file's own days, not the NYSE rules.
    cal = [
        grid_calendar_features(s.grid, g, events) if s.grid[g] < ol.NYSE_CALENDAR_FROM else calendar_features(s.grid[g], events)
        for g in rows
    ]
    for k in cal[0] if cal else ():
        v = np.array([c[k] for c in cal], dtype=float)
        if k in EVENT_COLUMNS:
            # The FOMC/CPI/NFP table starts in 2016: before it, the day is unknown, not "no event".
            v = np.where(np.array([s.grid[g] for g in rows]) >= EVENTS_FROM, v, np.nan)
        out[k] = ("calendar", v)
    return out


def build(inp: Inputs, first: dt.date = FIRST_SESSION, only: dt.date | None = None) -> Built:
    """Every feature and label for each session from ``first`` (or the session ``only``)."""
    lake = inp.lake
    dates = lake.dates
    T = len(dates)
    C, O, R = lake.C, lake.O, lake.R
    idx_t = [t for t in range(1, T) if dates[t] >= first and (only is None or dates[t] == only)]
    days = [dates[t] for t in idx_t]
    fam: dict[str, tuple[str, str]] = {}
    out: dict[str, dict[str, np.ndarray]] = {}

    # Index and volatility series on the official history grid (rows on other days are ignored).
    S = index_series(inp)
    g_rows = [S.at[dates[t]] for t in idx_t]
    rsi_member = {n: _rsi_rows(C, n) for n in (2,)}
    member_r1 = np.full_like(C, np.nan)
    member_r1[:, 1:] = C[:, 1:] / C[:, :-1] - 1
    fin = np.isfinite(C)
    cs = np.cumsum(np.nan_to_num(C), 1)
    cn = np.cumsum(fin, 1)

    def ma_full(n: int) -> tuple[np.ndarray, np.ndarray]:
        ma = np.full_like(C, np.nan)
        full = np.zeros_like(fin)
        if T > n:
            ma[:, n:] = (cs[:, n:] - cs[:, :-n]) / n
            full[:, n:] = (cn[:, n:] - cn[:, :-n]) == n
        return ma, full

    ma50, full50 = ma_full(50)
    ma200, full200 = ma_full(200)
    win = 252
    if T >= win:
        view = np.lib.stride_tricks.sliding_window_view(np.where(fin, C, np.nan), win, axis=1)
        with np.errstate(all="ignore"), _quiet():
            hi = np.full_like(C, np.nan)
            lo = np.full_like(C, np.nan)
            hi[:, win - 1 :] = np.nanmax(view, axis=2)
            lo[:, win - 1 :] = np.nanmin(view, axis=2)
            cnt = np.zeros_like(C)
            cnt[:, win - 1 :] = np.isfinite(view).sum(axis=2)
    else:
        hi = lo = np.full_like(C, np.nan)
        cnt = np.zeros_like(C)
    sectors = _sector_of(inp, lake.ids)
    by_day: dict[dt.date, list[tuple[int, str, dt.datetime | None, str, str]]] = {}
    row_of = {i: k for k, i in enumerate(lake.ids)}
    for iid, d, session, at, src, conf in inp.earnings or []:
        if iid in row_of:
            by_day.setdefault(d, []).append((row_of[iid], session, at, src, conf))
    by_conf = {d: [e for e in es if e[3] != "foreign" or e[4] == "confirmed"] for d, es in by_day.items()}
    event_days = set().union(*inp.events.values()) if inp.events else set()

    for index in ol.INDEXES:
        W = ol.weights(lake, index, prior_only=True)
        raw = S.P[index]
        cols: dict[str, list[float]] = {}

        def put(name: str, family: str, snapshot: str, value: float) -> None:
            fam[name] = (family, snapshot)
            cols.setdefault(name, []).append(float(value))

        icols = index_columns(S, index, g_rows, inp.events)
        br = ol.breadth(lake, index)
        prior_table = ol.prior_close_table(
            inp.series.get(index, {}), inp.series.get("vix", {}), inp.series.get("baa10y", {}), dict(zip(dates, br.tolist())), grid=S.grid
        )
        # Members' pre-market activity (weighted trade count by 09:05) on each session that any
        # row needs, its own day and the 20 before, so a one-session build sees the same history.
        act = np.full(T, np.nan)
        # The same for the after-hours of each row's prior close (weighted trade count, reading 52).
        ah_act = np.full(T, np.nan)
        for t2 in sorted({u for t in idx_t for u in range(max(1, t - 20), t + 1)}):
            pm2 = inp.premarket.get(dates[t2])
            rows2 = np.flatnonzero(lake.member[index][:, t2] & (W[:, t2] > 0))
            if pm2 is not None:
                act[t2] = float(sum(W[k, t2] * pm2.get(lake.symbol_on(k, t2), (0, None, None))[0] for k in rows2))
            ah2 = inp.afterhours.get(dates[t2 - 1])
            if ah2 is not None:
                ah_act[t2] = float(sum(W[k, t2] * ah2.get(lake.symbol_on(k, t2 - 1), (0, None, 0))[2] for k in rows2))

        for k_row, t in enumerate(idx_t):
            l = t - 1
            day = dates[t]
            members = np.flatnonzero(lake.member[index][:, t] & (W[:, t] > 0))
            w = W[members, t]
            # 1-2. Own index, the other one and volatility (member-free, official history grid).
            for name, (family, values) in icols.items():
                if family in ("own", "vol"):
                    put(name, family, "close", values[k_row])
            prev_members = np.flatnonzero(lake.member[index][:, l] & (W[:, l] > 0))
            g = O[prev_members, l] / C[prev_members, l - 1] - 1 if l >= 1 else np.array([])
            gw = W[prev_members, l]
            okg = np.isfinite(g)
            put("own_gap_prior_open", "own", "close", float((gw[okg] * g[okg]).sum() / gw[okg].sum()) if okg.any() and gw[okg].sum() > 0 else np.nan)
            # 3. Members, at session t's weights (known at the prior close), prices through l.
            ok50 = full50[members, l] & fin[members, l]
            ok200 = full200[members, l] & fin[members, l]
            n = max(len(members), 1)
            put("mem_breadth_50", "members", "close", (C[members, l][ok50] > ma50[members, l][ok50]).mean() if ok50.sum() > 0.8 * n else np.nan)
            put("mem_breadth_200", "members", "close", br[l])
            r1 = member_r1[members, l]
            ok1 = np.isfinite(r1)
            put("mem_adv_decl", "members", "close", ((r1[ok1] > 0).sum() - (r1[ok1] < 0).sum()) / max(ok1.sum(), 1) if ok1.any() else np.nan)
            okh = cnt[members, l] >= 200
            new_hi = (C[members, l] >= hi[members, l]) & okh
            new_lo = (C[members, l] <= lo[members, l]) & okh
            put("mem_hi_lo_52w", "members", "close", (new_hi.sum() - new_lo.sum()) / max(okh.sum(), 1) if okh.sum() > 0.8 * n else np.nan)
            for k in (1, 5, 20):
                rk = C[members, l] / C[members, l - k] - 1 if l >= k else np.full(len(members), np.nan)
                okk = np.isfinite(rk)
                cw = (w[okk] * rk[okk]).sum() / w[okk].sum() if okk.any() and w[okk].sum() > 0 else np.nan
                put(f"mem_cw_minus_ew_{k}", "members", "close", cw - rk[okk].mean() if okk.any() else np.nan)
            top = members[np.argsort(-w)[:10]]
            tw = W[top, t]
            for k in (1, 5):
                rk = C[top, l] / C[top, l - k] - 1 if l >= k else np.full(len(top), np.nan)
                okk = np.isfinite(rk)
                put(f"mem_top10_ret_{k}", "members", "close", (tw[okk] * rk[okk]).sum() / tw[okk].sum() if okk.any() else np.nan)
            r2 = rsi_member[2][members, l]
            okr = np.isfinite(r2)
            tr = rsi_member[2][top, l]
            okt = np.isfinite(tr)
            put("mem_top10_rsi2", "members", "close", float((tw[okt] * tr[okt]).sum() / tw[okt].sum()) if okt.any() else np.nan)
            put("mem_oversold_weight", "members", "close", w[okr & (r2 < 10)].sum() if okr.any() else np.nan)
            put("mem_overbought_weight", "members", "close", w[okr & (r2 > 90)].sum() if okr.any() else np.nan)
            era = 2 if day < GICS_2018_FROM else 1 if day < GICS_2023_FROM else 0
            names = np.array([sectors[k][era] or sectors[k][0] or "" for k in members], dtype=object)
            r5 = C[members, l] / C[members, l - 5] - 1 if l >= 5 else np.full(len(members), np.nan)
            for s in SECTORS:
                sel = names == s
                put(f"sec_{SECTOR_KEY[s]}_1", "members", "close", float(np.nansum(w[sel] * r1[sel])))
                put(f"sec_{SECTOR_KEY[s]}_5", "members", "close", float(np.nansum(w[sel] * r5[sel])))
            # 4-5. Cross-asset and calendar (of session t).
            for name, (family, values) in icols.items():
                if family in ("cross", "calendar"):
                    put(name, family, "close", values[k_row])
            # 6a. Setups on the prior close (evening view).
            pc = prior_table.get(dates[l])
            ev = ol.evening_setups(pc, day in event_days) if pc else {}
            for k in ("washout", "capitulation", "overbought", "event_vix20", "dip_loose", "dip_middle", "dip_strict"):
                put(f"setup_{k}", "setups", "close", float(ev.get(k, False)) if pc else np.nan)
            # 7. Pre-market at 09:05 (pre-open only).
            pm = inp.premarket.get(day)
            pre = _premarket(lake, W, t, pm, members) if pm is not None else None
            for k in ("pre_move", "pre_move_top10", "pre_coverage", "pre_dispersion"):
                put(k, "premarket", "preopen", pre[k] if pre else np.nan)
            past = act[max(0, t - 20) : t]
            base = float(np.nanmean(past)) if np.isfinite(past).sum() >= 10 else np.nan
            put("pre_activity_vs_20d", "premarket", "preopen", act[t] / base - 1 if pre and np.isfinite(base) and base > 0 else np.nan)
            po = ol.preopen_setups(pc, day in event_days, pre["pre_move"], pre["pre_move_top10"], pre["pre_coverage"]) if (pc and pre) else {}
            for k in ("washout_bounce", "capitulation_follow", "premarket_up", "premarket_down", "overbought_exhaustion"):
                put(f"setup_{k}", "setups", "preopen", float(po.get(k, False)) if po else np.nan)
            # 8. Earnings out between the prior close and 09:05 (pre-open only), three ways (reading 21):
            # every row, foreign rows only when confirmed, and unconfirmed foreign rows a session later.
            runs = {
                "": _releases(by_day, dates[l], day, members),
                "_confirmed": _releases(by_conf, dates[l], day, members),
                "_shifted": _releases(by_day, dates[l], day, members, shift=True),
            }
            for tag, ks in runs.items():
                no = inp.earnings is None
                put(f"earn_weight{tag}", "earnings", "preopen", np.nan if no else float(W[ks, t].sum()) if ks else 0.0)
                put(f"earn_pre_move{tag}", "earnings", "preopen", _group_pre(lake, W, t, pm, ks) if (ks and pm is not None) else np.nan)
            # 9. After-hours on the prior close's day, 16:05-20:00 (evening, reading 52), and the
            # members that reported after that close: all rows, and confirmed foreign rows only.
            ah = inp.afterhours.get(dates[l])
            ahs = _afterhours(lake, W, t, ah, members) if ah is not None else None
            for k in ("ah_move", "ah_move_traded", "ah_move_top10", "ah_coverage", "ah_dispersion"):
                put(k, "afterhours", "close", ahs[k] if ahs else np.nan)
            past = ah_act[max(0, t - 20) : t]
            base = float(np.nanmean(past)) if np.isfinite(past).sum() >= 10 else np.nan
            put("ah_volume_rel", "afterhours", "close", ah_act[t] / base - 1 if ahs and np.isfinite(base) and base > 0 else np.nan)
            for tag, src in (("", by_day), ("_confirmed", by_conf)):
                ks = _after_close(src, dates[l], members)
                no = inp.earnings is None
                put(f"ah_earn_weight{tag}", "afterhours", "close", np.nan if no else float(W[ks, t].sum()) if ks else 0.0)
                put(f"ah_earn_move{tag}", "afterhours", "close", _group_ah(lake, W, t, ah, ks) if (ks and ah is not None) else np.nan)
            # 10. Sentiment and positioning (reading 52). SKEW of the prior close, pre-open only until
            # the arrival log shows it in hand at 21:30; the VIX futures' settlement of the prior
            # close for the pre-open, of the session before it for the evening.
            g_l = g_rows[k_row] - 1
            sk = S.V["skew"]
            put("sent_skew", "sentiment", "preopen", sk[g_l] if g_l >= 0 else np.nan)
            put("sent_skew_chg_5", "sentiment", "preopen", sk[g_l] - sk[g_l - 5] if g_l >= 5 else np.nan)
            # The 5-session change reads the same two contracts five sessions back, so a roll is
            # never read as a change (owner's review of PR 736).
            for suffix, snap, g_v in (("", "preopen", g_l), ("_prev", "close", g_l - 1)):
                vx = _vx_at(inp.vx, S.grid, g_v)
                then = _vx_ratio(inp.vx, S.grid, g_v - 5, vx[2], vx[3]) if vx else None
                put(f"sent_vx_ratio{suffix}", "sentiment", snap, vx[0] if vx else np.nan)
                put(f"sent_vx_ratio{suffix}_chg_5", "sentiment", snap, vx[0] - then if (vx and then is not None) else np.nan)
                put(f"sent_vx1_days{suffix}", "sentiment", snap, float(vx[1]) if vx else np.nan)
            # Labels of session t (never read by a feature).
            g_t = S.at[dates[t]]
            put("label_cc", "label", "label", raw[g_t] / raw[g_t - 1] - 1 if g_t >= 1 else np.nan)
            md = ol.member_day(lake, W, t, pm) if pm is not None and np.isfinite(R[members, t]).any() else None
            ok = md is not None and md.weight_0935 >= ol.LABEL_WEIGHT
            put("label_co", "label", "label", md.overnight if ok else np.nan)
            put("label_oc", "label", "label", md.session if ok else np.nan)
        out[index] = {k: np.array(v) for k, v in cols.items()}
    return Built(days, out, fam)


def build_history(inp: Inputs, first: dt.date = HISTORY_FROM, before: dt.date = FIRST_SESSION) -> Built:
    """The member-free history (reading 6): for every official session from ``first`` up to the
    day before ``before``, the index-level columns and the official close-to-close label. The
    members' families, the pre-market and earnings are not there (no members' bars before 2016);
    discovery uses this only for rules on member-free columns of the close-to-close series."""
    S = index_series(inp)
    rows = [g for g, d in enumerate(S.grid) if g >= 1 and first <= d < before]
    days = [S.grid[g] for g in rows]
    fam: dict[str, tuple[str, str]] = {}
    out: dict[str, dict[str, np.ndarray]] = {}
    for index in ol.INDEXES:
        cols = {}
        for name, (family, values) in index_columns(S, index, rows, inp.events).items():
            fam[name] = (family, "close")
            cols[name] = values
        raw = S.P[index]
        g = np.array(rows, dtype=int)
        with np.errstate(all="ignore"):
            cols["label_cc"] = raw[g] / raw[g - 1] - 1 if len(g) else np.array([])
        fam["label_cc"] = ("label", "label")
        out[index] = cols
    return Built(days, out, fam)


class _quiet:
    def __enter__(self) -> None:
        import warnings  # noqa: PLC0415

        self._w = warnings.catch_warnings()
        self._w.__enter__()
        warnings.simplefilter("ignore")

    def __exit__(self, *exc: object) -> None:
        self._w.__exit__(*exc)


def _mini(lake: ol.Lake, t: int) -> ol.Lake:
    """Columns t-1 and t only, with t's prices hidden: what is known at 09:05 on t."""
    sl = slice(t - 1, t + 1)
    R = lake.R[:, sl].copy()
    C = lake.C[:, sl].copy()
    R[:, 1] = np.nan
    C[:, 1] = np.nan
    return ol.Lake(
        lake.days[sl], lake.ids, lake.symbol, lake.O[:, sl], C, R, {k: v[:, sl] for k, v in lake.member.items()},
        lake.company, lake.SH[:, sl], lake.SRC[:, sl], [], lambda k, j: lake.symbol_on(k, t - 1 + j),
    )


def _member_pre(lake: ol.Lake, t: int, pm: dict[str, tuple[int, float | None, float | None]], k: int) -> tuple[int, float | None]:
    """A member's pre-market trade count and move against its prior close (split read as live)."""
    bars, last, _ = pm.get(lake.symbol_on(k, t), (0, None, None))
    base = lake.R[k, t - 1]
    if not (bars > 0 and last is not None and np.isfinite(base) and base > 0):
        return bars, None
    q = ol.live_split(last / base)
    if not np.isfinite(q):
        return bars, None
    r = last / (base * q) - 1
    return bars, (r if abs(r) <= ol.BAD_MOVE else None)


def premarket_day(lake: ol.Lake, W: np.ndarray, t: int, pm: dict[str, tuple[int, float | None, float | None]]) -> ol.MemberDay:
    """The members' pre-market at 09:05 on session t the way the table reads it: columns t-1
    and t alone with t's prices hidden, splits read as live. The live snapshot and the monthly
    pre-market baseline read it the same way (owner's review of PR 726)."""
    return ol.member_day(_mini(lake, t), W[:, t - 1 : t + 1], 1, pm)


def _premarket(lake: ol.Lake, W: np.ndarray, t: int, pm: dict[str, tuple[int, float | None, float | None]], members: np.ndarray) -> dict[str, float]:
    md = premarket_day(lake, W, t, pm)
    moves, ws = [], []
    for k in members:
        _, r = _member_pre(lake, t, pm, k)
        if r is not None:
            moves.append(r)
            ws.append(W[k, t])
    if ws:
        m = np.array(moves)
        a = np.array(ws)
        mean = (a * m).sum() / a.sum()
        disp = math.sqrt((a * (m - mean) ** 2).sum() / a.sum())
    else:
        disp = np.nan
    return {"pre_move": md.pre, "pre_move_top10": md.pre_top10, "pre_coverage": md.coverage, "pre_dispersion": disp}


def _group_pre(lake: ol.Lake, W: np.ndarray, t: int, pm: dict[str, tuple[int, float | None, float | None]], rows: list[int]) -> float:
    num = den = 0.0
    for k in rows:
        _, r = _member_pre(lake, t, pm, k)
        if r is not None:
            num += W[k, t] * r
            den += W[k, t]
    return num / den if den > 0 else np.nan


def _member_ah(lake: ol.Lake, t: int, ah: dict[str, tuple[int, float | None, int]], k: int) -> tuple[int, float | None]:
    """A member's after-hours bars and move on the prior close's day (``t - 1``) against that
    day's own close as traded. A split takes effect at the next open, so none is read here."""
    bars, last, _ = ah.get(lake.symbol_on(k, t - 1), (0, None, 0))
    base = lake.R[k, t - 1]
    if not (bars > 0 and last is not None and np.isfinite(base) and base > 0):
        return bars, None
    r = last / base - 1
    return bars, (r if abs(r) <= ol.BAD_MOVE else None)


def _afterhours(lake: ol.Lake, W: np.ndarray, t: int, ah: dict[str, tuple[int, float | None, int]], members: np.ndarray) -> dict[str, float]:
    """The after-hours family of session t (reading 52), at t's weights (known at the prior close):
    the implied index move by 20:00 (members without a trade count as 0%, a move beyond
    ``ol.BAD_MOVE`` is left out as a bad print), the same for the ten largest weights alone, the
    weight with a trade, and the weighted spread of the members' moves. ``ah_move_traded`` is the same
    move with the weights renormalised over the members whose move is read (traded, and not a move
    beyond ``ol.BAD_MOVE`` or an unconfirmed large move), empty when there are none (owner's review
    of PR 739): coverage rose from about 61% to 91% of SPX weight over 2016-2026, and as a member
    without a trade counts 0% in ``ah_move``, that column's scale drifts with the year."""
    w = W[members, t]
    top = set(members[np.argsort(-w)[:10]].tolist())
    cov = move = m10 = w10 = 0.0
    moves, ws = [], []
    for k in members:
        wt = float(W[k, t])
        if k in top:
            w10 += wt
        bars, r = _member_ah(lake, t, ah, k)
        if bars > 0:
            cov += wt
        if r is None:
            continue
        move += wt * r
        if k in top:
            m10 += wt * r
        moves.append(r)
        ws.append(wt)
    if ws and sum(ws) > 0:
        m, a = np.array(moves), np.array(ws)
        mean = (a * m).sum() / a.sum()
        disp = math.sqrt((a * (m - mean) ** 2).sum() / a.sum())
    else:
        disp = np.nan
    traded = float(sum(ws))
    return {
        "ah_move": move,
        "ah_move_traded": move / traded if traded > 0 else np.nan,
        "ah_move_top10": m10 / w10 if w10 > 0 else np.nan,
        "ah_coverage": cov,
        "ah_dispersion": disp,
    }


def _group_ah(lake: ol.Lake, W: np.ndarray, t: int, ah: dict[str, tuple[int, float | None, int]], rows: list[int]) -> float:
    num = den = 0.0
    for k in rows:
        _, r = _member_ah(lake, t, ah, k)
        if r is not None:
            num += W[k, t] * r
            den += W[k, t]
    return num / den if den > 0 else np.nan


def _after_close(
    by_day: dict[dt.date, list[tuple[int, str, dt.datetime | None, str, str]]], day: dt.date, members: np.ndarray
) -> list[int]:
    """Members (rows) with a release after the close of ``day`` that was out by 21:25
    (``EVENING_RELEASE_CUT``); a release without a time (foreign rows) counts, as in the pre-open's
    columns. On a half day the close is 13:00: a release from then is filed as during the session
    (the release table's classes follow the full day) but is the evening's all the same."""
    keep = set(members.tolist())
    tz = _ny()
    half = early_close(day)

    def evening(e: tuple[int, str, dt.datetime | None, str, str]) -> bool:
        _k, session, at, _src, _conf = e
        local = at.astimezone(tz).time() if at is not None else None
        if local is not None and local > EVENING_RELEASE_CUT:
            return False
        if session == "after_close":
            return True
        return half and session == "during_session" and local is not None and local >= HALF_DAY_CLOSE

    return sorted({e[0] for e in by_day.get(day, []) if e[0] in keep and evening(e)})


def _vx_ratio(vx: dict[dt.date, dict[dt.date, float]], grid: list[dt.date], g: int, front: dt.date, second: dt.date) -> float | None:
    """Second over front month settlement of these two contracts on grid session ``g``."""
    if g < 0:
        return None
    s = vx.get(grid[g], {})
    a, b = s.get(front), s.get(second)
    return b / a if (a and b and a > 0 and b > 0) else None


def _vx_at(vx: dict[dt.date, dict[dt.date, float]], grid: list[dt.date], g: int) -> tuple[float, int, dt.date, dt.date] | None:
    """The VIX futures on grid session ``g``: second over front month settlement, the calendar
    days to the front month's final settlement, and the two contracts. None unless both of the
    next two monthly expiries have a settlement that day (never the second and third)."""
    if g < 0:
        return None
    d = grid[g]
    front, second = vx_pair(d)
    r = _vx_ratio(vx, grid, g, front, second)
    return None if r is None else (r, (front - d).days, front, second)


def _releases(
    by_day: dict[dt.date, list[tuple[int, str, dt.datetime | None, str, str]]],
    prior: dt.date,
    day: dt.date,
    members: np.ndarray,
    shift: bool = False,
) -> list[int]:
    """Members (rows) with a release out after the close of ``prior`` and by 09:05 on ``day``.
    ``shift`` moves the foreign rows that are not confirmed one trading day later (reading 21's
    third run), to test whether their assumed timing matters."""
    keep = set(members.tolist())
    tz = _ny()

    def known(d: dt.date, e: tuple[int, str, dt.datetime | None, str, str]) -> bool:
        k, session, at, _src, _conf = e
        if k not in keep:
            return False
        if d == prior:
            return session == "after_close"
        if prior < d < day:
            return True
        if d == day and session == "before_open":
            return at is None or at.astimezone(tz).time() <= PREMARKET_CUTOFF
        return False

    def moved(e: tuple[int, str, dt.datetime | None, str, str]) -> bool:
        return shift and e[3] == "foreign" and e[4] != "confirmed"

    rows: set[int] = set()
    d = prior
    while d <= day:
        rows |= {e[0] for e in by_day.get(d, []) if not moved(e) and known(d, e)}
        d += dt.timedelta(days=1)
    if shift:
        d = prev_session(prev_session(prior))
        while d <= day:
            later = next_session(d)
            rows |= {e[0] for e in by_day.get(d, []) if moved(e) and known(later, e)}
            d += dt.timedelta(days=1)
    return sorted(rows)


def _ny() -> dt.tzinfo:
    from zoneinfo import ZoneInfo  # noqa: PLC0415

    return ZoneInfo("America/New_York")


# ---------------------------------------------------------------------------
# Writing, hashing and the no-lookahead check


def data_hash(b: Built) -> str:
    h = hashlib.sha256()
    h.update(FEATURE_VERSION.encode())
    h.update(",".join(str(d) for d in b.days).encode())
    for index in sorted(b.columns):
        for name in sorted(b.columns[index]):
            h.update(f"{index}:{name}".encode())
            h.update(np.ascontiguousarray(b.columns[index][name], dtype="<f8").tobytes())
    return h.hexdigest()


def _parquet(b: Built, path: Path) -> None:
    import pyarrow as pa  # noqa: PLC0415
    import pyarrow.parquet as pq  # noqa: PLC0415

    tables = []
    for index, cols in b.columns.items():
        tables.append(pa.table({"day": pa.array(b.days, pa.date32()), "index": pa.array([index] * len(b.days)), **{k: pa.array(v) for k, v in cols.items()}}))
    pq.write_table(pa.concat_tables(tables), path)


def write(b: Built, out_dir: Path, through: dt.date | None, history: Built | None = None, notes: dict[str, Any] | None = None,
          version: str = FEATURE_VERSION) -> dict[str, Any]:
    """``version``: the name of a table of the same columns built on other inputs (reading 68)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    _parquet(b, out_dir / "features.parquet")
    years = sorted({d.year for d in b.days})
    missing: dict[str, dict[str, dict[str, float]]] = {}
    for index, cols in b.columns.items():
        yr = np.array([d.year for d in b.days])
        missing[index] = {
            name: {str(y): round(float(np.isnan(v[yr == y]).mean()), 4) for y in years} for name, v in cols.items()
        }
    manifest = {
        "feature_version": version,
        "built_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "through": str(through or b.days[-1]),
        "sessions": len(b.days),
        "first": str(b.days[0]),
        "last": str(b.days[-1]),
        "rows_by_year": {str(y): sum(d.year == y for d in b.days) for y in years},
        "data_sha256": data_hash(b),
        "columns": [{"name": k, "family": f, "snapshot": s} for k, (f, s) in b.families.items()],
        "missing_share": missing,
        **({"inputs": notes} if notes else {}),
    }
    if history is not None and history.days:
        _parquet(history, out_dir / "history.parquet")
        manifest["history"] = {
            "file": "history.parquet",
            "first": str(history.days[0]),
            "last": str(history.days[-1]),
            "sessions": len(history.days),
            "data_sha256": data_hash(history),
            "columns": [{"name": k, "family": f, "snapshot": s} for k, (f, s) in history.families.items()],
            "missing_share": {
                index: {name: round(float(np.isnan(v).mean()), 4) for name, v in cols.items()} for index, cols in history.columns.items()
            },
        }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=1))
    return manifest


def compare_row(full: Built, cut: Built, day: dt.date, tol: float = 1e-9) -> list[str]:
    """Columns whose value for ``day`` differs between the full build and one cut at its prior close."""
    i = full.days.index(day)
    j = cut.days.index(day)
    bad = []
    for index in full.columns:
        for name, v in full.columns[index].items():
            if name.startswith("label_"):
                continue
            a, c = v[i], cut.columns[index][name][j]
            if not ((np.isnan(a) and np.isnan(c)) or abs(a - c) <= tol * max(1.0, abs(a))):
                bad.append(f"{index}:{name} {a!r} vs {c!r}")
    return bad


def load_events(path: Path | None) -> dict[str, set[dt.date]]:
    """Scheduled FOMC/CPI/NFP days by kind (the companion leaves unscheduled moves out). A release
    on a day the stock market is closed (Good Friday) counts on the next session."""
    if not path or not path.exists():
        return {}
    raw = json.loads(path.read_text())
    if isinstance(raw, list):
        raw = {"ANY": raw}

    def on_session(d: dt.date) -> dt.date:
        return d if is_session(d) else next_session(d)

    return {k: {on_session(dt.date.fromisoformat(d)) for d in v} for k, v in raw.items() if k in ("FOMC", "CPI", "NFP", "ANY")}


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_features")
    p.add_argument("stage", choices=("build",))
    p.add_argument("--home", required=True)
    p.add_argument("--events", help="JSON {FOMC|CPI|NFP: [days]}")
    p.add_argument("--through", help="Sessions up to this day only (default: everything stored)")
    p.add_argument("--check", type=int, default=0, help="Sessions to rebuild cut at their prior close (no-lookahead test)")
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--no-earnings", action="store_true", help="Build without lab.earnings_release (earnings columns empty)")
    p.add_argument("--days", help="Sessions always in the no-lookahead check, comma-separated (e.g. two heavy earnings evenings)")
    a = p.parse_args(argv)
    import time  # noqa: PLC0415

    import psycopg  # noqa: PLC0415

    events = load_events(Path(a.events) if a.events else None)
    through = dt.date.fromisoformat(a.through) if a.through else None
    out_dir = ol.outlook_dir(Path(a.home)) / "features" / VERSION_DIR
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        t0 = time.time()
        inp = load_inputs(conn, events, through, earnings=not a.no_earnings)
        t1 = time.time()
        built = build(inp)
        history = build_history(inp)
        t2 = time.time()
        notes_in = describe(inp, built)
        notes_in["model4_availability"] = availability(conn)
        manifest = write(built, out_dir, through, history, notes_in)
        ol.emit(stage="features", sessions=manifest["sessions"], columns=len(manifest["columns"]), load_s=round(t1 - t0, 1), build_s=round(t2 - t1, 1))
        print(f"{manifest['sessions']} sessions {manifest['first']}..{manifest['last']}, {len(manifest['columns'])} columns; data sha256 {manifest['data_sha256']}")
        notes = manifest.get("inputs", {})
        for index, rows in notes.get("label_check", {}).items():
            bad = [f"{r['year']} {k}" for r in rows for k, v in r.items() if isinstance(v, dict) and not v["passes"]]
            print(f"label check {index.upper()}: {'every year passes' if not bad else 'FAILS ' + ', '.join(bad)}")
        for name, by_year in notes.get("missing_official_sessions", {}).items():
            miss = {y: n for y, n in by_year.items() if n}
            print(f"sessions without an official {name.upper()}: {sum(miss.values())} {miss if miss else ''}")
        if "history" in manifest:
            h = manifest["history"]
            print(f"member-free history {h['sessions']} sessions {h['first']}..{h['last']}; data sha256 {h['data_sha256']}")
        print(f"load {t1 - t0:.1f} s, build {t2 - t1:.1f} s; written to {out_dir}")
        if a.check:
            rng = np.random.default_rng(a.seed)
            pool = [d for d in built.days if dt.date(2016, 11, 1) <= d <= dt.date(2024, 12, 31)]
            named = [dt.date.fromisoformat(x) for x in (a.days or "").split(",") if x]
            pool = [d for d in pool if d not in named]
            sample = sorted(rng.choice(len(pool), size=max(0, min(a.check - len(named), len(pool))), replace=False).tolist())
            report = []
            for day in sorted([pool[k] for k in sample] + [d for d in named if d in built.days]):
                prior = built.days[built.days.index(day) - 1]
                cut_inp = load_inputs(conn, events, prior, next_day=day, earnings=not a.no_earnings)
                cut = build(cut_inp, only=day)
                bad = compare_row(built, cut, day)
                report.append({"day": str(day), "differences": bad})
                print(f"  {day}: {'same' if not bad else f'{len(bad)} column(s) differ: ' + '; '.join(bad[:6])}")
            clean = sum(not r["differences"] for r in report)
            print(f"No-lookahead check: {clean} of {len(report)} sessions identical when rebuilt from data cut at their prior close")
            (out_dir / "lookahead_check.json").write_text(json.dumps({"checked": len(report), "identical": clean, "sessions": report}, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
