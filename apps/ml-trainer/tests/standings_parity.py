"""Parity fixtures for the strategy builder's standings (ADR 0130).

The pattern miner (miner/atoms.py) is the reference definition of the four
standings. This module runs the miner's own functions, unchanged, on small
synthetic grids that hit every edge the rules have (thin days, ties at the
bucket edges, float32 collapse, short histories, gaps) and writes what they
answer to a JSON fixture. The TypeScript port in @tm/domain must answer the
same, cell for cell; test_standings_parity.py checks the JSON's answers are
still what the Python gives on the JSON's own inputs, so the two can never
drift apart.

The inputs are read from the JSON, never drawn again to check it: numpy's
normal and lognormal draws can differ in the last digit between machines (a
Mac's chip rounds "mean + spread x draw" once, Linux twice). So no test notices
a changed case generator here: after changing one, regenerate the fixture by hand.

Regenerate (from apps/ml-trainer):  python -m tests.standings_parity
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np

from miner.atoms import MIN_CROSS_SECTION, MIN_OWN_HISTORY, OWN_WINDOW, cross_input, cross_quintiles, own_percentiles

FIXTURE = Path(__file__).resolve().parents[3] / "packages/domain/src/patterns/standings-parity.fixture.json"


def _f32(grid: np.ndarray) -> np.ndarray:
    """As run.py's load_grid stores factor values: float32, NaN unknown."""
    return grid.astype(np.float32)


def _cells(mask: np.ndarray) -> list[list[int]]:
    return [[int(d), int(i)] for d, i in zip(*np.nonzero(mask))]


def _values(grid: np.ndarray) -> list[list[float | None]]:
    return [[None if np.isnan(v) else float(v) for v in row] for row in grid]


def cross_cases() -> list[tuple[str, np.ndarray, np.ndarray | None]]:
    rng = np.random.default_rng(20261129)
    out: list[tuple[str, np.ndarray, np.ndarray | None]] = []

    # Mixed values with unknowns; days thinned to exactly 49 and 50 known.
    g = rng.normal(0.25, 0.1, size=(30, 80))
    g[rng.random(g.shape) < 0.15] = np.nan
    for day, keep in ((3, 49), (4, 50), (5, 51), (6, 0)):
        row = np.full(80, np.nan)
        row[:keep] = rng.normal(0.25, 0.1, size=keep)
        g[day] = row
    out.append(("mixed_thin_days", g, None))

    # Whole numbers with heavy ties, like Days since earnings (0..62).
    g = rng.integers(0, 63, size=(40, 120)).astype(float)
    g[rng.random(g.shape) < 0.05] = np.nan
    # A tie block straddling the 80% edge, and one straddling 20%.
    g[0] = np.concatenate([np.arange(90), np.full(30, 95.0)])
    g[1] = np.concatenate([np.full(30, 0.0), np.arange(1, 91)])
    g[2] = np.concatenate([np.arange(94), np.full(26, 200.0)])
    g[3] = np.full(120, 7.0)
    out.append(("integer_ties", g, None))

    # EBITDA-sized values that differ below float32 precision: ties once stored.
    base = 1.0e10
    g = np.array([[base + 100.0 * ((i * 7 + d) % 60) for i in range(60)] for d in range(5)])
    g[2, :30] = base + 37.0
    out.append(("float32_collapse", g, None))

    # Point-in-time membership: non-members are left out of the cross-section.
    g = rng.lognormal(20, 1.5, size=(20, 70))
    member = rng.random(g.shape) > 0.2
    member[:, :5] = False
    member[10:, 60:] = False
    out.append(("members_only", g, member))
    return out


def own_cases() -> list[tuple[str, np.ndarray]]:
    rng = np.random.default_rng(29112026)
    out: list[tuple[str, np.ndarray]] = []

    # Random walks with gaps; one column too short; one only just long enough.
    days = 420
    g = np.cumsum(rng.normal(0, 1, size=(days, 6)), axis=0) + 100
    g[rng.random(g.shape) < 0.1] = np.nan
    g[:, 1] = np.nan
    g[-MIN_OWN_HISTORY:, 1] = rng.normal(0, 1, size=MIN_OWN_HISTORY)  # 120 known: never forms
    g[:, 2] = np.nan
    g[-(MIN_OWN_HISTORY + 3) :, 2] = rng.normal(0, 1, size=MIN_OWN_HISTORY + 3)  # forms on the last 3
    out.append(("walks_with_gaps", g))

    # Repeated values, like a quarterly filing carried daily, and a small set
    # of whole numbers: ties count half, at the 90% and 10% edges.
    steps = np.repeat(rng.normal(5e9, 1e9, size=7), 63)[:400]
    small = rng.integers(0, 10, size=400).astype(float)
    small[300:] = 9.0
    edge = np.concatenate([np.arange(252, dtype=float), [226.0, 226.5, 25.0, 25.5, 251.5, 0.0, -1.0]])
    edge = np.concatenate([edge, np.full(400 - len(edge), np.nan)])
    out.append(("ties_and_steps", np.column_stack([steps, small, edge])))

    # A market-wide series read in each stock's own rows: same values, stocks
    # whose rows start later (or skip days) get their own windows.
    rate = np.round(0.04 + np.cumsum(rng.normal(0, 0.0004, size=380)), 4)
    g = np.column_stack([rate, rate, rate, rate])
    g[:150, 1] = np.nan
    g[:262, 2] = np.nan
    g[::3, 3] = np.nan
    out.append(("market_level_rows", g))
    return out


def _grid(values: list[list[float | None]]) -> np.ndarray:
    return np.array([[np.nan if v is None else v for v in row] for row in values], dtype=float)


def cross_answers(case: dict[str, Any]) -> dict[str, list[list[int]]]:
    """The miner's answers on a case's inputs, exactly as the fixture stores them."""
    member = np.array(case["member"], dtype=bool) if "member" in case else None
    top, bottom = cross_quintiles(cross_input(_f32(_grid(case["values"])), member))
    return {"top": _cells(top), "bottom": _cells(bottom)}


def own_answers(case: dict[str, Any]) -> dict[str, list[list[int]]]:
    high, low = own_percentiles(_f32(_grid(case["values"])))
    return {"high": _cells(high), "low": _cells(low)}


def constants() -> dict[str, int]:
    return {"minCrossSection": MIN_CROSS_SECTION, "ownWindow": OWN_WINDOW, "minOwnHistory": MIN_OWN_HISTORY}


def build() -> dict[str, Any]:
    cross = []
    for name, grid, member in cross_cases():
        case: dict[str, Any] = {"name": name, "values": _values(grid)}
        if member is not None:
            case["member"] = member.astype(int).tolist()
        cross.append({**case, **cross_answers(case)})
    own = []
    for name, grid in own_cases():
        case = {"name": name, "values": _values(grid)}
        own.append({**case, **own_answers(case)})
    return {
        "about": "Generated by apps/ml-trainer/tests/standings_parity.py from miner/atoms.py. Do not edit by hand.",
        "constants": constants(),
        "cross": cross,
        "own": own,
    }


def render() -> str:
    return json.dumps(build(), separators=(",", ":")) + "\n"


if __name__ == "__main__":
    FIXTURE.write_text(render())
    print(f"wrote {FIXTURE}")
