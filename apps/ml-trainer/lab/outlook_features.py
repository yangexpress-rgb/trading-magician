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
import datetime as dt
import hashlib
import json
import math
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

from lab import outlook as ol

FEATURE_VERSION = "outlook-features 1"
VERSION_DIR = "v1"
FIRST_SESSION = dt.date(2016, 1, 5)  # the lake starts 2016-01-04; a session needs its prior close
CROSS_ASSET = ("TLT", "HYG", "LQD", "GLD", "UUP", "USO")
SERIES = ("spx", "ndx", "vix", "vix9d", "vix3m", "vvix", "vxn", "vxn_fred", "baa10y", "t10y2y")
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
FAMILIES = ("own", "vol", "members", "cross", "calendar", "setups", "premarket", "earnings")
LABELS = ("cc", "oc", "co")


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


# ---------------------------------------------------------------------------
# Inputs


@dataclass
class Inputs:
    lake: ol.Lake
    series: dict[str, dict[dt.date, float]]
    premarket: dict[dt.date, dict[str, tuple[int, float | None, float | None]]]
    etf: dict[str, dict[dt.date, float]]
    sector: dict[str, tuple[str | None, str | None, str | None]]  # id -> (now, before 2023, before 2018)
    earnings: list[tuple[str, dt.date, str, dt.datetime | None, str, str]]  # id, day, session, at, source, confidence
    events: dict[str, set[dt.date]] = field(default_factory=dict)


def load_inputs(conn: Any, events: dict[str, set[dt.date]], through: dt.date | None = None, next_day: dt.date | None = None) -> Inputs:
    """Everything the build reads from the companion's store, cut at ``through`` when given
    (and the pre-market summaries at ``next_day``, the session the cut build is for)."""
    lake = ol.load_lake(conn, str(through) if through else None, next_day=next_day)
    series = ol.load_series(conn, SERIES)
    premarket = ol.load_premarket(conn, str(next_day or through) if (next_day or through) else None)
    etf: dict[str, dict[dt.date, float]] = {s: {} for s in CROSS_ASSET}
    for sym, d, c in conn.execute(
        "select c.symbol, b.day, b.close from lab.context_symbol c join lab.bar b on b.instrument_id = c.instrument_id "
        "and b.bar_size = '1d' where c.symbol = any(%s) and b.day >= %s::date",
        (list(CROSS_ASSET), ol.DATA_FROM),
    ).fetchall():
        etf[sym][d] = float(c)
    sector = {
        i: (a, b, c)
        for i, a, b, c in conn.execute(
            "select instrument_id::text, sector, sector_before_2023, sector_before_2018 from lab.ml_instrument"
        ).fetchall()
    }
    try:
        earnings = [
            (i, d, s, at, src, conf)
            for i, d, s, at, src, conf in conn.execute(
                "select instrument_id::text, day, session, announced_at, source, confidence from lab.earnings_release"
            ).fetchall()
        ]
    except Exception:  # noqa: BLE001 - the table comes with `tm-companion lab-earnings fetch`
        earnings = []
    if through is not None:
        series = {k: {d: v for d, v in s.items() if d <= through} for k, s in series.items()}
        etf = {k: {d: v for d, v in s.items() if d <= through} for k, s in etf.items()}
    return Inputs(lake, series, premarket, etf, sector, earnings, events)


# ---------------------------------------------------------------------------
# Small array helpers (all backward-looking: value at l reads l and before)


def _aligned(values: dict[dt.date, float], dates: list[dt.date]) -> np.ndarray:
    return np.array([values.get(d, np.nan) for d in dates], dtype=float)


def _ret(p: np.ndarray, n: int) -> np.ndarray:
    out = np.full(len(p), np.nan)
    out[n:] = p[n:] / p[:-n] - 1
    return out


def _mean(p: np.ndarray, n: int) -> np.ndarray:
    out = np.full(len(p), np.nan)
    if len(p) >= n:
        c = np.cumsum(np.r_[0.0, p])
        out[n - 1 :] = (c[n:] - c[:-n]) / n
    return out


def _std(x: np.ndarray, n: int) -> np.ndarray:
    out = np.full(len(x), np.nan)
    if len(x) >= n:
        w = np.lib.stride_tricks.sliding_window_view(x, n)
        out[n - 1 :] = w.std(axis=1, ddof=1)
    return out


def _ffill(x: np.ndarray) -> np.ndarray:
    out = x.copy()
    for k in range(1, len(out)):
        if not np.isfinite(out[k]):
            out[k] = out[k - 1]
    return out


