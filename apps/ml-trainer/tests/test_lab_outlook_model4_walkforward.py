"""outlook-model 4, step 4: the walk-forward on 2022-2024 as a second look (reading 55)."""

from __future__ import annotations

import functools
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))

import test_lab_outlook_model4 as t4
from test_lab_outlook_discovery import synth
from test_lab_outlook_model4 import ACCEPTED

from lab import outlook_discovery as d
from lab import outlook_model as m
from lab import outlook_model4 as m4

KEYS = ["spx-co-close", "spx-oc-close", "ndx-cc-preopen"]
SMALL = {"C_GRID": (0.03, 0.3), "LGBM_GRID": ({"n_estimators": 60, "learning_rate": 0.05, "min_child_samples": 50},),
         "SHRINK_GRID": (0.5, 0.75, 1.0)}


@pytest.fixture(autouse=True)
def small(monkeypatch):
    for k, v in SMALL.items():
        monkeypatch.setattr(m, k, v)


def _made(tmp: Path, until: str = "2024-12-31"):
    """Discovery v3's stage 2 on table v1, model 4's pre-commit on v2 (written and read back as JSON)."""
    with pytest.MonkeyPatch.context() as mp:
        for k, v in SMALL.items():
            mp.setattr(m, k, v)
        mp.setattr(t4, "synth", functools.partial(synth, until=until))
        v1, data = t4.synth4()
        stage2 = d.discover(v1, tmp / "disc", 0, 7, beam=100)
        pc, report = m4.precommit(data, stage2, v1.inputs, ("c0ffee", True), beam=100, keys=KEYS, accepted=ACCEPTED)
        path, sha = m.write(tmp / "model", pc, report)
    return data, json.loads(path.read_bytes()), sha, stage2


@pytest.fixture(scope="module")
def made(tmp_path_factory):
    return _made(tmp_path_factory.mktemp("wf4"))


@pytest.fixture(scope="module")
def ran(made):
    data, pc, sha, stage2 = made
    with pytest.MonkeyPatch.context() as mp:
        for k, v in SMALL.items():
            mp.setattr(m, k, v)
        return m4.walk_forward(data, pc, sha, stage2, None, beam=100, keys=KEYS, accepted=ACCEPTED)


def _rows(days, key, name):
    return [i for i in range(len(days["date"])) if days["series"][i] == key and days["candidate"][i] == name]


def test_the_second_look_is_judged_with_model_4s_bar_and_baselines(made, ran):
    _data, pc, sha, _ = made
    doc, _days, _models = ran
    assert doc["model_version"] == "outlook-model 4" and doc["precommit_sha256"] == sha
    assert doc["label"] == "second look — indicative" and doc["section8"]["diebold_mariano"]["pass_t"] == 2.5
    assert doc["setups"]["source"].startswith("none")
    for key in KEYS:
        s = doc["series"][key]
        assert s["champion"] == pc["series"][key]["champion"]
        assert abs(s["cv_parity"] - pc["series"][key]["cv_log_loss"][s["champion"]]) <= 1e-6
        assert s["result"] in (m4.SECTION8["pass_means"], "did not pass its second look")
        c8 = s["candidates"][s["champion"]]["section8"]
        # The after-hours move alone is a log-loss baseline for evening close-to-close and overnight only.
        assert ("afterhours" in c8["baseline_log_loss"]) == (key == "spx-co-close")
        assert ("premarket" in c8["baseline_log_loss"]) == (key == "ndx-cc-preopen")
    # A DM t between 2 and 2.5 cannot pass here (model 3's bar would).
    for key in KEYS:
        for c in doc["series"][key]["candidates"].values():
            s8 = c["section8"]
            if s8["dm_t"] is not None and 2.0 <= s8["dm_t"] < 2.5:
                assert not s8["checks"]["brier_skill"]


def test_the_daily_rows_hold_the_after_hours_baseline_and_recompute_section_8(ran):
    doc, days, _models = ran
    table = m.days_table(days)
    cols = table.column_names
    assert cols[cols.index("premarket_p") + 1] == "afterhours_p" and len(cols) == len(m.DAY_COLUMNS) + 1
    for key in KEYS:
        for name, c in doc["series"][key]["candidates"].items():
            sel = _rows(days, key, name)
            ah = [days["afterhours_p"][i] for i in sel]
            assert all(v is not None for v in ah) if key == "spx-co-close" else all(v is None for v in ah)
            p = m.clip(np.array([days["p"][i] for i in sel]))
            y = np.array([days["y"][i] for i in sel], float)
            assert len(sel) == c["section8"]["days"] and abs(m.log_loss(p, y) - c["section8"]["log_loss"]) < 1e-6
            if key == "spx-co-close":
                assert abs(m.log_loss(m.clip(np.array(ah, float)), y) - c["section8"]["baseline_log_loss"]["afterhours"]) < 1e-6


