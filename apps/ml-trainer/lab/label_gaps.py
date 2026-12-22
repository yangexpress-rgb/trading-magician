"""Forward labels that cross a long gap in a stock's bars (spec docs/ml/ml_features_spec_v1.md §9).

    python -m lab.label_gaps --out <folder> [--apply --record <new folder>]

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

Before ``--apply`` changes anything it writes the record folder: ``emptied.csv``, every label about
to be emptied with its old value; ``relative-moved.csv``, the old relative return of every other row
whose median changes; and ``before.json``, the gaps, the counts and each file's sha256. The folder
must be new and not synced to a cloud (the values come from vendor prices). ``after.json`` follows
when the work is done, with each rewritten file's new sha256.

Study runs' labels (``lab.label``) are counted per run and never changed: a run's labels are what
its results were made from.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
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

# As CLOUD_FOLDERS in apps/companion/src/ml-backup.ts: raw data stays off cloud-synced folders (ADR 0210).
CLOUD_FOLDERS = [
    re.compile(p, re.I)
    for p in (
        r"/Library/Mobile Documents/",
        r"/Library/CloudStorage/",
        r"/(Google Drive|My Drive|Dropbox|OneDrive|iCloud Drive|Box)(/|$)",
    )
]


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


def empty_file(table: Any, gaps: list[Gap]) -> tuple[Any, dict[str, Any], dict[str, list[list[Any]]]]:
    """The label file's table with the crossing labels empty, what changed, and the old values:
    ``emptied`` for the crossing labels, ``moved`` for the other rows' relative return.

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
    symbols, universes = table["symbol"].to_pylist(), table["universe"].to_pylist()

    def old(r: int, column: str) -> list[Any]:
        return [ids[r], symbols[r], str(days[r]), universes[r], column, repr(float(values[column][r]))]

    was: dict[str, list[list[Any]]] = {
        "emptied": [
            old(int(r), column)
            for column, end in FILE_LABELS.items()
            for r in np.flatnonzero(hit[end] & np.isfinite(values[column]))
        ],
        "moved": [],
    }
    for column, end in FILE_LABELS.items():
        values[column][hit[end]] = np.nan
    universe = np.array(universes, dtype=object)
    day = np.array([str(d) for d in days], dtype=object)
    moved, largest = 0, 0.0
    for d, u in sorted({(day[r], universe[r]) for r in np.flatnonzero(lost5)}):
        rows = np.flatnonzero((day == d) & (universe == u))
        f5 = values["y_fwd_ret_5"][rows]
        known = f5[np.isfinite(f5)]
        xs = f5 - (np.median(known) if len(known) else np.nan)
        step = np.abs(xs - values["y_fwd_ret_5_xs"][rows])
        was["moved"] += [old(int(r), "y_fwd_ret_5_xs") for r in rows[np.nan_to_num(step) > 0]]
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
    return table, counts, was


def _any(counts: dict[str, Any]) -> bool:
    return any(counts[c]["crossing"] for c in FILE_LABELS)


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def files(out: Path, gaps: list[Gap], apply: bool, was: dict[str, Any] | None = None) -> dict[str, Any]:
    """The Parquet label files: counts over all years, and the years concerned (rewritten on apply).
    ``was``, when given, collects the old values and each concerned file's sha256."""
    import pyarrow.parquet as pq

    root = out / VERSION
    total: dict[str, Any] = {c: {"before": 0, "crossing": 0, "after": 0} for c in FILE_LABELS}
    moved = {"rows": 0, "largest": 0.0}
    years = {}
    manifest_path = root / "manifest.json"
    for path in sorted((root / "labels").glob("year=*/data.parquet")):
        table, counts, old = empty_file(pq.read_table(path, partitioning=None), gaps)
        for c in FILE_LABELS:
            for k in total[c]:
                total[c][k] += counts[c][k]
        moved["rows"] += counts["others_xs_moved"]["rows"]
        moved["largest"] = max(moved["largest"], counts["others_xs_moved"]["largest"])
        if not _any(counts):
            continue
        year = path.parent.name.removeprefix("year=")
        years[year] = {c: counts[c]["crossing"] for c in FILE_LABELS}
        name = str(path.relative_to(out))
        if was is not None:
            was["emptied"] += [[name, *row] for row in old["emptied"]]
            was["moved"] += [[name, *row] for row in old["moved"]]
            was["sha256"][name] = sha256(path)
        if apply:
            tmp = path.with_suffix(".tmp")
            pq.write_table(table, tmp, compression="zstd")
            os.replace(tmp, path)
            manifest = json.loads(manifest_path.read_text())
            meta = manifest["labels"]["years"][year]
            before = meta["sha256"]
            meta["sha256"] = sha256(path)
            meta["long_gaps_emptied"] = [
                *meta.get("long_gaps_emptied", []),
                {"at": time.strftime("%Y-%m-%d"), "sha256_before": before, **years[year]},
            ]
            manifest_path.write_text(json.dumps(manifest, indent=2))
    return {"labels": total, "others_xs_moved": moved, "years": years}