def _streak(p: np.ndarray) -> np.ndarray:
    out = np.zeros(len(p))
    for k in range(1, len(p)):
        up = p[k] > p[k - 1]
        prev = out[k - 1]
        out[k] = (prev + 1 if prev > 0 else 1) if up else (prev - 1 if prev < 0 else -1)
    return out


def _rsi_rows(C: np.ndarray, n: int) -> np.ndarray:
    """Wilder's RSI per row; a row's missing days are skipped (its finite closes read as consecutive)."""
    N, T = C.shape
    out = np.full((N, T), np.nan)
    last = np.full(N, np.nan)
    a = np.zeros(N)
    b = np.zeros(N)
    steps = np.zeros(N, int)
    for t in range(T):
        c = C[:, t]
        ok = np.isfinite(c)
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
    """A daily FRED series as usable at each close (reading 5: a value dated d from d+2, so the
    newest observation on or before the day is skipped) and its change over ``sessions`` observations."""
    keys = sorted(obs)
    arr = np.array(keys, dtype="datetime64[D]")
    vals = np.array([obs[k] for k in keys])
    level = np.full(len(dates), np.nan)
    change = np.full(len(dates), np.nan)
    if not keys:
        return level, change
    idx = np.searchsorted(arr, np.array(dates, dtype="datetime64[D]"), side="right") - 2
    ok = idx >= 0
    level[ok] = vals[idx[ok]]
    ok2 = idx >= sessions
    change[ok2] = vals[idx[ok2]] - vals[idx[ok2] - sessions]
    return level, change


# ---------------------------------------------------------------------------
# The build


@dataclass
class Built:
    days: list[dt.date]
    columns: dict[str, dict[str, np.ndarray]]  # index -> column -> values per session
    families: dict[str, tuple[str, str]]  # column -> (family, snapshot: close|preopen)