def test_the_owners_additions_beside_section_8(ran):
    doc, days, _models = ran
    co = doc["series"]["spx-co-close"]
    a = co["afterhours_baseline_vs_base"]
    assert set(a["by_year"]) == {2022, 2023, 2024} and len(a["interval"]) == 2 and a["dm_t"] is not None
    sel = _rows(days, "spx-co-close", co["champion"])
    y = np.array([days["y"][i] for i in sel], float)
    ah = np.array([days["afterhours_p"][i] for i in sel], float)
    base = np.array([days["base_p"][i] for i in sel], float)
    assert a["mean"] == pytest.approx(float((m.daily_log_loss(ah, y) - m.daily_log_loss(base, y)).mean()), abs=1e-6)
    assert "afterhours_baseline_vs_base" not in doc["series"]["spx-oc-close"]
    assert "afterhours_baseline_vs_base" not in doc["series"]["ndx-cc-preopen"]
    # Confident days for the overnight series, every candidate, recomputed from the rows.
    assert set(co["confident_days"]) == set(co["candidates"])
    for name, c in co["confident_days"].items():
        rows = _rows(days, "spx-co-close", name)
        p = m.clip(np.array([days["p"][i] for i in rows]))
        yy = np.array([days["y"][i] for i in rows], float)
        hi = p >= 0.65
        assert c["high"]["days"] == int(hi.sum()) and c["low"]["days"] == int((p <= 0.35).sum())
        if hi.any():
            assert c["high"]["up_share"] == pytest.approx(float(yy[hi].mean()), abs=1e-4)
        assert sum(v["days"] for v in c["high"]["by_year"].values()) == c["high"]["days"]
    assert "confident_days" not in doc["series"]["spx-oc-close"]


def test_confident_days():
    p = np.array([0.7, 0.66, 0.5, 0.3, 0.2, 0.65])
    y = np.array([1, 0, 1, 0, 1, 1], float)
    c = m4.confident_days(p, y, np.array([2022, 2023, 2023, 2024, 2024, 2022]))
    assert c["high"] == {"days": 3, "mean_forecast": pytest.approx(0.67, abs=1e-4), "up_share": pytest.approx(2 / 3, abs=1e-4),
                         "by_year": {2022: {"days": 2, "mean_forecast": 0.675, "up_share": 1.0},
                                     2023: {"days": 1, "mean_forecast": 0.66, "up_share": 0.0},
                                     2024: {"days": 0, "mean_forecast": None, "up_share": None}}}
    assert c["low"]["days"] == 2 and c["low"]["up_share"] == 0.5


def test_a_year_never_reads_a_later_years_label(made, ran):
    data, pc, sha, stage2 = made
    a = ran[0]
    b = m4.walk_forward(_flip(data, "2024-01-01"), pc, sha, stage2, None, beam=100, keys=KEYS, accepted=ACCEPTED)[0]
    for key in KEYS:
        for name, c in a["series"][key]["candidates"].items():
            ya, yb = c["section8"]["by_year"], b["series"][key]["candidates"][name]["section8"]["by_year"]
            assert ya[2022] == yb[2022] and ya[2023] == yb[2023], (key, name)


def _flip(data, day):
    cut = np.datetime64(day)
    return d.Data({i: d.Frame(f.days, f.X, {k: np.where(f.days >= cut, -v, v) for k, v in f.labels.items()}, f.history_rows)
                   for i, f in data.frames.items()}, data.columns, data.inputs)


def test_the_holdout_labels_never_reach_the_second_look(tmp_path):
    data, pc, sha, stage2 = _made(tmp_path, until="2025-07-01")
    out = []
    for k, dd in enumerate((data, _flip(data, "2025-01-02"))):
        doc, days, models = m4.walk_forward(dd, pc, sha, stage2, None, beam=100, keys=["spx-co-close"], accepted=ACCEPTED)
        (tmp_path / f"out{k}").mkdir()
        files = m4.wf_write(tmp_path / f"out{k}", sha, doc, days, models)
        out.append({k: v["file_sha256"] for k, v in files.items()})
        assert not any(str(v).startswith("2025") for v in days["date"])
    assert out[0] == out[1]


