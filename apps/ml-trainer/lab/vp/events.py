"""Events, outcomes and placebo levels (spec v1.1 §5, §6, §7) for one name and session.

`DayLevels` holds what is known before the open (§3, §4); `Bars` holds the
session's regular bars. `name_day_events` returns one row per eligible level
(real, mirror, random; VWAP's control is the running TWAP), including those never approached. Nothing here reads a
bar after the minute it judges, except the outcome itself (§9 step 3 checks it).
"""

from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass, field

import numpy as np

from .definitions import DEFINITIONS, LEVEL_TYPES
from .levels import running_twap, running_vwap

E = DEFINITIONS["events"]
PL = DEFINITIONS["placebo"]
H = tuple(DEFINITIONS["outcome"]["horizons"])
FIXED = tuple(t for t in LEVEL_TYPES if t != "vwap")


@dataclass
class Bars:
    minute: np.ndarray
    open: np.ndarray
    high: np.ndarray
    low: np.ndarray
    close: np.ndarray
    volume: np.ndarray
    vw: np.ndarray

    def copy(self) -> "Bars":
        return Bars(*(a.copy() for a in (self.minute, self.open, self.high, self.low, self.close, self.volume, self.vw)))

    def take(self, mask: np.ndarray) -> "Bars":
        return Bars(*(a[mask] for a in (self.minute, self.open, self.high, self.low, self.close, self.volume, self.vw)))


@dataclass
class DayLevels:
    symbol: str
    day: str
    u: float
    prior_close: float
    fixed: dict[str, float] = field(default_factory=dict)  # FIXED types -> price (NaN if absent)
    prominence: float = math.nan
    #: Override the running VWAP and TWAP (the shuffled control's other session, scaled); None = today's.
    vwap_path: np.ndarray | None = None
    twap_path: np.ndarray | None = None


@dataclass(frozen=True)
class Event:
    symbol: str
    day: str
    level_type: str
    kind: str  # real | mirror | random | twap (VWAP's control, K1) | real_paired_out | twap_paired_out (K2b)
    level_0945: float
    side: int  # +1 approached from above, -1 from below, 0 not approached
    approach_minute: int  # -1 when none
    behaviour: str  # rejection | acceptance | unresolved | none | skipped (a placebo not placed, G)
    class_minute: int  # -1 when none
    entry_minute: int  # -1 when no bar after the classifying bar
    outcome: tuple[float, ...]  # gross fraction, signed, per horizon (NaN when none)
    u: float
    prominence: float
    open_category: str
    #: VWAP rows only: the level at 09:45 within 0.5u of any fixed level (K2a final, a count in the report)
    near_fixed: bool = False

    def key(self) -> tuple:
        return (self.level_type, self.kind)

    def judged(self) -> tuple:
        """The fields fixed by the classifying minute (no outcome)."""
        return (self.level_type, self.kind, round(self.level_0945, 9), self.side, self.approach_minute, self.behaviour, self.class_minute)


def seeded(symbol: str, day: str, level_type: str, kind: str, seed: int) -> np.random.Generator:
    h = hashlib.sha256(f"{symbol}|{day}|{level_type}|{kind}|{seed}".encode()).digest()
    return np.random.default_rng(int.from_bytes(h[:8], "big"))


def open_category(open_: float, fixed: dict[str, float]) -> str:
    vah, val = fixed.get("vah", math.nan), fixed.get("val", math.nan)
    if not (math.isfinite(vah) and math.isfinite(val) and math.isfinite(open_)):
        return "unknown"
    return "above" if open_ > vah else "below" if open_ < val else "inside"


