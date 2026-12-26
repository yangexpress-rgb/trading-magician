"""SCRATCH, not for main: the search-power versions (Yong, 2026-12-26)."""
from __future__ import annotations

import importlib.util
import os

import numpy as np
import pytest

from lab import engine, stability
from tests.test_lab_engine import synthetic


def short(planted=True, n_inst=30, seed=3):
    ds = synthetic(planted, n_inst, seed)
    rng = np.random.default_rng(5)
    # Twins of the planted features, so that single features share their importance.
    twin = ds.X[:, :2] + rng.normal(0, 0.1, (len(ds.X), 2)).astype(np.float32)
    ds.X = np.concatenate([ds.X, twin], axis=1)
    ds.columns += ["f0b", "f1b"]
    return ds


@pytest.fixture(autouse=True)
def off(monkeypatch):
    monkeypatch.setattr(engine, "GROUPS", 0.0)
    monkeypatch.setattr(engine, "OTHER_YEARS", False)


def test_both_switches_off_is_the_engine_to_the_last_digit():
    path = os.environ.get("ENGINE_ON_MAIN")
    if not path:
        pytest.skip("ENGINE_ON_MAIN names main's engine.py")
    spec = importlib.util.spec_from_file_location("lab.engine_main", path)
    import sys
    main = importlib.util.module_from_spec(spec)
    sys.modules["lab.engine_main"] = main
    spec.loader.exec_module(main)
    ds = short()
    init = {f: getattr(ds, f) for f in ("X", "ret", "win", "day", "exit_day", "inst", "days", "columns", "left_index", "unpriced_by_year")}
    a = stability.digest(*main.run_discovery(main.Dataset(**init), 7, 4000, 3, control_runs=1), ds.columns)
    b = stability.digest(*engine.run_discovery(ds, 7, 4000, 3, control_runs=1), ds.columns)
    assert a == b


def test_no_label_window_crosses_the_gap(monkeypatch):
    monkeypatch.setattr(engine, "OTHER_YEARS", True)
    ds = short()
    long = np.flatnonzero(ds.year == 2019)[:3]
    ds.exit_day[long] += 700  # a stock whose next price comes years later
    for y in engine.TEST_YEARS:
        train, test = engine.fold_rows(ds, y)
        assert not test[long].any() and not (y == 2020 and train[long].any())
        before, after = train & (ds.year < y), train & (ds.year > y)
        first, last = ds.day[test].min(), ds.day[test].max()
        assert not (train & test).any() and before.any()
        assert ds.exit_day[before].max() < first and first - ds.day[before].max() > engine.PURGE_SESSIONS
        if y == 2024:
            assert not after.any()
        else:
            assert ds.day[after].min() - last > engine.GAP_AFTER
            assert ds.exit_day[test].max() < ds.day[after].min()


def test_groups_join_twins_and_pass_together(monkeypatch):
    monkeypatch.setattr(engine, "GROUPS", 0.8)
    ds = short()
    groups = [set(g) for g in engine.feature_groups(ds.X[:20_000], 0.8)]
    assert {0, 6} in groups and {1, 7} in groups and len(groups) == 6
    result, _ = engine.run_discovery(ds, 7, 4000, 3, control_runs=1)
    for s in result["screens"]:
        assert ("f0" in s["top"]) == ("f0b" in s["top"])
    assert any(c["verdict"]["code"] == "holds_up" for c in result["candidates"])


def test_other_years_count_only_the_years_that_picked_the_rule(monkeypatch):
    monkeypatch.setattr(engine, "OTHER_YEARS", True)
    ds = short()
    result, ledger = engine.run_discovery(ds, 7, 4000, 2, control_runs=1)
    for c in ledger.tested:
        assert sum(y["outOfSample"] for y in c["years"]) == c["foldsChosen"]
    assert any(c["verdict"]["code"] == "holds_up" and c["oosYears"] == 8 for c in ledger.tested)
