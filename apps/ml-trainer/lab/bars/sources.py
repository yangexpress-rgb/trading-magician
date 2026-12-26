"""The two places daily bars come from: lab.bar (today) and the market store (N819).

Both answer in lab.bar's own shape (``LabBar``: instrument id, day, adjusted open, high, low,
close and volume, raw close and raw volume), keyed by the lab's instrument ids, so the code that
reads them does not change with the source. Only ``lab.bars.read_daily`` / ``read_intraday`` call
them, after the seals have cut the window; the methods here are private for that reason.
"""

from __future__ import annotations

import datetime as dt
from collections import defaultdict
from dataclasses import dataclass, replace
from typing import Any, Iterable, Sequence
from zoneinfo import ZoneInfo

from . import spinoff
from .adjust import Adjustment, EventFactors, RawBar, Rounding, adjust_bars

NY = ZoneInfo("America/New_York")
#: The first day the lab holds (lab.ts LAB_FROM).
LAB_FROM = "2016-01-04"


class NotInStoreError(LookupError):
    """Instruments the market store does not hold: refused, never answered empty (read.ts)."""

    def __init__(self, what: Sequence[str]):
        super().__init__(f"Not in the market store: {', '.join(what)}")
        self.missing = list(what)


class NotHeldError(LookupError):
    """Bars the store has not been filled with for part of the range (read.ts NotHeldError)."""


class StoreNotReadyError(RuntimeError):
    """The store has no finished version yet: nothing is read from it."""


@dataclass(frozen=True)
class Segment:
    """One ticker's stretch of a member's bars and how it joins the next (lab-former.ts LabPriceSegment)."""

    ticker: str
    #: The first day the next segment's ticker is read (none on the last one).
    until: str | None = None
    #: ``continue``, ``flat`` or the cash paid per share on the join day.
    join: str | float = "continue"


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
    #: The first day the lab has the instrument as an index member (a stock's bars before a long gap
    #: that ends as it joined are another company's: lab-listing.ts rule 2).
    member_from: str | None = None
    #: The last day the lab keeps of a former member (100 days after it left: lab-former.ts).
    cut_after: str | None = None
    #: A former member priced under other tickers, stretch by stretch (lab-former.ts LAB_PRICE_SOURCES).
    segments: tuple[Segment, ...] = ()
    #: Its index memberships as the lab has them, each [from, to) within the lab's days (no end: still
    #: one). They say which company of a ticker two companies had it is.
    members: tuple[tuple[str, str | None], ...] = ()
    #: The day whose owner of the ticker is meant, where a stretch is read by ticker alone.
    on: str | None = None

    @property
    def since(self) -> str | None:
        """The first day it is wanted for."""
        return self.on or (self.members[0][0] if self.members else self.member_from)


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


def _next_day(day: str) -> str:
    return (dt.date.fromisoformat(day) + dt.timedelta(days=1)).isoformat()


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


def _scaled(b: LabBar, price: float, volume: float) -> LabBar:
    if price == 1 and volume == 1:
        return b
    return replace(b, open=b.open * price, high=b.high * price, low=b.low * price, close=b.close * price, volume=b.volume * volume)


def joined(stretches: list[list[LabBar]], segments: Sequence[Segment]) -> list[LabBar]:
    """One series from a member's stretches, each scaled to join the next (lab-former.ts stitchSegments)."""
    for i in range(len(stretches) - 2, -1, -1):
        if not stretches[i] or not stretches[i + 1]:
            continue
        b, a, join = stretches[i][-1], stretches[i + 1][0], segments[i].join
        m = 1.0
        if join == "flat":
            m = a.close / b.close
        elif a.close_raw and b.close_raw:
            m = a.close / a.close_raw / (b.close / b.close_raw)
            if isinstance(join, float):
                m *= (b.close_raw - join) / b.close_raw
        stretches[i] = [_scaled(x, m, 1 / m if join == "flat" else 1.0) for x in stretches[i]]
    return [b for part in stretches for b in part]


#: lab-listing.ts LISTING_GAP_DAYS and LISTING_JOIN_SLACK_DAYS.
GAP_DAYS, JOIN_SLACK_DAYS = 60, 30


def real_start(days: Sequence[str], member_from: str | None) -> str | None:
    """The first day after a gap of more than 60 days that ends by 30 days after joining (lab-listing.ts)."""
    if not member_from:
        return None
    limit = dt.date.fromisoformat(member_from) + dt.timedelta(days=JOIN_SLACK_DAYS)
    start = None
    for before, day in zip(days, days[1:]):
        d = dt.date.fromisoformat(day)
        if d > limit:
            break
        if (d - dt.date.fromisoformat(before)).days > GAP_DAYS:
            start = day
    return start


