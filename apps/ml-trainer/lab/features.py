"""The ML feature store's Parquet files on the ML host (spec docs/ml/ml_features_spec_v1.md, ADR 0210).

    python -m lab.features --out <folder> [--through YYYY-MM-DD]

Reads the companion's per-stock `ml_v1` features (`lab.ml_feature`, in the
order of `lab.ml_column`), who was in each index on each day
(`lab.membership`, groups sp500 and ndx) and each stock's sector
(`lab.ml_instrument`), adds the cross-sectional parts (§5 relative strength,
§6 market regime, §7 ranks, §8 interactions) and writes one Parquet file per
year under `<folder>/ml_v1/year=YYYY/`, with `manifest.json` beside them.

A year whose file holds its last session already is never written again
(spec §10: an old version a model was trained on is never overwritten), unless
its members or some of its stored rows were corrected since; the current year
is written again each day with the new day appended. Prints one JSON line with the rows written per day and the share of NaN per feature on
the last day (the status row, spec §11).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import time
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np
from scipy.stats import rankdata

VERSION = "ml_v1"
# A finished year with carried context days is written again while it is this
# many sessions or fewer behind the newest day (the feed has caught up by then).
CARRY_SETTLE = 10
GROUPS = ("sp500", "ndx")
GICS_2018_FROM = "2018-09-24"
GICS_2023_FROM = "2023-03-17"

SECTOR_ETFS = {
    "Information Technology": "XLK",
    "Financials": "XLF",
    "Energy": "XLE",
    "Health Care": "XLV",
    "Consumer Discretionary": "XLY",
    "Consumer Staples": "XLP",
    "Industrials": "XLI",
    "Materials": "XLB",
    "Utilities": "XLU",
    "Real Estate": "XLRE",
    "Communication Services": "XLC",
}

REL = ["rel_ret_21_spy", "rel_ret_63_spy", "rel_ret_21_sector", "rel_ret_5_sector", "rel_ret_1_spy"]
MKT = [
    "mkt_spy_ma_dist_200",
    "mkt_spy_ma_dist_50",
    "mkt_spy_ret_1",
    "mkt_spy_ret_20_1",
    "mkt_vix",
    "mkt_vix_chg_5",
    "mkt_vix_vs_ma20",
    "mkt_breadth_200",
    "mkt_breadth_ret_1",
    "mkt_qqq_vs_spy_20",
]
IX = ["ix_oversold_uptrend", "ix_capitulation", "ix_drop_x_relvol", "ix_drop_x_regime"]
MIN_SECTOR_MEMBERS = 10


def sector_on(day: str, now: str | None, before_2023: str | None, before_2018: str | None) -> str | None:
    if day < GICS_2018_FROM:
        return before_2018
    if day < GICS_2023_FROM:
        return before_2023
    return now


def pct_rank(x: np.ndarray) -> np.ndarray:
    """Percentile rank among the known values: 0 lowest, 1 highest, ties averaged, NaN stays NaN."""
    out = np.full(x.shape, np.nan)
    ok = ~np.isnan(x)
    n = int(ok.sum())
    if n == 1:
        out[ok] = 0.5
    elif n > 1:
        out[ok] = (rankdata(x[ok], method="average") - 1) / (n - 1)
    return out


RANK_MEDIAN_TOLERANCE = 0.05


def rank_sanity(columns: dict[str, np.ndarray]) -> list[str]:
    """Rank columns of one (day, universe) failing spec §12.4: a value outside [0, 1], or a median off 0.5.

    A column with many ties (fewer distinct values than half its rows, such as
    down-day streaks or 0/1 flags) is checked for bounds only: tied values
    share their middle rank, so its median can sit far from 0.5 (plan §4).
    """
    bad = []
    for name, v in columns.items():
        if not name.endswith(("__rank", "__srank")):
            continue
        x = np.asarray(v, dtype=float)
        x = x[~np.isnan(x)]
        if not len(x):
            continue
        if x.min() < 0 or x.max() > 1:
            bad.append(name)
        elif len(x) >= 20 and len(np.unique(x)) >= len(x) / 2 and abs(np.median(x) - 0.5) > RANK_MEDIAN_TOLERANCE:
            bad.append(name)
    return bad


def flag(cond: np.ndarray, *inputs: np.ndarray) -> np.ndarray:
    """1.0 / 0.0, NaN where any input is unknown."""
    out = cond.astype(float)
    for x in inputs:
        out[np.isnan(x)] = np.nan
    return out


@dataclass
class DayFrame:
    """One day's feature rows: per-stock columns by key, ids, plus context values by symbol."""

    day: str
    ids: list[str]
    own: dict[str, np.ndarray]
    context: dict[str, dict[str, float]] = field(default_factory=dict)


