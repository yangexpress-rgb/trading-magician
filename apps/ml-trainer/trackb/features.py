"""Track B S2 (brief v0.2 §4, N631, ADR 0168): per-minute features and labels.

One symbol-day at a time: reads the stored final tape and quotes (S1) and
returns the 390-row minute grid of §4.1 with the §4.2–§4.6 features, the §4.8
labels and the day's signing diagnostics. The time-of-day z-scores of §4.7 need
earlier sampled days and are added across days by `add_zscores`.

Time convention (one rule everywhere, so nothing can look ahead):
a minute is [start, start + 60 s); a quote stamped exactly on a boundary
belongs to the minute it opens. "The state at boundary T" is the last quote
strictly before T, so the minute-end mid of minute m uses only quotes inside
m or earlier, and a label's exit mid is the minute-end mid of minute m + h.

Prices are held as integer ten-thousandths of a dollar (half-penny mids are
exact), so "above / below / at the mid" and the OFI price comparisons are exact.

Quotes with a non-positive bid or ask price are not NBBO states (no market on
that side) and are left out of every quote computation; they are counted.
"""

from __future__ import annotations

import datetime as dt
import warnings
from dataclasses import dataclass, field
from zoneinfo import ZoneInfo

import numpy as np

NY = ZoneInfo("America/New_York")
MINUTES = 390
NS = 1_000_000_000
TICK = 10_000  # prices in 1/10,000 dollar
HORIZONS = (5, 15, 30)

# §4.2 signing exclusions: trades that are not current-price trades. The list
# is Alpaca's Market Data FAQ ("How are bars aggregated?"): every condition
# that may not set a MINUTE bar's open/close (last price), read per tape,
# except I (odd lot), whose price is current; Alpaca's minute bars skip odd
# lots for the SIP's own last-sale rule, not because the price is stale.
NOT_CURRENT_ANY_TAPE = frozenset(
    {"C", "H", "M", "N", "P", "Q", "R", "T", "U", "V", "Z", "4", "7", "9"}
)
NOT_CURRENT_BY_TAPE = {
    "A": frozenset({"B"}),  # CTS: B = average price trade
    "B": frozenset({"B"}),
    "C": frozenset({"G", "W"}),  # UTP: G = bunched sold, W = average price
    "O": frozenset({"W"}),
}

FEATURES = (
    "total_volume",
    "signed_imbalance",
    "imbalance_ratio",
    "excluded_volume",
    "imbalance_ratio_signable",
    "ofi",
    "ofi_depth",
    "spread_bps",
    "displayed_size",
    "mid_end",
    "spread_end_bps",
    "minute_return",
    "vwap_gap_bps",
    "range_position",
) + tuple(f"fwd_{h}" for h in HORIZONS)


def not_current(conds, tape: str | None) -> bool:
    c = set(conds or ())
    if c & NOT_CURRENT_ANY_TAPE:
        return True
    return bool(c & NOT_CURRENT_BY_TAPE.get(tape or "", frozenset()))


def session_open_ns(day: str) -> int:
    d = dt.date.fromisoformat(day)
    return int(dt.datetime(d.year, d.month, d.day, 9, 30, tzinfo=NY).timestamp()) * NS


@dataclass
class Trades:
    t: np.ndarray  # int64 ns UTC
    p: np.ndarray  # int64, 1/10,000 dollar
    s: np.ndarray  # int64
    excluded: np.ndarray  # bool: not a current-price trade (§4.2)
    rth: np.ndarray  # bool: [09:30, 16:00) ET and not an auction print (§3.2)


@dataclass
class Quotes:
    t: np.ndarray
    bp: np.ndarray  # int64, 1/10,000 dollar
    bs: np.ndarray  # float64 shares
    ap: np.ndarray  # int64, 1/10,000 dollar
    as_: np.ndarray
    dropped: int = 0  # non-positive bid or ask price


@dataclass
class DayResult:
    day: str
    minutes: dict  # feature -> np.ndarray(390), NaN = null
    signs: np.ndarray  # per trade: +1, -1, 0 unsigned; excluded/non-RTH = 0
    how: np.ndarray  # per trade: "quote", "tick", "unsigned", "excluded", "" (not RTH)
    quote_age_ns: np.ndarray  # per signed-or-tried RTH trade with a prevailing quote
    diag: dict = field(default_factory=dict)


def ticks(x) -> np.ndarray:
    return np.rint(np.asarray(x, float) * TICK).astype(np.int64)


