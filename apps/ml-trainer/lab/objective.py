"""A discovery run's objective as the engine reads it (discovery common design v1 §3, N898).

Objectives stored before N898 carry no `period` and no `source`: they read as a daily search.
The fingerprint that names a run's data hashes the spec with those defaults left out, so a daily
search hashes the same bytes whether or not the fields were written.
"""

from __future__ import annotations

import copy
from typing import Any

#: The periods the engine runs (1h since N914, 5m since N915, 1m since N916).
RUNNING_PERIODS = ("day", "1h", "5m", "1m")
DEFAULT_SOURCE = {"kind": "search"}


def period_of(objective: dict[str, Any]) -> str:
    return str(objective.get("period") or "day")


def source_of(objective: dict[str, Any]) -> dict[str, Any]:
    return objective.get("source") or dict(DEFAULT_SOURCE)


def win_bars(win: dict[str, Any]) -> int:
    """Bars of the run's period a label is held at most: the engine's horizon."""
    return int(win["bars"] if "bars" in win else win["sessions"])


def check_runnable(objective: dict[str, Any]) -> None:
    period = period_of(objective)
    if period not in RUNNING_PERIODS:
        raise SystemExit(f"Runs on {period} bars are not available yet")


def canonical_spec(spec: dict[str, Any]) -> dict[str, Any]:
    """The spec with default period and source left out, for the fingerprint."""
    out = copy.deepcopy(spec)
    obj = out.get("objective")
    if isinstance(obj, dict):
        if obj.get("period") == "day":
            del obj["period"]
        if obj.get("source") == DEFAULT_SOURCE:
            del obj["source"]
    return out