def build_day(
    frame: DayFrame,
    universe: str,
    members: set[str],
    symbol: dict[str, str],
    sectors: dict[str, str | None],
    per_stock: list[str],
) -> dict[str, list[Any]]:
    """The rows of one (day, universe): members with a feature row that day."""
    idx = [i for i, iid in enumerate(frame.ids) if iid in members]
    if not idx:
        return {}
    take = np.array(idx)
    own = {k: v[take] for k, v in frame.own.items()}
    ids = [frame.ids[i] for i in idx]
    n = len(ids)
    ctx = frame.context
    spy = ctx.get("SPY", {})
    qqq = ctx.get("QQQ", {})
    vix = ctx.get("VIX", {})

    def c(sym: dict[str, float], key: str) -> float:
        v = sym.get(key)
        return float("nan") if v is None else float(v)

    sector = [sectors.get(i) for i in ids]
    etf = [ctx.get(SECTOR_ETFS.get(s or "", ""), {}) for s in sector]
    rel = {
        "rel_ret_21_spy": own["mom_ret_21"] - c(spy, "mom_ret_21"),
        "rel_ret_63_spy": own["mom_ret_63"] - c(spy, "mom_ret_63"),
        "rel_ret_21_sector": own["mom_ret_21"] - np.array([c(e, "mom_ret_21") for e in etf]),
        "rel_ret_5_sector": own["aux_ret_5"] - np.array([c(e, "aux_ret_5") for e in etf]),
        "rel_ret_1_spy": own["rev_ret_1"] - c(spy, "rev_ret_1"),
    }
    d200 = own["mom_ma_dist_200"]
    r1 = own["rev_ret_1"]
    k200 = ~np.isnan(d200)
    k1 = ~np.isnan(r1)
    mkt = {
        "mkt_spy_ma_dist_200": c(spy, "mom_ma_dist_200"),
        "mkt_spy_ma_dist_50": c(spy, "mom_ma_dist_50"),
        "mkt_spy_ret_1": c(spy, "rev_ret_1"),
        "mkt_spy_ret_20_1": c(spy, "rev_ret_20_1"),
        "mkt_vix": c(vix, "aux_close"),
        "mkt_vix_chg_5": c(vix, "aux_ret_5"),
        "mkt_vix_vs_ma20": c(vix, "aux_ma_dist_20") + 1,
        "mkt_breadth_200": float((d200[k200] > 0).mean()) if k200.any() else float("nan"),
        "mkt_breadth_ret_1": float((r1[k1] > 0).mean()) if k1.any() else float("nan"),
        "mkt_qqq_vs_spy_20": c(qqq, "aux_ret_20") - c(spy, "aux_ret_20"),
    }
    rsi2 = own["rev_rsi_2"]
    r5 = own["rev_ret_5_1"]
    spy20 = np.full(n, mkt["mkt_spy_ret_20_1"])
    regime = np.full(n, mkt["mkt_spy_ma_dist_200"])
    ix = {
        "ix_oversold_uptrend": flag((rsi2 < 10) & (d200 >= 0.20), rsi2, d200),
        "ix_capitulation": flag((r1 <= -0.05) & (r5 <= -0.03) & (spy20 <= -0.035), r1, r5, spy20),
        "ix_drop_x_relvol": r1 * own["liq_rel_vol_20"],
        "ix_drop_x_regime": r1 * regime,
    }
    stock = {**{k: own[k] for k in per_stock if k in own}, **rel}
    ranks = {f"{k}__rank": pct_rank(v) for k, v in stock.items()}
    sranks: dict[str, np.ndarray] = {f"{k}__srank": np.full(n, np.nan) for k in stock}
    sector_arr = np.array([s or "" for s in sector])
    for s in set(sector_arr):
        if not s:
            continue
        m = sector_arr == s
        if m.sum() < MIN_SECTOR_MEMBERS:
            continue
        for k, v in stock.items():
            sranks[f"{k}__srank"][m] = pct_rank(v[m])
    out: dict[str, list[Any]] = {
        "date": [frame.day] * n,
        "instrument_id": ids,
        "symbol": [symbol.get(i, "") for i in ids],
        "universe": [universe] * n,
        "sector": sector,
    }
    for k, v in stock.items():
        out[k] = v.tolist()
    for k, v in mkt.items():
        out[k] = [v] * n
    for k, v in ix.items():
        out[k] = v.tolist()
    for k, v in ranks.items():
        out[k] = v.tolist()
    for k, v in sranks.items():
        out[k] = v.tolist()
    return out


