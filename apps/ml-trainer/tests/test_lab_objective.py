"""Discovery common design v1, part 1 (N898): `period` and `source` in the objective.

A daily search run must keep its fingerprint and its digest: the fields are left out of the
fingerprint when they hold their defaults, and `source: search` runs the engine exactly as before.
"""

from __future__ import annotations

import numpy as np
import pytest

from lab import db as lab_db
from lab.engine import run_discovery
from lab.objective import canonical_spec, check_runnable, period_of, source_of, win_bars
from lab.stability import digest

from tests.test_lab_engine import synthetic

OLD_SPEC = {
    "id": "00000000-0000-0000-0000-000000000008",
    "runNo": 8,
    "objective": {
        "universe": "sp500",
        "side": "long",
        "win": {"kind": "triple_barrier", "targetPct": 6, "stopPct": 4, "sessions": 10},
        "costs": {"slippageBps": 5},
        "searchFrom": "2016-01-04",
        "searchTo": "2024-12-31",
    },
    "seed": 1,
    "trialCap": 50000,
    "maxConditions": 3,
}


def with_fields(spec: dict, **fields) -> dict:
    return {**spec, "objective": {**spec["objective"], **fields}}


def test_defaults_read_from_an_old_objective():
    o = OLD_SPEC["objective"]
    assert period_of(o) == "day"
    assert source_of(o) == {"kind": "search"}
    assert win_bars(o["win"]) == 10
    assert win_bars({"kind": "spike", "movePct": 5, "bars": 3}) == 3


def test_a_daily_search_keeps_its_fingerprint():
    ds = synthetic(n_inst=5)
    before = lab_db.fingerprint(ds, OLD_SPEC)
    explicit = with_fields(OLD_SPEC, period="day", source={"kind": "search"})
    assert canonical_spec(explicit) == OLD_SPEC
    assert lab_db.fingerprint(ds, explicit) == before
    # Anything else names other data, so it hashes differently.
    assert lab_db.fingerprint(ds, with_fields(OLD_SPEC, source={"kind": "named", "rules": []})) != before
    assert canonical_spec(explicit) is not explicit and "period" in explicit["objective"]


def test_source_search_runs_the_engine_exactly_as_before():
    ds = synthetic(n_inst=30)
    a, la = run_discovery(ds, seed=11, trial_cap=1_500, max_conditions=2)
    b, lb = run_discovery(ds, seed=11, trial_cap=1_500, max_conditions=2, source={"kind": "search"})
    assert digest(a, la, ds.columns) == digest(b, lb, ds.columns)


def test_unknown_sources_and_periods_are_refused():
    with pytest.raises(ValueError):
        run_discovery(synthetic(n_inst=5), seed=1, trial_cap=100, max_conditions=1, source={"kind": "nope"})
    with pytest.raises(SystemExit):
        check_runnable({"period": "15m"})
    check_runnable({})
    check_runnable({"period": "day"})
    check_runnable({"period": "1h"})
    check_runnable({"period": "5m"})
    check_runnable({"period": "1m"})


def test_months_split_the_search_period():
    from lab.db import _months

    assert _months("2023-11-15", "2024-02-02") == [
        ("2023-11-15", "2023-11-30"),
        ("2023-12-01", "2023-12-31"),
        ("2024-01-01", "2024-01-31"),
        ("2024-02-01", "2024-02-02"),
    ]


def test_hourly_bars_count_the_purge_and_the_control_blocks_in_sessions():
    """N914: on hourly bars the purge and the control's blocks are 7 bars a session long."""
    from lab.engine import PURGE_SESSIONS, fold_rows

    ds = synthetic(n_inst=5)
    year = 2020
    start = min(i for i, d in enumerate(ds.days) if d.startswith(str(year)))
    train_day, _ = fold_rows(ds, year)
    assert ds.day[train_day].max() < start - PURGE_SESSIONS
    ds.bars_per_day = 7
    train_hour, _ = fold_rows(ds, year)
    assert ds.day[train_hour].max() < start - 7 * PURGE_SESSIONS
    assert train_hour.sum() < train_day.sum()
