"""Index outlook, the overnight number, phase 2 (spec v1 section 5, reading 65): can anything known at
15:50 beat the card's number?

    python -m lab.outlook_preclose_model days       --home H [--files DIR] [--workers N]
        [--daily FILE --minutes FILE --shares FILE [--ticker T ...] [--remove TICKER:FROM:TO ...]]
    python -m lab.outlook_preclose_model precommit  --home H --days-sha SHA256
    python -m lab.outlook_preclose_model secondlook --home H --precommit FILE

The question is the card's: is the 09:35 level of session ``D`` above the close of ``P``, the session
before it? The number is made at 15:50 New York on ``P`` (12:50 on a half day). Every rule is in this
file and was merged before any result was read; a change is a new version, not a re-run.

``days`` reads no result. It rebuilds each index from its members' 1-minute bars in the market store,
up to 15:50 and no later, and writes one table with a count of what is missing. The reviewer reads
that count first and names the table by its sha256.

The member files are ``lab.outlook_corrected``'s (reading 66): members the Pattern Lab prices as another
company, or not at all, take their daily and minute bars from them (reading 67).

``precommit`` cross-validates on 2018-2021 (each year from every year since 2016) and writes what it
chose, named by its own hash. No label from 2022 on is read. ``secondlook`` then scores those choices
on 2022-2024, once. 2025-01-02 on stays sealed: no price and no label of it is read.

Everything not named in ``settings()`` as changed is outlook-model 3's: folds, purge, model types and
grids, calibration and its guards, champion rule, uncertainty, section 8. Nothing here is read by a
live run.
"""

from __future__ import annotations

import argparse
import copy
import dataclasses
import datetime as dt
import hashlib
import json
import os
import time
from concurrent.futures import ProcessPoolExecutor
from multiprocessing import get_context
from pathlib import Path
from typing import Any

import numpy as np

from lab import outlook as ol
from lab import outlook_corrected as oc
from lab import outlook_discovery as disc
from lab import outlook_features as of
from lab import outlook_model as om
from lab import outlook_model4 as m4
from lab.bars import marks as mk
from lab.outlook_live import logistic_fit

MODEL_VERSION = "outlook-preclose-model 2"  # version 1's rules on corrected member bars (reading 67)
VERSION_DIR = "preclose2"
LABEL = "co"
SNAPSHOT = "preclose"

#: Feature table v1's columns rebuilt on corrected member bars (readings 66 and 67); any other is refused.
FEATURE_DIR = "v1-corrected"
#: The table whose columns are read: a later build's further columns are no inputs.
COLUMNS_OF = "v1"
ACCEPTED_TABLE = {
    "feature_version": "outlook-features 1",
    "features_sha256": "5a5075be79992525c35161b718c9dd6c8f39491c9b127cc31f3f76d3d20e0705",
    "history_sha256": "09a6f358dbd7a09432dca60fcb925d166754e466f636b7e87b17245d8fcb1481",
}

FIRST_DAY, LAST_DAY = "2016-01-04", "2024-12-31"  # sessions the number is made in; 2025 is sealed
CUT, HALF_DAY_CUT = 950, 770  # 15:50 and 12:50, in minutes after midnight
STALE_MARKS = 6  # a member with no trade in the last 30 minutes before the cut has no price
HOUR_MARKS = 12  # five-minute marks in the last hour
MIN_WEIGHT = ol.LABEL_WEIGHT  # the same share of index weight the 09:35 outcome needs
MAX_LEFT_OUT = 0.05  # more sessions than this left out in any index and year: no test at all

DAY_COLUMNS = ("day_move", "day_since_0935", "day_last_hour", "day_range_pos")
BREADTH_COLUMNS = ("breadth_up", "breadth_above_0935")
CAL_COLUMNS = (*(f"cal_dow_{k}" for k in range(5)), "cal_month_first", "cal_month_last", "cal_before_holiday", "cal_opex_day")
#: The table's families as they stood at the close before ``P``. Not in: its calendar (it describes
#: another session and names events), pre-market, earnings, after-hours, sentiment.
DAILY_FAMILIES = ("own", "vol", "members", "cross", "setups")
NEW_FAMILIES = {"day": DAY_COLUMNS, "breadth": BREADTH_COLUMNS, "today": DAY_COLUMNS + BREADTH_COLUMNS}

BASELINES = {
    "base": "up share of the fold's fit rows (the card's other candidate)",
    "vix_prev": "logistic on the VIX close of the session before P and its one-day change (the card's VIX candidate)",
    "day_move": "logistic on day_move alone: the index's rebuilt move from the prior close to 15:50",
}
BASELINE_RULE = (
    "all three are fitted on the fold's fit rows. The card leads with one of the first two per index, so a model that beats "
    "both beats the card whichever leads; which one leads is therefore not chosen again here"
)
SECTION8: dict[str, Any] = copy.deepcopy(m4.SECTION8)
SECTION8["log_loss"] = "pooled log loss below each of base, vix_prev and day_move on the same days"
#: The card leads with one of these two per index, so the model must beat each with the same t.
SECTION8["diebold_mariano"] |= {
    "loss_differential": "daily Brier of the baseline minus daily Brier of the model, in date order, against each of base and vix_prev",
    "against": ["base", "vix_prev"],
}
SECTION8["pass"] = ("brier_skill (with the DM t against base), dm_vs_vix_prev (the same t against vix_prev), log_loss, calibration_slope, "
                    "buckets, tails and years all hold")
DISCLOSURE = (
    "2022-2024 has been read before: by the setup report of 2026-12-18 and by the walk-forwards of outlook-models 3 and 4, "
    "whose evening overnight series used the same outcome with other inputs. The card's own fit reads 2016-2024. The rules "
    "here were fixed without looking at any result of a 15:50 input."
)


# ---------------------------------------------------------------------------
# The day up to 15:50


def cut_of(day: dt.date) -> int:
    return HALF_DAY_CUT if of.early_close(day) else CUT


def prior_close(lake: ol.Lake, t: int) -> np.ndarray:
    """Each member's close before session ``t`` in session ``t``'s units, as the 09:35 outcome puts it
    (``outlook.member_day``): the adjusted over the raw return, used only when it is a split or a
    spin-off. Today's close is in both returns and cancels, so what is read is the action alone."""
    R, C = lake.R, lake.C
    with np.errstate(all="ignore"):
        f = R[:, t] / R[:, t - 1] / (C[:, t] / C[:, t - 1])
        out = R[:, t - 1] * np.where(np.abs(f - 1) >= ol.ADJUSTED_RETURN_GAP, f, 1.0)
    return np.where((R[:, t - 1] > 0) & np.isfinite(f), out, np.nan)


