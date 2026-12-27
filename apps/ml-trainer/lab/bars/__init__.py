"""ML and research readers of daily (and intraday) bars, with the 2025 seals (N819, ADR 0223).

The public reader paths are ``read_daily`` and ``read_intraday`` (and ``read_lab_shape``, which
answers in the tuples the lab code already reads from lab.bar). Each takes the purpose of the
read (train, validate, evaluate, research, live) and cuts the window by the seals
(``lab.bars.seals``) **before** any query runs, so sealed rows never leave the database; the
rows that come back are checked against the window again.

The source is ``lab.bar`` (``LabBarSource``) or the market store (``MarketStoreSource``);
``source_for(consumer)`` picks it from the switch (``lab.bars.settings``), default lab.bar.
"""

from __future__ import annotations

import datetime as dt
import json
from dataclasses import dataclass, field
from typing import Any, Literal, Sequence

from .adjust import APP_ADJUSTMENT, Rounding
from .seals import (
    PURPOSES,
    SEAL_FROM,
    HoldoutGrant,
    LiveGrant,
    SealedError,
    Window,
    allowed_window,
    check_rows,
    live_grant,
    open_holdout,
)
from .settings import BarSettings, load_settings, store_conninfo, store_rounding
from .sources import (
    LAB_FROM,
    IntradayBar,
    LabBar,
    LabBarSource,
    MarketStoreSource,
    NotHeldError,
    NotInStoreError,
    Ref,
    Segment,
    StoreNotReadyError,
)

__all__ = [
    "PURPOSES", "SEAL_FROM", "BarRead", "BarSettings", "LAB_FROM", "HoldoutGrant", "IntradayBar", "LabBar", "LabBarSource",
    "LiveGrant", "MarketStoreSource", "NotHeldError", "NotInStoreError", "Ref", "SealedError", "Segment", "StoreNotReadyError",
    "Window", "lab_refs", "live_grant", "load_settings", "open_holdout", "open_source", "read_daily", "read_intraday",
    "read_lab_shape", "Rounding",
]

Source = LabBarSource | MarketStoreSource

#: lab.ts's market targets (packages/domain LAB_MARKET_SYMBOLS).
LAB_MARKET_SYMBOLS = frozenset({"SPY", "QQQ", "VIX"})
#: How long the lab keeps a former member's bars after it left (lab-former.ts).
FORMER_TAIL_DAYS = 100


@dataclass
class BarRead:
    """What a read returned, with the window the seals allowed and where the bars came from."""

    purpose: str
    window: Window
    rows: list[Any]
    meta: dict[str, Any] = field(default_factory=dict)


def read_daily(
    source: Source,
    purpose: str,
    refs: Sequence[Ref],
    start: str | dt.date,
    end: str | dt.date,
    *,
    grant: HoldoutGrant | LiveGrant | None = None,
    study_seal: str | dt.date | None = None,
    truncate: bool = False,
) -> BarRead:
    """Daily bars in lab.bar's shape for ``refs`` over [start, end], as ``purpose`` may see them."""
    window = allowed_window(purpose, start, end, grant=grant, study_seal=study_seal, truncate=truncate)
    rows, meta = source._daily(list(refs), window.start, window.end)
    check_rows(window, [r.day for r in rows])
    return BarRead(purpose, window, rows, meta)


def read_intraday(
    source: MarketStoreSource,
    purpose: str,
    refs: Sequence[Ref],
    start: str | dt.date,
    end: str | dt.date,
    *,
    timeframe: Literal["1Min", "5Min"] = "1Min",
    grant: HoldoutGrant | LiveGrant | None = None,
    study_seal: str | dt.date | None = None,
    truncate: bool = False,
) -> BarRead:
    """Intraday bars from the market store (once it holds them), sealed by their New York day."""
    window = allowed_window(purpose, start, end, grant=grant, study_seal=study_seal, truncate=truncate)
    if not isinstance(source, MarketStoreSource):
        raise NotHeldError("Intraday bars are read from the market store only")
    rows, meta = source._intraday(list(refs), window.start, window.end, timeframe)
    check_rows(window, [r.day for r in rows])
    return BarRead(purpose, window, rows, meta)


def read_lab_shape(
    source: Source,
    purpose: str,
    refs: Sequence[Ref],
    start: str | dt.date,
    end: str | dt.date,
    columns: Sequence[str],
    **kw: Any,
) -> list[tuple[Any, ...]]:
    """``read_daily`` as the tuples a ``select instrument_id::text, <columns> from lab.bar`` gives.

    ``day`` comes back as a ``datetime.date`` (psycopg's type for a date column); ``day_text``
    as its ISO text (``day::text`` / ``to_char(day, 'YYYY-MM-DD')``).
    """
    read = read_daily(source, purpose, refs, start, end, **kw)
    getters = {
        "day": lambda r: dt.date.fromisoformat(r.day),
        "day_text": lambda r: r.day,
        **{c: (lambda r, c=c: getattr(r, c)) for c in ("open", "high", "low", "close", "volume", "close_raw", "volume_raw")},
    }
    unknown = [c for c in columns if c not in getters]
    if unknown:
        raise ValueError(f"lab.bar has no column {', '.join(unknown)}")
    return [(r.instrument_id, *(getters[c](r) for c in columns)) for r in read.rows]


