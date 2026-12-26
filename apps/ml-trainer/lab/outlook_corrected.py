"""What corrected member bars would change in the index outlook: a trial, nothing live (owner's
reviewer, 2026-12-26).

    python -m lab.outlook_corrected --home H --events F --precommit FILE --daily FILE [--minutes FILE]
        [--shares FILE] [--ticker T ...] [--remove TICKER:FROM:TO ...]
        [--period INDEX:TICKER:FROM:TO ...] --out FOLDER [--sessions 60]

The feed links a ticker's history to the company that holds it today, so DD before 2017-09-01 was
Dow Chemical, and old DuPont had no prices. This builds the feature table twice from the store as it
is now, once as stored (``control``) and once with the bars of ``--daily`` and ``--minutes`` in place
of the stored ones for their tickers' time in the index and without the memberships of ``--remove``
(``corrected``). A member the store has no prices for joins when ``--shares`` gives its filed share
counts. On both tables it fits what the live runs read, with the settings already in force:

- the pre-commit's models and calibrators (``outlook_live_model``), its settings and choices kept;
- the month's baselines (``outlook_live.fit_baselines``);
- the overnight number's fit before the close (``outlook_preclose.build_fit``).

It then lists every fitted number and each probability of the last ``--sessions`` sessions, as stored
(the files the live runs read), control and corrected. Corrected less control is the effect of the
bars; control less stored is what else has changed in the store since the live fit.

Nothing is written to the store, and nothing under ``lab/ml/outlook``: every file goes to ``--out``.
Labels from 2025-01-02 stay sealed for the models, as in the live fit.
"""

from __future__ import annotations

import argparse
import csv
import dataclasses
import datetime as dt
import gzip
import hashlib
import json
import os
import time
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, field
from multiprocessing import get_context
from pathlib import Path
from typing import Any

import numpy as np

from lab import outlook as ol
from lab import outlook_discovery as disc
from lab import outlook_features as of
from lab import outlook_live as lv
from lab import outlook_live_model as lm
from lab import outlook_model as m
from lab import outlook_preclose as pre

TABLES = ("control", "corrected")
#: Minutes after midnight, New York: pre-market from 4:00 to 9:05, the 9:35 price from the bars of 9:30 to 9:34.
PRE_FROM, PRE_TO, OPEN, NINE_35 = 240, 545, 570, 575


