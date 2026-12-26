"""lab.ts's repair of spin-offs that Alpaca adjusts as if they were splits (N862).

A port of ``apps/companion/src/lab-spinoff.ts``: on such a day Alpaca multiplies every earlier
price by a whole number (WRK 2016-05-16, 6 times), so the adjusted series is right on each side
and wrong across the day. lab.ts scales the earlier bars so that the day reads flat, and their
volume back by the same multiple. The market store keeps Alpaca's bars as served (back tests must
read what Railway reads), so the ML and research readers repair them here, with the same rule and
the same arithmetic in doubles: a bar read from the store equals the one lab.ts stores.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Sequence

ADJ_LOW, ADJ_HIGH = 0.4, 2.5
RAW_LOW, RAW_HIGH = 0.6, 1.6
WHOLE_TOLERANCE = 0.03


@dataclass(frozen=True)
class Break:
    index: int  # the first bar after the break
    price_factor: float  # multiplies every earlier bar's prices
    volume_factor: float  # multiplies every earlier bar's volume


def breaks(closes: Sequence[float], raw_closes: Sequence[float | None]) -> list[Break]:
    """The days Alpaca adjusted as a split and the raw close says are none, earliest first."""
    out: list[Break] = []
    for i in range(1, len(closes)):
        a, b, ra, rb = closes[i - 1], closes[i], raw_closes[i - 1], raw_closes[i]
        if not (a > 0 and b > 0 and ra and rb and ra > 0 and rb > 0):
            continue
        adj, raw = b / a, rb / ra
        if not ((adj < ADJ_LOW or adj > ADJ_HIGH) and RAW_LOW <= raw <= RAW_HIGH):
            continue
        m = raw / adj
        # Math.round: halves go up.
        whole = math.floor((m if m >= 1 else 1 / m) + 0.5)
        if whole < 2 or abs((m if m >= 1 else 1 / m) / whole - 1) > WHOLE_TOLERANCE:
            continue
        out.append(Break(i, adj, float(whole) if m >= 1 else 1 / whole))
    return out


def scales(n: int, found: Sequence[Break]) -> tuple[list[float], list[float]]:
    """Per bar, the product of the factors of every break after it (prices, volume)."""
    price, volume = [1.0] * n, [1.0] * n
    p = v = 1.0
    k = len(found) - 1
    for j in range(n - 1, -1, -1):
        while k >= 0 and found[k].index > j:
            p *= found[k].price_factor
            v *= found[k].volume_factor
            k -= 1
        price[j], volume[j] = p, v
    return price, volume
