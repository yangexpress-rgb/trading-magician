"""``compare``: the same instruments and days from lab.bar and from the market store (N819, N866).

Both sides hold Alpaca's own adjusted daily bars, each as of the day it was read: lab.ts downloads
a history again when a new dividend or split re-bases it, the store re-reads one at night. So the
two are compared figure by figure for exact equality: open, high, low, close and volume, and the
close and volume as traded. For every instrument the report gives:

- the days held by one side only, and per figure how many days differ and the first and last;
- a verdict: **identical**; **prices identical, volume differs** (Alpaca corrects a day's volume
  later, and one side read it before that); **explained by re-adjustments**; **unexplained
  differences**; **not in the store**;
- where closes differ, why: at each of the store's ex-dates, the event factor lab.bar implies
  (its multiplier ``close / close_raw`` just before over just after) beside the store's factor:
  equal, **not applied in lab.bar** (an ex-date after lab.bar's download, or one the cloud's
  history lacks), or **a different factor**; lab.bar steps where the store has no action; the days
  none of that explains; and the store's dated re-adjustments of the instrument.

A multiplier worked out from two rounded prices is only as exact as their last digit, so factors are
compared within what Alpaca's rounding (cents from $10, then tenths of a cent, four decimals below
$1) leaves open.

Prices are not printed: the report holds days, counts, ratios and factors only. It reads past
the 2025 seal (the parity check covers the days the outlook runs read) through the sources'
private methods, and nothing it reads is returned to a caller.
"""

from __future__ import annotations

import datetime as dt
import math
from dataclasses import asdict, dataclass, field
from typing import Any, Sequence

from ..tolerances import one_side_within, price_gate, same_price, same_volume
from .sources import LAB_FROM, LabBar, LabBarSource, MarketStoreSource, Ref

#: Days past the end of an index membership that a research reader may still ask for: the lab keeps a
#: former member's bars that long (lab-former.ts), several times the longest trade it can be in.
MEMBER_TAIL_DAYS = 100

#: Two factors closer than this are the same (relative), besides what the prices' rounding leaves open.
FACTOR_TOL = 1e-4
#: The figures compared, as both sides hold them.
FIGURES = ("open", "high", "low", "close", "volume", "close_raw", "volume_raw")
PRICES = ("open", "high", "low", "close", "close_raw")


def rounding_slack(price: float) -> float:
    """Half of the last digit Alpaca serves of an adjusted price, relative to it (N843)."""
    unit = 0.01 if price >= 10 else 0.001 if price >= 1 else 0.0001
    return unit / 2 / price if price > 0 else 0.0


@dataclass
class EventCheck:
    ex_date: str
    store_factor: float
    lab_factor: float | None
    verdict: str  # same | not_in_lab | differs | no_overlap


