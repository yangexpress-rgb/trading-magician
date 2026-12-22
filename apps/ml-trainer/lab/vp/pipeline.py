"""Two passes over the stored sessions (spec v1.1 §9).

Pass 1 (`build_levels`, in day order) keeps each name's last 20 sessions of 5-minute returns and
its prior session, and writes one row per member-day that can be judged: u, prior close, the
eight fixed levels, prominence, and the VWAP path (as a ratio to the prior close) that the
shuffled control borrows. Member-days that can't be judged are counted by reason (the
unpriced line, C5). Pass 1 also runs §9 step 1 (second profile build) and step 3b (noise in the
current session leaves the levels unchanged) on sampled name-days.

Pass 2 (`day_events`, one session at a time, in parallel) judges levels against the session's
regular bars for one variant: the shuffled control with a seed (step 5), the planted drift
(step 4), or the look-ahead check (step 3a). Stage 0 has no variant that reports outcomes at real
levels on unmodified data (E1).
"""

from __future__ import annotations

import hashlib
import heapq
import math
from collections import Counter, deque
from dataclasses import dataclass, field
from typing import Callable, Iterable

import numpy as np

from .definitions import DEFINITIONS, LEVEL_TYPES
from .events import FIXED, Bars, DayLevels, Event, name_day_events, open_category, plant_drift
from .levels import five_minute_returns, profile, running_twap, running_vwap, unit
from .levels_alt import profile_alt
from .store import Daily, premarket, regular

G = DEFINITIONS["guards"]
U = DEFINITIONS["unit"]
PATH_FROM, PATH_TO = 570, 705  # VWAP path kept for the control: classification can run to 11:30 + 15
STEP1_SAMPLE = 2000  # L1
STEP3_SAMPLE = 200
SHORT_OPEN_BARS = 12  # K2 note: TWAP is the mean over the bars that exist; report name-days below this


def key_hash(*parts: object) -> int:
    return int.from_bytes(hashlib.sha256("|".join(map(str, parts)).encode()).digest()[:8], "big")


def vwap_path(b: Bars, scale: float, twap: bool = False) -> np.ndarray:
    """Running VWAP (or TWAP) on the minute grid PATH_FROM..PATH_TO (carried forward), divided by `scale`."""
    v = running_twap(b.high, b.low, b.close) if twap else running_vwap(b.high, b.low, b.close, b.volume, b.vw)
    out = np.full(PATH_TO - PATH_FROM, np.nan, dtype=np.float32)
    keep = (b.minute >= PATH_FROM) & (b.minute < PATH_TO)
    out[b.minute[keep] - PATH_FROM] = v[keep] / scale
    for i in range(1, out.size):
        if not np.isfinite(out[i]):
            out[i] = out[i - 1]
    return out


@dataclass
class Prior:
    day: str
    rth: Bars
    close: float


def day_levels(symbol: str, day: str, prior: Prior, history: Iterable[np.ndarray], today: Bars) -> DayLevels | None:
    """Levels known before today's open: the prior session's profile and range, today's pre-market."""
    u = unit(list(history))
    if not math.isfinite(u):
        return None
    pf = profile(prior.rth.high, prior.rth.low, prior.rth.volume, prior.close)
    pm = premarket(today)
    fixed = {
        "vah": pf.vah if pf else math.nan,
        "val": pf.val if pf else math.nan,
        "poc": pf.poc if pf else math.nan,
        "prior_high": float(prior.rth.high.max()),
        "prior_low": float(prior.rth.low.min()),
        "prior_close": prior.close,
        "pm_high": float(pm.high.max()) if pm.minute.size else math.nan,
        "pm_low": float(pm.low.min()) if pm.minute.size else math.nan,
    }
    return DayLevels(symbol, day, u, prior.close, fixed, pf.prominence if pf else math.nan)