def test_it_refuses_anything_the_pre_commit_does_not_name(made):
    data, pc, sha, stage2 = made
    flags_for = m.flag_source(data, pc, 100)
    bad = [
        ({**pc, "model_version": "outlook-model 3"}, sha, stage2, None, ACCEPTED, "model_version"),
        ({**pc, "settings": {**pc["settings"], "C_grid": [1.0]}}, sha, stage2, None, ACCEPTED, "settings"),
        ({**pc, "walk_forward": {**pc["walk_forward"], "years": [2022]}}, sha, stage2, None, ACCEPTED, "walk_forward"),
        ({**pc, "runs_once_on_this_hash": []}, sha, stage2, None, ACCEPTED, "does not list"),
        (pc, sha, stage2, None, {"features_sha256": "f" * 64}, "accepted"),
        ({**pc, "inputs": {**pc["inputs"], "history_sha256": "0" * 64}}, sha, stage2, None, ACCEPTED, "feature files"),
        (pc, sha, {**stage2, "stage2_sha256": "1" * 64}, None, ACCEPTED, "stage-2 hash"),
        (pc, sha, stage2, {"precommit_sha256": "2" * 64}, ACCEPTED, "not run under this pre-commit"),
    ]
    for p, s, st2, setups, acc, match in bad:
        with pytest.raises(SystemExit, match=match):
            m4.walk_forward_prepare(data, p, s, st2, setups, flags_for, KEYS, acc)
    other = json.loads(json.dumps(pc))
    other["series"]["spx-co-close"]["columns"] = other["series"]["spx-co-close"]["columns"][:-1]
    with pytest.raises(SystemExit, match="columns"):
        m4.walk_forward_prepare(data, other, sha, stage2, None, flags_for, ["spx-co-close"], ACCEPTED)


def test_pre_open_series_use_the_families_their_entry_chose():
    assert m4.series_families({"preopen_afterhours": {"chosen": "with the after-hours family"}}) is m4.PREOPEN_WITH_AFTERHOURS
    assert m4.series_families({"preopen_afterhours": {"chosen": "without the after-hours family"}}) is m4.MODEL_FAMILIES
    assert m4.series_families({}) is m4.MODEL_FAMILIES


def test_both_hash_kinds_are_logged_and_the_copy_is_checked(made, ran, tmp_path):
    _data, _pc, sha, _ = made
    doc, days, models = ran
    out = tmp_path / "model"
    out.mkdir()
    files = m4.wf_write(out, sha, doc, days, models)
    for name in ("result", "models"):
        body = (out / files[name]["file"]).read_bytes()
        assert files[name]["file_sha256"] == hashlib.sha256(body).hexdigest()
        canon = json.dumps(json.loads(body), sort_keys=True, separators=(",", ":")).encode()
        assert files[name]["canonical_sha256"] == hashlib.sha256(canon).hexdigest() != files[name]["file_sha256"]
    assert files["days"]["canonical_sha256"] is None and files["days"]["rows"] == len(days["date"])
    sums = m4.copy_out(out, files, tmp_path / "ml_store" / "outlook_model4")
    lines = sums.read_text().split("\n")
    assert len([x for x in lines if x]) == 3
    for x in filter(None, lines):
        h, f = x.split("  ")
        assert hashlib.sha256((sums.parent / f).read_bytes()).hexdigest() == h
    # The ledger refuses a second run (model 3's rule, this version's ledger).
    ledger = out / "walk_forward_ledger.jsonl"
    m.log(ledger, {"event": "result", "precommit_sha256": sha, "files": files})
    with pytest.raises(SystemExit, match="already ran"):
        m.wf_ledger_start(ledger, sha, "c0ffee", m.wf_outputs(tmp_path / "elsewhere", sha))


def test_model_3s_step_4_is_unchanged_by_the_shared_code():
    assert m.day_columns() == m.DAY_COLUMNS
    assert m4.DAY_BASELINES[:-1] == m.DAY_BASELINES and m4.DAY_BASELINES[-1] == ("afterhours", "afterhours_p")


def test_setups_come_from_a_new_family_stage_3_under_this_pre_commit(made):
    data, pc, sha, stage2 = made
    rule = {"conditions": [{"feature": "ah_move_traded", "op": "ge", "q": 0.7, "cut": 0.5, "family": "afterhours"}],
            "direction": "up", "validate": {"established": True}}
    setups = {"version": "outlook-discovery 4", "precommit_sha256": sha, "stage2_sha256": "s" * 64,
              "result": {"targets": {"spx-co-close": {"stage3_rules": [rule]}}}}
    doc, days, _ = m4.walk_forward(data, pc, sha, stage2, setups, beam=100, keys=["spx-co-close"], accepted=ACCEPTED)
    assert doc["setups"]["source"].startswith("new-family discovery stage 3")
    s = doc["series"]["spx-co-close"]
    fired = [days["setup"][i] for i in _rows(days, "spx-co-close", s["champion"])]
    assert set(fired) == {0, 1}
    assert s["candidates"][s["champion"]]["section8"]["tiers_with_setups_note"].startswith("in-sample")
