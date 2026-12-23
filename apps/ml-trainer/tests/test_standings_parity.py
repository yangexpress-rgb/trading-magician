"""The builder's standings parity fixture is still what the miner answers (ADR 0130).

The miner runs on the inputs stored in the fixture, so the answers are compared exactly and
on any machine.
"""

from __future__ import annotations

import json

import pytest

from tests.standings_parity import FIXTURE, constants, cross_answers, cross_cases, own_answers, own_cases

STORED = json.loads(FIXTURE.read_text())
CHANGED = (
    "The miner's answers changed: regenerate with python -m tests.standings_parity "
    "and check the TypeScript port still matches"
)


def test_fixture_holds_every_case():
    assert STORED["constants"] == constants(), CHANGED
    assert [c["name"] for c in STORED["cross"]] == [name for name, _, _ in cross_cases()]
    assert [c["name"] for c in STORED["own"]] == [name for name, _ in own_cases()]


@pytest.mark.parametrize("case", STORED["cross"], ids=lambda c: c["name"])
def test_cross_answers_match_the_miner(case):
    assert {k: case[k] for k in ("top", "bottom")} == cross_answers(case), CHANGED


@pytest.mark.parametrize("case", STORED["own"], ids=lambda c: c["name"])
def test_own_answers_match_the_miner(case):
    assert {k: case[k] for k in ("high", "low")} == own_answers(case), CHANGED


def test_fixture_covers_the_edges():
    by_name = {c["name"]: c for c in STORED["cross"]}
    thin = by_name["mixed_thin_days"]
    days_with = {d for d, _ in thin["top"] + thin["bottom"]}
    assert 3 not in days_with and 4 in days_with  # 49 known: none; 50: forms
    collapse = by_name["float32_collapse"]
    assert collapse["top"] and collapse["bottom"]
    own = {c["name"]: c for c in STORED["own"]}
    walks = own["walks_with_gaps"]
    assert not any(i == 1 for _, i in walks["high"] + walks["low"])