@dataclass
class LevelTable:
    days: list[str] = field(default_factory=list)
    symbol: list[str] = field(default_factory=list)
    day: list[int] = field(default_factory=list)  # index into days
    u: list[float] = field(default_factory=list)
    prior_close: list[float] = field(default_factory=list)
    fixed: list[list[float]] = field(default_factory=list)  # FIXED order
    prominence: list[float] = field(default_factory=list)
    path: list[np.ndarray] = field(default_factory=list)  # VWAP / prior close
    twap: list[np.ndarray] = field(default_factory=list)  # TWAP / prior close (K1)
    #: report only (a limitation, no rule): bars 09:30-09:44, regular bars, regular-session dollar volume
    open_bars: list[int] = field(default_factory=list)
    rth_bars: list[int] = field(default_factory=list)
    dollar_volume: list[float] = field(default_factory=list)

    def add(self, lv: DayLevels, t: int, path: np.ndarray, twap: np.ndarray, rth: Bars | None = None) -> None:
        self.symbol.append(lv.symbol)
        self.day.append(t)
        self.u.append(lv.u)
        self.prior_close.append(lv.prior_close)
        self.fixed.append([lv.fixed[k] for k in FIXED])
        self.prominence.append(lv.prominence)
        self.path.append(path)
        self.twap.append(twap)
        if rth is not None:
            self.open_bars.append(int(((rth.minute >= 570) & (rth.minute < 585)).sum()))
            self.rth_bars.append(int(rth.minute.size))
            self.dollar_volume.append(float(np.nansum(rth.close * rth.volume)))
        else:
            self.open_bars.append(-1)
            self.rth_bars.append(-1)
            self.dollar_volume.append(math.nan)

    def arrays(self) -> dict[str, np.ndarray]:
        return {
            "days": np.array(self.days),
            "symbol": np.array(self.symbol),
            "day": np.array(self.day, dtype=np.int32),
            "u": np.array(self.u),
            "prior_close": np.array(self.prior_close),
            "fixed": np.array(self.fixed, dtype=float).reshape(-1, len(FIXED)),
            "prominence": np.array(self.prominence),
            "path": np.array(self.path, dtype=np.float32).reshape(-1, PATH_TO - PATH_FROM),
            "twap": np.array(self.twap, dtype=np.float32).reshape(-1, PATH_TO - PATH_FROM),
            "open_bars": np.array(self.open_bars, dtype=np.int32),
            "rth_bars": np.array(self.rth_bars, dtype=np.int32),
            "dollar_volume": np.array(self.dollar_volume),
        }


@dataclass
class Pass1:
    table: LevelTable
    unpriced: Counter  # (year, reason) -> member-days
    judged: Counter  # year -> member-days with a level row
    short_open: Counter  # year -> judged member-days with fewer than 12 bars from 09:30 to before 09:45
    step1: list[dict]
    step3b: dict


def build_levels(
    sessions: list[tuple[str, int, Callable[[], dict[str, Bars]]]],
    daily: Daily | None,
    noise_seed: int = 3,
) -> Pass1:
    """`sessions` = (day, close minute, loader) oldest first; the loader returns bars by symbol."""
    table = LevelTable(days=[d for d, _, _ in sessions])
    history: dict[str, deque] = {}
    prior: dict[str, Prior] = {}
    unpriced: Counter = Counter()
    judged: Counter = Counter()
    short_open: Counter = Counter()
    step1: list[tuple[int, dict]] = []
    s3 = {"checked": 0, "levels_changed": 0, "u_changed": 0, "vwap_changed": 0}
    rng = np.random.default_rng(noise_seed)
    previous_day: str | None = None
    for t, (day, close_minute, load) in enumerate(sessions):
        bars = load()
        year = day[:4]
        names = set(bars) | (set(daily.members(day)) if daily else set())
        for s in sorted(names):
            b = bars.get(s)
            rth = regular(b, close_minute) if b is not None else None
            member = daily.member(s, day) if daily else True
            reason = None
            if rth is None or rth.minute.size == 0:
                reason = "no bars"
            elif s not in prior or prior[s].day != previous_day:
                reason = "no prior session"
            elif daily is not None:
                today_bar, prior_bar = daily.bar.get((s, day)), daily.bar.get((s, prior[s].day))
                if today_bar is None or prior_bar is None:
                    reason = "no daily bar"
                elif abs(rth.open[0] / today_bar[0] - 1) > G["other_company_open_tolerance"]:
                    reason = "other company"
                elif abs(today_bar[1] / prior_bar[1] - 1) > G["adjustment_change"]:
                    reason = "split or adjustment"
            lv = None
            if reason is None:
                lv = day_levels(s, day, prior[s], history.get(s, ()), b)
                if lv is None:
                    reason = "no u"
            if member:
                if reason:
                    unpriced[(year, reason)] += 1
                else:
                    judged[year] += 1
                    short_open[year] += int(int(((rth.minute >= 570) & (rth.minute < 585)).sum()) < SHORT_OPEN_BARS)
                    table.add(lv, t, vwap_path(rth, lv.prior_close), vwap_path(rth, lv.prior_close, twap=True), rth)
                    h = key_hash(s, day, "step1")
                    if len(step1) < STEP1_SAMPLE or h < -step1[0][0]:
                        p = prior[s]
                        main = profile(p.rth.high, p.rth.low, p.rth.volume, p.close)
                        alt = profile_alt(list(zip(p.rth.high, p.rth.low, p.rth.volume)), p.close)
                        row = {"symbol": s, "day": day, "main": [main.poc_bin, main.val_bin, main.vah_bin] if main else None, "alt": list(alt) if alt else None}
                        heapq.heappush(step1, (-h, row))
                        if len(step1) > STEP1_SAMPLE:
                            heapq.heappop(step1)
                    if key_hash(s, day, "step3b") % 2000 == 0:
                        noisy = b.copy()
                        on = (noisy.minute >= 570) & (noisy.minute < close_minute)
                        k = int(on.sum())
                        for a in (noisy.open, noisy.high, noisy.low, noisy.close, noisy.vw):
                            a[on] *= 1 + rng.normal(0, 0.002, k)
                        noisy.volume[on] *= rng.uniform(0.5, 1.5, k)
                        lv2 = day_levels(s, day, prior[s], history.get(s, ()), noisy)
                        s3["checked"] += 1
                        s3["levels_changed"] += int(lv2 is None or any(not _same(lv.fixed[x], lv2.fixed[x]) for x in FIXED))
                        s3["u_changed"] += int(lv2 is None or lv2.u != lv.u)
                        s3["vwap_changed"] += int(not np.array_equal(vwap_path(regular(noisy, close_minute), 1.0), vwap_path(rth, 1.0), equal_nan=True))
            if rth is not None and rth.minute.size:
                history.setdefault(s, deque(maxlen=U["sessions"])).append(five_minute_returns(rth.minute, rth.open, rth.close, close_minute))
                prior[s] = Prior(day, rth, float(rth.close[-1]))
        previous_day = day
    rows = [r for _, r in sorted(step1, key=lambda x: -x[0])]
    return Pass1(table, unpriced, judged, short_open, rows, s3)