def _scan(b: Bars, level: np.ndarray, unit: float, i945: int) -> tuple[int, int, int, str, int]:
    """(side, approach index, class index, behaviour, entry index); -1 where none."""
    m, h, lo, c = b.minute, b.high, b.low, b.close
    js = np.flatnonzero((np.arange(m.size) >= i945) & (m < E["window_minutes"][1]))
    if js.size == 0:
        return 0, -1, -1, "none", -1
    L = level[js]
    band = E["approach_band"] * unit
    touch = (lo[js] <= L + band) & (h[js] >= L - band)
    far = np.abs(c[js] - L) >= E["approach_from"] * unit
    far_before = np.concatenate(([False], np.cumsum(far)[:-1] > 0))
    hits = np.flatnonzero(touch & far_before)
    if hits.size == 0:
        return 0, -1, -1, "none", -1
    pos = int(hits[0])
    k = int(np.flatnonzero(far[:pos])[-1])
    side = 1 if c[js[k]] - L[k] > 0 else -1
    a = int(js[pos])
    ws = np.flatnonzero((np.arange(m.size) >= a) & (m < m[a] + E["classify_minutes"]))
    d = side * (c[ws] - level[ws])
    beyond = d < -E["beyond"] * unit
    beyond_before = np.concatenate(([False], np.cumsum(beyond)[:-1] > 0))
    rej = (d > E["rejection_back"] * unit) & ~beyond_before
    need = E["acceptance_closes"]
    run = np.zeros(ws.size, dtype=int)
    for i in range(ws.size):
        run[i] = run[i - 1] + 1 if beyond[i] and i > 0 else int(beyond[i])
    acc = run >= need
    first_rej = int(np.argmax(rej)) if rej.any() else ws.size
    first_acc = int(np.argmax(acc)) if acc.any() else ws.size
    if first_rej == ws.size and first_acc == ws.size:
        return side, a, -1, "unresolved", -1
    behaviour, i = ("rejection", first_rej) if first_rej < first_acc else ("acceptance", first_acc)
    j = int(ws[i])
    e = j + 1 if j + 1 < m.size else -1
    return side, a, j, behaviour, e


def _outcome(b: Bars, e: int, sign: int) -> tuple[float, ...]:
    if e < 0:
        return tuple(math.nan for _ in H)
    entry, me = b.open[e], b.minute[e]
    out = []
    for hz in H:
        idx = int(np.searchsorted(b.minute, me + hz, side="left")) - 1  # last bar starting before me + hz
        out.append(sign * (b.close[idx] / entry - 1.0) if idx >= e and entry > 0 else math.nan)
    return tuple(out)


