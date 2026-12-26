"""The table of the search-power measurements (Yong, 2026-12-26). Reads finished runs, decides nothing.

A run file holds {"version": "today|1|2|1+2", "copy": "A4.0" or "shuffled-12", "tested": every tested
rule with its figures and the verdict BEFORE the gate, "controlP95", "gate": {rule key: again} for the rules that held
up, "shares": {rule key: trades shared with the planted rule, against the larger}}.
"""
from __future__ import annotations

import collections
import math

import numpy as np

NEED, SHARE = 4, 0.5


def passes(c, p95, years=3, bar=None):
    """The engine's bars in its own order. years: option 4. bar: option 3, a t to beat in place of
    the corrected score (the missing-price check then asks for a positive worst case only)."""
    if c["events"] < 200 or c["days"] < 60 or c["episodes"] < 10 or c["oosYears"] < years:
        return False
    if (c["dsrEffective"] < 0.95) if bar is None else (c["t"] <= bar):
        return False
    if c["t"] <= p95 or c["yearsPositive"] < math.ceil(0.75 * c["oosYears"] - 1e-9):
        return False
    return c["bias"]["worstMean"] > 0 and (bar is not None or c["bias"]["worstDsrEffective"] >= 0.95)


def best_t(run, years=3):
    """The run's best t among rules that meet every bar but significance's."""
    ok = [c["t"] for c in run["tested"] if passes(c, run["controlP95"], years, bar=-math.inf)]
    return max(ok, default=-math.inf)


def table(runs):
    out = {}
    for version in sorted({r["version"] for r in runs}):
        own = [r for r in runs if r["version"] == version]
        shuffled = [r for r in own if r["copy"].startswith("shuffled")]
        planted = [r for r in own if not r["copy"].startswith("shuffled")]
        bests = [best_t(r) for r in shuffled]
        bar = float(np.sort(bests)[math.ceil(0.95 * len(bests)) - 1]) if bests else math.inf
        row = {"copies": len(shuffled), "bar3": bar, "found": {}}
        row["falseAlarms"] = {
            "bars": sum(any(passes(c, r["controlP95"]) for c in r["tested"]) for r in shuffled),
            # Each copy against the bar the other copies set.
            "option3": sum(
                b > np.sort(bests[:i] + bests[i + 1 :])[math.ceil(0.95 * (len(bests) - 1)) - 1]
                for i, b in enumerate(bests)
            ) if len(bests) > 1 else None,
            "option4": sum(any(passes(c, r["controlP95"], 2) for c in r["tested"]) for r in shuffled),
        }
        for r in planted:
            near = [c for c in r["tested"] if r["shares"][c["key"]] >= SHARE]
            held = [c for c in near if passes(c, r["controlP95"])]
            row["found"][r["copy"]] = {
                "bars": len(held),
                "gate": sum(r["gate"].get(c["key"], 0) >= NEED for c in held),
                "option3": sum(passes(c, r["controlP95"], bar=bar) for c in near),
                "option4": sum(passes(c, r["controlP95"], 2) for c in near),
                "unrelated": sum(passes(c, r["controlP95"]) for c in r["tested"]) - len(held),
                "best": max(((c["t"], c["oosYears"], c["dsrEffective"]) for c in near), default=None),
            }
        row["total"] = sum(f["gate"] > 0 for f in row["found"].values())
        out[version] = row
    return out


def choose(rows):
    """The rule fixed at 06:54 New York on 2026-12-26 and confirmed by Yong at 14:54: a version is
    taken only if no shuffled copy has a rule that holds up and it finds more planted effects, over
    all strengths, than today's search. Of several the one that finds most; a tie goes to the
    simpler one (1, 2, 1+2)."""
    best = "today"
    for v in ("1", "2", "1+2"):
        if v in rows and rows[v]["falseAlarms"]["bars"] == 0 and rows[v]["total"] > rows[best]["total"]:
            best = v
    return best


def by_strength(row):
    n = collections.Counter()
    for copy, f in row["found"].items():
        n[copy[1:]] += f["gate"] > 0
    return dict(sorted(n.items()))
