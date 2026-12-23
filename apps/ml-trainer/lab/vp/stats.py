"""The 36 tests and their pass rule (spec v1.1 C1-C3).

A test is one level type x behaviour x horizon. Its statistic is the mean outcome at real levels
minus the mean at the pooled placebo levels (mirror and random; TWAP for VWAP, K1), in units of u; the standard error
is clustered by date. Pass needs all of: Benjamini-Hochberg at q = 0.05 across the 36 tests; the
difference above zero; the mean outcome at real levels after the app's costs (5 bps a side, 2 bps
shown beside) above zero with the lower end of its date-clustered 95% interval above zero (H1); and the difference and the net mean both positive in at least 3 of the 4 years
(4 of 5 at confirmation).
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy.stats import norm

from .definitions import BEHAVIOURS, DEFINITIONS, HORIZONS, LEVEL_TYPES

T = DEFINITIONS["test"]
COST = DEFINITIONS["outcome"]["cost_bps_per_side"] / 1e4
COST_LOW = DEFINITIONS["outcome"]["cost_bps_per_side_reported"] / 1e4

#: Per-session sums: SUMS[test, kind, stat], kind 0 real, 1 mirror, 2 random, 3 twap; stat n, sum of
#: outcomes in u, sum of outcomes as a fraction. Test index = (type x behaviours + behaviour) x
#: horizons + horizon.
N_TESTS = len(LEVEL_TYPES) * len(BEHAVIOURS) * len(HORIZONS)
N_KINDS = 4


def test_index(type_index: int, behaviour_index: int, horizon_index: int) -> int:
    return (type_index * len(BEHAVIOURS) + behaviour_index) * len(HORIZONS) + horizon_index


def day_sums(rows: list[tuple]) -> np.ndarray:
    """One session's sums from packed event rows (pipeline.pack)."""
    s = np.zeros((N_TESTS, N_KINDS, 3))
    for _, ti, ki, bi, _, o30, o60, u, *_ in rows:
        if bi >= len(BEHAVIOURS) or ki >= N_KINDS:  # kinds past twap: paired out (K2b), never tested
            continue
        for hi, o in enumerate((o30, o60)):
            if math.isfinite(o):
                c = s[test_index(ti, bi, hi), ki]
                c += (1.0, o / u, o)
    return s


@dataclass(frozen=True)
class Test:
    level_type: str
    behaviour: str
    horizon: int
    n_real: int
    n_placebo: int
    n_mirror: int
    n_random: int
    n_twap: int
    diff_u: float
    se_u: float
    p: float
    real_net: float  # mean fraction after 5 bps a side
    real_net_low: float  # after 2 bps a side
    real_net_lower: float  # lower end of the date-clustered 95% interval of real_net
    years_ok: int
    years: int
    bh: bool = False
    in_family: bool = True  # False: reported descriptively, outside BH (K4 takes VWAP out)

    @property
    def passed(self) -> bool:
        need = T["pass_years_first_test"][0]
        return self.in_family and self.bh and self.diff_u > 0 and self.economic and self.years_ok >= need

    @property
    def economic(self) -> bool:
        return self.real_net > 0 and self.real_net_lower > 0


def clustered_diff(x: np.ndarray, y: np.ndarray) -> tuple[float, float, int, int]:
    """Real minus placebo mean from per-date (n, sum) pairs, with its date-clustered SE."""
    nx, ny = x[:, 0].sum(), y[:, 0].sum()
    if nx == 0 or ny == 0:
        return math.nan, math.nan, int(nx), int(ny)
    mx, my = x[:, 1].sum() / nx, y[:, 1].sum() / ny
    infl = (x[:, 1] - x[:, 0] * mx) / nx - (y[:, 1] - y[:, 0] * my) / ny
    g = int(((x[:, 0] + y[:, 0]) > 0).sum())
    se = math.sqrt(g / (g - 1) * float((infl**2).sum())) if g > 1 else math.nan
    return float(mx - my), se, int(nx), int(ny)


def clustered_mean(x: np.ndarray) -> tuple[float, float]:
    """Mean from per-date (n, sum) pairs and its date-clustered standard error."""
    n = x[:, 0].sum()
    if n == 0:
        return math.nan, math.nan
    m = x[:, 1].sum() / n
    infl = (x[:, 1] - x[:, 0] * m) / n
    g = int((x[:, 0] > 0).sum())
    return float(m), (math.sqrt(g / (g - 1) * float((infl**2).sum())) if g > 1 else math.nan)


def bh(p: np.ndarray, q: float) -> np.ndarray:
    ok = np.zeros(p.size, bool)
    finite = np.flatnonzero(np.isfinite(p))
    if finite.size == 0:
        return ok
    order = finite[np.argsort(p[finite])]
    m = p.size  # every planned test counts, even one without events
    below = p[order] <= q * np.arange(1, order.size + 1) / m
    if below.any():
        ok[order[: np.flatnonzero(below).max() + 1]] = True
    return ok


def run_tests(sums: np.ndarray, year: np.ndarray, family: tuple[str, ...] = LEVEL_TYPES) -> list[Test]:
    """The tests from per-session sums (sessions x N_TESTS x kinds x 3) and each session's year.
    Benjamini-Hochberg runs over the tests of the level types in `family` only (36, or 32 under K4);
    the others are computed the same way and reported descriptively."""
    out: list[Test] = []
    years = np.unique(year)
    for ti, t in enumerate(LEVEL_TYPES):
        for bi, b in enumerate(BEHAVIOURS):
            for hi, h in enumerate(HORIZONS):
                k = test_index(ti, bi, hi)
                real = sums[:, k, 0, :]
                plc = sums[:, k, 1:, :].sum(axis=1)
                diff, se, nr, npl = clustered_diff(real[:, :2], plc[:, :2])
                p = 2 * norm.sf(abs(diff / se)) if math.isfinite(se) and se > 0 else math.nan
                gross, gross_se = clustered_mean(real[:, [0, 2]])
                lower = gross - 2 * COST - T["interval_z"] * gross_se if math.isfinite(gross_se) else math.nan
                ok = 0
                for y in years:
                    on = year == y
                    ry, py = real[on].sum(0), plc[on].sum(0)
                    if ry[0] and py[0] and ry[1] / ry[0] - py[1] / py[0] > 0 and ry[2] / ry[0] - 2 * COST > 0:
                        ok += 1
                out.append(Test(
                    t, b, h, nr, npl, int(sums[:, k, 1, 0].sum()), int(sums[:, k, 2, 0].sum()), int(sums[:, k, 3, 0].sum()), diff, se, p,
                    gross - 2 * COST, gross - 2 * COST_LOW, lower, ok, int(years.size),
                ))
    member = np.array([x.level_type in family for x in out])
    flags = np.zeros(len(out), bool)
    flags[member] = bh(np.array([x.p for x in out])[member], T["bh_q"])
    return [Test(**{**x.__dict__, "bh": bool(f), "in_family": bool(m)}) for x, f, m in zip(out, flags, member)]
