"""Rules the person names (N899): the same rules every fold, thresholds from training rows."""

from __future__ import annotations

import pytest

from lab.engine import run_discovery

from tests.test_lab_engine import synthetic

PLANTED = [{"column": "f0", "side": "ge", "q": 0.8}, {"column": "f1", "side": "le", "q": 0.3}]
NOISE = [{"column": "f3", "side": "ge", "q": 0.9}]


def test_named_rules_are_scored_in_every_year_and_the_planted_one_holds_up():
    ds = synthetic()
    source = {"kind": "named", "rules": [PLANTED, NOISE]}
    result, ledger = run_discovery(ds, seed=7, trial_cap=50_000, max_conditions=3, source=source)
    folds = len(result["folds"])
    # The tries are the rules named, in every fold, for the search and each control run.
    assert result["trials"]["search"] == 2 * folds
    assert result["trials"]["control"] == 2 * folds * result["control"]["runs"]
    assert result["outOfSample"]["tested"] == 2
    assert result["source"] == "named"
    assert result["screens"] == [] and result["features"] == []
    by_cols = {frozenset(a["column"] for a in c["atoms"]): c for c in result["candidates"]}
    planted = by_cols[frozenset({"f0", "f1"})]
    assert planted["firstChosen"] == result["folds"][0]
    assert planted["oosYears"] == folds
    assert planted["verdict"]["code"] == "holds_up", planted["verdict"]
    assert by_cols[frozenset({"f3"})]["verdict"]["code"] != "holds_up"
    # Thresholds come from each fold's own training rows.
    levels = {tuple(y["levels"]) for y in planted["years"]}
    assert len(levels) == folds


def test_an_unknown_feature_stops_the_run_with_its_name():
    with pytest.raises(ValueError, match="nope"):
        run_discovery(
            synthetic(n_inst=5), seed=1, trial_cap=100, max_conditions=3,
            source={"kind": "named", "rules": [[{"column": "nope", "side": "ge", "q": 0.9}]]},
        )


def test_a_rule_followed_by_a_fall_gets_its_own_fall_verdict():
    """N980: the same rules read as a fall, beside the rise's verdict, which is unchanged."""
    ds = synthetic()
    source = {"kind": "named", "rules": [PLANTED, NOISE]}
    up, _ = run_discovery(ds, seed=7, trial_cap=50_000, max_conditions=3, source=source)
    ds.excess = -ds.excess
    down, _ = run_discovery(ds, seed=7, trial_cap=50_000, max_conditions=3, source=source)
    cols = lambda r: {frozenset(a["column"] for a in c["atoms"]): c for c in r["candidates"]}
    rise, fall = cols(up)[frozenset({"f0", "f1"})], cols(down)[frozenset({"f0", "f1"})]
    assert rise["verdict"]["code"] == "holds_up"
    assert rise["fall"]["verdict"]["code"] != "holds_up"
    assert fall["verdict"]["code"] != "holds_up"
    assert fall["fall"]["verdict"]["code"] == "holds_up", fall["fall"]
    assert fall["fall"]["t"] > 0 and fall["fall"]["yearsNegative"] == fall["oosYears"]
    assert cols(down)[frozenset({"f3"})]["fall"]["verdict"]["code"] != "holds_up"
    assert down["control"]["p05"] <= -down["control"]["p95"]