def as_lab_ts(ref: Ref, bars: list[LabBar]) -> list[LabBar]:
    """The bars lab.ts keeps of a history, as it keeps them (storeBars): a former member's end 100
    days after it left; a stock's zero-volume bar is no bar (market context keeps it); bars before
    a long gap that ends as it joined are another company's; spin-offs adjusted as splits are
    repaired. A window that ends before a later break or join leaves its bars on the scale of its
    own last day, which changes no return."""
    if ref.cut_after:
        bars = [b for b in bars if b.day <= ref.cut_after]
    if not ref.market:
        bars = [b for b in bars if b.volume > 0]
        if start := real_start([b.day for b in bars], ref.member_from):
            bars = [b for b in bars if b.day >= start]
    found = spinoff.breaks([b.close for b in bars], [b.close_raw for b in bars])
    if not found:
        return bars
    price, volume = spinoff.scales(len(bars), found)
    return [_scaled(b, p, v) for b, p, v in zip(bars, price, volume)]


class MarketStoreSource:
    """The Studio's market store (apps/market-store).

    Daily bars are Alpaca's own adjusted ones as the store keeps them (``store.bar_1d_adj``, N866),
    which is what back tests read and what lab.ts downloads, with lab.ts's repair of spin-offs
    adjusted as splits. Intraday bars are raw bars x the current factor set.
    """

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
        """lab id -> store instrument: the app's id where the store has it, else the symbol.

        A member read under several tickers stands under its last one here (``_parts`` has them all)."""
        return {i: parts[-1][0] for i, parts in self._parts(refs).items()}

    def _parts(self, refs: Sequence[Ref]) -> dict[str, list[tuple[int, Segment]]]:
        """lab id -> the store instruments its bars come from, in order, each with its stretch."""
        by_ticker = [
            Ref(f"{r.id}/{k}", g.ticker, local=True, on=max(r.since or LAB_FROM, r.segments[k - 1].until or "" if k else ""))
            for r in refs for k, g in enumerate(r.segments)
        ]
        found = self._resolve([*(r for r in refs if not r.segments), *by_ticker])
        return {
            r.id: [(found[f"{r.id}/{k}"], g) for k, g in enumerate(r.segments)] if r.segments else [(found[r.id], Segment(r.symbol or ""))]
            for r in refs
        }

    def _resolve(self, refs: Sequence[Ref]) -> dict[str, int]:
        ids = sorted({r.id for r in refs})
        out: dict[str, int] = {}
        for app_id, sid in self.conn.execute(
            "select app_instrument_id::text, instrument_id from store.instrument "
            "where app_instrument_id::text = any(%s)",
            (ids,),
        ).fetchall():
            out[app_id] = int(sid)
        # A ticker two companies had is two instruments (N837) under the app's one id, which goes
        # with the ticker to the later one. An index member is the company of its member days.
        former = self._former_members(out, {r.id: r.members for r in refs if r.members})
        out = {i: former.get(i, sid) for i, sid in out.items()}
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
            # Where the day is known, the company that had the ticker on it.
            dated = {r.id: r.since for r in refs if r.local and not r.market and r.id in out and r.since}
            holders = {sid: h for sid, h in self.conn.execute(
                "select instrument_id, coalesce(ticker_of, instrument_id) from store.instrument where instrument_id = any(%s)",
                (sorted({out[i] for i in dated}),),
            ).fetchall()}
            stretches = self._ticker_stretches(sorted(set(holders.values())))
            for i, day in dated.items():
                for first, until, sid in stretches.get(holders[out[i]], []):
                    if first <= day <= until:
                        out[i] = sid
        missing = [f"{r.symbol or '?'} ({r.id})" for r in refs if r.id not in out]
        if missing:
            raise NotInStoreError(sorted(set(missing)))
        return out

    def _ticker_stretches(self, holders: Sequence[int]) -> dict[int, list[tuple[str, str, int]]]:
        """Holder of a ticker several companies had -> each one's [first, until], in order."""
        out: dict[int, list[tuple[str, str, int]]] = {}
        for holder, sid, until in self.conn.execute(
            "select ticker_of, instrument_id, ticker_until::text from store.instrument where ticker_of = any(%s) "
            "order by ticker_of, ticker_until",
            (sorted(set(holders)),),
        ).fetchall():
            rows = out.setdefault(int(holder), [])
            rows.append((_next_day(rows[-1][1]) if rows else "0001-01-01", until, int(sid)))
        for holder, rows in out.items():
            rows.append((_next_day(rows[-1][1]), "9999-12-30", holder))
        return out

    def _former_members(self, found: dict[str, int], members: dict[str, tuple[tuple[str, str | None], ...]]) -> dict[str, int]:
        """Ids on a ticker several companies had -> the one that was the index member.

        The memberships are the lab's; the store's where the lab gives none. The app files a renamed
        member's earlier years under its last ticker (Cabot's under CTRA), which the lab reads as a
        member of its own, so its own periods decide. Every member day must fall to one company.
        Where they fall to two, the app's one id stands for both and neither is the right answer: refused.
        """
        stretches = self._ticker_stretches(list(found.values()))
        if not stretches:
            return {}
        stored: dict[int, list[tuple[str, str | None]]] = defaultdict(list)
        symbols: dict[int, str] = {}
        for holder, symbol, first, end in self.conn.execute(
            "select h.instrument_id, h.symbol, m.from_date::text, m.to_date::text from store.instrument h "
            "left join store.membership_period m on m.app_instrument_id = h.app_instrument_id where h.instrument_id = any(%s)",
            (sorted(stretches),),
        ).fetchall():
            symbols[int(holder)] = symbol
            if first:
                stored[int(holder)].append((first, end))
        out: dict[str, int] = {}
        both: set[str] = set()
        for i, holder in found.items():
            if holder not in stretches:
                continue
            # A member from ``first`` until the day before ``end`` (null: still one).
            owners = {
                sid for first, end in members.get(i) or stored[holder] for start, until, sid in stretches[holder]
                if first <= until and (end is None or end > start)
            }
            if len(owners) > 1:
                both.add(symbols[holder])
            elif owners:
                out[i] = next(iter(owners))
        if both:
            raise NotInStoreError([f"{s}: two companies were index members under this ticker" for s in sorted(both)])
        return out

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
    def _raw_daily(self, store_ids: Sequence[int], first: str, last: str) -> dict[int, list[tuple[str, float, float]]]:
        """Day, close and volume as traded."""
        out: dict[int, list[tuple[str, float, float]]] = defaultdict(list)
        for sid, day, c, v in self.conn.execute(
            """select instrument_id, day::text, c::text, v::text from store.bar_1d_raw
                where instrument_id = any(%s) and day between %s::date and %s::date
                order by instrument_id, day""",
            (sorted(set(store_ids)), first, last),
        ).fetchall():
            out[int(sid)].append((day, float(c), float(v)))
        return out

    def _served_daily(
        self, store_ids: Sequence[int], adjustment: Adjustment, first: str, last: str
    ) -> dict[int, dict[str, tuple[float, float, float, float, float]]]:
        """Day -> open, high, low, close, volume as Alpaca adjusts them (``all`` or ``split``)."""
        out: dict[int, dict[str, tuple[float, float, float, float, float]]] = defaultdict(dict)
        for sid, day, *bar in self.conn.execute(
            """select instrument_id, day::text, o::text, h::text, l::text, c::text, v::text from store.bar_1d_adj
                where instrument_id = any(%s) and adjustment = %s and day between %s::date and %s::date""",
            (sorted(set(store_ids)), adjustment, first, last),
        ).fetchall():
            o, h, lo, c, v = map(float, bar)
            out[int(sid)][day] = (o, h, lo, c, v)
        return out

    def _daily(self, refs: Sequence[Ref], first: str, last: str) -> tuple[list[LabBar], dict[str, Any]]:
        version, through = self.version()
        parts = self._parts(refs)
        raw = self._raw_daily([sid for p in parts.values() for sid, _ in p], first, last)
        served = {
            a: self._served_daily([sid for r in refs if r.adjustment == a for sid, _ in parts[r.id]], a, first, last)
            for a in {r.adjustment for r in refs}
        }
        out: list[LabBar] = []
        for r in sorted(refs, key=lambda x: x.id):
            stretches = []
            for k, (sid, segment) in enumerate(parts[r.id]):
                since = parts[r.id][k - 1][1].until if k else None
                days = [d for d in raw.get(sid, []) if (not since or d[0] >= since) and (not segment.until or d[0] < segment.until)]
                adjusted = served[r.adjustment].get(sid, {})
                lacking = [d for d, _, _ in days if d not in adjusted]
                if lacking:
                    raise NotHeldError(f"The market store holds {segment.ticker or r.id} on {len(lacking)} days without Alpaca's "
                                       f"adjusted bar (first {lacking[0]})")
                stretches.append([LabBar(r.id, d, *adjusted[d], c_raw, v_raw) for d, c_raw, v_raw in days])
            out.extend(as_lab_ts(r, joined(stretches, [g for _, g in parts[r.id]])))
        return out, {"source": "market_store", "store_version": version, "data_through": through,
                     "store_ids": {i: p[-1][0] for i, p in parts.items()}}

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
