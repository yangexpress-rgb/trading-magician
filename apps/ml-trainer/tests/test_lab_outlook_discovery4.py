"""New-family discovery (outlook-discovery 4, reading 54): separation of years, the rule shape,
the four families, the after-hours baseline and the run-once stage 3."""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))

from test_lab_outlook_model4 import ACCEPTED, synth4

from lab import outlook_discovery as d
from lab import outlook_discovery4 as d4
from lab import outlook_model as m
from lab import outlook_model4 as m4

BEAM = 60


def planted(seed: int = 3):
    """``synth4`` with an evening open-to-close rule on a new column: when ``sent_vx_ratio_prev``
    is in its lowest 20%, the day is up 90% of the time (2016 on)."""
    _v1, data = synth4(seed)
    rng = np.random.default_rng(seed + 10)
    frames = {}
    for i, f in data.frames.items():
        x = f.X["sent_vx_ratio_prev"]
        cut = np.nanquantile(x, 0.2)
        oc = f.labels["oc"].copy()
        hit = np.isfinite(x) & (x <= cut) & np.isfinite(oc)
        oc[hit] = np.where(rng.uniform(size=int(hit.sum())) < 0.9, 0.004, -0.004)
        frames[i] = d.Frame(f.days, f.X, {**f.labels, "oc": oc}, f.history_rows)
    return d.Data(frames, data.columns, data.inputs)


def _strip(x):
    if isinstance(x, dict):
        return {k: _strip(v) for k, v in x.items() if k not in ("seconds", "at")}
    if isinstance(x, list):
        return [_strip(v) for v in x]
    return x


@pytest.fixture(scope="module")
def found():
    data = planted()
    sealed = d.seal(data)
    space = d4.spaces(sealed)
    return data, space, d4.run(sealed, space=space, beam=BEAM)


def _rules(result):
    for key, t in result["targets"].items():
        for rec in t["survivors"] + t["stage3_rules"]:
            yield key, rec


def test_stages_1_2_never_read_a_label_of_2022_or_later(tmp_path):
    data = planted()
    cut = np.datetime64("2022-01-01")
    flipped = d.Data({i: d.Frame(f.days, f.X, {k: np.where(f.days >= cut, -v, v) for k, v in f.labels.items()}, f.history_rows)
                      for i, f in data.frames.items()}, data.columns, data.inputs)
    a = d4.discover(data, tmp_path / "a", 1, 7, beam=BEAM, accepted=ACCEPTED)
    b = d4.discover(flipped, tmp_path / "b", 1, 7, beam=BEAM, accepted=ACCEPTED)
    assert a["stage2_sha256"] == b["stage2_sha256"]
    assert d.canonical(_strip(a)) == d.canonical(_strip(b))


def test_every_rule_holds_a_new_family_condition_and_evening_rules_read_no_pre_open_column(found):
    data, _space, result = found
    n = 0
    for key, rec in _rules(result):
        fams = [c["family"] for c in rec["conditions"]]
        assert any(f in d4.NEW_FAMILIES for f in fams), (key, rec["conditions"])
        names = {c["feature"] for c in rec["conditions"]}
        assert not names & {"ah_coverage", "ah_move", "ah_earn_weight_confirmed", "pre_coverage"}
        if key.endswith("-close"):
            assert all(data.columns[c][1] == "close" for c in names), (key, names)
        else:
            assert any(f in d.PREOPEN_FAMILIES or data.columns[c["feature"]][1] == "preopen" for f, c in zip(fams, rec["conditions"]))
        n += 1
    assert n > 0


def test_the_planted_rule_is_found_in_its_family(found):
    _data, _space, result = found
    for index in ("spx", "ndx"):
        t = result["targets"][f"{index}-oc-close"]
        assert t["bh_family"] == "evening_oc"
        hit = [r for r in t["stage3_rules"] if any(c["feature"] == "sent_vx_ratio_prev" and c["op"] == "le" for c in r["conditions"])]
        assert hit and hit[0]["direction"] == "up"
        # Firing days by year, 2016-2021, add up to the 2016-2020 and 2021 days (report 3).
        r = hit[0]
        by = r["days_by_year"]
        assert sorted(by) == [str(y) for y in range(2016, 2022)]
        assert sum(by[str(y)] for y in range(2016, 2021)) == r["discover"]["days"] and by["2021"] == r["confirm"]["days"]