def _sector_of(inp: Inputs, ids: list[str]) -> list[tuple[str | None, str | None, str | None]]:
    return [inp.sector.get(i, (None, None, None)) for i in ids]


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

    # Index and volatility series on the session grid (rows on other days are ignored).
    P = {k: _aligned(inp.series.get(k, {}), dates) for k in ("spx", "ndx")}
    V = {k: _aligned(inp.series.get(k, {}), dates) for k in ("vix", "vix9d", "vix3m", "vvix")}
    vxn = _aligned(inp.series.get("vxn", {}), dates)
    vxn = np.where(np.isfinite(vxn), vxn, _aligned(inp.series.get("vxn_fred", {}), dates))
    baa, baa20 = _lagged(inp.series.get("baa10y", {}), dates)
    t10, t10_20 = _lagged(inp.series.get("t10y2y", {}), dates)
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
    etf_r = {s: (_ret(_aligned(inp.etf[s], dates), 1), _ret(_aligned(inp.etf[s], dates), 5)) for s in CROSS_ASSET}
    by_day: dict[dt.date, list[tuple[int, str, dt.datetime | None, str, str]]] = {}
    row_of = {i: k for k, i in enumerate(lake.ids)}
    for iid, d, session, at, src, conf in inp.earnings:
        if iid in row_of:
            by_day.setdefault(d, []).append((row_of[iid], session, at, src, conf))
    by_conf = {d: [e for e in es if e[3] != "foreign" or e[4] == "confirmed"] for d, es in by_day.items()}
    event_days = set().union(*inp.events.values()) if inp.events else set()

    for index in ol.INDEXES:
        other = "ndx" if index == "spx" else "spx"
        W = ol.weights(lake, index, prior_only=True)
        # Features read the closes carried forward over a missing day (only the past); labels the raw ones.
        p, q = _ffill(P[index]), _ffill(P[other])
        raw = P[index]
        cols: dict[str, list[float]] = {}

        def put(name: str, family: str, snapshot: str, value: float) -> None:
            fam[name] = (family, snapshot)
            cols.setdefault(name, []).append(float(value))

        rsi2, rsi14 = _rsi_rows(p[None, :], 2)[0], _rsi_rows(p[None, :], 14)[0]
        lr = np.full(T, np.nan)
        lr[1:] = np.log(p[1:] / p[:-1])
        rv5, rv20 = _std(lr, 5), _std(lr, 20)
        spread5 = _ret(_ffill(P["ndx"]), 5) - _ret(_ffill(P["spx"]), 5)
        streak = _streak(p)
        rets = {n: _ret(p, n) for n in (1, 2, 5, 10, 20, 60)}
        smas = {n: p / _mean(p, n) - 1 for n in (10, 20, 50, 200)}
        other_r = {n: _ret(q, n) for n in (1, 5)}
        vix = V["vix"]
        vix_ma20 = _mean(vix, 20)
        br = ol.breadth(lake, index)
        prior_table = ol.prior_close_table(inp.series.get(index, {}), inp.series.get("vix", {}), inp.series.get("baa10y", {}), dict(zip(dates, br.tolist())))
        # Members' pre-market activity (weighted trade count by 09:05) on each session that any
        # row needs, its own day and the 20 before, so a one-session build sees the same history.
        act = np.full(T, np.nan)
        for t2 in sorted({u for t in idx_t for u in range(max(1, t - 20), t + 1)}):
            pm2 = inp.premarket.get(dates[t2])
            if pm2 is not None:
                rows2 = np.flatnonzero(lake.member[index][:, t2] & (W[:, t2] > 0))
                act[t2] = float(sum(W[k, t2] * pm2.get(lake.symbol_on(k, t2), (0, None, None))[0] for k in rows2))

        for t in idx_t:
            l = t - 1
            day = dates[t]
            members = np.flatnonzero(lake.member[index][:, t] & (W[:, t] > 0))
            w = W[members, t]
            # 1. Own index and the other one.
            for n, r in rets.items():
                put(f"own_ret_{n}", "own", "close", r[l])
            for n, s in smas.items():
                put(f"own_sma_dist_{n}", "own", "close", s[l])
            put("own_rsi2", "own", "close", rsi2[l])
            put("own_rsi14", "own", "close", rsi14[l])
            put("own_rv5", "own", "close", rv5[l])
            put("own_rv20", "own", "close", rv20[l])
            put("own_streak", "own", "close", streak[l])
            prev_members = np.flatnonzero(lake.member[index][:, l] & (W[:, l] > 0))
            g = O[prev_members, l] / C[prev_members, l - 1] - 1 if l >= 1 else np.array([])
            gw = W[prev_members, l]
            okg = np.isfinite(g)
            put("own_gap_prior_open", "own", "close", float((gw[okg] * g[okg]).sum() / gw[okg].sum()) if okg.any() and gw[okg].sum() > 0 else np.nan)
            put("own_other_ret_1", "own", "close", other_r[1][l])
            put("own_other_ret_5", "own", "close", other_r[5][l])
            put("own_ndx_spx_spread_5", "own", "close", spread5[l])
            # 2. Volatility.
            put("vol_vix", "vol", "close", vix[l])
            put("vol_vix_chg_1", "vol", "close", vix[l] / vix[l - 1] - 1 if l >= 1 else np.nan)
            put("vol_vix_chg_5", "vol", "close", vix[l] / vix[l - 5] - 1 if l >= 5 else np.nan)
            put("vol_vix_vs_ma20", "vol", "close", vix[l] / vix_ma20[l] - 1)
            put("vol_vix9d_ratio", "vol", "close", V["vix9d"][l] / vix[l])
            put("vol_vix3m_ratio", "vol", "close", vix[l] / V["vix3m"][l])
            put("vol_vvix", "vol", "close", V["vvix"][l])
            put("vol_vxn", "vol", "close", vxn[l])
            put("vol_vxn_vix_ratio", "vol", "close", vxn[l] / vix[l])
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
            # 4. Cross-asset.
            for s in CROSS_ASSET:
                put(f"x_{s.lower()}_1", "cross", "close", etf_r[s][0][l])
                put(f"x_{s.lower()}_5", "cross", "close", etf_r[s][1][l])
            put("x_hyg_minus_lqd_5", "cross", "close", etf_r["HYG"][1][l] - etf_r["LQD"][1][l])
            put("x_baa10y", "cross", "close", baa[l])
            put("x_baa10y_chg_20", "cross", "close", baa20[l])
            put("x_t10y2y", "cross", "close", t10[l])
            put("x_t10y2y_chg_20", "cross", "close", t10_20[l])
            # 5. Calendar (of session t).
            for k, v in calendar_features(day, inp.events).items():
                put(k, "calendar", "close", v)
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
                put(f"earn_weight{tag}", "earnings", "preopen", float(W[ks, t].sum()) if ks else 0.0)
                put(f"earn_pre_move{tag}", "earnings", "preopen", _group_pre(lake, W, t, pm, ks) if (ks and pm is not None) else np.nan)
            # Labels of session t (never read by a feature).
            put("label_cc", "label", "label", raw[t] / raw[l] - 1)
            md = ol.member_day(lake, W, t, pm) if pm is not None and np.isfinite(R[members, t]).any() else None
            ok = md is not None and md.weight_0935 >= ol.LABEL_WEIGHT
            put("label_co", "label", "label", md.overnight if ok else np.nan)
            put("label_oc", "label", "label", md.session if ok else np.nan)
        out[index] = {k: np.array(v) for k, v in cols.items()}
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


