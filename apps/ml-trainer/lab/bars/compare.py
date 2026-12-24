"""``compare``: the same instruments and days from lab.bar and from the market store (N819).

lab.bar is back-adjusted as of the day the companion last downloaded each history in full
(lab.ts: a history re-based by a new dividend or split is downloaded again), and the market
store adjusts raw bars with its current factor set. Where the two disagree the difference should
be explained by the corporate actions between them. For every instrument the report gives:

- the days held by one side only;
- raw closes that differ (``close_raw``: both are Alpaca's unadjusted close, so any difference
  is a vendor correction, not an adjustment);
- adjusted closes beyond one unit of the store's rounding, and how they are explained: at each of
  the store's ex-dates, the event factor lab.bar implies (its multiplier ``close / close_raw``
  just before over just after) beside the store's factor: equal, **not applied in lab.bar**
  (an ex-date after lab.bar's download, or one the cloud's history lacks), or **a different
  factor** (a re-adjustment: a corrected dividend, a spin-off lab.ts scaled as a split); and
  lab.bar steps where the store has no action;
- what is left unexplained after that (days whose gap is not the segment's), and the store's
  dated re-adjustments of the instrument.

Prices are not printed: the report holds days, counts, ratios and factors only. It reads past
the 2025 seal (the parity check covers the days the outlook runs read) through the sources'
private methods, and nothing it reads is returned to a caller.
"""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field
from typing import Any, Sequence

from .sources import LabBar, LabBarSource, MarketStoreSource, Ref

#: Two factors closer than this are the same (relative); lab.bar's doubles carry Alpaca's rounding.
FACTOR_TOL = 1e-4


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
    raw_close_differs: int = 0
    raw_close_max_rel: float = 0.0
    first_raw_differs: str | None = None
    adjusted_equal: int = 0
    adjusted_within_rounding: int = 0
    adjusted_differs: int = 0
    events: list[EventCheck] = field(default_factory=list)
    lab_steps_without_action: list[dict[str, Any]] = field(default_factory=list)
    unexplained_days: list[str] = field(default_factory=list)
    readjustments: list[dict[str, Any]] = field(default_factory=list)
    lab_updated: str | None = None
    lab_rebased: str | None = None
    verdict: str = "identical"
    error: str | None = None

    def summary(self) -> str:
        if self.error:
            return f"{self.symbol or self.instrument_id}: {self.error}"
        parts = [f"{self.symbol or self.instrument_id}: {self.verdict}", f"{self.days_common} common days"]
        if self.only_lab or self.only_store:
            parts.append(f"lab only {len(self.only_lab)}, store only {len(self.only_store)}")
        if self.raw_close_differs:
            parts.append(f"raw close differs on {self.raw_close_differs} days (first {self.first_raw_differs})")
        if self.adjusted_differs:
            parts.append(f"adjusted differs on {self.adjusted_differs} days")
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


def compare_instrument(
    ref: Ref,
    lab_rows: Sequence[LabBar],
    store_rows: Sequence[LabBar],
    events: Sequence[Any],
    as_of: str,
    price_decimals: int | None,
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
    unit = 10.0 ** -(price_decimals if price_decimals is not None else 8)
    for d in common:
        a, b = lab[d], st[d]
        if a.close_raw is not None and b.close_raw is not None and not _close(a.close_raw, b.close_raw, 1e-9):
            rep.raw_close_differs += 1
            rep.first_raw_differs = rep.first_raw_differs or d
            rep.raw_close_max_rel = max(rep.raw_close_max_rel, abs(a.close_raw / b.close_raw - 1))
        if a.close == b.close:
            rep.adjusted_equal += 1
        elif abs(a.close - b.close) <= unit + 1e-12:
            rep.adjusted_within_rounding += 1
        else:
            rep.adjusted_differs += 1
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
        verdict = "same" if _close(fl, fs, FACTOR_TOL) else ("not_in_lab" if _close(fl, 1.0, FACTOR_TOL) else "differs")
        rep.events.append(EventCheck(e.ex_date, fs, fl, verdict))
    # lab.bar steps inside a segment: an adjustment the store has no action for.
    for idxs in by_seg.values():
        for p, q in zip(idxs, idxs[1:]):
            if math.isfinite(ml[p]) and math.isfinite(ml[q]) and ml[q] and not _close(ml[p] / ml[q], 1.0, FACTOR_TOL):
                rep.lab_steps_without_action.append({"day": common[q], "ratio": ml[p] / ml[q]})
    # Rebuild lab.bar's multiplier from the store's events with lab.bar's own factor at each
    # ex-date it spans; an ex-date after the last common day is either applied in lab.bar
    # (store factor) or not (1), whichever the last day's gap says.
    used = {c.ex_date: (c.lab_factor if c.lab_factor is not None else c.store_factor) for c in rep.events}
    last = len(common) - 1
    if last >= 0 and math.isfinite(ml[last]):
        tail = [c for c in rep.events if c.verdict == "no_overlap" and c.ex_date > common[last]]
        applied = 1.0
        for c in tail:
            applied *= c.store_factor
        if tail and not _close(ml[last], applied, FACTOR_TOL) and _close(ml[last], 1.0, FACTOR_TOL):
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
        if abs(lab[d].close - st[d].close) <= unit + 1e-12:
            continue
        if not math.isfinite(ml[i]) or not _close(ml[i], model[i], FACTOR_TOL):
            rep.unexplained_days.append(d)
    if rep.raw_close_differs or rep.only_lab or rep.only_store or rep.unexplained_days or rep.lab_steps_without_action:
        rep.verdict = "unexplained differences"
    elif rep.adjusted_differs:
        rep.verdict = "explained by re-adjustments"
    elif rep.adjusted_within_rounding:
        rep.verdict = "identical within rounding"
    return rep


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
        except LookupError as e:
            reports.append(SymbolReport(ref.id, ref.symbol, None, verdict="not in the store", error=str(e)))
            continue
        lab_rows, _ = lab_src._daily([ref], start, end)
        store_rows, _ = store._daily([ref], start, end)
        events = store.events([sid]).get(sid, [])
        rep = compare_instrument(ref, lab_rows, store_rows, events, store.as_of, store.rounding.price_decimals,
                                 updated.get(ref.id, (None, None))[0])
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
    return {
        "from": start, "to": end, "store_version": version, "store_data_through": through, "as_of": store.as_of,
        "price_decimals": store.rounding.price_decimals, "instruments": len(reports), "verdicts": counts,
        "reports": [asdict(r) for r in reports],
    }


def format_report(result: dict[str, Any]) -> str:
    lines = [
        f"lab.bar vs market store, {result['from']} to {result['to']} (store version {result['store_version']}, "
        f"data through {result['store_data_through']}, factors as of {result['as_of']})",
        "Verdicts: " + ", ".join(f"{k} {v}" for k, v in sorted(result["verdicts"].items())),
        "",
    ]
    for r in result["reports"]:
        rep = SymbolReport(**{**r, "events": [EventCheck(**e) for e in r["events"]]})
        lines.append(rep.summary())
    return "\n".join(lines)

