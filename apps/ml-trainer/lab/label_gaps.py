"""Forward labels that cross a long gap in a stock's bars (spec docs/ml/ml_features_spec_v1.md §9).

    python -m lab.label_gaps --out <folder> [--apply]

Tickers are reused: EMC's bars stop on 2016-09-06, when Dell bought it, and start again on
2023-05-15 as a fund. Labels look forward by bar position, so the old company's last ten days were
labelled with the new security's prices. The companion now leaves a label empty when its window,
the day to its end day, crosses a gap of more than 20 sessions without a bar
(packages/domain/src/lab/gaps.ts). This applies the same rule to the labels stored before that.

Without ``--apply`` it only reads, and prints one JSON object: the gaps, and per label type how
many labels there are, how many cross a gap (and on how many the stock was in the index), and how
many stay. With ``--apply`` it empties exactly those labels in ``lab.ml_label`` and in the Parquet
label files, works out ``y_fwd_ret_5_xs`` again on the days concerned (their median changes), and
records it in the manifest. No other row, day or file changes; nothing is fitted. Run it when no
Parquet build is running. Applying twice changes nothing.

Study runs' labels (``lab.label``) are counted per run and never changed: a run's labels are what
its results were made from.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import time
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from .features import VERSION

LONG_GAP_SESSIONS = 20  # as LAB_LONG_GAP_SESSIONS in packages/domain/src/lab/gaps.ts

# label type -> (its column in lab.ml_label, the column its window ends on there)
LABELS = {
    "y_fwd_ret_5": "label_end_5",
    "y_fwd_ret_10": "label_end_10",
    "y_hit_up3_dn3_10": "label_end_10",
}
# in the Parquet files, y_fwd_ret_5_xs beside them
FILE_LABELS = {
    "y_fwd_ret_5": "label_end_date_5",
    "y_fwd_ret_5_xs": "label_end_date_5",
    "y_fwd_ret_10": "label_end_date_10",
    "y_hit_up3_dn3_10": "label_end_date_10",
}


@dataclass(frozen=True)
class Gap:
    instrument_id: str
    symbol: str
    last: str  # the last bar before
    first: str  # the first bar after
    missed: int  # sessions between them without a bar


def missed_sessions(sessions: list[str], last: str, first: str) -> int:
    """Sessions strictly between two days."""
    return bisect_left(sessions, first) - bisect_right(sessions, last)


def long_gaps(conn: Any) -> list[Gap]:
    """Every gap of more than 20 sessions between two consecutive daily bars, on SPY's days."""
    sessions = [
        r[0]
        for r in conn.execute(
            """select b.day::text from lab.bar b join lab.ml_instrument m using (instrument_id)
                where m.symbol = 'SPY' and b.bar_size = '1d' order by b.day"""
        )
    ]
    if not sessions:
        raise SystemExit("No SPY bars to count sessions with")
    steps = conn.execute(
        """select s.id::text, coalesce(m.symbol, ''), s.prev::text, s.day::text
             from (select instrument_id as id, day,
                          lag(day) over (partition by instrument_id order by day) as prev
                     from lab.bar where bar_size = '1d') s
             left join lab.ml_instrument m on m.instrument_id = s.id
            where s.day - s.prev > %s order by 2, 3""",
        (LONG_GAP_SESSIONS + 1,),
    ).fetchall()
    out = [Gap(i, sym, a, b, missed_sessions(sessions, a, b)) for i, sym, a, b in steps]
    return [g for g in out if g.missed > LONG_GAP_SESSIONS]


# Label rows (alias l) whose window crosses gap g: from on or before its last bar to past it.
def _crossing(end: str) -> str:
    return f"l.instrument_id = g.id and l.day <= g.last and l.{end} >= g.first"


_GAPS = "unnest(%(ids)s::uuid[], %(last)s::date[], %(first)s::date[]) as g(id, last, first)"
_MEMBER = (
    "exists (select 1 from lab.membership p where p.instrument_id = l.instrument_id "
    "and p.from_date <= l.day and (p.to_date is null or l.day < p.to_date))"
)