@dataclass
class SymbolReport:
    instrument_id: str
    symbol: str | None
    store_instrument_id: int | None
    days_common: int = 0
    only_lab: list[str] = field(default_factory=list)
    only_store: list[str] = field(default_factory=list)
    #: Per figure with a difference: how many common days, the first, the last, the largest relative one.
    differs: dict[str, dict[str, Any]] = field(default_factory=dict)
    events: list[EventCheck] = field(default_factory=list)
    lab_steps_without_action: list[dict[str, Any]] = field(default_factory=list)
    unexplained_days: list[str] = field(default_factory=list)
    readjustments: list[dict[str, Any]] = field(default_factory=list)
    #: Days only in lab.bar, every one more than MEMBER_TAIL_DAYS past its last index membership: there
    #: lab.bar goes on with whatever company the ticker belongs to later.
    after_membership: int = 0
    #: lab.bar's opens and closes over the store's, where that is one number on every day: the same
    #: returns in another scale.
    scale: float | None = None
    lab_updated: str | None = None
    lab_rebased: str | None = None
    verdict: str = "identical"
    error: str | None = None
    #: N884: per figure, the common days not the same within T1's tolerance; and the days on which
    #: the open or the close is not (what the research readers read).
    beyond: dict[str, int] = field(default_factory=dict)
    beyond_open_close: int = 0

    def summary(self) -> str:
        if self.error:
            return f"{self.symbol or self.instrument_id}: {self.error}"
        parts = [f"{self.symbol or self.instrument_id}: {self.verdict}", f"{self.days_common} common days"]
        if self.only_lab or self.only_store:
            parts.append(f"lab only {len(self.only_lab)}, store only {len(self.only_store)}")
        for name, d in self.differs.items():
            parts.append(f"{name} differs on {d['days']} days ({d['first']} to {d['last']})")
        for e in self.events:
            if e.verdict == "not_in_lab":
                parts.append(f"{e.ex_date} factor {e.store_factor:.6f} not applied in lab.bar")
            elif e.verdict == "differs":
                parts.append(f"{e.ex_date} lab factor {e.lab_factor:.6f} vs store {e.store_factor:.6f}")
        for s in self.lab_steps_without_action:
            parts.append(f"lab.bar steps {s['ratio']:.6f} on {s['day']} where the store has no action")
        if self.unexplained_days:
            parts.append(f"{len(self.unexplained_days)} days unexplained (first {self.unexplained_days[0]})")
        return "; ".join(parts)


def _close(a: float, b: float, tol: float) -> bool:
    return abs(a - b) <= tol * max(1.0, abs(a), abs(b))


def _days_after_membership(ref: Ref, days: Sequence[str]) -> int:
    """How many days, where every one is past the last membership and its tail; else 0."""
    if not days or not ref.members or any(end is None for _, end in ref.members):
        return 0
    last = dt.date.fromisoformat(max(end for _, end in ref.members if end)) + dt.timedelta(days=MEMBER_TAIL_DAYS)
    return len(days) if min(days) > last.isoformat() else 0


def _one_scale(pairs: Sequence[tuple[float, float]]) -> float | None:
    """The one ratio lab.bar's prices have to the store's, the same to nine digits on every day; else none."""
    if not pairs or any(x is None or y is None or x <= 0 or y <= 0 for x, y in pairs):
        return None
    ratios = [x / y for x, y in pairs]
    return ratios[0] if max(ratios) / min(ratios) - 1 < 1e-9 and abs(ratios[0] - 1) > 1e-9 else None


def compare_instrument(
    ref: Ref,
    lab_rows: Sequence[LabBar],
    store_rows: Sequence[LabBar],
    events: Sequence[Any],
    as_of: str,
    lab_updated: str | None = None,
) -> SymbolReport:
    """One instrument's comparison (pure: the rows come from the two sources)."""
    rep = SymbolReport(ref.id, ref.symbol, None, lab_updated=lab_updated)
    lab = {r.day: r for r in lab_rows}
    st = {r.day: r for r in store_rows}
    common = sorted(set(lab) & set(st))
    rep.days_common = len(common)
    rep.only_lab = sorted(set(lab) - set(st))
    rep.only_store = sorted(set(st) - set(lab))
    for name in FIGURES:
        off = [(d, getattr(lab[d], name), getattr(st[d], name)) for d in common]
        off = [(d, x, y) for d, x, y in off if x != y]
        if off:
            rep.differs[name] = {"days": len(off), "first": off[0][0], "last": off[-1][0],
                                 "largest": max(abs(x / y - 1) if x is not None and y else math.inf for _, x, y in off)}
            same = same_volume if name.startswith("volume") else same_price
            if far := [d for d, x, y in off if not same(x, y)]:
                rep.beyond[name] = len(far)
    rep.beyond_open_close = sum(
        1 for d in common
        if not same_price(lab[d].open, st[d].open) or not same_price(lab[d].close, st[d].close)
    )
    rep.after_membership = _days_after_membership(ref, rep.only_lab)
    if "close" in rep.differs:
        rep.scale = _one_scale([(getattr(lab[d], k), getattr(st[d], k)) for d in common for k in ("open", "close")])
    if rep.only_lab or rep.only_store or "close_raw" in rep.differs:
        rep.verdict = "unexplained differences"
    elif set(rep.differs) & set(PRICES):
        rep.verdict = "explained by re-adjustments"
    elif rep.differs:
        rep.verdict = "prices identical, volume differs"
    if "close" in rep.differs:
        explain_closes(rep, ref, lab, st, common, events, as_of)
        if rep.unexplained_days or rep.lab_steps_without_action:
            rep.verdict = "unexplained differences"
    elif set(rep.differs) & {"open", "high", "low"}:
        rep.verdict = "unexplained differences"  # no factor moves an open and leaves the close
    return rep