def output_columns(per_stock: list[str]) -> list[str]:
    stock = per_stock + REL
    return (
        ["date", "instrument_id", "symbol", "universe", "sector"]
        + stock
        + MKT
        + IX
        + [f"{k}__rank" for k in stock]
        + [f"{k}__srank" for k in stock]
    )


# ---------------------------------------------------------------------------
# The local store


def load_columns(conn: Any) -> list[str]:
    rows = conn.execute("select key from lab.ml_column where version = %s order by idx", (VERSION,)).fetchall()
    return [r[0] for r in rows]


def load_instruments(conn: Any) -> tuple[dict[str, str], dict[str, tuple], dict[str, str]]:
    symbol: dict[str, str] = {}
    sectors: dict[str, tuple] = {}
    context: dict[str, str] = {}
    for iid, sym, role, now, b23, b18 in conn.execute(
        "select instrument_id::text, symbol, role, sector, sector_before_2023, sector_before_2018 from lab.ml_instrument"
    ):
        symbol[iid] = sym
        if role == "context":
            context[iid] = sym
        else:
            sectors[iid] = (now, b23, b18)
    return symbol, sectors, context


def load_membership(conn: Any) -> list[tuple[str, str, str, str | None]]:
    return conn.execute(
        """select group_id, instrument_id::text, from_date::text, to_date::text from lab.membership
            where group_id = any(%s) and instrument_id is not null""",
        (list(GROUPS),),
    ).fetchall()


def members_digest(periods: list[tuple[str, str, str, str | None]], year: int) -> str:
    """A fingerprint of the periods that touch `year`: a finished year is written
    again when it changes (a member priced afresh, a mapping fixed; ADR 0210 §9)."""
    a, b = f"{year}-01-01", f"{year}-12-31"
    rows = sorted(f"{g}:{iid}:{f}:{t or ''}" for g, iid, f, t in periods if f <= b and (t is None or t > a))
    return hashlib.sha256(",".join(rows).encode()).hexdigest()[:16]


def revised_rows(conn: Any) -> dict[int, tuple[str, int]]:
    """Per year, when its rows were last replaced because their bars were corrected, and how many
    replacements it has had (N855). A store from before that keeps no such table."""
    if not conn.execute("select to_regclass('lab.ml_feature_prior')").fetchone()[0]:
        return {}
    return {
        int(y): (at, int(n))
        for y, at, n in conn.execute(
            """select extract(year from day)::int, max(replaced_at)::text, count(*)
                 from lab.ml_feature_prior where version = %s group by 1""",
            (VERSION,),
        )
    }


def members_on(periods: list[tuple[str, str, str, str | None]], group: str, day: str) -> set[str]:
    return {iid for g, iid, a, b in periods if g == group and a <= day and (b is None or day < b)}


def load_year(conn: Any, year: int, through: str, keys: list[str]) -> dict[str, list[tuple[str, list]]]:
    by_day: dict[str, list[tuple[str, list]]] = {}
    for iid, day, v in conn.execute(
        """select instrument_id::text, day::text, v from lab.ml_feature
            where version = %s and day between %s and %s order by day, instrument_id""",
        (VERSION, f"{year}-01-01", min(through, f"{year}-12-31")),
    ):
        by_day.setdefault(day, []).append((iid, v))
    return by_day


def day_frame(day: str, rows: list[tuple[str, list]], keys: list[str], context: dict[str, str]) -> DayFrame:
    stocks = [(iid, v) for iid, v in rows if iid not in context]
    mat = np.array([[np.nan if x is None else x for x in v] for _, v in stocks], dtype=float).reshape(
        len(stocks), len(keys)
    )
    own = {k: mat[:, j] for j, k in enumerate(keys)}
    ctx = {
        context[iid]: {k: (None if v[j] is None else float(v[j])) for j, k in enumerate(keys)}
        for iid, v in rows
        if iid in context
    }
    return DayFrame(day=day, ids=[iid for iid, _ in stocks], own=own, context=ctx)


