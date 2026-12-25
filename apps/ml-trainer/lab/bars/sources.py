"""The two places daily bars come from: lab.bar (today) and the market store (N819).

Both answer in lab.bar's own shape (``LabBar``: instrument id, day, adjusted open, high, low,
close and volume, raw close and raw volume), keyed by the lab's instrument ids, so the code that
reads them does not change with the source. Only ``lab.bars.read_daily`` / ``read_intraday`` call
them, after the seals have cut the window; the methods here are private for that reason.
"""

from __future__ import annotations

import datetime as dt
from collections import defaultdict
from dataclasses import dataclass
from typing import Any, Iterable, Sequence
from zoneinfo import ZoneInfo

from .adjust import Adjustment, EventFactors, RawBar, Rounding, adjust_bars

NY = ZoneInfo("America/New_York")


class NotInStoreError(LookupError):
    """Instruments the market store does not hold: refused, never answered empty (read.ts)."""

    def __init__(self, what: Sequence[str]):
        super().__init__(f"Not in the market store: {', '.join(what)}")
        self.missing = list(what)


class NotHeldError(LookupError):
    """Intraday bars the store has not been filled with for part of the range (read.ts NotHeldError)."""


class StoreNotReadyError(RuntimeError):
    """The store has no finished version yet: nothing is read from it."""


@dataclass(frozen=True)
class Ref:
    """An instrument as the lab knows it: its lab id and how to find and adjust it in the store."""

    id: str
    symbol: str | None = None
    #: Market context (SPY, QQQ, the VIX): a zero-volume bar is kept, as lab.ts keeps it.
    market: bool = False
    #: lab.bar_state.adjustment: split_and_dividend ("all"), or split_only ("split") where the
    #: feed's dividend-adjusted history was not positive.
    adjustment: Adjustment = "all"
    #: The lab's own id for a ticker it prices by symbol (a vetted former member, a context
    #: ticker): only such an id is looked up by symbol. An app id the store lacks is refused, so
    #: a reused ticker never stands in for a delisted company.
    local: bool = False


@dataclass(frozen=True)
class LabBar:
    """One row as lab.bar holds it (bar_size '1d')."""

    instrument_id: str
    day: str
    open: float
    high: float
    low: float
    close: float
    volume: float
    close_raw: float | None
    volume_raw: float | None


@dataclass(frozen=True)
class IntradayBar:
    instrument_id: str
    ts: str  # the bar's start, UTC ISO
    day: str  # its New York day
    open: float
    high: float
    low: float
    close: float
    volume: float
    trades: float | None
    vwap: float | None


def ny_today(now: dt.datetime | None = None) -> str:
    return (now or dt.datetime.now(dt.timezone.utc)).astimezone(NY).date().isoformat()


class LabBarSource:
    """lab.bar in the companion's research database, as the lab code reads it today."""

    name = "lab"

    def __init__(self, conn: Any):
        self.conn = conn

    def _daily(self, refs: Sequence[Ref], first: str, last: str) -> tuple[list[LabBar], dict[str, Any]]:
        ids = sorted({r.id for r in refs})
        rows = self.conn.execute(
            "select instrument_id::text, day::text, open, high, low, close, volume, close_raw, volume_raw "
            "from lab.bar where bar_size = '1d' and instrument_id = any(%s::text[]::uuid[]) "
            "and day between %s::date and %s::date order by instrument_id, day",
            (ids, first, last),
        ).fetchall()
        out = [
            LabBar(i, d, float(o), float(h), float(lo), float(c), float(v),
                   None if cr is None else float(cr), None if vr is None else float(vr))
            for i, d, o, h, lo, c, v, cr, vr in rows
        ]
        return out, {"source": "lab"}