def test_the_four_families_and_their_baselines(found):
    _data, _space, result = found
    fam = {k: t["bh_family"] for k, t in result["targets"].items()}
    assert fam == {
        "spx-cc-close": "evening_ah", "spx-oc-close": "evening_oc", "spx-co-close": "evening_ah",
        "ndx-cc-close": "evening_ah", "ndx-oc-close": "evening_oc", "ndx-co-close": "evening_ah",
        "spx-cc-preopen": "preopen_cc", "spx-oc-preopen": "preopen_oc", "ndx-cc-preopen": "preopen_cc", "ndx-oc-preopen": "preopen_oc",
    }
    for k, t in result["targets"].items():
        assert (t["rate"]["confirm_bar"] == "baseline") == (t["bh_family"] in d4.BASELINE_FAMILIES), k
    assert set(result["false_finds"]) == set(d4.BH_FAMILIES)


def test_the_after_hours_baseline_equals_model_4s_on_the_same_rows():
    data = d.seal(planted())
    ah = d4.afterhours_baselines(data)
    assert set(ah) == {(i, lab) for i in ("spx", "ndx") for lab in ("cc", "co")}
    for index, label in (("spx", "co"), ("ndx", "cc")):
        s = m4.build(data, index, label, "close")
        fit = np.flatnonzero((s.years >= 2016) & (s.years <= 2021))
        theirs = m.baselines(s, fit, fit)["afterhours"]
        mine = m.clip(ah[(index, label)][s.rows[fit]])
        assert np.allclose(mine, theirs, atol=1e-12)


def test_stage_3_uses_q_005_within_each_family():
    assert d4.BH_Q == 0.05 and d.BH_Q == 0.10  # discovery v3 is unchanged
    assert d4.settings()["bh_q"] == 0.05 and d.settings()["bh_q"] == 0.10
    a = d.needed_up_rates({"evening_oc": 40}, q=d4.BH_Q)["evening_oc"]["days"]["120"]["bh_all_rejected"]
    b = d.needed_up_rates({"evening_oc": 40})["evening_oc"]["days"]["120"]["bh_all_rejected"]
    assert a > b
    p = np.array([0.001, 0.03, 0.06, 0.2])
    assert d.bh(p, d4.BH_Q).sum() == 1 and d.bh(p).sum() == 3


def test_the_column_spread_reads_features_only(found):
    data, _space, result = found
    spread = d4.column_spread(d.seal(data), result)
    assert "sent_vx_ratio_prev" in spread
    assert all(spread[c]["family"] in d4.NEW_FAMILIES for c in spread)
    row = spread["sent_vx_ratio_prev"]["by_index"]["spx"]["2018"]
    x = data.frames["spx"].X["sent_vx_ratio_prev"][data.frames["spx"].years == 2018]
    assert row["rows"] == len(x) and row["median"] == round(float(np.median(x)), 6)
    assert row["p10"] < row["median"] < row["p90"]


def test_overlap_with_discovery_v3_is_reported_only(found, tmp_path):
    data, _space, result = found
    sealed = d.seal(data)
    v3 = {"stage2_sha256": "v3", "result": {"targets": {"spx-oc-close": {"stage3_rules": [
        {"rank": 1, "conditions": result["targets"]["spx-oc-close"]["stage3_rules"][0]["conditions"]}]}}}}
    before = {k: len(t["survivors"]) for k, t in result["targets"].items()}
    out = d4.v3_overlap(sealed, result, v3)
    assert out["rules_compared"] == {"spx-oc-close": 1}
    first = result["targets"]["spx-oc-close"]["stage3_rules"][0]["v3_overlap"]
    assert first == {"jaccard": 1.0, "series": "spx-oc-close", "rank": 1}
    assert result["targets"]["ndx-oc-close"]["stage3_rules"][0]["v3_overlap"]["series"] is None
    assert {k: len(t["survivors"]) for k, t in result["targets"].items()} == before