def explain_closes(
    rep: SymbolReport,
    ref: Ref,
    lab: dict[str, LabBar],
    st: dict[str, LabBar],
    common: list[str],
    events: Sequence[Any],
    as_of: str,
) -> None:
    """Which of the store's events explain adjusted closes that differ, into ``rep``."""
    slack = [rounding_slack(lab[d].close) for d in common]
    # lab.bar's multiplier: its close over its raw close.
    use_split = ref.adjustment == "split"
    ml = [
        (lab[d].close / lab[d].close_raw) if lab[d].close_raw else math.nan
        for d in common
    ]
    live = sorted((e for e in events if e.ex_date <= as_of and e.status != "pending"), key=lambda e: e.ex_date)
    ex_dates = [e.ex_date for e in live]

    def factor(e: Any) -> float:
        s = float(e.split_ratio)
        return s if use_split else s * float(e.dividend_factor) * float(e.spinoff_factor)

    # Segments of common days between the store's ex-dates.
    seg_of = []
    k = 0
    for d in common:
        while k < len(ex_dates) and ex_dates[k] <= d:
            k += 1
        seg_of.append(k)
    by_seg: dict[int, list[int]] = {}
    for i, s in enumerate(seg_of):
        by_seg.setdefault(s, []).append(i)
    for j, e in enumerate(live):
        before, after = by_seg.get(j), by_seg.get(j + 1)
        fs = factor(e)
        if not before or not after:
            rep.events.append(EventCheck(e.ex_date, fs, None, "no_overlap"))
            continue
        lb, la = ml[before[-1]], ml[after[0]]
        if not (math.isfinite(lb) and math.isfinite(la)) or la == 0:
            rep.events.append(EventCheck(e.ex_date, fs, None, "no_overlap"))
            continue
        fl = lb / la
        tol = FACTOR_TOL + slack[before[-1]] + slack[after[0]]
        verdict = "same" if _close(fl, fs, tol) else ("not_in_lab" if _close(fl, 1.0, tol) else "differs")
        rep.events.append(EventCheck(e.ex_date, fs, fl, verdict))
    # lab.bar steps inside a segment: an adjustment the store has no action for.
    for idxs in by_seg.values():
        for p, q in zip(idxs, idxs[1:]):
            tol = FACTOR_TOL + slack[p] + slack[q]
            if math.isfinite(ml[p]) and math.isfinite(ml[q]) and ml[q] and not _close(ml[p] / ml[q], 1.0, tol):
                rep.lab_steps_without_action.append({"day": common[q], "ratio": ml[p] / ml[q]})
    # Rebuild lab.bar's multiplier from the store's events with lab.bar's own factor at each
    # ex-date it spans; an ex-date after the last common day is either applied in lab.bar
    # (store factor) or not (1), whichever the last day's gap says.
    used = {c.ex_date: (c.store_factor if c.lab_factor is None or c.verdict == "same" else c.lab_factor) for c in rep.events}
    last = len(common) - 1
    if last >= 0 and math.isfinite(ml[last]):
        tail = [c for c in rep.events if c.verdict == "no_overlap" and c.ex_date > common[last]]
        applied = 1.0
        for c in tail:
            applied *= c.store_factor
        tol = FACTOR_TOL + slack[last]
        if tail and not _close(ml[last], applied, tol) and _close(ml[last], 1.0, tol):
            for c in tail:
                used[c.ex_date] = 1.0
                c.verdict = "not_in_lab"
                c.lab_factor = 1.0
    model = []
    for d in common:
        m = 1.0
        for e in live:
            if e.ex_date > d:
                m *= used.get(e.ex_date, factor(e))
        model.append(m)
    for i, d in enumerate(common):
        if lab[d].close == st[d].close:
            continue
        if not math.isfinite(ml[i]) or not _close(ml[i], model[i], FACTOR_TOL + slack[i]):
            rep.unexplained_days.append(d)