def make_quotes(t, bp, bs, ap, as_) -> Quotes:
    t = np.asarray(t, np.int64)
    bp, ap = ticks(bp), ticks(ap)
    ok = (bp > 0) & (ap > 0)
    return Quotes(
        t=t[ok],
        bp=bp[ok],
        bs=np.asarray(bs, float)[ok],
        ap=ap[ok],
        as_=np.asarray(as_, float)[ok],
        dropped=int((~ok).sum()),
    )


def make_trades(t, p, s, conds, tapes, session, auction) -> Trades:
    excluded = np.array([not_current(c, z) for c, z in zip(conds, tapes)], bool)
    rth = (np.asarray(session) == "rth") & ~np.asarray(auction, bool)
    return Trades(
        t=np.asarray(t, np.int64),
        p=ticks(p),
        s=np.asarray(s, np.int64),
        excluded=excluded,
        rth=rth,
    )


# ---------------------------------------------------------------- §4.2 signing


def sign_trades(tr: Trades, q: Quotes):
    """Signs every RTH current-price trade by the quote rule, then the tick rule."""
    n = len(tr.t)
    signs = np.zeros(n, np.int8)
    how = np.full(n, "", dtype=object)
    how[tr.rth & tr.excluded] = "excluded"
    cand = np.flatnonzero(tr.rth & ~tr.excluded)

    # Prevailing quote: the last NBBO update strictly before the trade.
    k = np.searchsorted(q.t, tr.t[cand], side="left") - 1
    has_q = k >= 0
    kk = np.where(has_q, k, 0)
    bid, ask = q.bp[kk], q.ap[kk]
    usable = has_q & (bid <= ask)  # crossed -> tick rule; locked is usable
    mid2 = bid + ask  # twice the mid, exact
    price = tr.p[cand]
    qsign = np.where(
        usable & (2 * price > mid2), 1, np.where(usable & (2 * price < mid2), -1, 0)
    )
    age = np.where(has_q, tr.t[cand] - q.t[kk], -1)

    # Tick rule: the most recent earlier eligible trade at a different price,
    # searching back across minutes within the session. Within a run of equal
    # consecutive prices that is the previous run's price.
    run_start = np.ones(len(cand), bool)
    run_start[1:] = price[1:] != price[:-1]
    run_id = np.cumsum(run_start) - 1
    run_price = price[run_start]
    has_prev = run_id > 0
    prev = run_price[np.maximum(run_id - 1, 0)]
    tsign = np.where(has_prev & (prev < price), 1, 0)
    tsign = np.where(has_prev & (prev > price), -1, tsign)

    final = np.where(qsign != 0, qsign, tsign)
    signs[cand] = final
    how[cand] = np.where(qsign != 0, "quote", np.where(tsign != 0, "tick", "unsigned"))

    diag = {
        "trades_rth": int(tr.rth.sum()),
        "trades_signed_quote": int((qsign != 0).sum()),
        "trades_signed_tick": int(((qsign == 0) & (tsign != 0)).sum()),
        "trades_unsigned": int(((qsign == 0) & (tsign == 0)).sum()),
        "trades_excluded": int((tr.rth & tr.excluded).sum()),
        "at_mid": int((usable & (2 * price == mid2)).sum()),
        "no_quote": int((~has_q).sum()),
        "crossed_quote": int((has_q & (bid > ask)).sum()),
        "simultaneous_quote": int(
            (np.searchsorted(q.t, tr.t[cand], "right") - 1 - k > 0).sum()
        ),
    }
    return signs, how, age[has_q], diag


# --------------------------------------------------------- quote-state helpers


def _state_before(q: Quotes, T: np.ndarray) -> np.ndarray:
    """Index of the last quote strictly before each T (-1 if none)."""
    return np.searchsorted(q.t, T, side="left") - 1


def _time_weighted(q: Quotes, values: np.ndarray, starts: np.ndarray) -> np.ndarray:
    """Mean of a piecewise-constant quote-state value over each [s, s + 60 s),
    weighted by the time each state prevailed; only the part of the minute
    with a prevailing state counts. NaN if no state prevails in the minute."""
    if len(q.t) == 0:
        return np.full(len(starts), np.nan)
    t0 = q.t[0]
    x = (q.t - t0) / NS  # seconds since the first state, float
    dur = np.diff(x, append=x[-1])
    area = np.concatenate([[0.0], np.cumsum(values[:-1] * dur[:-1])])

    def integral(T):
        xs = (T - t0) / NS
        k = np.searchsorted(x, xs, side="right") - 1
        kk = np.maximum(k, 0)
        out = area[kk] + values[kk] * (xs - x[kk])
        return np.where(k >= 0, out, 0.0), np.maximum(xs, 0.0)

    ends = starts + 60 * NS
    a_end, x_end = integral(ends)
    lo = np.maximum(starts, t0)
    a_lo, x_lo = integral(lo)
    span = x_end - x_lo
    with np.errstate(invalid="ignore", divide="ignore"):
        out = (a_end - a_lo) / span
    return np.where(span > 0, out, np.nan)