def _same(a: float, b: float) -> bool:
    return (math.isnan(a) and math.isnan(b)) or a == b


def step1_summary(rows: list[dict]) -> dict:
    """Agreement of the two builds on POC, VAL and VAH (bins apart, worst of the three)."""
    apart = Counter()
    for r in rows:
        if r["main"] is None or r["alt"] is None:
            apart["missing" if r["main"] != r["alt"] else 0] += 1
            continue
        apart[max(abs(a - b) for a, b in zip(r["main"], r["alt"]))] += 1
    within = sum(v for k, v in apart.items() if k in (0, 1))
    return {"sampled": len(rows), "within_one_bin": within, "bins_apart": {str(k): v for k, v in sorted(apart.items(), key=str)}, "pass": within == len(rows) and len(rows) > 0}


# ---------------------------------------------------------------- pass 2


def levels_at(tab: dict[str, np.ndarray], i: int, scale_to: float | None = None) -> tuple[dict[str, float], np.ndarray, np.ndarray, float]:
    """Row i's fixed levels, VWAP and TWAP paths, scaled from its prior close to `scale_to`."""
    f = 1.0 if scale_to is None else scale_to / tab["prior_close"][i]
    fixed = {k: float(tab["fixed"][i, j]) * f for j, k in enumerate(FIXED)}
    pc = tab["prior_close"][i] if scale_to is None else scale_to
    return fixed, tab["path"][i].astype(float) * pc, tab["twap"][i].astype(float) * pc, float(tab["prominence"][i])


def control_partner(tab: dict[str, np.ndarray], rows_by_symbol: dict[str, np.ndarray], i: int, seed: int) -> int | None:
    """A different session of the same name, drawn at random (C4, §9 step 5)."""
    s, t = str(tab["symbol"][i]), int(tab["day"][i])
    cand = rows_by_symbol[s]
    if cand.size < 2:
        return None
    rng = np.random.default_rng(key_hash(s, t, "control", seed))
    while True:
        j = int(cand[rng.integers(cand.size)])
        if j != i:
            return j


def path_on(bars: Bars, path: np.ndarray) -> np.ndarray:
    """A VWAP path on the session's own bars (minutes outside the kept grid: NaN)."""
    out = np.full(bars.minute.size, np.nan)
    keep = (bars.minute >= PATH_FROM) & (bars.minute < PATH_TO)
    out[keep] = path[bars.minute[keep] - PATH_FROM]
    return out


def control_levels(tab: dict[str, np.ndarray], i: int, j: int, rth: Bars) -> DayLevels:
    """Row i's session judged against row j's levels, scaled by the prior closes."""
    pc = float(tab["prior_close"][i])
    fixed, path, twap, prom = levels_at(tab, j, scale_to=pc)
    return DayLevels(str(tab["symbol"][i]), tab["days"][int(tab["day"][i])], float(tab["u"][i]), pc, fixed, prom, path_on(rth, path), path_on(rth, twap))


def real_levels(tab: dict[str, np.ndarray], i: int) -> DayLevels:
    fixed, _, _, prom = levels_at(tab, i)
    return DayLevels(str(tab["symbol"][i]), tab["days"][int(tab["day"][i])], float(tab["u"][i]), float(tab["prior_close"][i]), fixed, prom)