def lab_ids_for(lab_conn: Any, symbols: Sequence[str] | None) -> list[str]:
    """The lab ids to compare: every instrument with daily bars, or those priced under ``symbols``."""
    if not symbols:
        return [r[0] for r in lab_conn.execute("select distinct instrument_id::text from lab.bar where bar_size = '1d' order by 1").fetchall()]
    want = sorted({s.strip().upper() for s in symbols if s.strip()})
    ids: set[str] = set()
    for table, col in (("lab.ml_instrument", "symbol"), ("lab.membership", "symbol"), ("lab.context_symbol", "symbol"), ("lab.former_member", "symbol")):
        if lab_conn.execute("select to_regclass(%s) is not null", (table,)).fetchone()[0]:
            ids |= {r[0] for r in lab_conn.execute(
                f"select distinct instrument_id::text from {table} where {col} = any(%s) and instrument_id is not null", (want,)
            ).fetchall()}
    return sorted(ids)


def run_compare(
    lab_conn: Any,
    store: MarketStoreSource,
    refs: Sequence[Ref],
    start: str,
    end: str,
) -> dict[str, Any]:
    """Compare every ref over [start, end]; one report per instrument and a summary."""
    lab_src = LabBarSource(lab_conn)
    version, through = store.version()
    reports: list[SymbolReport] = []
    updated: dict[str, tuple[str | None, str | None]] = {}
    if lab_conn.execute("select to_regclass('lab.bar_state') is not null").fetchone()[0]:
        for i, u in lab_conn.execute(
            "select instrument_id::text, (updated_at at time zone 'America/New_York')::date::text from lab.bar_state where bar_size = '1d'"
        ).fetchall():
            updated[i] = (u, None)
    if lab_conn.execute("select to_regclass('lab.bar_rebase') is not null").fetchone()[0]:
        for i, f in lab_conn.execute(
            "select instrument_id::text, max((found_at at time zone 'America/New_York')::date)::text from lab.bar_rebase where bar_size = '1d' group by 1"
        ).fetchall():
            updated[i] = (updated.get(i, (None, None))[0], f)
    for ref in refs:
        try:
            sid = store.resolve([ref])[ref.id]
            store_rows, _ = store._daily([ref], start, end)
        except LookupError as e:
            reports.append(SymbolReport(ref.id, ref.symbol, None, verdict="not in the store", error=str(e)))
            continue
        lab_rows, _ = lab_src._daily([ref], start, end)
        events = store.events([sid]).get(sid, [])
        rep = compare_instrument(ref, lab_rows, store_rows, events, store.as_of, updated.get(ref.id, (None, None))[0])
        rep.store_instrument_id = sid
        rep.lab_rebased = updated.get(ref.id, (None, None))[1]
        since = rep.lab_rebased or rep.lab_updated or start
        rep.readjustments = [
            {"at": str(at), "from_set": fs, "to_set": ts, "affects_before": None if ab is None else str(ab), "reason": rs}
            for at, fs, ts, ab, rs in store.conn.execute(
                "select at, from_set, to_set, affects_before, reason from store.readjustment "
                "where instrument_id = %s and (at at time zone 'America/New_York')::date >= %s::date order by at",
                (sid, since),
            ).fetchall()
        ]
        reports.append(rep)
    counts: dict[str, int] = {}
    for r in reports:
        counts[r.verdict] = counts.get(r.verdict, 0) + 1
    figures = {name: sum(r.differs.get(name, {}).get("days", 0) for r in reports) for name in FIGURES}
    return {
        "from": start, "to": end, "store_version": version, "store_data_through": through, "as_of": store.as_of,
        "instruments": len(reports), "verdicts": counts, "days_common": sum(r.days_common for r in reports),
        "days_only_in_lab": sum(len(r.only_lab) for r in reports), "days_only_in_store": sum(len(r.only_store) for r in reports),
        "days_that_differ": figures,
        "reports": [asdict(r) for r in reports],
    }