def test_stage_3_needs_the_model_4_precommit_and_the_named_stage_2_and_runs_once(tmp_path):
    data = planted()
    out = tmp_path / "disc4"
    s2 = d4.discover(data, out, 0, 7, beam=BEAM, accepted=ACCEPTED)
    good = {"model_version": m4.MODEL_VERSION, "inputs": data.inputs, "runs_once_on_this_hash": [d4.RUNS_ONCE]}
    cases = [
        ({**good, "model_version": m.MODEL_VERSION}, "runs under the"),
        ({**good, "runs_once_on_this_hash": []}, "does not list"),
        ({**good, "inputs": {**data.inputs, "features_sha256": "e" * 64}}, "another feature table"),
    ]
    for k, (pc, match) in enumerate(cases):
        path = tmp_path / f"bad{k}.json"
        path.write_text(json.dumps(pc))
        with pytest.raises(SystemExit, match=match):
            d4.validate(data, out, path, s2["stage2_sha256"], 0, 1, beam=BEAM, accepted=ACCEPTED)
    pc = tmp_path / "precommit.json"
    pc.write_text(json.dumps(good))
    with pytest.raises(SystemExit, match="owner named stage 2"):
        d4.validate(data, out, pc, "0" * 64, 0, 1, beam=BEAM, accepted=ACCEPTED)
    with pytest.raises(SystemExit, match="accepted"):
        d4.validate(data, out, pc, s2["stage2_sha256"], 0, 1, beam=BEAM, accepted={"features_sha256": "f" * 64})
    assert not (out / "stage3_ledger.jsonl").exists()
    doc = d4.validate(data, out, pc, s2["stage2_sha256"], 1, 1, beam=BEAM, accepted=ACCEPTED)
    assert doc["precommit_sha256"] == hashlib.sha256(pc.read_bytes()).hexdigest()
    fams = doc["result"]["families"]
    assert set(fams) == set(d4.BH_FAMILIES) and all(f["bh_q"] == 0.05 for f in fams.values())
    oc = doc["result"]["targets"]["spx-oc-close"]["stage3_rules"]
    planted_rule = next(r for r in oc if any(c["feature"] == "sent_vx_ratio_prev" for c in r["conditions"]))
    assert planted_rule["validate"]["established"]
    assert sorted(planted_rule["validate"]["years"]) == ["2022", "2023", "2024"]
    log = [json.loads(x) for x in (out / "stage3_ledger.jsonl").read_text().splitlines()]
    assert [x["event"] for x in log] == ["start", "result"]
    with pytest.raises(SystemExit, match="already ran"):
        d4.validate(data, out, pc, s2["stage2_sha256"], 1, 1, beam=BEAM, accepted=ACCEPTED)


def test_version_4_1_leaves_pre_coverage_out_in_its_own_folder(found, tmp_path):
    _data, space, _result = found
    assert all(c.feature != "pre_coverage" for sp in space.values() for c in sp.conds)
    assert any(c.feature == "pre_coverage" for sp in d.spaces(d.seal(planted())).values() for c in sp.conds)  # v3 keeps it
    st = d4.settings()
    assert "pre_coverage" in st["left_out"] and st["version"] == "outlook-discovery 4.1" and "frozen" in st["conditions_frozen"]
    assert d4.discovery_dir(tmp_path).name == "v4.1"
    assert d4.RUNS_ONCE in json.dumps(["walk-forward 2022-2024, second look (step 4 of model 4)",
                                       "new-family discovery stage 3 (second look)"])  # the a5434c3f pre-commit's list


def test_stage_3_refuses_a_stored_stage_2_of_another_version(tmp_path):
    data = planted()
    out = tmp_path / "disc4"
    s2 = d4.discover(data, out, 0, 7, beam=BEAM, accepted=ACCEPTED)
    stored = json.loads((out / "stage2.json").read_text())
    (out / "stage2.json").write_text(json.dumps({**stored, "version": "outlook-discovery 4"}))
    pc = tmp_path / "precommit.json"
    pc.write_text(json.dumps({"model_version": m4.MODEL_VERSION, "inputs": data.inputs, "runs_once_on_this_hash": [d4.RUNS_ONCE]}))
    with pytest.raises(SystemExit, match="outlook-discovery 4, this code"):
        d4.validate(data, out, pc, s2["stage2_sha256"], 0, 1, beam=BEAM, accepted=ACCEPTED)