def name_day_events(lv: DayLevels, b: Bars, seed: int = 0, placebos: bool = True) -> tuple[list[Event], str | None]:
    """All eligible level rows for the session, or ([], reason) when the session can't be judged."""
    unit = lv.u * lv.prior_close
    if not (unit > 0 and math.isfinite(unit)):
        return [], "no u"
    m = b.minute
    or_mask = (m >= E["opening_range_minutes"][0]) & (m < E["opening_range_minutes"][1])
    if not or_mask.any():
        return [], "no opening range"
    orh, orl = float(b.high[or_mask].max()), float(b.low[or_mask].min())
    before = np.flatnonzero(m < E["opening_range_minutes"][1])
    i945 = int(before[-1]) + 1
    if i945 >= m.size:
        return [], "no bars after 09:45"
    p945 = float(b.close[before[-1]])
    vwap = lv.vwap_path if lv.vwap_path is not None else running_vwap(b.high, b.low, b.close, b.volume, b.vw)
    v944 = float(vwap[before[-1]])
    cat = open_category(float(b.open[0]), lv.fixed)
    n = m.size

    def fixed_ok(x: float) -> bool:
        return x > orh + E["eligible_outside_or"] * unit or x < orl - E["eligible_outside_or"] * unit

    def vwap_ok(x945: float) -> bool:
        return math.isfinite(x945) and abs(p945 - x945) >= E["vwap_eligible_distance"] * unit

    cands: list[tuple[str, str, np.ndarray]] = []  # (type, kind, level series)
    skipped: list[tuple[str, str]] = []  # placebos not placed (G): too near a real level, or no draw fits
    fixed_prices = [x for x in lv.fixed.values() if math.isfinite(x)]
    real_prices = fixed_prices + ([v944] if math.isfinite(v944) else [])
    lo_r, hi_r = lv.fixed.get("prior_low", math.nan), lv.fixed.get("prior_high", math.nan)
    has_range = math.isfinite(lo_r) and math.isfinite(hi_r) and hi_r > lo_r
    away = PL["min_distance_from_real"] * unit

    def off_real(y: float, levels: list[float] | None = None) -> bool:
        return all(abs(y - r) >= away for r in (real_prices if levels is None else levels))

    for t in LEVEL_TYPES:
        if t == "vwap":
            if not math.isfinite(v944):
                continue
            twap = lv.twap_path if lv.twap_path is not None else running_twap(b.high, b.low, b.close)
            t944 = float(twap[before[-1]])
            # K2b: a VWAP test day only when the two lines are at least 0.5u apart at 09:45
            paired = math.isfinite(t944) and abs(t944 - v944) >= PL["vwap_pair_min_distance"] * unit
            cands.append((t, "real" if paired else "real_paired_out", vwap))
            if not placebos:
                continue
            # K2a final: rule G is not applied to the TWAP control (real VWAP is never dropped for
            # sitting on a fixed level either), so both arms cover the same test days
            if math.isfinite(t944):
                cands.append((t, "twap" if paired else "twap_paired_out", twap))
            continue
        x = lv.fixed.get(t, math.nan)
        if not math.isfinite(x):
            continue
        cands.append((t, "real", np.full(n, x)))
        if not placebos:
            continue
        if off_real(2 * p945 - x):
            cands.append((t, "mirror", np.full(n, 2 * p945 - x)))
        else:
            skipped.append((t, "mirror"))
        rng = seeded(lv.symbol, lv.day, t, "random", seed)
        placed = False
        for _ in range(PL["random_draws"] if has_range else 0):
            y = rng.uniform(lo_r, hi_r)
            if off_real(y):
                cands.append((t, "random", np.full(n, y)))
                placed = True
                break
        if not placed:
            skipped.append((t, "random"))
    rows: list[Event] = []
    for t, kind, series in cands:
        x945 = float(series[before[-1]])
        ok = vwap_ok(x945) if t == "vwap" else fixed_ok(x945)
        if not ok:
            continue
        side, a, j, behaviour, e = _scan(b, series, unit, i945)
        if behaviour in ("rejection", "acceptance"):
            sign = side if behaviour == "rejection" else -side
            outcome = _outcome(b, e, sign)
        else:
            outcome = tuple(math.nan for _ in H)
        rows.append(
            Event(
                lv.symbol, lv.day, t, kind, x945, side,
                int(m[a]) if a >= 0 else -1, behaviour, int(m[j]) if j >= 0 else -1,
                int(m[e]) if e >= 0 else -1, outcome, lv.u, lv.prominence, cat,
                t == "vwap" and not off_real(x945, fixed_prices),
            )
        )
    nan = tuple(math.nan for _ in H)
    rows.extend(Event(lv.symbol, lv.day, t, k, math.nan, 0, -1, "skipped", -1, -1, nan, lv.u, lv.prominence, cat) for t, k in skipped)
    return rows, None


def plant_drift(lv: DayLevels, b: Bars, rows: list[Event], drift_u: float, level_type: str = "val") -> Bars | None:
    """§9 step 4: a copy of the bars with `drift_u` x u added, in the rejection's direction, to every
    bar after the entry bar of the real `level_type` rejection; None when there is none."""
    ev = next((r for r in rows if r.kind == "real" and r.level_type == level_type and r.behaviour == "rejection" and r.entry_minute >= 0), None)
    if ev is None:
        return None
    out = b.copy()
    shift = ev.side * drift_u * lv.u * lv.prior_close
    after = out.minute > ev.entry_minute
    for a in (out.open, out.high, out.low, out.close):
        a[after] += shift
    out.vw[after] += shift
    return out