def research_ids(lab_conn: Any) -> list[str]:
    """The instruments the research readers ask for: stocks with ML feature rows as index members.

    The feature files hold member days only, so context tickers and app listings that were never a
    member under that id are not read."""
    return [r[0] for r in lab_conn.execute(
        "select distinct f.instrument_id::text from lab.ml_feature f join lab.ml_instrument i using (instrument_id) "
        "join lab.membership m using (instrument_id) where i.role = 'stock' and (m.to_date is null or m.to_date > %s::date) order by 1",
        (LAB_FROM,),
    ).fetchall()]


def outlook_ids(lab_conn: Any) -> list[str]:
    """The instruments the outlook reads: every member of either index since the lab's first day, and
    the context tickers (``lab.outlook_source``)."""
    from ..outlook_source import context_ids, member_ids

    return sorted({*member_ids(lab_conn), *context_ids(lab_conn)})


def accepted_opens(result: dict[str, Any], day: str) -> list[str]:
    """The instruments whose only difference in an open is on this day."""
    return [r["symbol"] or r["instrument_id"] for r in result["reports"]
            if (d := r["differs"].get("open")) and d["first"] == d["last"] == day]


@dataclass(frozen=True)
class Accept:
    """The owner's exceptions to an exact match, each with the most instruments it may cover."""

    #: Opens that differ on this one day only.
    opens: tuple[str, int] | None = None
    #: Days only lab.bar has, all long after the index membership ended.
    after_membership: int = 0
    #: Every open and close in another scale, by one ratio: returns are the same.
    scaled: int = 0
    #: By name (upper case; an instrument without one by its id): the most days (beyond tolerance, or held by one side only) this instrument may have.
    named: dict[str, int] = field(default_factory=dict)


def exceptions(result: dict[str, Any], accept: Accept) -> dict[str, list[str]]:
    """Per exception the instruments it would cover, whatever its limit."""
    name = lambda r: r["symbol"] or r["instrument_id"]  # noqa: E731
    return {
        "opens": accepted_opens(result, accept.opens[0]) if accept.opens else [],
        "after_membership": [name(r) for r in result["reports"] if r["after_membership"]],
        "scaled": [name(r) for r in result["reports"] if r["scale"] is not None],
    }