def ofi_events(q: Quotes) -> np.ndarray:
    """§4.4 e_n for each quote state n against state n-1 (the first state: 0)."""
    e = np.zeros(len(q.t))
    if len(q.t) < 2:
        return e
    pb0, pb1 = q.bp[:-1], q.bp[1:]
    qb0, qb1 = q.bs[:-1], q.bs[1:]
    pa0, pa1 = q.ap[:-1], q.ap[1:]
    qa0, qa1 = q.as_[:-1], q.as_[1:]
    e[1:] = (
        (pb1 >= pb0) * qb1
        - (pb1 <= pb0) * qb0
        - (pa1 <= pa0) * qa1
        + (pa1 >= pa0) * qa0
    )
    return e


# ------------------------------------------------------------- one trading day


def day_features(day: str, tr: Trades, q: Quotes) -> DayResult:
    open_ns = session_open_ns(day)
    starts = open_ns + np.arange(MINUTES, dtype=np.int64) * 60 * NS
    ends = starts + 60 * NS
    close_ns = int(ends[-1])
    nan = np.full(MINUTES, np.nan)

    signs, how, ages, diag = sign_trades(tr, q)

    # §4.3 signed imbalance over the minute's non-auction RTH trades.
    rth = np.flatnonzero(tr.rth)
    m_of = ((tr.t[rth] - open_ns) // (60 * NS)).astype(np.int64)
    vol = np.bincount(m_of, weights=tr.s[rth], minlength=MINUTES)[:MINUTES]
    signed = np.bincount(
        m_of, weights=(signs[rth] * tr.s[rth]).astype(float), minlength=MINUTES
    )[:MINUTES]
    has_vol = vol > 0
    signed_imbalance = np.where(has_vol, signed, np.nan)
    with np.errstate(invalid="ignore", divide="ignore"):
        imbalance_ratio = np.where(has_vol, signed / vol, np.nan)
    # Pre-declared sensitivity (Yong 2026-12-06), reported beside the primary in
    # S3, never replacing it: the same ratio over signable volume only (total
    # minus signing-excluded). Null when the minute has no signable volume.
    excl = tr.excluded[rth]
    ex_vol = np.bincount(m_of[excl], weights=tr.s[rth][excl], minlength=MINUTES)[
        :MINUTES
    ]
    signable = vol - ex_vol
    with np.errstate(invalid="ignore", divide="ignore"):
        ratio_signable = np.where(signable > 0, signed / signable, np.nan)

    # §4.4 OFI: each quote event in the minute against the state before it.
    e = ofi_events(q)
    inm = (q.t >= open_ns) & (q.t < close_ns)
    qm = ((q.t[inm] - open_ns) // (60 * NS)).astype(np.int64)
    ofi = np.bincount(qm, weights=e[inm], minlength=MINUTES)[:MINUTES]
    # A minute with no prevailing state at all has no OFI to speak of.
    any_state = _state_before(q, ends) >= 0
    ofi = np.where(any_state, ofi, np.nan)

    # §4.5 liquidity, time-weighted over the states prevailing in the minute.
    mids = (q.bp + q.ap) / (2 * TICK)  # dollars
    spread_state = (q.ap - q.bp) / TICK / mids * 1e4
    spread_bps = _time_weighted(q, spread_state, starts)
    displayed = _time_weighted(q, q.bs + q.as_, starts)
    with np.errstate(invalid="ignore", divide="ignore"):
        ofi_depth = np.where(displayed > 0, ofi / displayed, np.nan)

    # §4.6 price confirmation. mid_end[m] = state strictly before minute m's end.
    k_end = _state_before(q, ends)
    mid_end = np.where(k_end >= 0, mids[np.maximum(k_end, 0)], np.nan)
    spread_end = np.where(k_end >= 0, spread_state[np.maximum(k_end, 0)], np.nan)
    k_open = _state_before(q, np.array([open_ns]))[0]
    mid_open = mids[k_open] if k_open >= 0 else np.nan
    prev_mid = np.concatenate([[mid_open], mid_end[:-1]])
    minute_return = mid_end / prev_mid - 1

    # VWAP of the day's non-auction RTH trades up to each minute end.
    pv = np.bincount(m_of, weights=tr.p[rth] / TICK * tr.s[rth], minlength=MINUTES)[
        :MINUTES
    ]
    cpv, cv = np.cumsum(pv), np.cumsum(vol)
    with np.errstate(invalid="ignore", divide="ignore"):
        vwap = np.where(cv > 0, cpv / cv, np.nan)
        vwap_gap_bps = (mid_end - vwap) / vwap * 1e4

    # Trailing range: the 15 prior minute-end mids and this one.
    range_position = nan.copy()
    for m in range(15, MINUTES):
        w = mid_end[m - 15 : m + 1]
        if np.isnan(w).any():
            continue
        lo, hi = w.min(), w.max()
        if hi > lo:
            range_position[m] = (mid_end[m] - lo) / (hi - lo)

    minutes = {
        "total_volume": vol.astype(float),
        "signed_imbalance": signed_imbalance,
        "imbalance_ratio": imbalance_ratio,
        "excluded_volume": ex_vol.astype(float),
        "imbalance_ratio_signable": ratio_signable,
        "ofi": ofi,
        "ofi_depth": ofi_depth,
        "spread_bps": spread_bps,
        "displayed_size": displayed,
        "mid_end": mid_end,
        "spread_end_bps": spread_end,
        "minute_return": minute_return,
        "vwap_gap_bps": vwap_gap_bps,
        "range_position": range_position,
    }
    # §4.8 labels on mids; null when minute end + h passes 16:00.
    for h in HORIZONS:
        fwd = nan.copy()
        fwd[: MINUTES - h] = mid_end[h:] / mid_end[: MINUTES - h] - 1
        minutes[f"fwd_{h}"] = fwd

    rth_ex = tr.rth & tr.excluded
    unsigned = tr.rth & (how == "unsigned")
    v_rth = int(tr.s[tr.rth].sum())
    diag.update(
        {
            "volume_rth": v_rth,
            "volume_unsigned": int(tr.s[unsigned].sum()),
            "volume_excluded": int(tr.s[rth_ex].sum()),
            "unsigned_share": (tr.s[unsigned].sum() / v_rth) if v_rth else None,
            "excluded_share": (tr.s[rth_ex].sum() / v_rth) if v_rth else None,
            "quotes_dropped_nonpositive": q.dropped,
            "quote_states_crossed_rth": int(((q.bp > q.ap) & inm).sum()),
            "nulls": {k: int(np.isnan(v).sum()) for k, v in minutes.items()},
        }
    )
    return DayResult(day, minutes, signs, how, ages, diag)


# ------------------------------------------------------------------ §4.7 z-scores

Z_OF = {
    "z_imb": "imbalance_ratio",
    "z_ofi": "ofi_depth",
    "z_imb_signable": "imbalance_ratio_signable",  # sensitivity, same baseline rule
}
MIN_BASELINE_DAYS = 10


def add_zscores(days: dict[str, dict]) -> dict[str, dict]:
    """Adds z_imb, z_ofi and z_imb_signable to each day's minutes, using earlier days only.

    `days` maps every sampled day (baseline-only included) to its minute dict.
    For day d and clock-minute c the baseline is the median and IQR (numpy's
    linear percentiles) of the same feature at c over the sampled days before
    d that have a value there; fewer than 10 such values, or IQR 0, gives null.
    Also adds `absret_median` (the Arm E baseline of §5.4) the same way.
    """
    order = sorted(days)
    for z, src in {**Z_OF, "absret_median": "minute_return"}.items():
        stack = np.vstack([days[d][src] for d in order])  # days x minutes
        if z == "absret_median":
            stack = np.abs(stack)
        for i, d in enumerate(order):
            out = np.full(MINUTES, np.nan)
            if i >= MIN_BASELINE_DAYS:
                prior = stack[:i]
                n = (~np.isnan(prior)).sum(axis=0)
                with warnings.catch_warnings():  # all-NaN columns -> NaN, quietly
                    warnings.simplefilter("ignore", RuntimeWarning)
                    med = np.nanmedian(prior, axis=0)
                    q1, q3 = np.nanpercentile(prior, [25, 75], axis=0)
                ok = n >= MIN_BASELINE_DAYS
                if z == "absret_median":
                    out = np.where(ok, med, np.nan)
                else:
                    iqr = q3 - q1
                    x = days[d][src]
                    with np.errstate(invalid="ignore", divide="ignore"):
                        out = np.where(ok & (iqr > 0), (x - med) / iqr, np.nan)
            days[d][z] = out
    return days


# --------------------------------------------------------------------- §6 costs

SLIPPAGE_BPS = 1.0  # per side, a stated allowance (§6)


def net_return(direction, fwd, spread_entry_bps, spread_exit_bps):
    """§6: direction-adjusted forward return less half the quoted spread at
    entry and at exit (each as a fraction of its own mid) and 1 bp a side."""
    cost = (spread_entry_bps / 2 + spread_exit_bps / 2 + 2 * SLIPPAGE_BPS) / 1e4
    return direction * fwd - cost