def load_context_day(conn: Any, day: str, keys: list[str], context: dict[str, str]) -> dict[str, tuple[str, dict]]:
    """The context symbols' values on one day, as carry_context keeps them."""
    rows = [
        (iid, v)
        for iid, v in conn.execute(
            "select instrument_id::text, v from lab.ml_feature where version = %s and day = %s",
            (VERSION, day),
        )
        if iid in context
    ]
    return {sym: (day, vals) for sym, vals in day_frame(day, rows, keys, context).context.items()}


def carry_context(
    frame: DayFrame, last_seen: dict[str, tuple[str, dict]], symbols: set[str], position: dict[str, int]
) -> bool:
    """Fill a context symbol missing today with its value from the session before, never older (spec §0.4).

    The VIX feed often lands a day after the stocks, so the newest day would
    otherwise read blank. Returns True when anything was carried: that day is
    provisional and its year's file is written again once the feed catches up.
    """
    for sym, vals in frame.context.items():
        last_seen[sym] = (frame.day, vals)
    here = position.get(frame.day)
    carried = False
    for sym in symbols - frame.context.keys():
        seen = last_seen.get(sym)
        if seen and here is not None and position.get(seen[0]) == here - 1:
            frame.context[sym] = seen[1]  # last_seen keeps the real day, so nothing is carried twice
            carried = True
    return carried


