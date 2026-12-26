"""Five-minute prices up to a time of day from the market store's 1-minute bars, under the seals.

For studies that need the shape of a session and not its 390 bars (the overnight number, phase 2):
per instrument and New York day, the last traded price in each five minutes from 09:30, ending at
09:35, 09:40, ..., up to ``until``. A mark is the close of the last 1-minute bar that **ended** by
then, so nothing after ``until`` leaves the database. Prices are as traded (raw): the caller holds
them against the prior close in the same day's units.

A separate module on purpose: no file the live outlook runs read is changed by it.
"""

from __future__ import annotations

import datetime as dt
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from .seals import allowed_window, check_rows
from .settings import load_settings, store_conninfo
from .sources import NY, MarketStoreSource, NotHeldError, NotInStoreError, Ref

OPEN_MINUTE = 570  # 09:30 New York, in minutes after midnight
MARK_MINUTES = 5


@dataclass
class Marks:
    #: New York day -> store instrument -> its marks: element j is the last price traded in the five
    #: minutes ending at 09:35 + 5j, NaN when it did not trade in them
    days: dict[str, dict[int, np.ndarray]]
    #: (store instrument, month) never asked for through its end: a missing price there may be a hole
    not_held: list[tuple[int, str]] = field(default_factory=list)


def connect_store() -> Any:
    """A read-only connection to the market store."""
    import psycopg

    info = store_conninfo(load_settings())
    conn = psycopg.connect(info, autocommit=True) if isinstance(info, str) else psycopg.connect(autocommit=True, **info)
    conn.execute("set default_transaction_read_only = on")
    return conn


def resolve(source: MarketStoreSource, refs: Sequence[Ref]) -> tuple[dict[str, list[tuple[int, str | None]]], list[str]]:
    """lab id -> its store instruments in order, each with the day its stretch ends (exclusive), and
    the names the store does not have (listed, never replaced by another company)."""
    out: dict[str, list[tuple[int, str | None]]] = {}
    missing: list[str] = []
    for r in refs:
        try:
            out[r.id] = [(sid, segment.until) for sid, segment in source._parts([r])[r.id]]
        except NotInStoreError:
            missing.append(r.symbol or r.id)
    return out, sorted(missing)


def on_day(parts: Sequence[tuple[int, str | None]], day: str) -> int:
    """The store instrument a member's price of ``day`` comes from."""
    for sid, until in parts:
        if until is None or day < until:
            return sid
    return parts[-1][0]


def month_ends(first: str, last: str) -> list[tuple[str, str]]:
    """[first, last] cut into calendar months."""
    out = []
    a, end = dt.date.fromisoformat(first), dt.date.fromisoformat(last)
    while a <= end:
        after = (a.replace(day=28) + dt.timedelta(days=4)).replace(day=1)
        out.append((a.isoformat(), min(end, after - dt.timedelta(days=1)).isoformat()))
        a = after
    return out


def read_marks(conn: Any, purpose: str, store_ids: Sequence[int], start: str, end: str, until: int = 950) -> Marks:
    """The marks of ``store_ids`` over [start, end] up to ``until`` (minutes after midnight, 950 is
    15:50), as ``purpose`` may see them. A range that reaches sealed days is refused."""
    window = allowed_window(purpose, start, end)
    if not conn.execute("select to_regclass('store.bar_1m_raw') is not null").fetchone()[0]:
        raise NotHeldError("This market store holds no 1Min bars yet (store migration 2, N818)")
    ids = sorted(set(store_ids))
    slots = (until - OPEN_MINUTE) // MARK_MINUTES
    if slots <= 0 or (until - OPEN_MINUTE) % MARK_MINUTES:
        raise ValueError(f"until must be a five-minute mark after 09:30, not {until}")
    days: dict[str, dict[int, np.ndarray]] = defaultdict(dict)
    not_held: list[tuple[int, str]] = []
    for first, last in month_ends(window.start, window.end):
        month = first[:7] + "-01"
        held = {
            int(i) for (i,) in conn.execute(
                "select instrument_id from store.intraday_progress where series = 'bar_1m' and instrument_id = any(%s) "
                "and month = %s::date and through >= %s::date", (ids, month, last),
            ).fetchall()
        }
        not_held += [(i, month[:7]) for i in ids if i not in held]
        lo = dt.datetime.combine(dt.date.fromisoformat(first), dt.time(0), NY)
        hi = dt.datetime.combine(dt.date.fromisoformat(last) + dt.timedelta(days=1), dt.time(0), NY)
        rows = conn.execute(
            """with bar as (
                 select instrument_id, (ts at time zone 'America/New_York') as at, c::float8 as c
                   from store.bar_1m_raw where instrument_id = any(%s) and ts >= %s and ts < %s
               ), minute as (
                 select instrument_id, at::date as day, (extract(hour from at) * 60 + extract(minute from at))::int as m, c from bar
               ), mark as (
                 select instrument_id, day, (m - %s) / %s as slot, (array_agg(c order by m desc))[1] as c
                   from minute where m >= %s and m < %s group by 1, 2, 3
               )
               select instrument_id, day::text, array_agg(slot order by slot), array_agg(c order by slot)
                 from mark group by 1, 2""",
            (ids, lo, hi, OPEN_MINUTE, MARK_MINUTES, OPEN_MINUTE, until),
        ).fetchall()
        for sid, day, slot, close in rows:
            v = np.full(slots, np.nan)
            v[np.asarray(slot, int)] = close
            days[day][int(sid)] = v
    check_rows(window, list(days))
    return Marks(dict(days), not_held)