def _params(gaps: list[Gap]) -> dict[str, Any]:
    return {
        "ids": [g.instrument_id for g in gaps],
        "last": [g.last for g in gaps],
        "first": [g.first for g in gaps],
        "version": VERSION,
    }


def store_counts(conn: Any, gaps: list[Gap]) -> dict[str, Any]:
    """Per label type in lab.ml_label: labels with a value, those crossing a gap, and what stays."""
    out = {}
    for column, end in LABELS.items():
        total = conn.execute(
            f"select count({column}) from lab.ml_label where version = %s", (VERSION,)
        ).fetchone()[0]
        n, member = conn.execute(
            f"""select count(*), count(*) filter (where {_MEMBER})
                  from (select distinct l.instrument_id, l.day from lab.ml_label l, {_GAPS}
                         where l.version = %(version)s and l.{column} is not null and {_crossing(end)}) l""",
            _params(gaps),
        ).fetchone()
        out[column] = {"before": total, "crossing": n, "crossing_on_member_days": member, "after": total - n}
    return out


def study_counts(conn: Any, gaps: list[Gap]) -> list[dict[str, Any]]:
    """Per stored study run: its labels and those whose trade crosses a gap. Counted, never changed."""
    if conn.execute("select to_regclass('lab.label')").fetchone()[0] is None:
        return []
    totals = conn.execute("select run_id, count(*) from lab.label group by 1 order by 1").fetchall()
    crossing = {
        run: (n, member)
        for run, n, member in conn.execute(
            f"""select l.run_id, count(*), count(*) filter (where {_MEMBER})
                  from (select distinct l.run_id, l.instrument_id, l.day from lab.label l, {_GAPS}
                         where {_crossing("exit_day")}) l group by 1""",
            {k: v for k, v in _params(gaps).items() if k != "version"},
        )
    }
    return [
        {
            "run": run,
            "labels": n,
            "crossing": crossing.get(run, (0, 0))[0],
            "crossing_on_member_days": crossing.get(run, (0, 0))[1],
        }
        for run, n in totals
    ]


def crosses(ids: list[str], days: list[Any], ends: list[Any], gaps: list[Gap]) -> np.ndarray:
    """Which rows' windows cross one of their instrument's gaps."""
    by_id: dict[str, list[tuple[str, str]]] = {}
    for g in gaps:
        by_id.setdefault(g.instrument_id, []).append((g.last, g.first))
    out = np.zeros(len(ids), dtype=bool)
    for r, iid in enumerate(ids):
        for last, first in by_id.get(iid, ()):
            if str(days[r]) <= last and str(ends[r]) >= first:
                out[r] = True
    return out


def empty_file(table: Any, gaps: list[Gap]) -> tuple[Any, dict[str, Any]]:
    """The label file's table with the crossing labels empty, and what changed.

    ``y_fwd_ret_5_xs`` is worked out again for every row of a (day, universe) that lost a 5-day
    label, because the median is taken over the labels that stay."""
    import pyarrow as pa

    ids = table["instrument_id"].to_pylist()
    days = table["date"].to_pylist()
    values = {c: np.array(table[c].to_numpy(zero_copy_only=False), dtype=float) for c in FILE_LABELS}
    counts: dict[str, Any] = {}
    hit = {}
    for column, end in FILE_LABELS.items():
        if end not in hit:
            hit[end] = crosses(ids, days, table[end].to_pylist(), gaps)
        known = np.isfinite(values[column])
        n = int((known & hit[end]).sum())
        counts[column] = {"before": int(known.sum()), "crossing": n, "after": int(known.sum()) - n}
    lost5 = hit["label_end_date_5"] & np.isfinite(values["y_fwd_ret_5"])
    for column, end in FILE_LABELS.items():
        values[column][hit[end]] = np.nan
    universe = np.array(table["universe"].to_pylist(), dtype=object)
    day = np.array([str(d) for d in days], dtype=object)
    moved, largest = 0, 0.0
    for d, u in sorted({(day[r], universe[r]) for r in np.flatnonzero(lost5)}):
        rows = np.flatnonzero((day == d) & (universe == u))
        f5 = values["y_fwd_ret_5"][rows]
        known = f5[np.isfinite(f5)]
        xs = f5 - (np.median(known) if len(known) else np.nan)
        step = np.abs(xs - values["y_fwd_ret_5_xs"][rows])
        step = step[np.isfinite(step)]
        moved += int((step > 0).sum())
        largest = max(largest, float(step.max()) if len(step) else 0.0)
        values["y_fwd_ret_5_xs"][rows] = xs
    counts["others_xs_moved"] = {"rows": moved, "largest": largest}
    for column in FILE_LABELS:
        at = table.schema.get_field_index(column)
        table = table.set_column(
            at, table.schema.field(at), pa.array(values[column], type=pa.float64(), from_pandas=True)
        )
    return table, counts