def day_columns(w: np.ndarray, base: np.ndarray, close: np.ndarray, cut: int) -> dict[str, Any]:
    """One index's columns at the cut. ``w``: the prior close's weights; ``close``: members x five-minute
    marks from 09:35 on; those after the cut are not looked at.

    One set of members for every column: a prior close, a price in the first five minutes and one in the
    last 30. The index's path is the weighted mean of their moves at every mark, a member keeping its
    last price where it did not trade. A price more than ``BAD_MOVE`` from the prior close is dropped,
    and the member with it when that is its first or last."""
    n = (cut - mk.OPEN_MINUTE) // mk.MARK_MINUTES
    A = close[:, :n].copy()
    with np.errstate(invalid="ignore"):
        far = np.abs(A / base[:, None] - 1) > ol.BAD_MOVE
        # The member's last price before the cut, wherever it traded last.
        idx = np.where(np.isfinite(A), np.arange(n), 0)
        last_bad = np.take_along_axis(far, idx.max(1)[:, None], 1)[:, 0]
        ok = (w > 0) & np.isfinite(base) & np.isfinite(A[:, 0]) & np.isfinite(A[:, -STALE_MARKS:]).any(1)
    dropped = ok & (far[:, 0] | last_bad)
    use = ok & ~dropped
    weight = float(w[use].sum())
    out: dict[str, Any] = {"weight": weight, "members": int((w > 0).sum()), "used": int(use.sum()), "dropped": np.flatnonzero(dropped)}
    if weight <= 0:
        return out | {k: np.nan for k in (*DAY_COLUMNS, *BREADTH_COLUMNS, "move_0935")}
    A = np.where(far, np.nan, A)[use]
    at = np.maximum.accumulate(np.where(np.isfinite(A), np.arange(n), 0), axis=1)
    A = np.take_along_axis(A, at, 1)
    u, b = w[use] / weight, base[use]
    level = u @ (A / b[:, None])
    lo, hi = float(level.min()), float(level.max())
    return out | {
        "day_move": float(level[-1] - 1),
        "day_since_0935": float(level[-1] / level[0] - 1),
        "day_last_hour": float(level[-1] / level[-1 - HOUR_MARKS] - 1),
        "day_range_pos": float((level[-1] - lo) / (hi - lo)) if hi > lo else np.nan,
        "breadth_up": float(u[A[:, -1] > b].sum()),
        "breadth_above_0935": float(u[A[:, -1] > A[:, 0]].sum()),
        "move_0935": float(level[0] - 1),
    }


def calendar(day: dt.date) -> dict[str, float]:
    """What the calendar says at 15:50 of session ``day`` (the one the number is made in)."""
    prev, nxt = of.prev_session(day), of.next_session(day)
    between = [day + dt.timedelta(days=k) for k in range(1, (nxt - day).days)]
    out = {f"cal_dow_{k}": float(day.weekday() == k) for k in range(5)}
    return out | {
        "cal_month_first": float(prev.month != day.month),
        "cal_month_last": float(nxt.month != day.month),
        "cal_before_holiday": float(any(d.weekday() < 5 for d in between)),
        "cal_opex_day": float(day == of.monthly_opex(day.year, day.month)),
    }


def _read_month(job: tuple[list[int], str, str]) -> mk.Marks:
    ids, first, last = job
    with mk.connect_store() as conn:
        return mk.read_marks(conn, "research", ids, first, last, CUT)


def read_all(ids: list[int], first: str, last: str, workers: int) -> mk.Marks:
    """Every month's marks; months are read side by side."""
    jobs = [(ids, a, b) for a, b in mk.month_ends(first, last)]
    if workers <= 1:
        parts = [_read_month(j) for j in jobs]
    else:
        with ProcessPoolExecutor(workers, mp_context=get_context("spawn")) as pool:
            parts = list(pool.map(_read_month, jobs))
    return mk.Marks({d: v for p in parts for d, v in p.days.items()}, [x for p in parts for x in p.not_held])


def day_rows(lake: ol.Lake, price: Any, first: str = FIRST_DAY, last: str = LAST_DAY) -> list[dict[str, Any]]:
    """One row per index and session ``P`` of [first, last]. ``price(t, rows)`` gives the marks (members x
    marks) of the lake's instruments ``rows`` on day ``t``."""
    out = []
    dates = lake.dates
    for index in ol.INDEXES:
        W = ol.weights(lake, index, prior_only=True)
        for t in range(1, len(dates)):
            if not first <= str(dates[t]) <= last:
                continue
            rows = np.flatnonzero(lake.member[index][:, t] & (W[:, t] > 0))
            c = day_columns(W[rows, t], prior_close(lake, t)[rows], price(t, rows), cut_of(dates[t]))
            c["dropped"] = [lake.symbol_on(int(rows[j]), t) for j in c["dropped"]]
            out.append({"index": index, "day": dates[t], **c, **calendar(dates[t])})
    return out


def file_marks(path: Path, last: str = LAST_DAY) -> dict[str, dict[str, np.ndarray]]:
    """ticker -> day -> its marks up to 15:50, from a file of the members' own 1-minute bars (columns
    ticker, day, minute, close). No later minute and no day after ``last`` is kept."""
    n = (CUT - mk.OPEN_MINUTE) // mk.MARK_MINUTES
    out: dict[str, dict[str, np.ndarray]] = {}
    at: dict[tuple[str, str], np.ndarray] = {}
    for r in oc.rows_of(path):
        minute, day = int(r["minute"]), str(r["day"])[:10]
        if day > last or not mk.OPEN_MINUTE <= minute < CUT:
            continue
        key = (str(r["ticker"]), day)
        if key not in at:
            out.setdefault(key[0], {})[day], at[key] = np.full(n, np.nan), np.full(n, -1)
        slot = (minute - mk.OPEN_MINUTE) // mk.MARK_MINUTES
        if minute > at[key][slot]:
            out[key[0]][day][slot], at[key][slot] = float(r["close"]), minute
    return out


def from_file(lake: ol.Lake, marks: dict[str, dict[str, np.ndarray]]) -> Any:
    """``own(k, t)``: the ticker of row ``k`` on day ``t`` when the file covers that day for it, else None."""
    spans = {s: (min(v), max(v)) for s, v in marks.items()}

    def own(k: int, t: int) -> str | None:
        symbol = lake.symbol_on(int(k), int(t))
        return symbol if symbol in spans and spans[symbol][0] <= str(lake.days[t]) <= spans[symbol][1] else None

    return own


