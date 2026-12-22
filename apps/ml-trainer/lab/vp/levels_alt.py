"""The second, independent build of §3's profile (spec v1.1 §9 step 1).

Written apart from `levels.py` on purpose: plain Python, a dict of bins filled
bar by bar with exact fractions of each bar's volume, the value area grown by
sorting candidates instead of walking two pointers. It must agree with the main
build on POC, VAH and VAL to one bin on sampled name-days.
"""

from __future__ import annotations

import math
from fractions import Fraction


def profile_alt(bars: list[tuple[float, float, float]], close: float, bin_fraction: float = 0.0005, share: float = 0.70) -> tuple[int, int, int] | None:
    """(poc_bin, val_bin, vah_bin) from (high, low, volume) bars, bins anchored at 0."""
    width = bin_fraction * close
    bins: dict[int, Fraction] = {}
    for high, low, volume in bars:
        if not volume > 0 or not math.isfinite(high) or not math.isfinite(low):
            continue
        b0 = math.floor(low / width)
        b1 = max(b0, math.floor(high / width))
        part = Fraction(volume) / (b1 - b0 + 1)
        for b in range(b0, b1 + 1):
            bins[b] = bins.get(b, Fraction(0)) + part
    if not bins:
        return None

    def distance(b: int) -> float:
        return abs((b + 0.5) * width - close)

    poc = sorted(bins, key=lambda b: (-bins[b], distance(b), b))[0]
    total = sum(bins.values())
    lo = hi = poc
    acc = bins[poc]
    while acc < Fraction(share) * total:
        options = []
        if hi + 1 <= max(bins):
            options.append((bins.get(hi + 1, Fraction(0)), -distance(hi + 1), "up"))
        if lo - 1 >= min(bins):
            options.append((bins.get(lo - 1, Fraction(0)), -distance(lo - 1), "down"))
        options.sort(reverse=True)
        vol, _, side = options[0]
        if side == "up":
            hi += 1
        else:
            lo -= 1
        acc += vol
    return poc, lo, hi