def switch_blockers(result: dict[str, Any], accept: Accept = Accept()) -> list[str]:
    """Why the research readers may not move to the store: they read open and close.

    Since N884 (ADR 0225) the comparison passes on T1, not on an exact match: an open or close
    within the larger of $0.01 and 0.1% is the same, days held by one side only pass while at most
    two a year are, and the switch goes ahead with 99.99% of the days the same and no instrument
    with more than five that are not. Figures within tolerance are listed by ``tolerance_lines``.

    ``accept`` holds the owner's exceptions (still honoured as given). One that would cover more
    instruments than its limit covers none."""
    out: list[str] = []
    errors: list[str] = []
    off: dict[str, int] = {}
    days = 0
    limit = {"opens": accept.opens[1] if accept.opens else 0, "after_membership": accept.after_membership, "scaled": accept.scaled}
    covered = {k: set(names) if len(names) <= limit[k] else set() for k, names in exceptions(result, accept).items()}
    for r in result["reports"]:
        name = r["symbol"] or r["instrument_id"]
        if r["error"]:
            errors.append(f"{name}: {r['error']}")
            continue
        late = r["after_membership"]
        one_side = ([] if name in covered["after_membership"] else list(r["only_lab"])) + list(r["only_store"])
        days += r["days_common"] + len(one_side)
        n = 0
        lines: list[str] = []
        if one_side and not one_side_within(one_side):
            n += len(one_side)
            note = f", more than {MEMBER_TAIL_DAYS} days after it left the index" if late else ""
            lines.append(f"{name}: {len(r['only_lab'])} days only in lab.bar{note}, {len(r['only_store'])} only in the store")
        if name not in covered["scaled"]:
            beyond = r.get("beyond")
            opens = name in covered["opens"]
            for figure in ("open", "close"):
                if figure == "open" and opens:
                    continue
                d = r["differs"].get(figure)
                # A report from before N884 has no tolerance counts: every difference counts.
                count = (d["days"] if beyond is None else beyond.get(figure, 0)) if d else 0
                if count:
                    note = f", all by the ratio {r['scale']:.6f}" if r["scale"] is not None else ""
                    lines.append(f"{name}: {figure} differs beyond tolerance on {count} of {d['days']} days ({d['first']} to {d['last']}){note}")
            if beyond is None:
                n += max(r["differs"].get(f, {}).get("days", 0) for f in (("close",) if opens else ("open", "close")))
            else:
                n += beyond.get("close", 0) if opens else r.get("beyond_open_close", 0)
        if n > accept.named.get(name.upper(), 0):
            off[name] = n
            out.extend(lines)
    gate = price_gate(days, off)
    return errors + ([] if gate.passed else out + [gate.line])


def named_days(result: dict[str, Any], accept: Accept) -> list[str]:
    """What each instrument accepted by name has, for the switch's own record."""
    return [f"{name}: {r['beyond_open_close']} days beyond tolerance, {len(r['only_lab'])} only in lab.bar, {len(r['only_store'])} only in the store "
            f"(at most {accept.named[name.upper()]} accepted)"
            for r in result["reports"] if (name := r["symbol"] or r["instrument_id"]).upper() in accept.named]


def tolerance_lines(result: dict[str, Any]) -> list[str]:
    """One line per instrument with figures that differ yet pass T1, for the log (N884)."""
    out = []
    for r in result["reports"]:
        name = r["symbol"] or r["instrument_id"]
        within = {f: d["days"] - r.get("beyond", {}).get(f, 0) for f, d in r["differs"].items()}
        if any(within.values()):
            out.append(f"{name}: within tolerance " + ", ".join(f"{f} {n} days" for f, n in within.items() if n))
    return out


def format_report(result: dict[str, Any]) -> str:
    lines = [
        f"lab.bar vs market store, {result['from']} to {result['to']} (store version {result['store_version']}, "
        f"data through {result['store_data_through']}, factors as of {result['as_of']})",
        "Verdicts: " + ", ".join(f"{k} {v}" for k, v in sorted(result["verdicts"].items())),
        f"Days: {result['days_common']} on both sides, {result['days_only_in_lab']} only in lab.bar, "
        f"{result['days_only_in_store']} only in the store",
        "Days that differ: " + ", ".join(f"{k} {v}" for k, v in result["days_that_differ"].items()),
        "",
    ]
    for r in result["reports"]:
        rep = SymbolReport(**{**r, "events": [EventCheck(**e) for e in r["events"]]})
        lines.append(rep.summary())
    return "\n".join(lines)