def write_year(path: Path, table: dict[str, list[Any]], columns: list[str]) -> str:
    import pyarrow as pa
    import pyarrow.parquet as pq

    fields = []
    arrays = []
    for k in columns:
        if k in ("instrument_id", "symbol", "universe", "sector"):
            fields.append(pa.field(k, pa.string()))
            arrays.append(pa.array(table.get(k, []), type=pa.string()))
        elif k == "date":
            fields.append(pa.field(k, pa.date32()))
            arrays.append(pa.array([date.fromisoformat(d) for d in table.get(k, [])], type=pa.date32()))
        else:
            vals = table.get(k, [])
            fields.append(pa.field(k, pa.float64()))
            arrays.append(pa.array(np.array(vals, dtype=float), type=pa.float64(), from_pandas=True))
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    pq.write_table(pa.Table.from_arrays(arrays, schema=pa.schema(fields)), tmp, compression="zstd")
    os.replace(tmp, path)
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build(conn: Any, out: Path, through: str, sessions: list[str]) -> dict[str, Any]:
    started = time.time()
    keys = load_columns(conn)
    if not keys:
        raise SystemExit("No ml_v1 columns on this computer yet")
    per_stock = [k for k in keys if not k.startswith("aux_")]
    columns = output_columns(per_stock)
    symbol, sectors, context = load_instruments(conn)
    periods = load_membership(conn)
    root = out / VERSION
    manifest_path = root / "manifest.json"
    manifest: dict[str, Any] = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
    if manifest and manifest.get("columns") != columns:
        raise SystemExit(f"{VERSION} already exists with other columns: a formula change needs a new version")
    years_meta: dict[str, Any] = manifest.get("years", {})
    first = sessions[0] if sessions else through
    position = {d: i for i, d in enumerate(sessions)}
    revised = revised_rows(conn)
    rows_by_day: dict[str, int] = {}
    written = []
    carried_days: list[str] = []
    rank_failures: list[str] = []
    for year in range(int(first[:4]), int(through[:4]) + 1):
        year_sessions = [d for d in sessions if d.startswith(str(year)) and d <= through]
        if not year_sessions:
            continue
        meta = years_meta.get(str(year))
        digest = members_digest(periods, year)
        if meta and meta.get("last") == year_sessions[-1] and year < int(through[:4]):
            settled = not meta.get("provisional") or position[through] - position[year_sessions[-1]] > CARRY_SETTLE
            same_members = meta.get("members") == digest  # none recorded yet: written once to record it
            at, _ = revised.get(year, (None, 0))
            if settled and same_members and (meta.get("revised") or {}).get("at") == at:
                continue  # a finished year is written again only when its members or rows change
        by_day = load_year(conn, year, through, keys)
        table: dict[str, list[Any]] = {k: [] for k in columns}
        provisional: list[str] = []
        before = position.get(year_sessions[0], 0) - 1
        last_seen = load_context_day(conn, sessions[before], keys, context) if before >= 0 else {}
        for day in sorted(by_day):
            frame = day_frame(day, by_day[day], keys, context)
            if carry_context(frame, last_seen, set(context.values()), position):
                provisional.append(day)
            day_sectors = {iid: sector_on(day, *sectors[iid]) for iid in frame.ids if iid in sectors}
            n = 0
            for universe in GROUPS:
                part = build_day(frame, universe, members_on(periods, universe, day), symbol, day_sectors, per_stock)
                for k in columns:
                    table[k].extend(part.get(k, []))
                n += len(part.get("date", []))
                if day == through and part:
                    rank_failures.extend(f"{universe}:{k}" for k in rank_sanity(part))
            rows_by_day[day] = n
        if not table["date"]:
            continue
        sha = write_year(root / f"year={year}" / "data.parquet", table, columns)
        rewrites = list((meta or {}).get("rewritten", []))
        if meta and meta.get("members") not in (None, digest):
            rewrites.append({"at": time.strftime("%Y-%m-%d"), "rows_before": meta.get("rows"), "why": "members changed"})
        if meta and year in revised and (meta.get("revised") or {}).get("at") != revised[year][0]:
            rewrites.append({"at": time.strftime("%Y-%m-%d"), "rows_before": meta.get("rows"), "why": "corrected bars"})
        years_meta[str(year)] = {
            "rows": len(table["date"]),
            "first": table["date"][0],
            "last": table["date"][-1],
            "sha256": sha,
            "provisional": provisional,
            "members": digest,
            **({"rewritten": rewrites} if rewrites else {}),
            **({"revised": {"at": revised[year][0], "rows": revised[year][1]}} if year in revised else {}),
        }
        written.append(year)
        carried_days.extend(provisional)
    labels_written = build_labels(conn, out, symbol, periods, manifest)
    manifest = {
        **manifest,
        "feature_version": VERSION,
        "spec": "docs/ml/ml_features_spec_v1.md",
        "columns": columns,
        "universes": list(GROUPS),
        "years": years_meta,
        "through": through,
        "built_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    root.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=2))
    last_day = max(rows_by_day) if rows_by_day else None
    return {
        "version": VERSION,
        "written": written,
        "labels_written": labels_written,
        "labels_through": manifest.get("labels", {}).get("through"),
        "last_day": last_day,
        "carried_days": carried_days[-10:],
        "rank_failures": rank_failures,
        "rows_by_day": dict(sorted(rows_by_day.items())[-10:]),
        "seconds": round(time.time() - started, 1),
    }


LABEL_COLUMNS = [
    "date",
    "instrument_id",
    "symbol",
    "universe",
    "y_fwd_ret_5",
    "y_fwd_ret_10",
    "y_fwd_ret_5_xs",
    "y_hit_up3_dn3_10",
    "label_end_date_5",
    "label_end_date_10",
]


def label_rows(
    day: str,
    rows: list[tuple[str, float | None, float | None, float | None, str, str]],
    universe: str,
    members: set[str],
    symbol: dict[str, str],
) -> dict[str, list[Any]]:
    """One (day, universe)'s label rows; y_fwd_ret_5_xs is against that universe's median that day.

    A label left empty because its window crosses a long gap in the bars (spec §9, label_gaps.py)
    stays empty and is not in the median."""
    picked = [r for r in rows if r[0] in members]
    if not picked:
        return {}
    f5 = np.array([r[1] for r in picked], dtype=float)
    known = f5[np.isfinite(f5)]
    med = float(np.median(known)) if len(known) else float("nan")
    return {
        "date": [day] * len(picked),
        "instrument_id": [r[0] for r in picked],
        "symbol": [symbol.get(r[0], "") for r in picked],
        "universe": [universe] * len(picked),
        "y_fwd_ret_5": f5.tolist(),
        "y_fwd_ret_10": [float("nan") if r[2] is None else r[2] for r in picked],
        "y_fwd_ret_5_xs": (f5 - med).tolist(),
        "y_hit_up3_dn3_10": [float("nan") if r[3] is None else r[3] for r in picked],
        "label_end_date_5": [r[4] for r in picked],
        "label_end_date_10": [r[5] for r in picked],
    }


def build_labels(conn: Any, out: Path, symbol: dict[str, str], periods: list, manifest: dict[str, Any]) -> list[int]:
    """Labels in their own files (spec §9: never joined into the features by date t+k)."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    last = conn.execute("select max(day)::text from lab.ml_label where version = %s", (VERSION,)).fetchone()[0]
    if not last:
        return []
    first = conn.execute("select min(day)::text from lab.ml_label where version = %s", (VERSION,)).fetchone()[0]
    years_meta: dict[str, Any] = manifest.setdefault("labels", {}).setdefault("years", {})
    written = []
    carried_days: list[str] = []
    rank_failures: list[str] = []
    for year in range(int(first[:4]), int(last[:4]) + 1):
        meta = years_meta.get(str(year))
        digest = members_digest(periods, year)
        if meta and year < int(last[:4]) and meta.get("complete") and meta.get("members") == digest:
            continue
        by_day: dict[str, list] = {}
        for iid, day, f5, f10, hit, e5, e10 in conn.execute(
            """select instrument_id::text, day::text, y_fwd_ret_5, y_fwd_ret_10, y_hit_up3_dn3_10,
                      label_end_5::text, label_end_10::text from lab.ml_label
                where version = %s and day between %s and %s order by day, instrument_id""",
            (VERSION, f"{year}-01-01", f"{year}-12-31"),
        ):
            by_day.setdefault(day, []).append((iid, f5, f10, hit, e5, e10))
        table: dict[str, list[Any]] = {k: [] for k in LABEL_COLUMNS}
        for day in sorted(by_day):
            for universe in GROUPS:
                part = label_rows(day, by_day[day], universe, members_on(periods, universe, day), symbol)
                for k in LABEL_COLUMNS:
                    table[k].extend(part.get(k, []))
        if not table["date"]:
            continue
        arrays = []
        fields = []
        for k in LABEL_COLUMNS:
            if k in ("instrument_id", "symbol", "universe"):
                fields.append(pa.field(k, pa.string()))
                arrays.append(pa.array(table[k], type=pa.string()))
            elif k in ("date", "label_end_date_5", "label_end_date_10"):
                fields.append(pa.field(k, pa.date32()))
                arrays.append(pa.array([date.fromisoformat(d) for d in table[k]], type=pa.date32()))
            else:
                fields.append(pa.field(k, pa.float64()))
                arrays.append(pa.array(np.array(table[k], dtype=float), type=pa.float64(), from_pandas=True))
        path = out / VERSION / "labels" / f"year={year}" / "data.parquet"
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        pq.write_table(pa.Table.from_arrays(arrays, schema=pa.schema(fields)), tmp, compression="zstd")
        os.replace(tmp, path)
        years_meta[str(year)] = {
            "rows": len(table["date"]),
            "first": table["date"][0],
            "last": table["date"][-1],
            "complete": year < int(last[:4]),
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "members": digest,
        }
        written.append(year)
    manifest["labels"]["columns"] = LABEL_COLUMNS
    manifest["labels"]["through"] = last
    manifest["labels"]["entry"] = "open of t+1; a day touching both barriers counts as -3% first"
    return written


def nan_shares(path: Path, day: str) -> dict[str, float]:
    """Share of NaN per feature column on one day (the status row)."""
    import pyarrow as pa
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    t = pq.read_table(path)
    t = t.filter(pc.equal(t["date"], pa.scalar(date.fromisoformat(day), type=pa.date32())))
    out: dict[str, float] = {}
    for name in t.column_names:
        if t.schema.field(name).type.equals(pa.float64()):
            col = t[name].to_numpy(zero_copy_only=False)
            out[name] = round(float(np.isnan(col).mean()), 4) if len(col) else float("nan")
    return out


def main() -> None:
    import psycopg

    p = argparse.ArgumentParser()
    p.add_argument("--out", required=True)
    p.add_argument("--through", help="last day to include (default: the last day with features)")
    a = p.parse_args()
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        through = a.through or conn.execute(
            "select max(day)::text from lab.ml_feature where version = %s", (VERSION,)
        ).fetchone()[0]
        if not through:
            raise SystemExit("No ml_v1 features yet")
        sessions = [
            r[0]
            for r in conn.execute(
                """select distinct f.day::text from lab.ml_feature f join lab.ml_instrument i
                     on i.instrument_id = f.instrument_id and i.symbol = 'SPY'
                    where f.version = %s and f.day <= %s order by 1""",
                (VERSION, through),
            )
        ]
        result = build(conn, Path(a.out), through, sessions)
    if result["last_day"]:
        result["nan"] = nan_shares(
            Path(a.out) / VERSION / f"year={result['last_day'][:4]}" / "data.parquet", result["last_day"]
        )
    print(json.dumps(clean(result)))


def clean(x: Any) -> Any:
    """JSON without NaN or infinities: those become null."""
    if isinstance(x, float):
        return x if math.isfinite(x) else None
    if isinstance(x, dict):
        return {str(k): clean(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [clean(v) for v in x]
    return x


if __name__ == "__main__":
    main()