#: compact event row: (row i, level type index, kind index, behaviour index, side, out30, out60, u, near a fixed level)
#: kinds 4 and 5 are VWAP rows on name-days paired out (K2b): kept and counted, never in a test
KINDS = ("real", "mirror", "random", "twap", "real_paired_out", "twap_paired_out")
BEHAV = ("rejection", "acceptance", "unresolved", "none", "skipped")


def pack(i: int, e: Event) -> tuple:
    return (i, LEVEL_TYPES.index(e.level_type), KINDS.index(e.kind), BEHAV.index(e.behaviour), e.side, e.outcome[0], e.outcome[1], e.u, int(e.near_fixed))


def day_events(
    tab: dict[str, np.ndarray],
    rows: np.ndarray,
    bars: dict[str, Bars],
    close_minute: int,
    variant: str,
    seed: int = 0,
    rows_by_symbol: dict[str, np.ndarray] | None = None,
) -> tuple[list[tuple], Counter]:
    """Events of one session's level rows under a variant: 'control' | 'lookahead' (see plant_events)."""
    out: list[tuple] = []
    notes: Counter = Counter()
    for i in rows:
        s = str(tab["symbol"][i])
        rth = regular(bars[s], close_minute)
        if variant == "control":
            j = control_partner(tab, rows_by_symbol, int(i), seed)
            if j is None:
                notes["control: name has one session"] += 1
                continue
            evs, why = name_day_events(control_levels(tab, int(i), j, rth), rth, seed)
        elif variant == "lookahead":
            out_rows, n = lookahead_check(real_levels(tab, int(i)), rth, seed)
            notes.update(n)
            continue
        else:
            raise ValueError(variant)
        if why:
            notes[why] += 1
        out.extend(pack(int(i), e) for e in evs)
    return out, notes


def plant_events(
    tab: dict[str, np.ndarray], rows: np.ndarray, bars: dict[str, Bars], close_minute: int, drifts: tuple[float, ...], seed: int = 0
) -> tuple[dict[str, list[tuple]], Counter]:
    """§9 step 4 (I1): every name-day's events unplanted and with each plant. A name-day without a
    real VAL rejection is the same in every copy. The caller reports only the planted increments
    and the pass flags of the large plant, never the unplanted figures (they are real-level outcomes)."""
    out: dict[str, list[tuple]] = {"unplanted": []} | {f"{d}": [] for d in drifts}
    notes: Counter = Counter()
    for i in rows:
        s = str(tab["symbol"][i])
        rth = regular(bars[s], close_minute)
        lv = real_levels(tab, int(i))
        evs, why = name_day_events(lv, rth, seed)
        if why:
            notes[why] += 1
        packed = [pack(int(i), e) for e in evs]
        out["unplanted"].extend(packed)
        for d in drifts:
            planted = plant_drift(lv, rth, evs, d)
            if planted is None:
                out[f"{d}"].extend(packed)
                continue
            if d == drifts[0]:
                notes["planted name-days"] += 1
            again, _ = name_day_events(lv, planted, seed)
            out[f"{d}"].extend(pack(int(i), e) for e in again)
    return out, notes


def lookahead_check(lv: DayLevels, rth: Bars, seed: int) -> tuple[list, Counter]:
    """§9 step 3a: noise in every bar after a row's judging minute leaves that row's judgement unchanged."""
    n: Counter = Counter()
    base, why = name_day_events(lv, rth, seed)
    if why:
        n["skipped: " + why] += 1
        return [], n
    rng = np.random.default_rng(key_hash(lv.symbol, lv.day, "lookahead", seed))
    W = DEFINITIONS["events"]
    for e in base:
        if e.behaviour == "skipped":
            continue
        cut = e.class_minute if e.class_minute >= 0 else (e.approach_minute + W["classify_minutes"] - 1 if e.approach_minute >= 0 else W["window_minutes"][1] + W["classify_minutes"])
        noisy = rth.copy()
        after = noisy.minute > cut
        k = int(after.sum())
        for a in (noisy.open, noisy.high, noisy.low, noisy.close, noisy.vw):
            a[after] *= 1 + rng.normal(0, 0.01, k)
        noisy.high[after] = np.maximum(noisy.high[after], np.maximum(noisy.open[after], noisy.close[after]))
        noisy.low[after] = np.minimum(noisy.low[after], np.minimum(noisy.open[after], noisy.close[after]))
        noisy.volume[after] *= rng.uniform(0.2, 5.0, k)
        again, _ = name_day_events(lv, noisy, seed)
        match = next((x for x in again if x.key() == e.key()), None)
        n["rows checked"] += 1
        n["rows changed"] += int(match is None or match.judged() != e.judged())
        if e.entry_minute >= 0:
            n["entry minute changed"] += int(match is None or match.entry_minute != e.entry_minute)
    return [], n


__all__ = ["build_levels", "day_events", "step1_summary", "open_category"]