def store_rows(conn: Any, gaps: list[Gap]) -> list[list[Any]]:
    """Every label in lab.ml_label that crosses a gap, with its value."""
    out: list[list[Any]] = []
    for column, end in LABELS.items():
        out += [
            ["lab.ml_label", iid, symbol, day, "", column, repr(float(value))]
            for iid, symbol, day, value in conn.execute(
                f"""select distinct l.instrument_id::text, coalesce(m.symbol, ''), l.day::text, l.{column}
                      from lab.ml_label l join {_GAPS} on {_crossing(end)}
                      left join lab.ml_instrument m on m.instrument_id = l.instrument_id
                     where l.version = %(version)s and l.{column} is not null order by 2, 3""",
                _params(gaps),
            )
        ]
    return out


def record_folder(path: Path) -> Path:
    """A new folder for the record, refused when it exists or a cloud service syncs it."""
    real = path.expanduser().resolve()
    if any(p.search(f"{real}/") for p in CLOUD_FOLDERS):
        raise SystemExit(f"{real} is synced to a cloud: the old values must stay on this computer")
    if real.exists():
        raise SystemExit(f"{real} exists already: give --record a new folder")
    real.mkdir(parents=True)
    return real


def _write(path: Path, text: str) -> None:
    """On the disk before anything is changed."""
    with path.open("x", encoding="utf-8", newline="") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())


def write_record(conn: Any, out: Path, gaps: list[Gap], store: dict[str, Any], folder: Path) -> dict[str, int]:
    """Everything about to change, as it is now. Returns how many labels the store will lose."""
    import io

    was: dict[str, Any] = {"emptied": store_rows(conn, gaps), "moved": [], "sha256": {}}
    counts = files(out, gaps, False, was)
    manifest = out / VERSION / "manifest.json"
    head = ["where", "instrument_id", "symbol", "day", "universe", "label", "old_value"]
    for name, rows in (("emptied.csv", was["emptied"]), ("relative-moved.csv", was["moved"])):
        text = io.StringIO()
        csv.writer(text, lineterminator="\n").writerows([head, *rows])
        _write(folder / name, text.getvalue())
    listed = {c: sum(1 for r in was["emptied"] if r[0] == "lab.ml_label" and r[5] == c) for c in LABELS}
    if listed != {c: store[c]["crossing"] for c in LABELS}:
        raise SystemExit(f"The list {listed} is not the count {store}: nothing was changed")
    before = {
        "at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "gaps": [vars(g) for g in gaps],
        "store": store,
        "files": counts,
        "sha256": {**was["sha256"], str(manifest.relative_to(out)): sha256(manifest)},
    }
    _write(folder / "before.json", json.dumps(before, indent=2) + "\n")
    return listed


def empty_store(conn: Any, gaps: list[Gap], listed: dict[str, int]) -> dict[str, int]:
    """Empties the crossing labels in lab.ml_label, all in one transaction, or none of them when
    they are not the ones on the list."""
    changed = {}
    with conn.transaction():
        for column, end in LABELS.items():
            changed[column] = conn.execute(
                f"""update lab.ml_label l set {column} = null from {_GAPS}
                     where l.version = %(version)s and l.{column} is not null and {_crossing(end)}""",
                _params(gaps),
            ).rowcount
        if changed != listed:
            raise SystemExit(f"Would empty {changed}, but {listed} are on the list: nothing was changed")
    return changed


def run(conn: Any, out: Path, record: Path | None = None) -> dict[str, Any]:
    """Counts; with ``record``, writes the old values there and then empties the labels."""
    gaps = long_gaps(conn)
    store = store_counts(conn, gaps)
    if record is None:
        return report(conn, gaps, store, files(out, gaps, False))
    folder = record_folder(record)
    listed = write_record(conn, out, gaps, store, folder)
    # The store first: if it refuses (one made before the companion allowed empty labels), no file changes.
    emptied = empty_store(conn, gaps, listed)
    done = files(out, gaps, True)
    names = [*json.loads((folder / "before.json").read_text())["sha256"]]
    result = {
        **report(conn, gaps, store, done),
        "applied": True,
        "emptied": emptied,
        "record": str(folder),
        "sha256_after": {n: sha256(out / n) for n in names},
        "record_sha256": {p.name: sha256(p) for p in sorted(folder.iterdir())},
    }
    _write(folder / "after.json", json.dumps(result, indent=2) + "\n")
    return result


def report(conn: Any, gaps: list[Gap], store: dict[str, Any], done: dict[str, Any]) -> dict[str, Any]:
    return {
        "applied": False,
        "rule": f"more than {LONG_GAP_SESSIONS} sessions without a bar",
        "gaps": [
            {"symbol": g.symbol, "last": g.last, "first": g.first, "missed": g.missed} for g in gaps
        ],
        "store": store,
        "files": done,
        "study_runs": study_counts(conn, gaps),
    }


def main() -> None:
    import psycopg

    p = argparse.ArgumentParser()
    p.add_argument("--out", required=True, help="the ML store's folder (the companion's lab/ml)")
    p.add_argument("--apply", action="store_true", help="empty the labels; without it, only count")
    p.add_argument("--record", help="a new folder on this computer for the old values (with --apply)")
    a = p.parse_args()
    if a.apply != bool(a.record):
        p.error("--apply needs --record <new folder>, and --record is only for --apply")
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        if not a.apply:
            conn.execute("set default_transaction_read_only = on")
        print(json.dumps(run(conn, Path(a.out).expanduser(), Path(a.record) if a.record else None), indent=2))


if __name__ == "__main__":
    main()
