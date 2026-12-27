"""``python -m lab.bars.copy_in --after VERSION`` (N896, ADR 0227): lays the store's daily bars out for
the companion.

Reads every instrument of ``lab.bar_state``, and every company only Pattern Lab's member list names (N904),
from the market store, in lab.bar's own shape (the readers'
``MarketStoreSource``: Alpaca's adjusted bars, former members stitched and cut, spin-offs repaired), and
fills ``lab.bar_copy_in`` with them. It changes no bar: the companion compares the table with lab.bar and
replaces what differs (apps/companion/src/lab-copy.ts).

Only a finished night update counts (``store_version.kind = 'update'``): one newer than ``--after``, with no
update still running. The last line printed is JSON: ``{"nothing": why}``, or the store version, its last
day, what was laid out and which instruments the store lacks (they stay the companion's own).

Like ``compare`` it reads past the 2025 seal through the source's private method: the rows go to the table
the companion fills with the same days today, and nothing is returned to a research reader.
"""

from __future__ import annotations

import argparse
import json
import os
from typing import Any, Iterator, Sequence

from . import LAB_FROM, LabBar, MarketStoreSource, Ref, lab_refs, load_settings
from .settings import store_conninfo, store_rounding

#: Instruments read in one go.
CHUNK = 50
COLUMNS = ("open", "high", "low", "close", "volume", "close_raw", "volume_raw")
#: An update that says it is running for longer than this was cut off.
RUNNING_HOURS = 6


def newest_update(store_conn: Any, after: int) -> tuple[int, str] | str:
    """The newest finished night update after a version, with its last day; or why there is none to copy."""
    busy = store_conn.execute(
        "select version from store.store_version where kind = 'update' and status = 'running' "
        "and started_at > now() - make_interval(hours => %s) order by version desc limit 1",
        (RUNNING_HOURS,),
    ).fetchone()
    if busy:
        return f"the store's update {busy[0]} is still running"
    row = store_conn.execute(
        "select version, data_through::text from store.store_version "
        "where kind = 'update' and status = 'done' and data_through is not null order by version desc limit 1"
    ).fetchone()
    if not row:
        return "the store has no finished night update"
    if int(row[0]) <= after:
        return f"the store's newest update is still {row[0]}"
    return int(row[0]), row[1]


def read_bars(store: MarketStoreSource, refs: Sequence[Ref], through: str, missing: list[str]) -> Iterator[list[LabBar]]:
    """The refs' bars, a chunk at a time; one the store cannot answer for is named in ``missing``."""
    for k in range(0, len(refs), CHUNK):
        chunk = list(refs[k : k + CHUNK])
        try:
            yield store._daily(chunk, LAB_FROM, through)[0]
        except LookupError:
            for ref in chunk:
                try:
                    yield store._daily([ref], LAB_FROM, through)[0]
                except LookupError:
                    missing.append(ref.symbol or ref.id)


def lay_out(lab_conn: Any, store_conn: Any, store: MarketStoreSource, after: int) -> dict[str, Any]:
    """Fills lab.bar_copy_in, in one transaction of ``lab_conn``; what the companion is told."""
    found = newest_update(store_conn, after)
    if isinstance(found, str):
        return {"nothing": found}
    version, through = found
    ids = {r[0] for r in lab_conn.execute(
        "select instrument_id::text from lab.bar_state where bar_size = '1d' and last_day is not null"
    ).fetchall()}
    if lab_conn.execute("select to_regclass('lab.pattern_membership') is not null").fetchone()[0]:
        ids |= {r[0] for r in lab_conn.execute(
            "select instrument_id::text from lab.pattern_membership where to_date is null or to_date > %s "
            "except select instrument_id::text from lab.membership", (LAB_FROM,)
        ).fetchall() if r[0]}
    refs = lab_refs(lab_conn, sorted(ids))
    missing: list[str] = []
    held: set[str] = set()
    rows = 0
    with lab_conn.transaction():
        lab_conn.execute("truncate lab.bar_copy_in")
        with lab_conn.cursor() as cur, cur.copy(
            f"copy lab.bar_copy_in (instrument_id, day, {', '.join(COLUMNS)}) from stdin"
        ) as out:
            for bars in read_bars(store, refs, through, missing):
                for b in bars:
                    out.write_row((b.instrument_id, b.day, *(getattr(b, c) for c in COLUMNS)))
                    held.add(b.instrument_id)
                rows += len(bars)
    lab_conn.execute("analyze lab.bar_copy_in")
    # One the store knows but holds no bar of is as good as missing.
    missing += [r.symbol or r.id for r in refs if r.id not in held and (r.symbol or r.id) not in missing]
    return {"version": version, "data_through": through, "instruments": len(held), "rows": rows, "missing": sorted(missing)}


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.bars.copy_in")
    p.add_argument("--after", type=int, default=0, help="the store version copied last")
    a = p.parse_args(argv)
    import psycopg  # noqa: PLC0415

    info = store_conninfo(load_settings())
    store_conn = psycopg.connect(info) if isinstance(info, str) else psycopg.connect(**info)
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as lab_conn, store_conn:
        # One snapshot: a back test's own fetch can write to the store meanwhile.
        store_conn.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
        store_conn.read_only = True
        print(json.dumps(lay_out(lab_conn, store_conn, MarketStoreSource(store_conn, store_rounding()), a.after)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