@dataclass
class Corrections:
    #: ticker -> day -> adjusted open, adjusted close, raw close
    daily: dict[str, dict[dt.date, tuple[float, float, float]]] = field(default_factory=dict)
    #: ticker -> day -> pre-market bars (5-minute), last pre-market price, 9:35 price
    premarket: dict[str, dict[dt.date, tuple[int, float | None, float | None]]] = field(default_factory=dict)
    #: ticker, first day, first day out
    remove: list[tuple[str, dt.date, dt.date]] = field(default_factory=list)
    #: ticker -> share counts by the day they were filed, for members the store has none (or another company's) for
    shares: dict[str, list[tuple[dt.date, float]]] = field(default_factory=dict)
    #: (index, ticker, first day, first day out) of members the store's member list lacks altogether
    periods: list[tuple[str, str, dt.date, dt.date | None]] = field(default_factory=list)
    #: Filled below. Member days replaced or added, by ticker, and those of them left without a price.
    replaced: dict[str, list[dt.date]] = field(default_factory=lambda: defaultdict(list))
    unpriced: dict[str, list[dt.date]] = field(default_factory=lambda: defaultdict(list))
    removed: dict[str, list[dt.date]] = field(default_factory=lambda: defaultdict(list))
    #: Tickers to remove that share a row with another one, so the lake counts the company once already.
    counted_once: dict[str, list[dt.date]] = field(default_factory=lambda: defaultdict(list))
    #: Replaced days next to a member day of the same row that keeps the stored prices: a move across two sources.
    seams: list[tuple[str, dt.date]] = field(default_factory=list)
    #: ticker -> (lake row, day indexes) replaced
    rows: dict[str, list[tuple[int, list[int]]]] = field(default_factory=lambda: defaultdict(list))
    added: list[str] = field(default_factory=list)
    still_absent: list[str] = field(default_factory=list)
    #: The file's tickers whose membership starts after the lake's last day (a lake cut at an earlier day).
    after_the_end: list[str] = field(default_factory=list)

    def apply(self, days: np.ndarray, O: np.ndarray, C: np.ndarray, R: np.ndarray, member: dict[str, np.ndarray],
              symbol_on: Any, spans: dict[int, list[tuple[Any, Any, str]]]) -> None:
        """Changes the lake's arrays in place (``ol.load_lake``'s ``correct``). A ticker's member days
        between its file's first and last day take the file's prices; one the file lacks has no price.
        Days before them, wanted for the moving averages, take the file's prices or none at all."""
        dates = [d.astype(object) for d in days]
        anywhere = np.logical_or.reduce(list(member.values()))
        for ticker, bars in self.daily.items():
            first, last = min(bars), max(bars)
            for k in np.flatnonzero(anywhere.any(1)):
                own = np.flatnonzero(anywhere[k])
                at = [int(t) for t in own if first <= dates[t] <= last and symbol_on(int(k), int(t)) == ticker]
                if not at:
                    continue
                before = range(at[0]) if own[0] == at[0] else ()
                for t in [*before, *at]:
                    O[k, t], C[k, t], R[k, t] = bars.get(dates[t], (np.nan, np.nan, np.nan))
                kept = set(own.tolist()) - set(at)
                self.seams += [(ticker, dates[t]) for t in at if t + 1 in kept or t - 1 in kept]
                self.rows[ticker].append((int(k), at))
                self.replaced[ticker] += [dates[t] for t in at]
                self.unpriced[ticker] += [dates[t] for t in at if dates[t] not in bars]
        for ticker, start, end in self.remove:
            for k, held in spans.items():
                for t in np.flatnonzero(anywhere[k]):
                    names = {s for a, b, s in held if a <= days[t] and (b is None or days[t] < b)}
                    if not (start <= dates[t] < end and ticker in names):
                        continue
                    if names != {ticker}:
                        self.counted_once[ticker].append(dates[t])
                        continue
                    for on in member.values():
                        on[k, t] = False
                    self.removed[ticker].append(dates[t])
            if not (self.removed[ticker] or self.counted_once[ticker]):
                raise SystemExit(f"{ticker}: no member day between {start} and {end} to leave out")

    def missing(self) -> list[str]:
        """The file's tickers that no row of the lake holds in their time."""
        return sorted(set(self.daily) - set(self.rows))

    def complete(self, inp: of.Inputs, unpriced: list[tuple[str, str, dt.date, dt.date | None]]) -> of.Inputs:
        """The inputs on ``complete_lake``'s lake, with their minutes to match."""
        return self.minutes(dataclasses.replace(inp, lake=self.complete_lake(inp.lake, unpriced)))

    def complete_lake(self, lake: ol.Lake, unpriced: list[tuple[str, str, dt.date, dt.date | None]]) -> ol.Lake:
        """The lake with a row for each member the store has no prices for.

        ``unpriced``: (index, ticker, first day, first day out) of the member list's periods without an
        instrument; ``self.periods`` are added to them. Such a member needs share counts too; one without them stays absent and is named."""
        dates, N, T = lake.dates, len(lake.ids), len(lake.days)
        SH, SRC = lake.SH.copy(), lake.SRC.copy()

        def path(ticker: str, C: np.ndarray, R: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
            counts = [ol.Count(np.datetime64(d), np.datetime64(d), v) for d, v in self.shares[ticker]]
            sh, src, _ = ol.share_path(ticker, counts, lake.days, ol.split_factor(C, R))
            return np.where(src == ol.SRC_BACKFILLED, np.nan, sh), src

        for ticker, held in self.rows.items():
            for k, at in held if ticker in self.shares else ():
                sh, src = path(ticker, lake.C[k], lake.R[k])
                cut = slice(max(at[0] - 1, 0), at[-1] + 1)  # a day's weight reads the count of the day before
                SH[k, cut], SRC[k, cut] = sh[cut], src[cut]
        new: list[tuple[str, np.ndarray, dict[str, np.ndarray], tuple[np.ndarray, np.ndarray]]] = []
        for ticker in self.missing():
            periods = [(i, a, b) for i, s, a, b in dict.fromkeys([*unpriced, *self.periods]) if s == ticker and a <= max(self.daily[ticker])]
            on = {i: np.array([any(j == i and a <= d and (b is None or d < b) for j, a, b in periods) for d in dates]) for i in lake.member}
            if periods and all(a > dates[-1] for _, a, _ in periods):
                self.after_the_end.append(ticker)
                continue
            if not any(v.any() for v in on.values()):
                raise SystemExit(f"{ticker}: neither index's member list has it, priced or not, in the days of the file")
            if ticker not in self.shares:
                self.still_absent.append(ticker)
                continue
            px = np.array([self.daily[ticker].get(d, (np.nan,) * 3) for d in dates]).T
            new.append((ticker, px, on, path(ticker, px[1], px[2])))
            days = [d for t, d in enumerate(dates) if any(v[t] for v in on.values())]
            self.added.append(ticker)
            self.replaced[ticker] += days
            self.unpriced[ticker] += [d for d in days if d not in self.daily[ticker]]
        names = [n[0] for n in new]

        def more(old: np.ndarray, rows: list[np.ndarray]) -> np.ndarray:
            return np.vstack([old, *[np.asarray(r).reshape(1, T) for r in rows]])

        return dataclasses.replace(
            lake, ids=[*lake.ids, *(f"trial:{t}" for t in names)], symbol=[*lake.symbol, *names],
            O=more(lake.O, [n[1][0] for n in new]), C=more(lake.C, [n[1][1] for n in new]), R=more(lake.R, [n[1][2] for n in new]),
            member={i: more(v, [n[2][i] for n in new]) for i, v in lake.member.items()},
            company=np.r_[lake.company, np.arange(N, N + len(new))].astype(lake.company.dtype),
            SH=more(SH, [n[3][0] for n in new]), SRC=more(SRC, [n[3][1] for n in new]),
            symbol_on=lambda k, t: lake.symbol_on(k, t) if k < N else names[k - N])

    def minutes(self, inp: of.Inputs) -> of.Inputs:
        """The pre-market summaries of the replaced days from the minute file, else none; their
        after-hours summaries (the wrong company's) are left out. The models here read none."""
        ah = {d: dict(v) for d, v in inp.afterhours.items()}
        for ticker, days in self.replaced.items():
            for d in days:
                ah.get(d, {}).pop(ticker, None)
        return dataclasses.replace(inp, premarket={d: self.premarket_of(d, v) for d, v in inp.premarket.items()}, afterhours=ah)

    def premarket_of(self, day: dt.date, held: dict[str, tuple[int, float | None, float | None]]) -> dict[str, tuple[int, float | None, float | None]]:
        """One day's pre-market summaries with the replaced members' from the minute file, or without them."""
        out = dict(held)
        for ticker, days in self.replaced_days.items():
            if day in days:
                out.pop(ticker, None)
                if day in self.premarket.get(ticker, {}):
                    out[ticker] = self.premarket[ticker][day]
        return out

    @property
    def replaced_days(self) -> dict[str, frozenset[dt.date]]:
        return {t: frozenset(v) for t, v in self.replaced.items()}

    def summary(self) -> dict[str, Any]:
        def span(d: list[dt.date]) -> dict[str, Any]:
            return {"days": len(d), "first": str(min(d)), "last": str(max(d))} if d else {"days": 0}

        return {"replaced": {t: {**span(d), "without_a_price": len(self.unpriced[t]),
                                 "with_pre_market": sum(x in self.premarket.get(t, {}) for x in d)} for t, d in self.replaced.items()},
                "removed": {t: span(d) for t, d in self.removed.items() if d},
                "added_to_the_lake": self.added, "still_absent_for_want_of_share_counts": self.still_absent,
                **({"member_after_the_last_day": self.after_the_end} if self.after_the_end else {}),
                "share_counts_from_the_file": sorted(set(self.shares) & {*self.rows, *self.added}),
                "already_counted_once": {t: span(d) for t, d in self.counted_once.items() if d},
                "beside_a_day_from_the_store": [[t, str(d)] for t, d in self.seams]}


def unpriced_periods(conn: Any, tickers: list[str]) -> list[tuple[str, str, dt.date, dt.date | None]]:
    """The member list's periods of these tickers that the store holds no instrument for."""
    if not tickers:
        return []
    index = {g: i for i, g in ol.INDEXES.items()}
    return [(index[g], s, a, b) for g, s, a, b in conn.execute(
        "select group_id, symbol, from_date, to_date from lab.membership "
        "where group_id = any(%s) and symbol = any(%s) and instrument_id is null", (list(index), tickers)).fetchall()]


def stretch_weights(lake: ol.Lake, spans: dict[str, list[dt.date]]) -> dict[str, dict[str, dict[str, float]]]:
    """Ticker -> index -> its average and largest weight in the index over the days named, in per cent."""
    dates = [d.astype(object) for d in lake.days]
    out: dict[str, dict[str, dict[str, float]]] = {t: {} for t in spans}
    for index in ol.INDEXES:
        w = ol.weights(lake, index)
        for ticker, days in spans.items():
            wanted = set(days)
            cols = [t for t, d in enumerate(dates) if d in wanted]
            got = np.array([sum(w[k, t] for k in np.flatnonzero(lake.member[index][:, t]) if lake.symbol_on(int(k), t) == ticker) for t in cols])
            if (got > 0).any():
                out[ticker][index] = {"average_pct": round(100 * float(got.mean()), 4), "largest_pct": round(100 * float(got.max()), 4)}
    return out


def without_a_weight(lake: ol.Lake) -> dict[str, list[dict[str, Any]]]:
    """Index -> the members left out of its weights on days they were in it: no close, or no share
    count in force, on the session before (on a lake of filed counts, before the first filing too)."""
    dates = lake.dates
    out: dict[str, list[dict[str, Any]]] = {i: [] for i in lake.member}
    for index, on in lake.member.items():
        spans: dict[tuple[str, str], list[dt.date]] = defaultdict(list)
        for k, t in np.argwhere(on):
            if t and not (np.isfinite(lake.R[k, t - 1]) and np.isfinite(lake.SH[k, t - 1])):
                spans[lake.symbol_on(int(k), int(t)), "price" if np.isnan(lake.R[k, t - 1]) else "share count"].append(dates[t])
        out[index] = [{"ticker": s, "lacks": w, "days": len(d), "first": str(min(d)), "last": str(max(d))} for (s, w), d in sorted(spans.items())]
    return out


def rows_of(path: Path) -> list[dict[str, Any]]:
    """A .parquet, .csv or .csv.gz file's rows."""
    if path.suffix == ".parquet":
        import pyarrow.parquet as pq

        return pq.read_table(path).to_pylist()
    with gzip.open(path, "rt", newline="") if path.suffix == ".gz" else path.open(newline="") as f:
        return list(csv.DictReader(f))


def day_of(value: Any) -> dt.date:
    return value if type(value) is dt.date else dt.date.fromisoformat(str(value)[:10])


def parse_period(spec: str) -> tuple[str, str, dt.date, dt.date | None]:
    index, ticker, start, end = spec.split(":")
    if index not in ol.INDEXES:
        raise SystemExit(f"{spec}: the index is one of {', '.join(ol.INDEXES)}")
    return index, ticker, dt.date.fromisoformat(start), dt.date.fromisoformat(end) if end else None


def read_corrections(daily: Path, minutes: Path | None = None, remove: list[str] | None = None, shares: Path | None = None,
                     tickers: list[str] | None = None, periods: list[str] | None = None) -> Corrections:
    """The files' rows, of ``tickers`` alone when given (a file may also hold members the store has right)."""
    c = Corrections()
    parts: dict[tuple[str, dt.date], dict[str, tuple[float, float]]] = defaultdict(dict)
    for r in rows_of(daily):
        key = (str(r["ticker"]), day_of(r["day"]))
        if tickers and key[0] not in tickers:
            continue
        if r["adjustment"] in parts[key]:
            raise SystemExit(f"{daily.name}: {key[0]} {key[1]} {r['adjustment']} is there twice")
        parts[key][r["adjustment"]] = (float(r["open"]), float(r["close"]))
    gone = sorted(set(tickers or []) - {t for t, _ in parts})
    if gone:
        raise SystemExit(f"{daily.name} has no row of {', '.join(gone)}")
    for (ticker, day), p in parts.items():
        if "all" not in p or "raw" not in p:
            raise SystemExit(f"{daily.name}: {ticker} {day} needs both its raw and its fully adjusted bar")
        c.daily.setdefault(ticker, {})[day] = (*p["all"], p["raw"][1])
    seen: dict[tuple[str, dt.date], dict[int, float]] = defaultdict(dict)
    for r in rows_of(minutes) if minutes else []:
        seen[str(r["ticker"]), day_of(r["day"])][int(r["minute"])] = float(r["close"])
    for (ticker, day), closes in seen.items():
        if ticker not in c.daily:
            continue
        early = sorted(t for t in closes if PRE_FROM <= t < PRE_TO)
        opening = sorted(t for t in closes if OPEN <= t < NINE_35)
        c.premarket.setdefault(ticker, {})[day] = (
            len({t // 5 for t in early}), closes[early[-1]] if early else None, closes[opening[-1]] if opening else None)
    for r in rows_of(shares) if shares else []:
        c.shares.setdefault(str(r["ticker"]), []).append((day_of(r["filed"]), float(r["shares"])))
    c.periods = [parse_period(s) for s in periods or []]
    for spec in remove or []:
        ticker, start, end = spec.split(":")
        c.remove.append((ticker, dt.date.fromisoformat(start), dt.date.fromisoformat(end)))
    return c


# ---------------------------------------------------------------------------
# The fits on one table


def as_v1(data: disc.Data, manifest: dict[str, Any]) -> disc.Data:
    """The table with the columns of the one the pre-commit was made on: later columns are no inputs."""
    names = {c["name"]: (c["family"], c["snapshot"]) for c in manifest["columns"]}
    gone = sorted(set(names) - set(data.columns))
    if gone:
        raise SystemExit(f"the rebuilt table lacks {', '.join(gone)}")
    frames = {i: disc.Frame(f.days, {n: v for n, v in f.X.items() if n in names}, f.labels, f.history_rows) for i, f in data.frames.items()}
    return disc.Data(frames, names, data.inputs)


def fit_models(data: disc.Data, pc: dict[str, Any], stage3: dict[str, Any], wf_doc: dict[str, Any],
               beam: int = disc.BEAM, keys: list[str] | None = None) -> dict[str, Any]:
    """``outlook_live_model.fit_live`` without its checks against the pre-commit's own table, which a
    corrected table can't pass. Nothing is chosen again: settings, champion and calibration are the
    pre-commit's; the flags' nested search runs again, as it is part of a fit."""
    flags_for = m.flag_source(data, pc, beam)
    sealed = disc.seal(data, disc.HOLDOUT_FROM)
    prepared = []
    for index, label, snapshot in disc.TARGETS:
        key = f"{index}-{label}-{snapshot}"
        ps = pc["series"].get(key)
        if ps is None or "skipped" in ps or (keys is not None and key not in keys):
            continue
        s = m.build_series(sealed, index, label, snapshot)
        if s.columns != ps["columns"]:
            raise SystemExit(f"{key}: the model's columns differ from the pre-commit's")
        prepared.append(m.Prepared(key, index, snapshot, s, sealed.frames[index], [], [], ps, float("nan")))
    return lm.fit_prepared(prepared, flags_for, stage3, wf_doc, lm.LIVE_YEAR)


def fit_month(inp: of.Inputs) -> dict[str, Any]:
    """The baselines of the newest session's month, fitted as the month's first live run does."""
    dates = inp.lake.dates
    through = lv.month_end_before(dates[-1])
    events = set().union(*inp.events.values()) if inp.events else set()
    out = {}
    for index in ol.INDEXES:
        days = lv.index_context(inp.lake, index, inp.series, events, dates[-2])["history"](inp.premarket)
        out[index] = lv.fit_baselines([d for d in days if d.day <= through])
    return {"version": lv.version_name(dates[-1]), "fit_through": str(through), "indexes": out}


def fits_of(folder: str, manifest: str, precommit: str, stage3: str, wf: str) -> dict[str, Any]:
    """One table's model and pre-close fits (a process of its own)."""
    from lab.model import lightgbm

    lightgbm()
    data = as_v1(disc.load(Path(folder)), json.loads(Path(manifest).read_text()))
    pc, st3, wf_doc = (json.loads(Path(p).read_text()) for p in (precommit, stage3, wf))
    doc = {"models": fit_models(data, pc, st3, wf_doc), "preclose": pre.build_fit(data)}
    return json.loads(json.dumps(doc, default=m._plain))


# ---------------------------------------------------------------------------
# The comparison


def numbers(value: Any, path: str = "") -> dict[str, float | str]:
    """Every number of a fit under its path. A tree model's text counts as one entry, by its hash."""
    if isinstance(value, bool) or value is None:
        return {}
    if isinstance(value, (int, float)):
        return {path: float(value)}
    if isinstance(value, str):
        return {path: "sha256 " + hashlib.sha256(value.encode()).hexdigest()[:16]} if path.endswith("/model/model") else {}
    items = value.items() if isinstance(value, dict) else enumerate(value)
    out: dict[str, float | str] = {}
    for k, v in items:
        out |= numbers(v, f"{path}/{k}" if path else str(k))
    return out


def model_numbers(series: dict[str, Any]) -> dict[str, float | str]:
    """A series' fitted numbers, a linear model's by its column's name instead of its place."""
    out: dict[str, float | str] = {}
    for name, c in series["candidates"].items():
        d = c["model"]
        if d["type"] == "logistic":
            cols = [series["columns"][j] if j < len(series["columns"]) else f"flag {j - len(series['columns'])}" for j in d["keep"]]
            named = [*cols, *(f"{cols[j]} missing" for j in d["flagged"])]
            for k, names in (("median", cols), ("mean", named), ("sd", named), ("coef", named)):
                out |= {f"{name}/{k}/{n}": float(v) for n, v in zip(names, d[k], strict=True)}
            out[f"{name}/intercept"] = float(d["intercept"])
        else:
            out |= numbers(d, f"{name}/model")
        out |= numbers({"calibrator": c["calibrator"], "k": c["k"]}, name)
    return out


def fitted_numbers(fits: dict[str, Any]) -> dict[str, dict[str, float | str]]:
    """Per fit and series, every fitted number. ``fits``: models (per series), month, preclose."""
    out = {f"model {key}": model_numbers(s) for key, s in fits["models"].items()}
    for name, part in (("baselines", fits["month"]), ("before the close", fits["preclose"])):
        for index, ix in (part or {}).get("indexes", {}).items():
            out[f"{name} {index}"] = numbers(ix["fit"] if name == "before the close" else ix)
    return out


def probabilities(fits: dict[str, Any], data: disc.Data, sessions: int) -> list[dict[str, Any]]:
    """Each candidate's, baseline's and pre-close candidate's probability of an up outcome for the
    table's last sessions, from that table's own rows."""
    out = []

    def add(day: np.datetime64, series: str, source: str, p: float) -> None:
        out.append({"day": str(day), "series": series, "source": source, "p": float(p)})

    for key, s in fits["models"].items():
        f = data.frames[s["index"]]
        for row in range(len(f.days) - sessions, len(f.days)):
            for name, c in lm.predict(s, f, row).items():
                add(f.days[row], key, f"model {name}", c["p"])
    for index, f in data.frames.items() if fits["month"] or fits["preclose"] else ():
        X = {n: np.asarray(f.X[n], float) for n in ("own_ret_1", "vol_vix", "vol_vix_chg_1", "pre_move")}
        month = (fits["month"] or {}).get("indexes", {}).get(index)
        before = (fits["preclose"] or {}).get("indexes", {}).get(index)
        prev = pre.previous_vix(f) if before else None
        for row in range(len(f.days) - sessions, len(f.days)):
            prior = ol.PriorClose(**{**{k.name: float("nan") for k in dataclasses.fields(ol.PriorClose)},
                                     "r1": X["own_ret_1"][row], "vix": X["vol_vix"][row], "vix_change": X["vol_vix_chg_1"][row]})
            for snapshot in ("close", "preopen") if month else ():
                for p in lv.predictions(month, snapshot, prior, X["pre_move"][row]):
                    add(f.days[row], f"{index}-{p['label']}-{snapshot}", p["source"], p["pUp"])
            if before and prev is not None:
                add(f.days[row], f"{index}-co-preclose", "base", lv.clip(before["fit"]["base"]))
                add(f.days[row], f"{index}-co-preclose", "vix", pre.vix_p(before["fit"]["vix"], prev[[row]], before["fit"]["base"])[0])
    return out


def changed_rows(a: disc.Data, b: disc.Data) -> dict[str, Any]:
    """Per index: how many sessions' columns differ between the tables, and the days an outcome's sign does."""
    out: dict[str, Any] = {}
    for index, f in a.frames.items():
        g = b.frames[index]
        if not np.array_equal(f.days, g.days):
            raise SystemExit(f"{index}: the two tables hold other sessions")
        cols = {}
        for n, v in f.X.items():
            w = g.X[n]
            d = ~((v == w) | (np.isnan(v) & np.isnan(w)))
            if d.any():
                both = d & np.isfinite(v) & np.isfinite(w)
                cols[n] = {"sessions": int(d.sum()), "largest": float(np.abs(v - w)[both].max()) if both.any() else None}
        labels = {}
        for n, v in f.labels.items():
            w = g.labels[n]
            both = np.isfinite(v) & np.isfinite(w)
            labels[n] = {"sessions": int((~((v == w) | (np.isnan(v) & np.isnan(w)))).sum()),
                         "largest_bp": round(1e4 * float(np.abs(v - w)[both].max()), 4) if both.any() else None,
                         "sign_changed": [str(d) for d in f.days[both & ((v > 0) != (w > 0))]]}
        out[index] = {"columns": cols, "outcomes": labels}
    return out


def table_of(values: dict[str, dict[Any, float | str]]) -> list[dict[str, Any]]:
    """One row per key of the three: stored, control, corrected, and the two differences."""
    rows = []
    for key in sorted({k for v in values.values() for k in v}):
        got = {n: values[n].get(key) for n in ("stored", *TABLES)}

        def less(a: str, b: str, got: dict[str, Any] = got) -> float | str | None:
            x, y = got[a], got[b]
            if x is None or y is None:
                return None if x is y else "only in one"
            if not (isinstance(x, float) and isinstance(y, float)):
                return "same" if x == y else "differs"
            if np.isnan(x) or np.isnan(y):
                return 0.0 if np.isnan(x) and np.isnan(y) else "only in one"
            return x - y

        rows.append({"key": key, **got, "corrected_less_control": less("corrected", "control"), "control_less_stored": less("control", "stored")})
    return rows


def write_csv(path: Path, head: list[str], rows: list[dict[str, Any]]) -> None:
    with path.open("w", newline="") as f:
        w = csv.DictWriter(f, [*head, "stored", *TABLES, "corrected_less_control", "control_less_stored"])
        w.writeheader()
        for r in rows:
            w.writerow({**dict(zip(head, r["key"], strict=True)), **{k: v for k, v in r.items() if k != "key"}})


def moves(rows: list[dict[str, Any]], part: int) -> dict[str, Any]:
    """Per group (the key's first ``part`` parts): how far the corrected numbers sit from the control's."""
    by: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in rows:
        by[" / ".join(r["key"][:part])].append(r)
    out = {}
    for name, rs in by.items():
        d = np.array([abs(r["corrected_less_control"]) for r in rs if isinstance(r["corrected_less_control"], float)])
        s = np.array([abs(r["control_less_stored"]) for r in rs if isinstance(r["control_less_stored"], float)])
        out[name] = {"n": len(rs), "changed": int((d > 0).sum()) + sum(r["corrected_less_control"] in ("differs", "only in one") for r in rs),
                     "largest": float(d.max()) if len(d) else None, "median": float(np.median(d)) if len(d) else None,
                     "control_from_stored_largest": float(s.max()) if len(s) else None}
    return out


def compare(fits: dict[str, dict[str, Any]], data: dict[str, disc.Data], sessions: int) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """The fitted numbers and the probabilities, stored against control against corrected. The stored
    fits are read on the control table's rows."""
    nums = {n: {(s, k): v for s, d in fitted_numbers(f).items() for k, v in d.items()} for n, f in fits.items()}
    probs = {n: {(r["day"], r["series"], r["source"]): r["p"] for r in probabilities(f, data["corrected" if n == "corrected" else "control"], sessions)}
             for n, f in fits.items()}
    return table_of(nums), table_of(probs)


def stored_fits(home: Path, pc_sha: str, version: str) -> dict[str, Any]:
    """What the live runs read now."""
    month = ol.outlook_dir(home) / "versions" / f"{version}.json"
    return {"models": json.loads(lm.live_path(home, pc_sha).read_text())["series"], "preclose": pre.read_fit(home)[0],
            "month": json.loads(month.read_text()) if month.exists() else None}


def fit_both(jobs: dict[str, tuple[str, ...]]) -> dict[str, dict[str, Any]]:
    """The two tables' fits side by side, each in a process of its own."""
    with ProcessPoolExecutor(len(jobs), mp_context=get_context("spawn")) as pool:
        running = {n: pool.submit(fits_of, *args) for n, args in jobs.items()}
        return {n: j.result() for n, j in running.items()}


def sha_of(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_corrected")
    p.add_argument("--home", required=True)
    p.add_argument("--events", required=True, help="JSON {FOMC|CPI|NFP: [days]}")
    p.add_argument("--precommit", required=True, help="The live models' pre-commit file")
    p.add_argument("--daily", required=True, help="Corrected daily bars: ticker, day, adjustment (raw|split|all), open, high, low, close, volume")
    p.add_argument("--minutes", help="Corrected raw 1-minute bars from 4:00: ticker, day, minute (after midnight, New York), close")
    p.add_argument("--shares", help="Share counts for members the store has none for: ticker, filed (day), shares, source")
    p.add_argument("--ticker", action="append", default=[], help="Take only this ticker from the files (repeat); without it, every one")
    p.add_argument("--remove", action="append", default=[], help="TICKER:FROM:TO, a membership that must not count (TO is the first day out)")
    p.add_argument("--period", action="append", default=[], help="INDEX:TICKER:FROM:TO, a member the store's list lacks (TO is the first day out)")
    p.add_argument("--sessions", type=int, default=60)
    p.add_argument("--out", required=True, help="An empty folder for every file of the trial")
    a = p.parse_args(argv)
    import psycopg

    from lab.model import lightgbm

    lightgbm()  # its first load restarts the process on the Mac, so here and not in a worker
    t0 = time.time()
    home, out = Path(a.home), Path(a.out).expanduser()
    if out.exists() and any(out.iterdir()):
        raise SystemExit(f"{out} is not empty: every trial has its own folder")
    if ol.outlook_dir(home).resolve() in [out.resolve(), *out.resolve().parents]:
        raise SystemExit("a trial never writes beside the live files; choose a folder outside lab/ml/outlook")
    daily, minutes = Path(a.daily).expanduser(), Path(a.minutes).expanduser() if a.minutes else None
    shares = Path(a.shares).expanduser() if a.shares else None
    fix = read_corrections(daily, minutes, a.remove, shares, a.ticker, a.period)
    precommit = Path(a.precommit).expanduser()
    pc_sha = sha_of(precommit)
    v1 = ol.outlook_dir(home) / "features" / "v1" / "manifest.json"
    stage3, wf = disc.discovery_dir(home) / "stage3.json", m.wf_outputs(lm.live_dir(home), pc_sha)["result"]
    live_files = [lm.live_path(home, pc_sha), v1, v1.with_name("features.parquet"), *sorted(pre.preclose_dir(home).glob("preclose-*.json"))]
    before = {str(f): sha_of(f) for f in live_files}
    out.mkdir(parents=True, exist_ok=True)

    events = of.load_events(Path(a.events))
    month: dict[str, Any] = {}
    lakes: dict[str, ol.Lake] = {}
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        conn.execute("set default_transaction_read_only = on")
        for name in TABLES:
            inp = of.load_inputs(conn, events, **({"correct": fix.apply} if name == "corrected" else {}))
            if name == "corrected":
                inp = fix.complete(inp, unpriced_periods(conn, fix.missing()))
            lakes[name] = inp.lake
            built = of.build(inp)
            of.write(built, out / name, None, of.build_history(inp))
            month[name] = json.loads(json.dumps(fit_month(inp), default=m._plain))
            ol.emit(stage="corrected-table", table=name, seconds=round(time.time() - t0, 1))
    done = fit_both({n: (str(out / n), str(v1), str(precommit), str(stage3), str(wf)) for n in TABLES})
    fits = {n: {**done[n], "month": month[n]} for n in TABLES}
    fits["stored"] = stored_fits(home, pc_sha, month["control"]["version"])
    data = {n: as_v1(disc.load(out / n), json.loads(v1.read_text())) for n in TABLES}
    nums, probs = compare(fits, data, a.sessions)
    spans = {**fix.removed, **fix.replaced}
    write_csv(out / "fitted_numbers.csv", ["fit", "number"], nums)
    write_csv(out / "probabilities.csv", ["day", "series", "source"], probs)
    (out / "fits.json").write_text(json.dumps(fits, indent=1, sort_keys=True))
    by_series = moves([{**r, "key": r["key"][1:]} for r in probs], 2)
    changed = {str(f) for f in live_files if sha_of(f) != before[str(f)]}
    report = {
        "code_commit": m.code_commit(Path(__file__).resolve().parent.parent), "precommit_sha256": pc_sha,
        "files": {f.name: sha_of(f) for f in (daily, minutes, shares) if f}, "corrections": fix.summary(),
        "sessions": [str(data["control"].frames["spx"].days[k]) for k in (-a.sessions, -1)],
        "index_weights": {n: stretch_weights(lakes[n], spans) for n in TABLES},
        "members_without_a_weight": without_a_weight(lakes["corrected"]),
        "table_changes": changed_rows(data["control"], data["corrected"]),
        "fitted_numbers": moves(nums, 1), "probabilities": by_series,
        "lean_changed": [list(r["key"]) for r in probs if isinstance(r["control"], float) and isinstance(r["corrected"], float)
                         and (r["control"] > 0.5) != (r["corrected"] > 0.5)],
        "live_files_unchanged": not changed, "seconds": round(time.time() - t0),
    }
    (out / "report.json").write_text(json.dumps(report, indent=1, default=m._plain))
    print(json.dumps(report, indent=1, default=m._plain))
    if changed:
        print(f"LIVE FILES CHANGED DURING THE TRIAL: {', '.join(sorted(changed))}")
        return 1
    print(f"Trial only, nothing live was written; {len(nums)} fitted numbers and {len(probs)} probabilities in {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