def _premarket(lake: ol.Lake, W: np.ndarray, t: int, pm: dict[str, tuple[int, float | None, float | None]], members: np.ndarray) -> dict[str, float]:
    mini = _mini(lake, t)
    md = ol.member_day(mini, W[:, t - 1 : t + 1], 1, pm)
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


def write(b: Built, out_dir: Path, through: dt.date | None) -> dict[str, Any]:
    import pyarrow as pa  # noqa: PLC0415
    import pyarrow.parquet as pq  # noqa: PLC0415

    out_dir.mkdir(parents=True, exist_ok=True)
    tables = []
    for index, cols in b.columns.items():
        tables.append(pa.table({"day": pa.array(b.days, pa.date32()), "index": pa.array([index] * len(b.days)), **{k: pa.array(v) for k, v in cols.items()}}))
    table = pa.concat_tables(tables)
    pq.write_table(table, out_dir / "features.parquet")
    years = sorted({d.year for d in b.days})
    missing: dict[str, dict[str, dict[str, float]]] = {}
    for index, cols in b.columns.items():
        yr = np.array([d.year for d in b.days])
        missing[index] = {
            name: {str(y): round(float(np.isnan(v[yr == y]).mean()), 4) for y in years} for name, v in cols.items()
        }
    manifest = {
        "feature_version": FEATURE_VERSION,
        "built_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "through": str(through or b.days[-1]),
        "sessions": len(b.days),
        "first": str(b.days[0]),
        "last": str(b.days[-1]),
        "rows_by_year": {str(y): sum(d.year == y for d in b.days) for y in years},
        "data_sha256": data_hash(b),
        "columns": [{"name": k, "family": f, "snapshot": s} for k, (f, s) in b.families.items()],
        "missing_share": missing,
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
    if not path or not path.exists():
        return {}
    raw = json.loads(path.read_text())
    if isinstance(raw, list):
        return {"ANY": {dt.date.fromisoformat(d) for d in raw}}
    return {k: {dt.date.fromisoformat(d) for d in v} for k, v in raw.items()}


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_features")
    p.add_argument("stage", choices=("build",))
    p.add_argument("--home", required=True)
    p.add_argument("--events", help="JSON {FOMC|CPI|NFP: [days]}")
    p.add_argument("--through", help="Sessions up to this day only (default: everything stored)")
    p.add_argument("--check", type=int, default=0, help="Sessions to rebuild cut at their prior close (no-lookahead test)")
    p.add_argument("--seed", type=int, default=7)
    a = p.parse_args(argv)
    import time  # noqa: PLC0415

    import psycopg  # noqa: PLC0415

    events = load_events(Path(a.events) if a.events else None)
    through = dt.date.fromisoformat(a.through) if a.through else None
    out_dir = ol.outlook_dir(Path(a.home)) / "features" / VERSION_DIR
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        t0 = time.time()
        inp = load_inputs(conn, events, through)
        t1 = time.time()
        built = build(inp)
        t2 = time.time()
        manifest = write(built, out_dir, through)
        ol.emit(stage="features", sessions=manifest["sessions"], columns=len(manifest["columns"]), load_s=round(t1 - t0, 1), build_s=round(t2 - t1, 1))
        print(f"{manifest['sessions']} sessions {manifest['first']}..{manifest['last']}, {len(manifest['columns'])} columns; data sha256 {manifest['data_sha256']}")
        print(f"load {t1 - t0:.1f} s, build {t2 - t1:.1f} s; written to {out_dir}")
        if a.check:
            rng = np.random.default_rng(a.seed)
            pool = [d for d in built.days if dt.date(2016, 11, 1) <= d <= dt.date(2024, 12, 31)]
            sample = sorted(rng.choice(len(pool), size=min(a.check, len(pool)), replace=False).tolist())
            report = []
            for k in sample:
                day = pool[k]
                prior = built.days[built.days.index(day) - 1]
                cut_inp = load_inputs(conn, events, prior, next_day=day)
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