def _any(counts: dict[str, Any]) -> bool:
    return any(counts[c]["crossing"] for c in FILE_LABELS)


def files(out: Path, gaps: list[Gap], apply: bool) -> dict[str, Any]:
    """The Parquet label files: counts over all years, and the years concerned (rewritten on apply)."""
    import pyarrow.parquet as pq

    root = out / VERSION
    total: dict[str, Any] = {c: {"before": 0, "crossing": 0, "after": 0} for c in FILE_LABELS}
    moved = {"rows": 0, "largest": 0.0}
    years = {}
    manifest_path = root / "manifest.json"
    for path in sorted((root / "labels").glob("year=*/data.parquet")):
        table, counts = empty_file(pq.read_table(path, partitioning=None), gaps)
        for c in FILE_LABELS:
            for k in total[c]:
                total[c][k] += counts[c][k]
        moved["rows"] += counts["others_xs_moved"]["rows"]
        moved["largest"] = max(moved["largest"], counts["others_xs_moved"]["largest"])
        if not _any(counts):
            continue
        year = path.parent.name.removeprefix("year=")
        years[year] = {c: counts[c]["crossing"] for c in FILE_LABELS}
        if apply:
            tmp = path.with_suffix(".tmp")
            pq.write_table(table, tmp, compression="zstd")
            os.replace(tmp, path)
            manifest = json.loads(manifest_path.read_text())
            meta = manifest["labels"]["years"][year]
            before = meta["sha256"]
            meta["sha256"] = hashlib.sha256(path.read_bytes()).hexdigest()
            meta["long_gaps_emptied"] = [
                *meta.get("long_gaps_emptied", []),
                {"at": time.strftime("%Y-%m-%d"), "sha256_before": before, **years[year]},
            ]
            manifest_path.write_text(json.dumps(manifest, indent=2))
    return {"labels": total, "others_xs_moved": moved, "years": years}


def empty_store(conn: Any, gaps: list[Gap]) -> dict[str, int]:
    """Empties the crossing labels in lab.ml_label, all in one transaction."""
    changed = {}
    with conn.transaction():
        for column, end in LABELS.items():
            changed[column] = conn.execute(
                f"""update lab.ml_label l set {column} = null from {_GAPS}
                     where l.version = %(version)s and l.{column} is not null and {_crossing(end)}""",
                _params(gaps),
            ).rowcount
    return changed


def run(conn: Any, out: Path, apply: bool) -> dict[str, Any]:
    gaps = long_gaps(conn)
    store = store_counts(conn, gaps)
    # The store first: if it refuses (one made before the companion allowed empty labels), no file changes.
    emptied = {"emptied": empty_store(conn, gaps)} if apply else {}
    return {
        "applied": apply,
        "rule": f"more than {LONG_GAP_SESSIONS} sessions without a bar",
        "gaps": [
            {"symbol": g.symbol, "last": g.last, "first": g.first, "missed": g.missed} for g in gaps
        ],
        "store": store,
        "files": files(out, gaps, apply),
        "study_runs": study_counts(conn, gaps),
        **emptied,
    }


def main() -> None:
    import psycopg

    p = argparse.ArgumentParser()
    p.add_argument("--out", required=True, help="the ML store's folder (the companion's lab/ml)")
    p.add_argument("--apply", action="store_true", help="empty the labels; without it, only count")
    a = p.parse_args()
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        if not a.apply:
            conn.execute("set default_transaction_read_only = on")
        print(json.dumps(run(conn, Path(a.out).expanduser(), a.apply), indent=2))


if __name__ == "__main__":
    main()