def lab_refs(lab_conn: Any, ids: Sequence[str]) -> list[Ref]:
    """The lab's instruments as the store finds them: symbol and basis from the lab's own tables.

    The symbol is the one the lab priced the id under (a vetted former member's or a context
    ticker's own, which are the lab's local ids and are found in the store by that symbol; else
    the latest membership symbol, else lab.ml_instrument's, for the report only); market context
    (SPY, QQQ, the VIX and the context tickers, as lab.ts's targets) keeps zero-volume bars; the basis is
    lab.bar_state's (split_only where lab.ts fell back to it). A former member also brings how lab.ts
    reads it by ticker: the stretches of ``lab.former_member.source`` and the cut 100 days after it
    left; every member its first day in an index, for lab.ts's rule on reused tickers.
    """
    ids = sorted(set(ids))
    sym: dict[str, str] = {}
    market: set[str] = set()
    local: set[str] = set()

    def regclass(name: str) -> bool:
        return bool(lab_conn.execute("select to_regclass(%s) is not null", (name,)).fetchone()[0])

    if regclass("lab.ml_instrument"):
        for i, s in lab_conn.execute(
            "select instrument_id::text, symbol from lab.ml_instrument where instrument_id = any(%s::text[]::uuid[])", (ids,)
        ).fetchall():
            sym[i] = s
    listed = "lab.membership"
    if regclass("companion.membership_corrected"):
        # A company only the corrected member list names (N902) is found by its own id, like any other.
        listed = """(select instrument_id, symbol, from_date, to_date from lab.membership union all
                     select instrument_id, symbol, from_date, to_date from companion.membership_corrected c
                      where not exists (select 1 from lab.membership m where m.instrument_id = c.instrument_id)) x"""
    if regclass("lab.membership"):
        for i, s in lab_conn.execute(
            f"select distinct on (instrument_id) instrument_id::text, symbol from {listed} "
            "where instrument_id = any(%s::text[]::uuid[]) order by instrument_id, from_date desc", (ids,)
        ).fetchall():
            sym[i] = s
    for table in ("lab.context_symbol", "lab.former_member"):
        if regclass(table):
            for i, s in lab_conn.execute(
                f"select instrument_id::text, symbol from {table} where instrument_id = any(%s::text[]::uuid[])", (ids,)
            ).fetchall():
                sym[i] = s
                local.add(i)
                if table == "lab.context_symbol":
                    market.add(i)
    first: dict[str, str] = {}
    members: dict[str, list[tuple[str, str | None]]] = {}
    if regclass("lab.membership"):
        for i, joined_on, left in lab_conn.execute(
            f"select instrument_id::text, from_date::text, to_date::text from {listed} where instrument_id = any(%s::text[]::uuid[]) order by 1, 2", (ids,)
        ).fetchall():
            first.setdefault(i, max(joined_on, LAB_FROM))
            if left is None or left > LAB_FROM:
                members.setdefault(i, []).append((max(joined_on, LAB_FROM), left))
    cut: dict[str, str] = {}
    segments: dict[str, tuple[Segment, ...]] = {}
    if regclass("lab.former_member"):
        for i, left, source in lab_conn.execute(
            "select instrument_id::text, member_to, source from lab.former_member where status = 'verified' and instrument_id = any(%s::text[]::uuid[])", (ids,)
        ).fetchall():
            if left:
                cut[i] = (left + dt.timedelta(days=FORMER_TAIL_DAYS)).isoformat()
            if source:
                segments[i] = tuple(_segment(g) for g in json.loads(source))
    # lab.ts's market targets: SPY, QQQ and the VIX, and every context ticker.
    market |= {i for i, s in sym.items() if s in LAB_MARKET_SYMBOLS}
    basis: dict[str, str] = {}
    if regclass("lab.bar_state"):
        for i, a in lab_conn.execute(
            "select instrument_id::text, adjustment from lab.bar_state where bar_size = '1d' and instrument_id = any(%s::text[]::uuid[])",
            (ids,),
        ).fetchall():
            basis[i] = a
    return [
        Ref(i, sym.get(i), i in market, APP_ADJUSTMENT.get(basis.get(i, "split_and_dividend"), "all"), i in local,
            None if i in market else first.get(i), cut.get(i), segments.get(i, ()), () if i in market else tuple(members.get(i, ())))
        for i in ids
    ]


def _segment(g: dict[str, Any]) -> Segment:
    join = g.get("join", "continue")
    return Segment(g["ticker"], g.get("until"), float(join["dividend"]) if isinstance(join, dict) else join)


def open_source(
    consumer: Literal["research", "outlook"],
    lab_conn: Any,
    settings: BarSettings | None = None,
    as_of: str | None = None,
) -> tuple[Source, Any]:
    """The source the switch names for ``consumer``, and a store connection to close (or None)."""
    settings = settings or load_settings()
    if settings.source_for(consumer) == "lab":
        return LabBarSource(lab_conn), None
    import psycopg  # noqa: PLC0415

    info = store_conninfo(settings)
    conn = psycopg.connect(info, autocommit=True) if isinstance(info, str) else psycopg.connect(autocommit=True, **info)
    conn.execute("set default_transaction_read_only = on")
    return MarketStoreSource(conn, store_rounding(), as_of), conn