def with_file(lake: ol.Lake, price: Any, marks: dict[str, dict[str, np.ndarray]]) -> Any:
    """``price`` with the days the file covers taken from it alone: one it lacks there has no price."""
    own, blank = from_file(lake, marks), np.full((CUT - mk.OPEN_MINUTE) // mk.MARK_MINUTES, np.nan)

    def both(t: int, rows: np.ndarray) -> np.ndarray:
        out = price(t, rows)
        for j, k in enumerate(rows):
            symbol = own(k, t)
            if symbol:
                out[j] = marks[symbol].get(str(lake.days[t]), blank)
        return out

    return both


def store_price(lake: ol.Lake, parts: dict[str, list[tuple[int, str | None]]], marks: mk.Marks) -> Any:
    n = (CUT - mk.OPEN_MINUTE) // mk.MARK_MINUTES
    blank = np.full(n, np.nan)

    def price(t: int, rows: np.ndarray) -> np.ndarray:
        day = str(lake.days[t])
        held = marks.days.get(day, {})
        got = [held.get(mk.on_day(parts[lake.ids[k]], day), blank) if lake.ids[k] in parts else blank for k in rows]
        return np.array(got).reshape(len(rows), n)

    return price


def not_held(lake: ol.Lake, parts: dict[str, list[tuple[int, str | None]]], marks: mk.Marks, own: Any = None) -> list[str]:
    """The members' months the store was never asked for: a hole in the download, not a quiet stock.
    ``own(k, t)`` names the days a file prices, which need no store."""
    holes = set(marks.not_held)
    out = set()
    for k, i in enumerate(lake.ids):
        if i not in parts:
            continue
        for t in np.flatnonzero(np.any([m[k] for m in lake.member.values()], axis=0)):
            day = str(lake.days[t])
            if not (own and own(k, t)) and (mk.on_day(parts[i], day), day[:7]) in holes:
                out.add(f"{lake.symbol[k]} {day[:7]}")
    return sorted(out)


def file_price(lake: ol.Lake, folder: Path) -> Any:
    """The same marks from the 2016-2019 S&P 500 minute files (``lab.vp.store``): the store's check."""
    from lab.vp import store as vp

    n = (CUT - mk.OPEN_MINUTE) // mk.MARK_MINUTES
    files = {d.day: d for d in vp.manifests(folder)}

    kept: dict[int, dict[str, np.ndarray]] = {}  # each day's file is read once

    def marks_of(t: int) -> dict[str, np.ndarray]:
        d = files.get(str(lake.days[t]))
        cut, out = cut_of(lake.dates[t]), {}
        for symbol, b in (vp.read_day(d) if d else {}).items():
            sel = (b.minute >= mk.OPEN_MINUTE) & (b.minute < cut)
            out[symbol] = np.full(n, np.nan)
            out[symbol][(b.minute[sel] - mk.OPEN_MINUTE) // mk.MARK_MINUTES] = b.close[sel]  # in time order: the last one stays
        return out

    def price(t: int, rows: np.ndarray) -> np.ndarray:
        if t not in kept:
            kept[t] = marks_of(t)
        blank = np.full(n, np.nan)
        return np.array([kept[t].get(lake.symbol_on(int(k), t), blank) for k in rows]).reshape(len(rows), n)

    return price


def _gap(a: list[float], b: list[float]) -> dict[str, Any]:
    d = np.abs(np.asarray(a, float) - np.asarray(b, float))
    d = d[np.isfinite(d)]
    return {"days": len(d), "median": om._r(float(np.median(d)), 8) if len(d) else None, "largest": om._r(float(d.max()), 8) if len(d) else None,
            "over_1bp": int((d > 1e-4).sum())}


def company_check(lake: ol.Lake, price: Any, limit: float = 0.15) -> list[str]:
    """Members whose last price before the cut is more than ``limit`` from the same day's official close,
    with their days: a big half hour, or another company's bars under the ticker. For the reader of the
    gap count only; no row and no column uses it, because the close is not known at the cut."""
    far: dict[str, list[str]] = {}
    member = np.any([m for m in lake.member.values()], axis=0)
    for t in range(1, len(lake.days)):
        if not FIRST_DAY <= str(lake.days[t]) <= LAST_DAY:
            continue
        rows = np.flatnonzero(member[:, t] & np.isfinite(lake.R[:, t]))
        A = price(t, rows)[:, : (cut_of(lake.dates[t]) - mk.OPEN_MINUTE) // mk.MARK_MINUTES]
        held = np.isfinite(A)
        at = np.where(held, np.arange(A.shape[1]), 0).max(1)
        last = np.where(held.any(1), A[np.arange(len(rows)), at], np.nan)
        with np.errstate(invalid="ignore"):
            for k in rows[np.abs(last / lake.R[rows, t] - 1) > limit]:
                far.setdefault(lake.symbol_on(int(k), t), []).append(str(lake.days[t]))
    return [f"{sym}: {len(v)} days, {v[0]} to {v[-1]}" for sym, v in sorted(far.items())]


def files_check(lake: ol.Lake, price: Any, rows: list[dict[str, Any]], folder: Path) -> dict[str, Any]:
    """The S&P 500's columns of 2016-2019 from the store against the same from the minute files: with each
    source's own members, the members only one of them prices, and again over the members both price. If
    the last comparison is clean, the named members are the whole difference of the first."""
    from lab.vp.definitions import FIRST_TEST_TO

    files = file_price(lake, folder)
    columns = (*DAY_COLUMNS, *BREADTH_COLUMNS, "weight")

    def gaps_of(a: list[dict[str, Any]], b: list[dict[str, Any]]) -> dict[str, Any]:
        mine = {r["day"]: r for r in a if r["index"] == "spx"}
        pairs = [(mine[r["day"]], r) for r in b if r["index"] == "spx" and r["day"] in mine and r["weight"] > 0]
        return {c: _gap([x[c] for x, _ in pairs], [y[c] for _, y in pairs]) for c in columns}

    def common(source: Any) -> Any:
        def both(t: int, ks: np.ndarray) -> np.ndarray:
            return np.where((held(lake, price, t, ks) & held(lake, files, t, ks))[:, None], source(t, ks), np.nan)

        return both

    return {**gaps_of(rows, day_rows(lake, files, FIRST_DAY, FIRST_TEST_TO)), "members_only_in": one_sided(lake, price, files, FIRST_DAY, FIRST_TEST_TO),
            "over_the_members_both_price": gaps_of(day_rows(lake, common(price), FIRST_DAY, FIRST_TEST_TO), day_rows(lake, common(files), FIRST_DAY, FIRST_TEST_TO))}


def outcome_check(data: disc.Data, rows: list[dict[str, Any]]) -> dict[str, Any]:
    """The 09:35 level rebuilt from the store against the feature table's, per year through 2021: two
    sources of one price. It is past at 15:50 of the same day, and later years stay unread."""
    sealed = disc.seal(data)
    out: dict[str, Any] = {}
    for index in ol.INDEXES:
        f = sealed.frames[index]
        held = dict(zip(f.days.astype("datetime64[D]").tolist(), f.labels[LABEL]))
        mine = [r for r in rows if r["index"] == index and r["day"].year <= om.LAST_CV_YEAR]
        out[index] = {y: _gap([r["move_0935"] for r in mine if r["day"].year == y], [held.get(r["day"], np.nan) for r in mine if r["day"].year == y])
                      for y in sorted({r["day"].year for r in mine})}
    return out


def explain_0935(lake: ol.Lake, price: Any, data: disc.Data, rows: list[dict[str, Any]], premarket: Any, top: int = 5) -> list[dict[str, Any]]:
    """The days through 2021 on which ``outcome_check`` finds more than 1 bp, each with the members behind
    it. ``premarket(day)`` gives the feature table's source (``outlook.load_premarket``). A member's part
    is its weighted move against the index's in one source less the same in the other; the parts add up
    to the difference. ``rebuilt_bp`` is that source read today less the table: not zero, and the source
    itself has changed since the table was made. Differences only, no price."""
    sealed = disc.seal(data)
    index_of = {d: t for t, d in enumerate(lake.dates)}
    out = []
    for index in ol.INDEXES:
        f = sealed.frames[index]
        held = dict(zip(f.days.astype("datetime64[D]").tolist(), f.labels[LABEL]))
        W = ol.weights(lake, index, prior_only=True)
        for r in rows:
            day, was = r["day"], held.get(r["day"], np.nan)
            if r["index"] != index or day.year > om.LAST_CV_YEAR or not abs(r["move_0935"] - was) > 1e-4:
                continue
            t = index_of[day]
            ks = np.flatnonzero(lake.member[index][:, t] & (W[:, t] > 0))
            w, base = W[ks, t], prior_close(lake, t)[ks]
            theirs = premarket(day)
            quote = [theirs.get(lake.symbol_on(int(k), t), (0, None, None))[2] for k in ks]
            A = price(t, ks)
            n = (cut_of(day) - mk.OPEN_MINUTE) // mk.MARK_MINUTES
            with np.errstate(invalid="ignore"):
                a = A[:, 0] / base - 1
                b = np.array([np.nan if q is None else q for q in quote], float) / base - 1
                a[~np.isfinite(A[:, n - STALE_MARKS : n]).any(1) | (np.abs(a) > ol.BAD_MOVE)] = np.nan
                b[np.abs(b) > ol.BAD_MOVE] = np.nan
            in_a, in_b = np.isfinite(a), np.isfinite(b)
            level = float(w[in_b] @ b[in_b] / w[in_b].sum()) if in_b.any() else 0.0
            part = np.where(in_a, w * (np.nan_to_num(a) - level) / max(w[in_a].sum(), 1e-9), 0.0) - np.where(
                in_b, w * (np.nan_to_num(b) - level) / max(w[in_b].sum(), 1e-9), 0.0)
            most = [j for j in np.argsort(-np.abs(part), kind="stable")[:top] if abs(part[j]) >= 1e-6]
            out.append({
                "index": index, "day": str(day), "difference_bp": om._r(1e4 * (r["move_0935"] - was), 2), "rebuilt_bp": om._r(1e4 * (level - was), 2),
                "members": [f"{lake.symbol_on(int(ks[j]), t)} {1e4 * part[j]:+.2f} bp ("
                            + ("only in the minute store" if not in_b[j] else "only in the feature table's source" if not in_a[j]
                               else f"price {100 * ((1 + a[j]) / (1 + b[j]) - 1):+.2f}%") + f", weight {100 * w[j]:.2f}%)" for j in most],
                "only_store": int((in_a & ~in_b).sum()), "only_table": int((in_b & ~in_a).sum()),
            })
    return out


def held(lake: ol.Lake, price: Any, t: int, rows: np.ndarray) -> np.ndarray:
    """Which of ``rows`` a source prices on day ``t`` by the rule of ``day_columns``: a price in the first
    five minutes and one in the last 30 before the cut."""
    n = (cut_of(lake.dates[t]) - mk.OPEN_MINUTE) // mk.MARK_MINUTES
    p = price(t, rows)
    return np.isfinite(p[:, 0]) & np.isfinite(p[:, n - STALE_MARKS : n]).any(1)


def one_sided(lake: ol.Lake, price: Any, other: Any, first: str, last: str) -> dict[str, list[str]]:
    """The S&P 500 members only one source prices, with their days and how far that source's last price
    before the cut is from the Pattern Lab's daily close. A former member's daily bars are asked for by the
    same ticker, so this alone can't tell a ticker that holds another company: ``filed_check`` does."""
    only: dict[str, dict[str, list[tuple[str, float]]]] = {"store": {}, "files": {}}
    for t in range(1, len(lake.dates)):
        if not first <= str(lake.dates[t]) <= last:
            continue
        ks = np.flatnonzero(lake.member["spx"][:, t] & np.isfinite(prior_close(lake, t)))
        here, there = held(lake, price, t, ks), held(lake, other, t, ks)
        n = (cut_of(lake.dates[t]) - mk.OPEN_MINUTE) // mk.MARK_MINUTES
        for name, source, m in (("store", price, here & ~there), ("files", other, there & ~here)):
            for k in ks[m]:
                p = source(t, np.array([k]))[0, :n]
                off = abs(p[np.isfinite(p)][-1] / lake.R[k, t] - 1)
                only[name].setdefault(lake.symbol_on(int(k), t), []).append((str(lake.dates[t]), float(off)))
    return {name: [f"{sym}: {len(v)} days, {v[0][0]} to {v[-1][0]}; from the day's close: median {100 * np.nanmedian([x for _, x in v]):.2f}%, "
                   f"largest {100 * np.nanmax([x for _, x in v]):.2f}%" for sym, v in sorted(got.items(), key=lambda x: (-len(x[1]), x[0]))]
            for name, got in only.items()}


#: What two companies whose tickers changed hands on 2017-09-01 filed themselves about their share price:
#: ticker, first and last day, lowest and highest price. DuPont: Item 5 of the 10-K for 2016
#: (0000030554-17-000004). Dow Chemical: the closing price on the cover of its own (0000029915-17-000011).
FILED_PRICES = (
    ("DD", "2016-01-01", "2016-03-31", 50.71, 65.70),
    ("DD", "2016-04-01", "2016-06-30", 61.62, 69.40),
    ("DD", "2016-07-01", "2016-09-30", 61.12, 71.09),
    ("DD", "2016-10-01", "2016-12-31", 66.19, 75.86),
    ("DOW", "2016-06-30", "2016-06-30", 49.71, 49.71),
)


def filed_check(lake: ol.Lake, price: Any) -> list[str]:
    """The minute prices of ``FILED_PRICES``' tickers against what the companies filed, in percent: the
    lowest and highest five-minute price of a quarter, or the last one before the cut against a close."""
    out = []
    for symbol, first, last, low, high in FILED_PRICES:
        seen: list[np.ndarray] = []
        for t in range(1, len(lake.dates)):
            if first <= str(lake.dates[t]) <= last:
                ks = [k for k in np.flatnonzero(lake.member["spx"][:, t]) if lake.symbol_on(int(k), t) == symbol]
                p = price(t, np.array(ks, int))
                seen += [q[np.isfinite(q)] for q in p if np.isfinite(q).any()]
        if not seen:
            out.append(f"{symbol} {first} to {last}: no prices")
        elif first == last:
            out.append(f"{symbol} {first}: last price before the cut {100 * (seen[-1][-1] / low - 1):+.1f}% from the filed close")
        else:
            every = np.concatenate(seen)
            out.append(f"{symbol} {first} to {last}: {len(seen)} days, lowest {100 * (every.min() / low - 1):+.1f}% and "
                       f"highest {100 * (every.max() / high - 1):+.1f}% from the filed ones")
    return out


def gaps(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Per index and year: sessions, those left out for too little weight, and the weight held."""
    out: dict[str, Any] = {}
    for index in ol.INDEXES:
        out[index] = {}
        for y in sorted({r["day"].year for r in rows}):
            v = [r for r in rows if r["index"] == index and r["day"].year == y]
            w = np.array([r["weight"] for r in v])
            left = [str(r["day"]) for r in v if r["weight"] < MIN_WEIGHT]
            out[index][y] = {"sessions": len(v), "left_out": left, "left_out_share": om._r(len(left) / len(v)), "weight_median": om._r(float(np.median(w))),
                             "weight_lowest": om._r(float(w.min())), "members_dropped": sum(len(r["dropped"]) for r in v)}
    return out


def too_many_gaps(g: dict[str, Any]) -> list[str]:
    return [f"{index} {y}: {len(v['left_out'])} of {v['sessions']} sessions" for index, years in g.items() for y, v in years.items()
            if v["left_out_share"] > MAX_LEFT_OUT]


TABLE_NUMBERS = (*DAY_COLUMNS, *BREADTH_COLUMNS, *CAL_COLUMNS, "move_0935", "weight")


def write_days(out_dir: Path, rows: list[dict[str, Any]], notes: dict[str, Any]) -> tuple[Path, str]:
    import pyarrow as pa

    rows = sorted(rows, key=lambda r: (r["index"], r["day"]))
    table = pa.table({
        "index": pa.array([r["index"] for r in rows], pa.string()), "day": pa.array([r["day"] for r in rows], pa.date32()),
        **{c: pa.array([float(r[c]) for r in rows], pa.float64()) for c in TABLE_NUMBERS},
        "members": pa.array([r["members"] for r in rows], pa.int32()), "used": pa.array([r["used"] for r in rows], pa.int32()),
        "dropped": pa.array([",".join(r["dropped"]) for r in rows], pa.string()),
    })
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp = out_dir / ".tmp-days.parquet"
    sha = hashlib.sha256(om.write_parquet(table, tmp)).hexdigest()
    path = out_dir / f"days-{sha[:12]}.parquet"
    tmp.rename(path)
    path.with_suffix(".json").write_text(json.dumps({"sha256": sha, **notes}, indent=1, sort_keys=True, default=om._plain) + "\n")
    return path, sha


def load_days(out_dir: Path, sha: str) -> dict[str, dict[dt.date, dict[str, float]]]:
    """The table the reviewer named, by its whole sha256: index -> day -> columns."""
    import pyarrow.parquet as pq

    path = out_dir / f"days-{sha[:12]}.parquet"
    if len(sha) != 64 or not path.exists():
        raise SystemExit(f"no table of the days with sha256 {sha}")
    if hashlib.sha256(path.read_bytes()).hexdigest() != sha:
        raise SystemExit(f"{path.name} is not the file it was")
    out: dict[str, dict[dt.date, dict[str, float]]] = {i: {} for i in ol.INDEXES}
    for r in pq.read_table(path).to_pylist():
        out[r["index"]][r["day"]] = {c: float("nan") if r[c] is None else float(r[c]) for c in TABLE_NUMBERS}
    return out


# ---------------------------------------------------------------------------
# The series


def build_series(data: disc.Data, days: dict[str, dict[dt.date, dict[str, float]]], index: str) -> om.Series:
    """One row per session ``D`` with an outcome whose session before, ``P``, has a row in the feature
    table and enough weight at 15:50. The table's columns come from ``P``'s row (they stood at the
    close before ``P``); nothing is read from ``D``'s row but the outcome."""
    f = data.frames[index]
    daily = om.model_columns(data.columns, "close", {"close": DAILY_FAMILIES})
    when = [d.astype(object) for d in f.days.astype("datetime64[D]")]
    y = f.labels[LABEL]
    rows = []
    for i in range(f.history_rows + 1, len(when)):
        p = when[i - 1]
        held = days[index].get(p)
        if (when[i].year >= om.FIRST_YEAR and np.isfinite(y[i]) and of.next_session(p) == when[i]
                and held is not None and held["weight"] >= MIN_WEIGHT):
            rows.append(i)
    r = np.array(rows, int)
    today = {c: np.array([days[index][when[i - 1]][c] for i in rows]) for c in (*DAY_COLUMNS, *BREADTH_COLUMNS, *CAL_COLUMNS)}
    X = {**{f"prev_{c}": np.asarray(f.X[c], float)[r - 1] for c in daily}, **today}
    raw = {"day_move": today["day_move"], "vix_prev": X["prev_vol_vix"], "vix_prev_chg_1": X["prev_vol_vix_chg_1"],
           # ``om.cv_series`` computes model 3's baselines from these names; ``cross_validate`` replaces them.
           "own_ret_1": X["prev_own_ret_1"], "vol_vix": X["prev_vol_vix"], "vol_vix_chg_1": X["prev_vol_vix_chg_1"]}
    years = f.years[r]
    return om.Series(f"{index}-{LABEL}-{SNAPSHOT}", index, LABEL, SNAPSHOT, r, f.days[r], years, (y[r] > 0).astype(float),
                     list(X), np.column_stack(list(X.values())), raw)


def without(s: om.Series, columns: tuple[str, ...]) -> om.Series:
    keep = [j for j, c in enumerate(s.columns) if c not in columns]
    return dataclasses.replace(s, columns=[s.columns[j] for j in keep], X=s.X[:, keep])


def baselines(s: om.Series, fit: np.ndarray, rows: np.ndarray) -> dict[str, np.ndarray]:
    """``BASELINES`` on ``rows``, fitted on ``fit``; a row without an input gets the base rate, as live."""
    base = float(s.y[fit].mean())

    def one(*names: str) -> np.ndarray:
        F = np.column_stack([s.raw[n] for n in names])
        ok = np.isfinite(F).all(1)
        p = np.full(len(rows), base)
        if ok[fit].sum() >= om.MIN_FIT_ROWS and ok[rows].any():
            m = logistic_fit(F[fit][ok[fit]].tolist(), [bool(v) for v in s.y[fit][ok[fit]]])
            p[ok[rows]] = om._lp(m, F[rows][ok[rows]])
        return p

    return {k: om.clip(v) for k, v in (("base", np.full(len(rows), base)), ("vix_prev", one("vix_prev", "vix_prev_chg_1")), ("day_move", one("day_move")))}


def pooled_baselines(s: om.Series, fs: list[om.Fold]) -> dict[str, np.ndarray]:
    parts = [baselines(s, om.train_rows(s, f.fit), np.flatnonzero(s.years == f.validate)) for f in fs]
    return {k: np.concatenate([p[k] for p in parts]) for k in BASELINES}


# ---------------------------------------------------------------------------
# Cross-validation and the pre-commit


def folds_for(s: om.Series) -> om.FoldPlan:
    years = list(range(om.FIRST_YEAR, om.WALK_FORWARD_YEARS[-1] + 1))
    return om.FoldPlan(om.folds({int(v) for v in s.years}), [], om.folds(years, om.WALK_FORWARD_YEARS, last=years[-1]), [])


def cross_validate(s: om.Series, plan: om.FoldPlan) -> dict[str, Any]:
    """Model 3's procedure without discovery flags; the baselines and what is judged against them are
    this version's. Which model is chosen does not depend on any baseline."""
    r = om.cv_series(s, plan.fs, [], None)
    if "skipped" in r:
        raise SystemExit(f"{s.key}: {r['skipped']}")
    _, fs, p, y, rows = m4.champion_predictions(s, r, plan, None)
    bl = pooled_baselines(s, fs)
    days = s.days[rows]
    r["baselines"] = r["baselines_champion_folds"] = {k: om.score(v, y, full=False) for k, v in bl.items()}
    r["vs_baselines"] = {k: om.compare(p, v, y, days) for k, v in bl.items()}
    r["best_baseline"] = min(bl, key=lambda k: om.log_loss(bl[k], y))
    r["beats"] = {k: v["interval"] is not None and v["interval"][1] < 0 for k, v in r["vs_baselines"].items()}
    r["cv_beats_base"], r["cv_beats_best_baseline"] = r["beats"]["base"], r["beats"][r["best_baseline"]]
    r["day_move_vs_base"] = om.compare(bl["day_move"], bl["base"], y, days)
    r["champion_in_words"] = om.in_words(s, r, p, s.years[rows], list(r["champion_folds"]), bl,
                                         r["candidates"][r["champion"]]["columns_used_by_year"])
    r["new_families"] = {k: m4.family_effect(s, without(s, c), r, plan, None) for k, c in NEW_FAMILIES.items()}
    return r


def settings() -> dict[str, Any]:
    """Model 3's settings with this version's changes; the lists of what changed are part of the hash."""
    s3 = om.settings()
    s = {k: v for k, v in s3.items() if k not in ("earnings_variant", "flags")}
    s.update({
        "version": MODEL_VERSION,
        "families": {SNAPSHOT: [*(f"prev_{f}" for f in DAILY_FAMILIES), "day", "breadth", "cal"]},
        "columns_by": "the feature table's close-snapshot columns of these families, read from the row of P (they stood at the close "
                      "before P) and named prev_; the day's own columns from the members' 1-minute bars",
        "columns_today": [*DAY_COLUMNS, *BREADTH_COLUMNS, *CAL_COLUMNS],
        "rows": "sessions D from 2016-01-06 with an outcome, whose session before, P, has a feature-table row and at least "
                f"{MIN_WEIGHT:.0%} of the index's weight priced; the same rows for the model and every baseline",
        "freeze": {SNAPSHOT: "15:50 New York in session P (12:50 on a half day)"},
        "day": {
            "price": "a member's price at a mark is the close of its last 1-minute bar that ended by it, as traded; marks every five "
                     "minutes from 09:35 to the cut",
            "members": f"a prior close, a price in the first five minutes and a trade in the last {STALE_MARKS * mk.MARK_MINUTES} minutes before the cut; "
                       f"a price more than {ol.BAD_MOVE:.0%} from the prior close is dropped (the member too, when it is the first or last)",
            "weights": "the prior close's, over the members used", "prior_close": "in the day's own units (outlook.member_day)",
            "last_hour": "from 14:50 (11:50 on a half day)",
            "range": "where the last mark lies between the lowest and highest mark of the index's own path, not the members' highs and lows",
            "gate": f"no test when more than {MAX_LEFT_OUT:.0%} of the sessions of any index and year are left out",
        },
        "calendar": "of session P: weekday, first and last session of the month, the session before a market holiday, monthly expiry",
        "not_read": "SPY, QQQ, any quote, any price after the cut, any after-hours price, any release or earnings calendar",
        "champion_rule": f"lowest pooled log loss of logistic and lightgbm on the folds; within {om.TIE} logistic; the other runs in shadow; "
                         "no discovery flags",
        "baselines": BASELINES, "baseline_rule": BASELINE_RULE,
        "feature_table": {**ACCEPTED_TABLE, "dir": f"features/{FEATURE_DIR}", "columns_of": COLUMNS_OF},
        "new_family_report": "the champion's procedure without the day's columns, without the breadth columns and without both",
        "second_look": {"years": list(om.WALK_FORWARD_YEARS), "label": SECTION8["label"], "dm_pass_t": SECTION8["diebold_mariano"]["pass_t"],
                        "pass_means": SECTION8["pass_means"]},
        "live_pass": m4.LIVE_PASS, "sealed": "no price and no label from 2025-01-02 on is read; 2022-2024 is read once, by the second look",
        "carried_from": om.MODEL_VERSION,
    })
    s["changed_from_model_3"] = sorted(k for k in s if k in s3 and om.canonical(s[k]) != om.canonical(s3[k]))
    s["not_used_from_model_3"] = sorted(k for k in s3 if k not in s)
    return s


def second_look_spec() -> dict[str, Any]:
    return {
        "years": list(om.WALK_FORWARD_YEARS),
        "fit": "the model scoring year Y is refitted once on every row of 2016 to Y-1, less the last session before Y; the pre-commit's "
               "settings, calibration method and k are used as they are",
        "calibration": "year Y's calibrator is fitted on the out-of-sample probabilities of every earlier year from 2017",
        "baselines": "fitted on the same rows as the model scoring Y", "judged": "the pre-commit's champion per index; the shadow is "
        "scored and reported the same way", "section8": SECTION8, "live_pass": m4.LIVE_PASS,
        "runs_once": "whatever the cross-validation says; a start after a written result is refused",
    }


def load_table(home: Path) -> disc.Data:
    """The accepted feature table, with the columns of ``COLUMNS_OF`` alone."""
    features = ol.outlook_dir(home) / "features"
    data = disc.load(features / FEATURE_DIR)
    check_table(data, ACCEPTED_TABLE)
    return oc.as_v1(data, json.loads((features / COLUMNS_OF / "manifest.json").read_text()))


def check_table(data: disc.Data, accepted: dict[str, str]) -> None:
    for k, v in accepted.items():
        if data.inputs.get(k) != v:
            raise SystemExit(f"the feature table's {k} is {data.inputs.get(k)}, not the accepted {v}")


def precommit(data: disc.Data, days: dict[str, dict[dt.date, dict[str, float]]], days_sha: str, code: tuple[str, bool],
              accepted: dict[str, str] | None = None) -> tuple[dict[str, Any], dict[str, Any]]:
    """Every choice, from labels through 2021 only; returns (pre-commit, report)."""
    check_table(data, ACCEPTED_TABLE if accepted is None else accepted)
    refuse_gaps(days)
    sealed = disc.seal(data)  # every label from 2022 emptied before anything reads them
    series: dict[str, Any] = {}
    report: dict[str, Any] = {}
    for index in ol.INDEXES:
        t0 = time.time()
        s = build_series(sealed, days, index)
        plan = folds_for(s)
        r = report[s.key] = cross_validate(s, plan)
        entry = om.series_entry(r, plan, {"result": {"targets": {}}}, s.key)
        for k in ("flag_folds", "walk_forward_2022_flags"):
            entry.pop(k)
        entry |= {"rows": {int(y): int((s.years == y).sum()) for y in np.unique(s.years)}, "beats": r["beats"],
                  "day_move_vs_base": {k: r["day_move_vs_base"][k] for k in ("mean", "dm_t", "interval")},
                  "new_families": {f: {"log_loss_with": e["log_loss_with"], "log_loss_without": e["log_loss_without"],
                                       **{k: e["with_minus_without"][k] for k in ("mean", "dm_t", "interval")}} for f, e in r["new_families"].items()}}
        series[s.key] = entry
        om.emit(event="series", key=s.key, seconds=round(time.time() - t0, 1))
    pc = {
        "model_version": MODEL_VERSION, "code_commit": code[0], "code_clean": code[1], "inputs": {**data.inputs, "days_sha256": days_sha},
        "settings": settings(), "second_look": second_look_spec(), "series": series, "disclosure": DISCLOSURE,
        "cv_report_sha256": hashlib.sha256(om.canonical(report)).hexdigest(), "runs_once_on_this_hash": ["second look 2022-2024"],
    }
    return pc, report


def refuse_gaps(days: dict[str, dict[dt.date, dict[str, float]]]) -> None:
    for index, held in days.items():
        for y in sorted({d.year for d in held}):
            w = np.array([v["weight"] for d, v in held.items() if d.year == y])
            left = int((w < MIN_WEIGHT).sum())
            if left > MAX_LEFT_OUT * len(w):
                raise SystemExit(f"{index} {y}: {left} of {len(w)} sessions have too little weight at the cut; no test on this table")


# ---------------------------------------------------------------------------
# The second look, once


def check_second_look(pc: dict[str, Any], data: disc.Data, days_sha: str) -> None:
    for name, mine in (("model_version", MODEL_VERSION), ("settings", settings()), ("second_look", second_look_spec()),
                       ("inputs", {**data.inputs, "days_sha256": days_sha})):
        if om.canonical(pc.get(name)) != om.canonical(mine):
            raise SystemExit(f"the pre-commit's {name} differs from this code's; a change is a new version, not a re-run")


def prepare_second_look(data: disc.Data, days: dict[str, dict[dt.date, dict[str, float]]], days_sha: str, pc: dict[str, Any]
                        ) -> list[tuple[om.Series, om.FoldPlan, dict[str, Any]]]:
    """Every check before anything is logged: versions, rules, inputs, columns, and the champion's
    cross-validated log loss, which this code must reproduce to 1e-6."""
    check_second_look(pc, data, days_sha)
    out = []
    for index in ol.INDEXES:
        cs = build_series(disc.seal(data), days, index)
        ps = pc["series"][cs.key]
        if cs.columns != ps["columns"]:
            raise SystemExit(f"{cs.key}: the model's columns differ from the pre-commit's")
        t = ps["types"][ps["champion"]]
        k = t["shrink_k"] if t["shrink_k"] is not None else 1.0
        fs = folds_for(cs).fs
        ll = om.log_loss(*om.calibrated(om.oos_predictions(cs, om.needed_years(fs), ps["champion"], t["setting"]), fs, t["calibration"], k)[:2])
        if abs(ll - ps["cv_log_loss"][ps["champion"]]) > 1e-6:
            raise SystemExit(f"{cs.key}: this code gives CV log loss {ll:.6f}, the pre-commit {ps['cv_log_loss'][ps['champion']]:.6f}")
        s = build_series(disc.seal(data, disc.HOLDOUT_FROM), days, index)
        out.append((s, folds_for(s), ps))
    return out


def second_look(prepared: list[tuple[om.Series, om.FoldPlan, dict[str, Any]]], data: disc.Data, pc_sha: str
                ) -> tuple[dict[str, Any], dict[str, list[Any]], dict[str, Any]]:
    """Section 8 on 2022-2024 with nothing chosen here: (result, daily rows, fitted models)."""
    out: dict[str, Any] = {}
    models: dict[str, Any] = {}
    daily: dict[str, list[Any]] = {c: [] for c in ("date", "year", "series", "candidate", "label_return", "y", "raw_p", "p",
                                                   *(f"{b}_p" for b in BASELINES), "calibrator", "range_capped")}
    for s, plan, ps in prepared:
        ret = np.asarray(data.frames[s.index].labels[LABEL], float)
        bl = pooled_baselines(s, plan.wf)
        res: dict[str, Any] = {"champion": ps["champion"], "candidates": {}}
        models[s.key] = {}
        for name in (ps["champion"], *ps["shadow"]):
            t = ps["types"][name]
            k = t["shrink_k"] if t["shrink_k"] is not None else 1.0
            o = om.oos_predictions(s, om.needed_years(plan.wf), name, t["setting"], last=om.WALK_FORWARD_YEARS[-1], keep=om.WALK_FORWARD_YEARS)
            cd = om.calibrated_days(o, plan.wf, t["calibration"], k)
            p, y, rows = cd["p"], cd["y"], cd["rows"].astype(int)
            when = s.days[rows]
            res["candidates"][name] = {
                "section8": om.section8(p, y, when, bl, None, SECTION8), "vs_baselines": {b: om.compare(p, v, y, when) for b, v in bl.items()},
                "calibration_guards": om.guards_hit(o, plan.wf, t["calibration"]),
                "columns_used_by_year": {u: o.used[u] for u in om.WALK_FORWARD_YEARS},
                "confident_days": m4.confident_days(p, y, s.years[rows]),
            }
            models[s.key][name] = {int(u): {"model": o.models[u], "calibrator": cd["calibrators"][u], "k": k if t["calibration"] == "platt_shrink" else 1.0}
                                   for u in om.WALK_FORWARD_YEARS}
            n = len(rows)
            for c, v in {"date": when, "year": s.years[rows], "series": [s.key] * n, "candidate": [name] * n, "label_return": ret[s.rows[rows]],
                         "y": y.astype(int), "raw_p": cd["raw"], "p": p, **{f"{b}_p": v for b, v in bl.items()},
                         "calibrator": cd["kind"], "range_capped": cd["capped"].astype(bool)}.items():
                daily[c] += list(v) if c == "date" else [x.item() if isinstance(x, np.generic) else x for x in v]
        c8 = res["candidates"][ps["champion"]]["section8"]
        y = np.concatenate([s.y[s.years == f.validate] for f in plan.wf])
        when = np.concatenate([s.days[s.years == f.validate] for f in plan.wf])
        res |= {"checks": c8["checks"], "passed": c8["passed"], "result": SECTION8["pass_means"] if c8["passed"] else "did not pass its second look",
                "day_move_vs_base": om.compare(bl["day_move"], bl["base"], y, when)}
        out[s.key] = res
    doc = {"model_version": MODEL_VERSION, "precommit_sha256": pc_sha, "years": list(om.WALK_FORWARD_YEARS), "label": SECTION8["label"],
           "section8": SECTION8, "live_pass": m4.LIVE_PASS, "disclosure": DISCLOSURE, "series": out}
    return doc, daily, models


# ---------------------------------------------------------------------------


def model_dir(home: Path) -> Path:
    return ol.outlook_dir(home) / "model" / VERSION_DIR


def summary(pc: dict[str, Any]) -> list[str]:
    lines = om.summary(pc)
    for key, s in pc["series"].items():
        lines.append(f"  {key}: beats {', '.join(k for k, v in s['beats'].items() if v) or 'none'} of {', '.join(s['beats'])}; the day's move alone "
                     f"minus the base rate {s['day_move_vs_base']['mean']} {s['day_move_vs_base']['interval']}; "
                     + "; ".join(f"{f} adds {e['mean']} {e['interval']}" for f, e in s["new_families"].items()))
    return lines


def main_days(a: argparse.Namespace, home: Path, out_dir: Path, data: disc.Data, code: tuple[str, bool]) -> int:
    import psycopg

    from lab import bars as lb

    t0 = time.time()
    daily, minutes, shares = (Path(f).expanduser() if f else None for f in (a.daily, a.minutes, a.shares))
    fix = oc.read_corrections(daily, minutes, a.remove, shares, a.ticker) if daily else None
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn, mk.connect_store() as store:
        conn.execute("set default_transaction_read_only = on")
        lake = of.filed_counts_only(ol.load_lake(conn, LAST_DAY, **({"correct": fix.apply} if fix else {})))
        source = lb.MarketStoreSource(store, lb.Rounding())
        parts, missing = mk.resolve(source, lb.lab_refs(conn, lake.ids))
        if fix:
            lake = fix.complete_lake(lake, oc.unpriced_periods(conn, fix.missing()))
        version = source.version()
    ids = sorted({sid for p in parts.values() for sid, _ in p})
    marks = read_all(ids, FIRST_DAY, LAST_DAY, a.workers)
    own_marks = file_marks(minutes) if minutes else {}
    price = with_file(lake, store_price(lake, parts, marks), own_marks)
    rows = day_rows(lake, price)
    g = gaps(rows)
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        conn.execute("set default_transaction_read_only = on")

        def premarket(day: dt.date) -> dict[str, tuple[int, float | None, float | None]]:
            held = ol.load_premarket(conn, only=str(day)).get(day, {})
            return fix.premarket_of(day, held) if fix else held

        why = explain_0935(lake, price, data, rows, premarket)
    notes = {
        "model_version": MODEL_VERSION, "code_commit": code[0], "code_clean": code[1], "first": FIRST_DAY, "last": LAST_DAY, "store_version": version[0],
        "gaps": g, "members_not_in_store": [m for m in missing if m not in own_marks],
        "member_months_not_held": not_held(lake, parts, marks, from_file(lake, own_marks)), "feature_table": data.inputs,
        **({"corrections": fix.summary(), "members_without_a_weight": oc.without_a_weight(lake), "minutes_from_the_file": sorted(own_marks),
            "files": {f.name: oc.sha_of(f) for f in (daily, minutes, shares) if f}} if fix else {}),
        "check_company": company_check(lake, price), "check_filed_prices": filed_check(lake, price), "check_0935": outcome_check(data, rows), "check_0935_days": why,
        **({"check_files_spx_2016_2019": files_check(lake, price, rows, Path(a.files).expanduser())} if a.files else {}),
    }
    path, sha = write_days(out_dir, rows, notes)
    print(f"{len(rows)} index-days; written to {path}")
    print(f"sha256 {sha}")
    print(json.dumps(notes, indent=1, sort_keys=True, default=om._plain))
    bad = too_many_gaps(g)
    print("Too many sessions left out, no test on this table: " + "; ".join(bad) if bad else "Gaps are within the rule.")
    print(f"{time.time() - t0:.0f} s; no result was read")
    return 0


def main_second_look(a: argparse.Namespace, out_dir: Path, data: disc.Data, code: tuple[str, bool]) -> int:
    body = Path(a.precommit).read_bytes()
    pc_sha, pc = hashlib.sha256(body).hexdigest(), json.loads(body)
    days_sha = pc["inputs"]["days_sha256"]
    prepared = prepare_second_look(data, load_days(out_dir, days_sha), days_sha, pc)
    ledger = out_dir / "second_look_ledger.jsonl"
    om.wf_ledger_start(ledger, pc_sha, code[0], om.wf_outputs(out_dir, pc_sha))
    doc, daily, models = second_look(prepared, data, pc_sha)
    doc["code_commit"] = code[0]
    files = m4.wf_write(out_dir, pc_sha, doc, daily, models)
    om.log(ledger, {"event": "result", "precommit_sha256": pc_sha, "files": files})
    print(f"Second look 2022-2024 under pre-commit {pc_sha[:12]} ({MODEL_VERSION}; code {code[0][:12]})")
    for n, f in files.items():
        print(f"  {n}: {f['file']} sha256 {f['file_sha256']}")
    print("\n".join(om.wf_summary(doc)))
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_preclose_model")
    p.add_argument("stage", choices=("days", "precommit", "secondlook"))
    p.add_argument("--home", required=True)
    p.add_argument("--files", help="days: the folder of the 2016-2019 S&P 500 minute files, to check the store against")
    p.add_argument("--workers", type=int, default=6, help="days: months read side by side")
    p.add_argument("--daily", help="days: corrected daily bars of members the Pattern Lab prices as another company (lab.outlook_corrected)")
    p.add_argument("--minutes", help="days: the same members' own 1-minute bars; every member in it is priced from it")
    p.add_argument("--shares", help="days: filed share counts of members the Pattern Lab has none for")
    p.add_argument("--ticker", action="append", default=[], help="days: take only this ticker from the daily file (repeat)")
    p.add_argument("--remove", action="append", default=[], help="days: TICKER:FROM:TO, a membership that must not count")
    p.add_argument("--days-sha", help="precommit: the whole sha256 of the table of the days, as reviewed")
    p.add_argument("--precommit", help="secondlook: the pre-commit file")
    a = p.parse_args(argv)
    if bool(a.daily) != bool(a.minutes) or ((a.shares or a.ticker or a.remove) and not a.daily):
        p.error("--daily and --minutes go together, and --shares, --ticker and --remove with them")
    if a.stage != "days" and a.daily:
        p.error("the member files are read by the days stage only")
    if a.stage == "precommit" and not a.days_sha:
        p.error("precommit needs --days-sha")
    if a.stage == "secondlook" and not a.precommit:
        p.error("secondlook needs --precommit")
    if a.stage != "days":
        from lab.model import lightgbm

        lightgbm()  # on the Mac its first load restarts the process, so before anything is logged
    home = Path(a.home)
    out_dir = model_dir(home)
    out_dir.mkdir(parents=True, exist_ok=True)
    code = om.code_commit(Path(__file__).resolve().parent.parent)
    if not code[1]:
        raise SystemExit(f"the trainer's files differ from commit {code[0][:12]}; a run names a clean commit")
    data = load_table(home)
    if a.stage == "days":
        return main_days(a, home, out_dir, data, code)
    if a.stage == "secondlook":
        return main_second_look(a, out_dir, data, code)
    days = load_days(out_dir, a.days_sha)
    ledger = out_dir / "precommit_ledger.jsonl"
    om.log(ledger, {"event": "start", "code_commit": code[0], "days_sha256": a.days_sha})
    pc, report = precommit(data, days, a.days_sha, code)
    path, sha = om.write(out_dir, pc, report)
    om.log(ledger, {"event": "result", "precommit_sha256": sha, "file": path.name})
    print(f"Pre-commit {sha} ({MODEL_VERSION}; code {code[0][:12]}; days {a.days_sha[:12]}; labels through {om.LAST_CV_YEAR} only)")
    print("\n".join(summary(pc)))
    print(f"written to {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
