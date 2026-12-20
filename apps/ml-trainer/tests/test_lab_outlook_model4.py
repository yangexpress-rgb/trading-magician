"""outlook-model 4: the pre-commit on feature table v2 (after-hours and sentiment families)."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))

from test_lab_outlook_discovery import synth

from lab import outlook_discovery as d
from lab import outlook_model as m
from lab import outlook_model4 as m4

ACCEPTED = {"feature_version": "test v2", "features_sha256": "a" * 64}
NEW = {
    "ah_move": ("afterhours", "close"), "ah_move_traded": ("afterhours", "close"), "ah_coverage": ("afterhours", "close"),
    "ah_dispersion": ("afterhours", "close"), "ah_earn_weight_confirmed": ("afterhours", "close"),
    "sent_skew": ("sentiment", "preopen"), "sent_vx_ratio_prev": ("sentiment", "close"),
}


@pytest.fixture
def small(monkeypatch):
    monkeypatch.setattr(m, "C_GRID", (0.03, 0.3))
    monkeypatch.setattr(m, "LGBM_GRID", ({"n_estimators": 60, "learning_rate": 0.05, "min_child_samples": 50},))
    monkeypatch.setattr(m, "SHRINK_GRID", (0.5, 0.75, 1.0))


def synth4(seed: int = 3):
    """``synth`` (table v1) with the version 2 columns: the after-hours move points to the overnight
    label; coverage rises year by year (a possible year proxy); the confirmed-only column is noise."""
    v1 = synth()
    rng = np.random.default_rng(seed)
    frames = {}
    for i, f in v1.frames.items():
        D = len(f.days)
        X = dict(f.X)
        co = np.nan_to_num(f.labels["co"])
        X["ah_move_traded"] = 0.8 * np.sign(co) + rng.normal(size=D)
        X["ah_move"] = X["ah_move_traded"] * 0.7 + rng.normal(0, 0.1, D)
        X["ah_coverage"] = 0.5 + 0.04 * (f.years - 2016) + rng.normal(0, 0.02, D)
        X["ah_dispersion"] = rng.normal(size=D)
        X["ah_earn_weight_confirmed"] = rng.normal(size=D)
        X["sent_skew"] = rng.normal(size=D)
        X["sent_vx_ratio_prev"] = rng.normal(size=D)
        for n in NEW:
            X[n][: f.history_rows] = np.nan
        frames[i] = d.Frame(f.days, X, f.labels, f.history_rows)
    return v1, d.Data(frames, {**v1.columns, **NEW}, dict(ACCEPTED))


def _run(data, stage2, v1, keys, **kw):
    return m4.precommit(data, stage2, v1.inputs, ("c0ffee", True), beam=100, keys=keys, accepted=ACCEPTED, **kw)


@pytest.fixture
def made(small, tmp_path):
    v1, data = synth4()
    stage2 = d.discover(v1, tmp_path / "disc", 0, 7, beam=100)
    pc, report = _run(data, stage2, v1, ["spx-co-close", "spx-oc-close", "ndx-cc-preopen"])
    return v1, data, stage2, pc, report


def test_the_precommit_never_reads_a_label_of_2022_or_later(small, tmp_path):
    v1, data = synth4()
    stage2 = d.discover(v1, tmp_path / "disc", 0, 7, beam=100)
    keys = ["spx-co-close", "ndx-cc-preopen"]
    a, ra = _run(data, stage2, v1, keys)
    cut = np.datetime64("2022-01-01")
    flipped = d.Data({i: d.Frame(f.days, f.X, {k: np.where(f.days >= cut, -v, v) for k, v in f.labels.items()}, f.history_rows)
                      for i, f in data.frames.items()}, data.columns, data.inputs)
    b, rb = _run(flipped, stage2, v1, keys)
    assert m.canonical(a) == m.canonical(b) and m.canonical(ra) == m.canonical(rb)
    c, _ = _run(data, stage2, v1, keys)
    assert m.canonical(a) == m.canonical(c)
    path, sha = m.write(tmp_path / "model", a, ra)
    assert path.name == f"precommit-{sha[:12]}.json" and json.loads(path.read_text())["model_version"] == "outlook-model 4"


def test_the_precommit_refuses_another_table_or_discovery(small, tmp_path):
    v1, data = synth4()
    stage2 = d.discover(v1, tmp_path / "disc", 0, 7, beam=100)
    with pytest.raises(SystemExit, match="accepted"):
        m4.precommit(data, stage2, v1.inputs, ("c", True), keys=["spx-co-close"])  # the real accepted sha
    with pytest.raises(SystemExit, match="table v1"):
        _run(data, stage2, d.Data(v1.frames, v1.columns, {**v1.inputs, "features_sha256": "0" * 64}), ["spx-co-close"])
    no_ah = d.Data(data.frames, {k: v for k, v in data.columns.items() if k != "ah_move_traded"}, data.inputs)
    with pytest.raises(SystemExit, match="version 2"):
        _run(no_ah, stage2, v1, ["spx-co-close"])


def test_columns_by_snapshot_and_the_pre_open_after_hours_choice(made):
    _, _, _, pc, report = made
    ev = pc["series"]["spx-co-close"]["columns"]
    assert {"ah_move", "ah_move_traded", "ah_coverage", "ah_dispersion", "sent_vx_ratio_prev"} <= set(ev)
    # An evening model never reads a pre-open column, and the confirmed-only column is a report row.
    assert "sent_skew" not in ev and "pre_move" not in ev and "ah_earn_weight_confirmed" not in ev
    pre = pc["series"]["ndx-cc-preopen"]
    choice = pre["preopen_afterhours"]
    assert choice["chosen"] in ("with the after-hours family", "without the after-hours family")
    with_ah = choice["chosen"].startswith("with ")
    assert ("ah_move" in pre["columns"]) == with_ah and "sent_skew" in pre["columns"]
    assert with_ah == (choice["with"]["log_loss"] < choice["without"]["log_loss"] - m.TIE)
    assert pre["columns"] == report["ndx-cc-preopen"]["columns"]
    assert ("ndx-cc-preopen:without_afterhours" if with_ah else "ndx-cc-preopen:with_afterhours") in report


def test_the_after_hours_baseline_judges_evening_cc_and_co_only(made):
    _, data, _, pc, _ = made
    co, oc, pre = (pc["series"][k] for k in ("spx-co-close", "spx-oc-close", "ndx-cc-preopen"))
    assert "afterhours" in co["baseline_log_loss"] and "afterhours" in co["vs_baselines"]
    assert "afterhours" not in oc["baseline_log_loss"] and "afterhours" not in pre["baseline_log_loss"]
    assert co["required_baselines"] == ["base", "yesterday", "vix", "afterhours"] and set(co["cv_beats"]) == set(co["required_baselines"])
    assert pre["required_baselines"] == ["base", "yesterday", "vix", "premarket"]
    # The planted after-hours signal: the baseline beats the base rate on overnight.
    assert co["afterhours_baseline_beats_base_cv"] is True and co["baseline_log_loss"]["afterhours"] < co["baseline_log_loss"]["base"]
    assert "afterhours_baseline_vs_base" not in oc
    # It reads ah_move_traded alone: changing every other column leaves it unchanged.
    s = m4.build(d.seal(data), "spx", "co", "close")
    fit, rows = m.train_rows(s, (2016, 2017, 2018)), np.flatnonzero(s.years == 2019)
    a = m.baselines(s, fit, rows)["afterhours"]
    s.X[:] = 0
    assert np.array_equal(a, m.baselines(s, fit, rows)["afterhours"])
    s.raw["ah_move_traded"] = s.raw["ah_move_traded"] * 2
    assert np.allclose(a, m.baselines(s, fit, rows)["afterhours"], atol=1e-6)  # a logistic: rescaling the input leaves p
    s.raw["ah_move_traded"][rows[:5]] = np.nan
    b = m.baselines(s, fit, rows)
    assert np.allclose(b["afterhours"][:5], b["base"][:5])  # missing: the base rate


def test_new_family_and_coverage_reports(made):
    _, _, _, pc, report = made
    co = pc["series"]["spx-co-close"]
    assert set(co["new_families"]) == {"afterhours", "sentiment"}
    for e in co["new_families"].values():
        assert len(e["interval"]) == 2 and e["log_loss_with"] is not None
    r = report["spx-co-close"]
    assert "ah_move_traded" in r["new_families"]["afterhours"]["columns"] and r["new_families"]["sentiment"]["columns"] == ["sent_vx_ratio_prev"]
    cov = r["ah_coverage"]
    assert set(cov["by_year"]) == set(co["champion_folds"]) and set(cov["median_by_year"]) >= {2016, 2021}
    assert cov["median_by_year"][2021] > cov["median_by_year"][2016]
    assert co["ah_coverage_used_by_champion"] == cov["used_by_champion"]
    assert ("reads ah_coverage" in co["champion_in_words"]) == cov["used_by_champion"]
    for row in cov["by_year"].values():
        assert "partial_effect" in row and isinstance(row["used"], bool)
        assert ("coef_standardised" in row) == co["champion"].startswith("logistic")
    oc = pc["series"]["spx-oc-close"]
    assert "ah_coverage_used_by_champion" in oc  # the evening oc model reads the family too
    pre = pc["series"]["ndx-cc-preopen"]
    assert ("afterhours" in pre["new_families"]) == pre["preopen_afterhours"]["chosen"].startswith("with ")
    assert "sentiment" in pre["new_families"]


def test_the_hash_covers_the_table_the_rules_and_model_3s_settings(made):
    _, data, _, pc, _ = made
    st = pc["settings"]
    assert pc["inputs"] == data.inputs and pc["accepted_table"] == ACCEPTED
    assert pc["afterhours_data"]["rule_version"] == "large-move 2" and "closing" in pc["afterhours_data"]["closing_print_rule"]
    assert st["feature_table"]["features_sha256"] == m4.ACCEPTED_TABLE["features_sha256"]
    assert st["carried_from"]["precommit_sha256"].startswith("59d034e8")
    s3 = m.settings()
    # Every model 3 setting is either carried over unchanged or listed as changed.
    assert set(st["carried_over_from_model_3"]) | set(st["changed_from_model_3"]) == set(s3)
    assert {"C_grid", "lightgbm", "calibrations", "shrink_grid", "fold", "champion_rule"} & set(st["carried_over_from_model_3"]) == {
        "lightgbm", "calibrations", "shrink_grid", "fold", "champion_rule"}
    assert {"version", "families", "columns_by", "flags"} <= set(st["changed_from_model_3"])
    for k in st["carried_over_from_model_3"]:
        assert m.canonical(st[k]) == m.canonical(s3[k])


def test_the_second_look_and_the_live_bar():
    w = m4.walk_forward_spec()
    assert w["section8"]["diebold_mariano"]["pass_t"] == 2.5 and m.SECTION8["diebold_mariano"]["pass_t"] == 2.0
    assert w["label"] == "second look — indicative" and "candidate — live check" in w["result_means"]
    assert w["live_pass"]["days"] == 250 and "2025-01-02" in w["labels"]
    # Section 8 with model 4's rules: a DM t between 2 and 2.5 passes model 3's Brier-skill check only.
    rng = np.random.default_rng(5)
    days = np.arange(np.datetime64("2022-01-03"), np.datetime64("2025-01-01"))
    days = days[np.is_busday(days)]
    for seed in range(40):
        rng = np.random.default_rng(seed)
        q = np.clip(0.53 + rng.normal(0, 0.03, len(days)), 0.02, 0.98)
        y = (rng.uniform(size=len(days)) < q).astype(float)
        base = {"base": np.full(len(days), 0.53)}
        t3 = m.section8(q, y, days, base)
        t4 = m.section8(q, y, days, base, rules=m4.SECTION8)
        if t3["dm_t"] is not None and 2.0 <= t3["dm_t"] < 2.5:
            assert t3["checks"]["brier_skill"] and not t4["checks"]["brier_skill"]
            break
    else:
        pytest.skip("no draw landed between 2 and 2.5")


def test_model_3_never_reads_the_new_columns():
    _, data = synth4()
    s = m.build_series(d.seal(data), "spx", "co", "close")
    assert not any(c.startswith(("ah_", "sent_")) for c in s.columns) and "ah_move_traded" not in s.raw
    fit, rows = m.train_rows(s, (2016, 2017)), np.flatnonzero(s.years == 2018)
    assert set(m.baselines(s, fit, rows)) == {"base", "yesterday", "vix"}
