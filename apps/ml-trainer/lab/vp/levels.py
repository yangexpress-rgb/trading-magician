"""Levels known before the session opens (spec v1.1 §3, §4): the main build.

Prices are raw (as traded). Minutes count from New York midnight (570 = 09:30).
`levels_alt` is the independent second build that §9 step 1 holds this against.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

from .definitions import DEFINITIONS

P = DEFINITIONS["profile"]
U = DEFINITIONS["unit"]


@dataclass(frozen=True)
class Profile:
    width: float  # bin width in dollars
    poc_bin: int
    val_bin: int  # lowest bin of the value area
    vah_bin: int  # highest bin of the value area
    prominence: float  # NaN when no bin is far enough

    @property
    def poc(self) -> float:
        return (self.poc_bin + 0.5) * self.width

    @property
    def val(self) -> float:
        return self.val_bin * self.width

    @property
    def vah(self) -> float:
        return (self.vah_bin + 1) * self.width


def bin_volumes(high: np.ndarray, low: np.ndarray, volume: np.ndarray, width: float) -> tuple[int, np.ndarray]:
    """Volume by bin (index 0 = bin `base`): each bar's volume in equal shares over the bins it spans."""
    lo = np.floor(low / width).astype(np.int64)
    hi = np.floor(high / width).astype(np.int64)
    hi = np.maximum(hi, lo)
    base = int(lo.min())
    size = int(hi.max()) - base + 1
    share = volume / (hi - lo + 1)
    diff = np.zeros(size + 1)
    np.add.at(diff, lo - base, share)
    np.add.at(diff, hi - base + 1, -share)
    return base, np.cumsum(diff)[:size]


def profile(high: np.ndarray, low: np.ndarray, volume: np.ndarray, close: float) -> Profile | None:
    """The profiled session's profile; `close` is its own close (bin width and ties)."""
    keep = (volume > 0) & np.isfinite(high) & np.isfinite(low)
    if not keep.any() or not close > 0:
        return None
    width = P["bin_fraction"] * close
    base, vol = bin_volumes(high[keep], low[keep], volume[keep].astype(float), width)
    vol = np.where(np.abs(vol) < 1e-9 * vol.max(), 0.0, vol)  # cumulative-sum dust
    centre = (np.arange(vol.size) + base + 0.5) * width
    near = np.abs(centre - close)
    top = vol.max()
    tie = 1e-9 * top
    ties = np.flatnonzero(vol >= top - tie)
    poc = int(ties[np.lexsort((ties, near[ties]))[0]])
    total = vol.sum()
    need = P["value_area_share"] * total * (1 - 1e-12)
    lo = hi = poc
    acc = vol[poc]
    while acc < need:
        up = vol[hi + 1] if hi + 1 < vol.size else -1.0
        dn = vol[lo - 1] if lo > 0 else -1.0
        # bins this close hold the same volume: the cumulative sum leaves dust of ~1e-11 (§9 step 1,
        # TROW 2016-05-16), so a tie is judged with the same tolerance as the dust clean
        if up > dn + tie or (abs(up - dn) <= tie and near[hi + 1] <= near[lo - 1]):
            hi += 1
            acc += up
        else:
            lo -= 1
            acc += dn
    far = np.abs(centre - centre[poc]) >= P["prominence_distance_fraction"] * close * (1 - 1e-12)
    other = vol[far].max() if far.any() else 0.0
    prominence = float(vol[poc] / other) if other > 0 else math.nan
    return Profile(width, poc + base, lo + base, hi + base, prominence)


def five_minute_returns(minute: np.ndarray, open_: np.ndarray, close: np.ndarray, close_minute: int) -> np.ndarray:
    """One session's 5-minute returns on the 09:30 grid (regular bars only), the open gap left out."""
    keep = (minute >= 570) & (minute < close_minute)
    if not keep.any():
        return np.empty(0)
    m, o, c = minute[keep], open_[keep], close[keep]
    step = U["bucket_minutes"]
    k = (m - 570) // step
    buckets = int(k[-1]) + 1  # up to the session's last bar
    last = np.full(buckets, np.nan)
    last[k] = c  # bars sorted by minute: the bucket keeps its last close
    first = int(k[0])
    filled = last[first:].copy()
    for i in range(1, filled.size):  # a bucket without a trade carries the last close
        if not np.isfinite(filled[i]):
            filled[i] = filled[i - 1]
    prev = np.concatenate(([o[0]], filled[:-1]))
    return filled / prev - 1.0


def unit(returns_by_session: list[np.ndarray]) -> float:
    """u from the prior sessions' 5-minute returns (needs `min_sessions` sessions with bars)."""
    recent = [r for r in returns_by_session[-U["sessions"] :] if r.size > 0]
    if len(recent) < U["min_sessions"]:
        return math.nan
    allr = np.concatenate(recent)
    return float(np.std(allr, ddof=1)) if allr.size > 1 else math.nan


def running_twap(high: np.ndarray, low: np.ndarray, close: np.ndarray) -> np.ndarray:
    """Running TWAP through each bar: the mean of the bars' typical prices so far (K1)."""
    typical = (high + low + close) / 3.0
    return np.cumsum(typical) / np.arange(1, typical.size + 1)


def running_vwap(high: np.ndarray, low: np.ndarray, close: np.ndarray, volume: np.ndarray, vw: np.ndarray) -> np.ndarray:
    """VWAP through each bar (bars up to the current minute only)."""
    price = np.where(np.isfinite(vw), vw, (high + low + close) / 3.0)
    cv = np.cumsum(volume.astype(float))
    with np.errstate(invalid="ignore", divide="ignore"):
        return np.where(cv > 0, np.cumsum(price * volume) / cv, np.nan)
