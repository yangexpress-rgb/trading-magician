"""Comparisons pass on a tolerance, not on an exact match (N884, ADR 0225).

The owner's decision of 2026-12-26 (comparison_tolerance_spec_v1). Every number is in one settings
file, ``packages/domain/src/tolerances/tolerances.json``, which the market store and the app read
too, so a tolerance is changed in one place. ``TM_TOLERANCES_FILE`` points elsewhere for a test.

- T1, prices and volumes from two sources or two readings: ``same_price``, ``same_volume``,
  ``one_side_within`` and the pass rule ``price_gate``.
- T3, model, discovery and outlook reruns: ``same_probability``, ``same_feature``, ``same_score``
  and ``same_discovery``.

What stays exact is in the file's ``exact`` list: no-look-ahead tests and sealed dates, positions,
orders and cash against the broker, hashes that name a frozen definition or a file, and studies
frozen before (they keep their rules).
"""

from __future__ import annotations

import json
import math
import os
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, Iterable, Mapping

#: The settings file, from the repository root.
FILE = Path(__file__).resolve().parents[3] / "packages" / "domain" / "src" / "tolerances" / "tolerances.json"


@lru_cache(maxsize=4)
def _load(path: str) -> dict[str, Any]:
    with open(path) as f:
        return json.load(f)


def settings() -> dict[str, Any]:
    """The tolerances as the file holds them."""
    return _load(os.environ.get("TM_TOLERANCES_FILE") or str(FILE))


def _pct(x: float) -> str:
    return f"{float(f'{x * 100:.6g}'):g}%"


def text(cls: str) -> str:
    """The tolerances a report used, in a line (the same words as the TypeScript side)."""
    t = settings()
    if cls == "t1":
        a = t["t1"]
        return (f"T1: a price within the larger of ${a['priceAbs']} and {_pct(a['priceRel'])}, a volume within "
                f"{_pct(a['volumeRel'])}, at most {a['oneSideDaysPerYear']} days a year held by one side only; "
                f"passes with at least {_pct(a['barsSameShare'])} of bars the same and no stock with more than "
                f"{a['barsOffPerStock']} that are not.")
    c = t["t3"]
    return (f"T3: a probability within {c['probabilityPoints']} points and on the same side of {c['probabilitySide']}%, "
            f"a discovery run with at least {_pct(c['discoverySameShare'])} of trials and labels equal "
            f"(across a change of bars: {_pct(c['discoveryChangedFeatureShare'])} of feature values and {_pct(c['discoveryChangedLabelShare'])} of labels, and the same rules), a feature within "
            f"{_pct(c['featureRel'])} or {c['featureAbs']} near zero, a model score within {c['scoreAbs']}.")


# ---------- T1 ----------

def same_price(a: float | None, b: float | None) -> bool:
    """Two prices within the larger of $0.01 and 0.1% of the larger."""
    if a == b:
        return True
    if a is None or b is None or not (math.isfinite(a) and math.isfinite(b)):
        return False
    t = settings()["t1"]
    return abs(a - b) <= max(t["priceAbs"], t["priceRel"] * max(abs(a), abs(b))) + 1e-12


def same_volume(a: float | None, b: float | None) -> bool:
    """Two volumes within 1% of the larger."""
    if a == b:
        return True
    if a is None or b is None or not (math.isfinite(a) and math.isfinite(b)):
        return False
    return abs(a - b) <= settings()["t1"]["volumeRel"] * max(abs(a), abs(b)) + 1e-9


def one_side_within(days: Iterable[str], per_year: int | None = None) -> bool:
    """Whether days held by one side only are at most ``oneSideDaysPerYear`` in every calendar year."""
    limit = settings()["t1"]["oneSideDaysPerYear"] if per_year is None else per_year
    by: dict[str, set[str]] = {}
    for d in days:
        by.setdefault(str(d)[:4], set()).add(str(d)[:10])
    return all(len(s) <= limit for s in by.values())


@dataclass(frozen=True)
class Gate:
    passed: bool
    bars: int
    off: int
    same_share: float
    stocks_over: list[tuple[str, int]]
    line: str


def price_gate(bars: int, off_by_stock: Mapping[str, int]) -> Gate:
    """T1's pass rule: at least 99.99% of bars the same and no stock with more than 5 that are not."""
    t = settings()["t1"]
    off = sum(off_by_stock.values())
    share = (bars - off) / bars if bars else 1.0
    over = sorted(((s, n) for s, n in off_by_stock.items() if n > t["barsOffPerStock"]), key=lambda x: (-x[1], x[0]))
    passed = share >= t["barsSameShare"] and not over
    worst = max(off_by_stock.items(), key=lambda x: x[1], default=None)
    line = (f"{'PASSES' if passed else 'STOPS'} on T1: {off} of {bars} bars not the same within tolerance "
            f"({_pct(share)} the same, at least {_pct(t['barsSameShare'])} asked)")
    if over:
        names = ", ".join(f"{s} ({n})" for s, n in over[:10])
        line += f"; over {t['barsOffPerStock']} bars in {names}" + (f" and {len(over) - 10} more" if len(over) > 10 else "")
    elif worst and worst[1]:
        line += f"; most in one stock: {worst[0]} ({worst[1]})"
    return Gate(passed, bars, off, share, over, line + ".")


# ---------- T3 ----------

def same_probability(a: float, b: float) -> bool:
    """Two probabilities (0 to 1) within 0.5 points and on the same side of 50%."""
    if a == b:
        return True
    t = settings()["t3"]
    side = t["probabilitySide"] / 100
    same_side = (a > side and b > side) or (a < side and b < side)
    return same_side and abs(a - b) * 100 <= t["probabilityPoints"] + 1e-9


def same_feature(a: float | None, b: float | None) -> bool:
    """Two feature values within 0.1%, or within 0.000001 near zero; two missing values are the same."""
    if a is None or b is None:
        return a is None and b is None
    if a == b or (math.isnan(a) and math.isnan(b)):
        return True
    if not (math.isfinite(a) and math.isfinite(b)):
        return False
    t = settings()["t3"]
    d = abs(a - b)
    return d <= t["featureAbs"] or d <= t["featureRel"] * max(abs(a), abs(b))


def same_score(a: float, b: float) -> bool:
    """Two model scores (AUC, accuracy) within 0.005."""
    return abs(a - b) <= settings()["t3"]["scoreAbs"] + 1e-12


def share_line(what: str, same: int, total: int, needed: float) -> tuple[bool, str]:
    """A share of equal items against what T3 asks, as a verdict and a line."""
    share = same / total if total else 1.0
    passed = share >= needed
    return passed, f"{'PASSES' if passed else 'STOPS'} on T3: {same} of {total} {what} the same ({_pct(share)}, at least {_pct(needed)} asked)."