class MarketStoreSource:
    """The Studio's market store (apps/market-store): raw bars x the current factor set."""

    name = "market_store"

    def __init__(self, conn: Any, rounding: Rounding, as_of: str | None = None):
        self.conn = conn
        self.rounding = rounding
        #: The day actions count up to (an ex-date after it is not applied yet), as read.ts.
        self.as_of = as_of or ny_today()

    # -- identity -------------------------------------------------------------------------
    def version(self) -> tuple[int, str | None]:
        row = self.conn.execute(
            "select version, data_through::text from store.store_version where status = 'done' "
            "order by version desc limit 1"
        ).fetchone()
        if not row:
            raise StoreNotReadyError("The market store has no finished version yet (run its backfill first)")
        return int(row[0]), row[1]

    def resolve(self, refs: Sequence[Ref]) -> dict[str, int]:
        """lab id -> store instrument: the app's id where the store has it, else the symbol."""
        ids = sorted({r.id for r in refs})
        out: dict[str, int] = {}
        for app_id, sid in self.conn.execute(
            "select app_instrument_id::text, instrument_id from store.instrument "
            "where app_instrument_id = any(%s::text[]::uuid[])",
            (ids,),
        ).fetchall():
            out[app_id] = int(sid)
        # A ticker two companies had is two instruments (N837) under the app's one id, which goes
        # with the ticker to the later one. An index member is the company of its member days.
        former = self._former_members(list(out.values()))
        out = {i: former.get(sid, sid) for i, sid in out.items()}
        by_symbol = {r.symbol for r in refs if r.id not in out and r.symbol and r.local}
        if by_symbol:
            # Former members and context tickers have local ids in the lab: found by symbol. A
            # former member is the ticker's former owner, the latest first, or an instrument the
            # store keeps without an app id; then a current symbol, then a symbol valid on the
            # as-of day (read.ts resolveSymbols). A context ticker is the one trading now.
            found: dict[tuple[str, bool], int] = {}
            for sym, sid, rank in self.conn.execute(
                """select symbol, instrument_id, rank from (
                     select symbol, instrument_id, ticker_until,
                            case when ticker_of is not null then 0 when app_instrument_id is null then 1 else 2 end as rank
                       from store.instrument where symbol = any(%s)
                     union all
                     select symbol, instrument_id, null, 3 from store.symbol_history
                      where symbol = any(%s) and valid_from <= %s::date and (valid_to is null or valid_to >= %s::date)
                   ) s order by rank, ticker_until desc nulls last, instrument_id""",
                (sorted(by_symbol), sorted(by_symbol), self.as_of, self.as_of),
            ).fetchall():
                found.setdefault((sym, False), int(sid))
                if rank > 0:
                    found.setdefault((sym, True), int(sid))
            for r in refs:
                if r.id not in out and r.local and (r.symbol, r.market) in found:
                    out[r.id] = found[(r.symbol, r.market)]
        missing = [f"{r.symbol or '?'} ({r.id})" for r in refs if r.id not in out]
        if missing:
            raise NotInStoreError(sorted(set(missing)))
        return out

    def _former_members(self, holders: Sequence[int]) -> dict[int, int]:
        """Holders of a reused ticker whose index membership was a former owner's: holder -> that owner.

        Every member day must fall to one company. Where they fall to two, the app's one id stands
        for both and neither is the right answer: refused.
        """
        formers: dict[int, list[tuple[str, int]]] = defaultdict(list)
        for holder, sid, until in self.conn.execute(
            "select ticker_of, instrument_id, ticker_until::text from store.instrument where ticker_of = any(%s) "
            "order by ticker_of, ticker_until",
            (sorted(set(holders)),),
        ).fetchall():
            formers[int(holder)].append((until, int(sid)))
        if not formers:
            return {}
        owners: dict[int, set[int]] = defaultdict(set)
        symbols: dict[int, str] = {}
        for holder, symbol, first, end in self.conn.execute(
            "select h.instrument_id, h.symbol, m.from_date::text, m.to_date::text from store.instrument h "
            "join store.membership_period m on m.app_instrument_id = h.app_instrument_id where h.instrument_id = any(%s)",
            (sorted(formers),),
        ).fetchall():
            symbols[int(holder)] = symbol
            start = "0001-01-01"  # each company has the ticker over [start, until], the holder without an end
            for until, sid in [*formers[int(holder)], ("9999-12-30", int(holder))]:
                # A member from ``first`` until the day before ``end`` (null: still one).
                if first <= until and (end is None or end > start):
                    owners[int(holder)].add(sid)
                start = (dt.date.fromisoformat(until) + dt.timedelta(days=1)).isoformat()
        both = sorted(symbols[h] for h, o in owners.items() if len(o) > 1)
        if both:
            raise NotInStoreError([f"{s}: two companies were index members under this ticker" for s in both])
        return {h: next(iter(o)) for h, o in owners.items()}

    def events(self, store_ids: Iterable[int]) -> dict[int, list[EventFactors]]:
        out: dict[int, list[EventFactors]] = defaultdict(list)
        for sid, ex, s, dv, sp, st in self.conn.execute(
            """select f.instrument_id, f.ex_date::text, f.split_ratio::text, f.dividend_factor::text,
                      f.spinoff_factor::text, f.status
                 from store.factor f
                 join store.factor_set s on s.instrument_id = f.instrument_id and s.set_no = f.set_no
                where s.is_current and f.instrument_id = any(%s)""",
            (sorted(set(store_ids)),),
        ).fetchall():
            out[int(sid)].append(EventFactors(ex, s, dv, sp, st))
        return out

    # -- reads (called by lab.bars after the seals) ----------------------------------------
    def _raw_daily(self, store_ids: Sequence[int], first: str, last: str) -> dict[int, list[RawBar]]:
        out: dict[int, list[RawBar]] = defaultdict(list)
        for sid, day, t, o, h, lo, c, v, n, vw in self.conn.execute(
            """select instrument_id, day::text, t, o::text, h::text, l::text, c::text, v::text, n::text, vw::text
                 from store.bar_1d_raw
                where instrument_id = any(%s) and day between %s::date and %s::date
                order by instrument_id, day""",
            (sorted(set(store_ids)), first, last),
        ).fetchall():
            out[int(sid)].append(RawBar(day, t, o, h, lo, c, v, n, vw))
        return out

    def _daily(self, refs: Sequence[Ref], first: str, last: str) -> tuple[list[LabBar], dict[str, Any]]:
        version, through = self.version()
        sid = self.resolve(refs)
        raw = self._raw_daily(list(sid.values()), first, last)
        events = self.events(sid.values())
        out: list[LabBar] = []
        for r in sorted(refs, key=lambda x: x.id):
            bars = raw.get(sid[r.id], [])
            if not r.market:
                # A stock's zero-volume bar is no bar (lab-listing.ts rule 1); market context is kept.
                bars = [b for b in bars if float(b.v) > 0]
            adj = adjust_bars(bars, events.get(sid[r.id], []), r.adjustment, self.as_of, self.rounding)
            for b, a in zip(bars, adj):
                out.append(LabBar(r.id, b.day, a.o, a.h, a.l, a.c, a.v, float(b.c), float(b.v)))
        return out, {"source": "market_store", "store_version": version, "data_through": through, "as_of": self.as_of,
                     "store_ids": {k: v for k, v in sid.items()}}

    def has_intraday(self, timeframe: str) -> bool:
        table = {"1Min": "store.bar_1m_raw", "5Min": "store.bar_5m_raw"}[timeframe]
        return self.conn.execute("select to_regclass(%s) is not null", (table,)).fetchone()[0]

    def _intraday(self, refs: Sequence[Ref], first: str, last: str, timeframe: str) -> tuple[list[IntradayBar], dict[str, Any]]:
        if not self.has_intraday(timeframe):
            raise NotHeldError(f"This market store holds no {timeframe} bars yet (store migration 2, N818)")
        series, table = {"1Min": ("bar_1m", "store.bar_1m_raw"), "5Min": ("bar_5m", "store.bar_5m_raw")}[timeframe]
        version, through = self.version()
        sid = self.resolve(refs)
        self._check_intraday_held(series, sorted(set(sid.values())), first, last)
        lo = dt.datetime.combine(dt.date.fromisoformat(first), dt.time(0), NY)
        hi = dt.datetime.combine(dt.date.fromisoformat(last) + dt.timedelta(days=1), dt.time(0), NY)
        events = self.events(sid.values())
        rows: dict[int, list[tuple[dt.datetime, RawBar]]] = defaultdict(list)
        for s, ts, t_text, o, h, l_, c, v, n, vw in self.conn.execute(
            f"""select instrument_id, ts, t_text, o::text, h::text, l::text, c::text, v::text, n::text, vw::text
                  from {table} where instrument_id = any(%s) and ts >= %s and ts < %s order by instrument_id, ts""",
            (sorted(set(sid.values())), lo, hi),
        ).fetchall():
            utc = ts.astimezone(dt.timezone.utc)
            day = ts.astimezone(NY).date().isoformat()
            rows[int(s)].append((utc, RawBar(day, t_text or utc.strftime("%Y-%m-%dT%H:%M:%SZ"), o, h, l_, c, v, n, vw)))
        out: list[IntradayBar] = []
        for r in sorted(refs, key=lambda x: x.id):
            got = rows.get(sid[r.id], [])
            adj = adjust_bars([b for _, b in got], events.get(sid[r.id], []), r.adjustment, self.as_of, self.rounding)
            for (utc, b), a in zip(got, adj):
                out.append(IntradayBar(r.id, utc.isoformat(), b.day, a.o, a.h, a.l, a.c, a.v, a.n, a.vw))
        return out, {"source": "market_store", "store_version": version, "data_through": through, "as_of": self.as_of}

    def _check_intraday_held(self, series: str, ids: list[int], first: str, last: str) -> None:
        """Every month of the range backfilled through its end (or ``last``): else refused."""
        months: list[str] = []
        m = dt.date.fromisoformat(first).replace(day=1)
        end = dt.date.fromisoformat(last)
        while m <= end:
            months.append(m.isoformat())
            m = (m.replace(day=28) + dt.timedelta(days=4)).replace(day=1)
        have = {
            (int(i), str(mo)): str(th)
            for i, mo, th in self.conn.execute(
                "select instrument_id, month::text, through::text from store.intraday_progress "
                "where series = %s and instrument_id = any(%s) and month between %s::date and %s::date",
                (series, ids, months[0], months[-1]),
            ).fetchall()
        }
        missing = []
        for i in ids:
            for mo in months:
                nxt = (dt.date.fromisoformat(mo).replace(day=28) + dt.timedelta(days=4)).replace(day=1)
                need = min(last, (nxt - dt.timedelta(days=1)).isoformat())
                got = have.get((i, mo))
                if got is None or got < need:
                    missing.append(f"{i} {mo[:7]}")
        if missing:
            raise NotHeldError(f"{series} not backfilled for {', '.join(missing[:5])}" + (f" and {len(missing) - 5} more" if len(missing) > 5 else ""))
