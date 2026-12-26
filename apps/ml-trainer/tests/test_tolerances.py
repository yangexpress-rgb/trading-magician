"""Comparisons pass on a tolerance (N884): one case just inside and one just outside per class."""

from __future__ import annotations

import json

import numpy as np

from lab import tolerances as t
from lab.bars.compare import switch_blockers
from lab.outlook_compare import compare as compare_outlook
from lab.stability import rules_match, same_trial


def test_one_settings_file_holds_every_number() -> None:
    data = json.loads(t.FILE.read_text())
    assert data["t1"]["barsOffPerStock"] == 5 and data["t2"]["equityRel"] == 0.01 and data["t3"]["scoreAbs"] == 0.005
    assert "99.99%" in t.text("t1") and "0.005" in t.text("t3")


def test_t1_prices_volumes_and_one_sided_days() -> None:
    assert t.same_price(5, 5.01) and not t.same_price(5, 5.0101)
    assert t.same_price(200, 200.2) and not t.same_price(200, 200.25)
    assert t.same_volume(1_000_000, 1_010_000) and not t.same_volume(1_000_000, 1_010_200)
    assert t.one_side_within(["2021-03-01", "2021-04-01", "2022-01-03"])
    assert not t.one_side_within(["2021-03-01", "2021-04-01", "2021-05-03"])


def test_t1_pass_rule_stops_a_fault_like_lll() -> None:
    assert t.price_gate(1_000_000, {"AAA": 5, "BBB": 5}).passed
    assert not t.price_gate(1_000_000, {f"S{k}": 4 for k in range(30)}).passed  # under 99.99%
    lll = t.price_gate(9_200_000, {"LLL": 2354})
    assert lll.same_share > 0.9997 and not lll.passed and lll.stocks_over == [("LLL", 2354)]
    assert lll.line.startswith("STOPS on T1") and "LLL (2354)" in lll.line


def _report(name: str, days: int, beyond_close: int, only_store: list[str] | None = None) -> dict:
    differs = {"close": {"days": beyond_close + 3, "first": "2024-01-02", "last": "2024-02-01"}}
    return {"instrument_id": name, "symbol": name, "error": None, "days_common": days, "only_lab": [],
            "only_store": only_store or [], "after_membership": 0, "scale": None, "differs": differs,
            "beyond": {"close": beyond_close}, "beyond_open_close": beyond_close}


def test_reader_switch_passes_within_tolerance_and_stops_beyond() -> None:
    ok = {"reports": [_report("AAA", 100_000, 0), _report("BBB", 100_000, 5, ["2024-03-01", "2024-03-02"])]}
    assert switch_blockers(ok) == []
    off = {"reports": [_report("AAA", 100_000, 0), _report("LLL", 100_000, 6)]}
    found = switch_blockers(off)
    assert found[0].startswith("LLL: close differs beyond tolerance on 6 of 9 days") and found[-1].startswith("STOPS on T1")
    # Three days a year held by one side are not the same, yet within the pass rule's five; six stop.
    three = {"reports": [_report("CCC", 100_000, 0, ["2024-03-01", "2024-03-04", "2024-03-05"])]}
    assert switch_blockers(three) == []
    six = {"reports": [_report("CCC", 100_000, 0, [f"2024-03-0{k}" for k in range(1, 7)])]}
    assert switch_blockers(six)[-1].startswith("STOPS on T1")
    # A report from before N884 has no tolerance counts: every difference still counts.
    old = _report("OLD", 100_000, 3)  # six closes differ, every one within tolerance
    del old["beyond"], old["beyond_open_close"]
    assert switch_blockers({"reports": [old]})[-1].startswith("STOPS on T1")


def test_t3_probability_feature_and_score() -> None:
    assert t.same_probability(0.6, 0.605) and not t.same_probability(0.6, 0.6051)
    assert not t.same_probability(0.498, 0.502)
    assert t.same_feature(1000, 1000.9) and not t.same_feature(1000, 1001.1)
    assert t.same_feature(0, 0.000001) and not t.same_feature(0, 0.0000011)
    assert t.same_score(0.71, 0.715) and not t.same_score(0.71, 0.7151)


def test_outlook_trials_pass_within_half_a_point() -> None:
    a = {"ready": True, "spx": {"pUp": 0.612, "edge": 12.5, "n": 3}, "frozenAt": "x"}
    near = {"ready": True, "spx": {"pUp": 0.6165, "edge": 12.51, "n": 3}, "frozenAt": "y"}
    r = compare_outlook(a, near)
    assert r["passed"] and not r["exact"] and len(r["within"]) == 2
    far = {"ready": True, "spx": {"pUp": 0.618, "edge": 12.5, "n": 3}}
    assert not compare_outlook(a, {**far, "frozenAt": "y"})["passed"]
    side = {"ready": True, "spx": {"pUp": 0.499, "edge": 12.5, "n": 3}, "frozenAt": "y"}
    assert not compare_outlook({**a, "spx": {**a["spx"], "pUp": 0.501}}, side)["passed"]
    assert not compare_outlook(a, {**near, "spx": {**near["spx"], "n": 4}})["passed"]  # a count stays exact
    assert compare_outlook(a, a)["exact"]


def test_discovery_trials_and_rules() -> None:
    row = (1, 0, False, "x >= q0.8", [1.25], {"n": 100, "mean": 0.0123}, {"n": 50, "mean": 0.01})
    assert same_trial(row, (1, 0, False, "x >= q0.8", [1.2500001], {"n": 100, "mean": 0.01230001}, {"n": 50, "mean": 0.01}))
    assert not same_trial(row, (1, 0, False, "x >= q0.8", [1.25], {"n": 101, "mean": 0.0123}, {"n": 50, "mean": 0.01}))
    a = np.zeros(100, bool)
    a[:40] = True
    b = np.zeros(100, bool)
    b[10:50] = True  # shares 30 of 40: 75%
    c = np.zeros(100, bool)
    c[25:65] = True  # shares 15 of 40
    assert rules_match([a], [b]) and not rules_match([a], [c]) and not rules_match([a], [])
    assert rules_match([], [])
