"""The builder's standings parity fixture is still what the miner answers (ADR 0130)."""

from __future__ import annotations

import json

from tests.standings_parity import FIXTURE, build


def test_fixture_matches_the_miner():
    assert FIXTURE.exists(), "Run: python -m tests.standings_parity"
    stored = json.loads(FIXTURE.read_text())
    assert stored == json.loads(json.dumps(build())), (
        "The miner's answers changed: regenerate with python -m tests.standings_parity "
        "and check the TypeScript port still matches"
    )


def test_fixture_covers_the_edges():
    data = build()
    by_name = {c["name"]: c for c in data["cross"]}
    thin = by_name["mixed_thin_days"]
    days_with = {d for d, _ in thin["top"] + thin["bottom"]}
    assert 3 not in days_with and 4 in days_with  # 49 known: none; 50: forms
    collapse = by_name["float32_collapse"]
    assert collapse["top"] and collapse["bottom"]
    own = {c["name"]: c for c in data["own"]}
    walks = own["walks_with_gaps"]
    assert not any(i == 1 for _, i in walks["high"] + walks["low"])
