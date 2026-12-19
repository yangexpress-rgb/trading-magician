"""Index outlook Phase 2 step 3: cross-validation, calibration, the champion and the pre-commit."""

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

KEYS = ["spx-cc-close", "ndx-cc-preopen"]


@pytest.fixture
def small(monkeypatch):
    """Smaller grids so a pre-commit over two series runs in seconds."""
    monkeypatch.setattr(m, "C_GRID", (0.03, 0.3))
    monkeypatch.setattr(m, "LGBM_GRID", ({"n_estimators": 60, "learning_rate": 0.05, "min_child_samples": 50},))
    monkeypatch.setattr(m, "SHRINK_GRID", (0.5, 0.75, 1.0))


def _stage2(data, tmp_path):
    return d.discover(data, tmp_path / "disc", 0, 7, beam=100)


def _flip_from(data, day):
    cut = np.datetime64(day)
    frames = {i: d.Frame(f.days, f.X, {k: np.where(f.days >= cut, -v, v) for k, v in f.labels.items()}, f.history_rows)
              for i, f in data.frames.items()}
    return d.Data(frames, data.columns, data.inputs)


def test_the_precommit_never_reads_a_label_of_2022_or_later(small, tmp_path):
    data = synth()
    stage2 = _stage2(data, tmp_path)
    a, ra = m.precommit(data, stage2, ("c0ffee", True), beam=100, keys=KEYS)
    b, rb = m.precommit(_flip_from(data, "2022-01-01"), stage2, ("c0ffee", True), beam=100, keys=KEYS)
    assert m.canonical(a) == m.canonical(b) and m.canonical(ra) == m.canonical(rb)
    # Same inputs, same pre-commit, same hash: a rerun reproduces it.
    c, _ = m.precommit(data, stage2, ("c0ffee", True), beam=100, keys=KEYS)
    assert m.canonical(a) == m.canonical(c)
    assert a["discovery_stage2_sha256"] == stage2["stage2_sha256"] and a["inputs"] == data.inputs
    path, sha = m.write(tmp_path / "model", a, ra)
    assert path.name == f"precommit-{sha[:12]}.json" and json.loads(path.read_text())["series"].keys() == set(KEYS)


def test_the_precommit_refuses_a_stage_2_of_other_inputs(small, tmp_path):
    data = synth()
    stage2 = _stage2(data, tmp_path)
    with pytest.raises(SystemExit):
        m.precommit(data, {**stage2, "inputs": {**data.inputs, "features_sha256": "0" * 64}}, ("c", True), keys=KEYS)
    with pytest.raises(SystemExit):
        m.precommit(data, {**stage2, "version": "outlook-discovery 2"}, ("c", True), keys=KEYS)


def test_the_champion_and_the_choices_per_series(small, tmp_path):
    data = synth()
    pc, report = m.precommit(data, _stage2(data, tmp_path), ("c0ffee", True), beam=100, keys=KEYS)
    s = pc["series"]["spx-cc-close"]
    assert [f["validate"] for f in s["folds"]] == [2018, 2019, 2020, 2021]
    assert s["flag_folds"] == [2019, 2020, 2021] == s["champion_folds"]
    assert set(s["cv_log_loss"]) == {"logistic", "lightgbm", "logistic+flags", "lightgbm+flags"}
    assert s["champion"] in s["cv_log_loss"] and len(s["shadow"]) == 3
    best = min(s["cv_log_loss"].values())
    assert s["cv_log_loss"][s["champion"]] <= best + m.TIE
    # The planted rule (own_a low and own_b high: 90% up) gives the models an edge on the base rate.
    assert s["cv_log_loss"][s["champion"]] < s["baseline_log_loss"]["base"]
    for t in s["types"].values():
        assert t["calibration"] in m.CALIBRATIONS
    r = report["spx-cc-close"]
    assert set(r["flags_by_confirm_year"]) == {2017, 2018, 2019, 2020}
    assert all(len(v) <= d.FLAG_CAP for v in r["flags_by_confirm_year"].values())
    # Walk-forward 2022's flags are discovery's own first 10 stage-3 rules, named, not searched again.
    assert len(s["walk_forward_2022_flags"]) <= d.FLAG_CAP
    p = pc["series"]["ndx-cc-preopen"]
    assert "premarket" in p["baseline_log_loss"] and "premarket" not in s["baseline_log_loss"]
    assert "earnings_variants" in r["types"]["logistic"] or "earnings_variants" in report["ndx-cc-preopen"]["types"]["logistic"]


def test_a_validation_years_labels_never_reach_its_own_predictions():
    data = d.seal(synth())
    s = m.build_series(data, "spx", "oc", "close")
    fs = [f for f in m.folds(set(s.years.tolist())) if f.validate == 2020]
    a = m.fold_predictions(s, fs, "logistic", 0.1)
    s.y[s.years == 2020] = 1 - s.y[s.years == 2020]
    b = m.fold_predictions(s, fs, "logistic", 0.1)
    assert np.array_equal(a[0].val_p, b[0].val_p) and np.array_equal(a[0].cal_p, b[0].cal_p)
    # The nested flag search confirmed in 2019 never reads 2020.
    flipped = _flip_from(data, "2020-01-01")
    assert m.nested_flags(data, 2019, beam=100) == m.nested_flags(flipped, 2019, beam=100)


def test_an_evening_model_never_reads_a_pre_open_column():
    data = synth()
    cols = m.model_columns(data.columns, "close")
    assert not any(data.columns[c][1] == "preopen" for c in cols)
    assert {"pre_move", "earn_weight"} <= set(m.model_columns(data.columns, "preopen"))
    scrambled = d.Data({i: d.Frame(f.days, {k: (np.random.default_rng(0).permutation(v) if data.columns[k][1] == "preopen" else v)
                                            for k, v in f.X.items()}, f.labels, f.history_rows) for i, f in data.frames.items()},
                       data.columns, data.inputs)
    a = m.build_series(d.seal(data), "spx", "cc", "close")
    b = m.build_series(d.seal(scrambled), "spx", "cc", "close")
    assert np.array_equal(a.X, b.X, equal_nan=True)
    fs = m.folds(set(a.years.tolist()))[:1]
    assert np.array_equal(m.fold_predictions(a, fs, "logistic", 0.1)[0].val_p, m.fold_predictions(b, fs, "logistic", 0.1)[0].val_p)


def test_labels_left_out_variants_and_flags_never_enter_a_main_model():
    data = synth()
    for snap in ("close", "preopen"):
        cols = m.model_columns(data.columns, snap)
        assert not any(c.startswith("label_") for c in cols)
        assert not set(cols) & set(d.LEFT_OUT)
        assert "setup_washout" in cols  # the named setups are features (section 6a)
    s = m.build_series(d.seal(data), "spx", "cc", "close")
    assert s.X.shape[1] == len(s.columns)


def test_folds_purge_and_pre_open_years():
    fs = m.folds(set(range(2016, 2025)))
    assert [(f.validate, f.calibrate, f.fit_a[-1], f.fit_b[-1]) for f in fs] == [(v, v - 1, v - 2, v - 1) for v in (2018, 2019, 2020, 2021)]
    # Pre-open with coverage from 2018 only: the first fold is 2020.
    assert [f.validate for f in m.folds({2018, 2019, 2020, 2021})] == [2020, 2021]
    assert [f.validate for f in m.flag_folds(fs, lambda c: True)] == [2019, 2020, 2021]
    assert [f.validate for f in m.flag_folds(m.folds({2018, 2019, 2020, 2021}), lambda c: c > 2018)] == [2021]
    s = m.build_series(d.seal(synth()), "spx", "cc", "close")
    r = m.train_rows(s, (2016, 2017))
    every = np.flatnonzero(np.isin(s.years, (2016, 2017)))
    assert len(r) == len(every) - m.PURGE_DAYS and s.days[r[-1]] < s.days[every[-1]]


def test_the_pre_market_move_of_no_reporter_is_zero():
    data = synth()
    f = data.frames["spx"]
    f.X["earn_weight"] = np.where(np.arange(len(f.days)) % 3 == 0, 0.0, np.abs(f.X["earn_weight"]))
    f.X["earn_pre_move"] = np.where(f.X["earn_weight"] > 0, f.X["pre_move"], np.nan)  # no reporter: missing in the table
    data.columns["earn_pre_move"] = ("earnings", "preopen")
    rows = np.flatnonzero(np.arange(len(f.days)) >= f.history_rows)
    X = m.matrix(f, rows, ["earn_weight", "earn_pre_move"])
    zero = X[:, 0] == 0
    assert (X[zero, 1] == 0).all()
    # A missing weight (no earnings data) keeps the move missing; reporters keep their move.
    assert np.isnan(X[np.isnan(X[:, 0]), 1]).all()
    rep = X[:, 0] > 0
    assert np.array_equal(X[rep, 1], f.X["pre_move"][rows][rep], equal_nan=True)


def test_a_restored_model_gives_the_same_probabilities():
    rng = np.random.default_rng(3)
    X = rng.normal(size=(600, 6))
    X[rng.uniform(size=X.shape) < 0.1] = np.nan
    y = (np.nan_to_num(X[:, 0]) + rng.normal(size=600) > 0).astype(float)
    for kind, h in (("logistic", 0.1), ("lightgbm", m.LGBM_GRID[0])):
        fit = m.fit_model(kind, X, y, h)
        back = m.restore(json.loads(json.dumps(fit.to_dict())))
        assert np.array_equal(fit.p(X), back.p(X)), kind
    # The logistic's imputation and scale come from its fit rows only.
    lin = m.fit_logistic(X[:300], y[:300], 0.1)
    assert np.allclose(lin.median, np.nanmedian(X[:300], 0))


def test_the_calibrators_fix_an_overconfident_model():
    rng = np.random.default_rng(5)
    true = rng.uniform(0.3, 0.7, 4000)
    y = (rng.uniform(size=4000) < true).astype(float)
    over = 1 / (1 + np.exp(-3 * m.logit(true)))  # three times too confident
    raw = m.log_loss(over[2000:], y[2000:])
    for method in m.CALIBRATIONS:
        c = m.fit_calibrator(method, over[:2000], y[:2000])
        c = json.loads(json.dumps(c))
        assert m.log_loss(m.apply_calibrator(c, over[2000:]), y[2000:]) < raw - 0.005, method
    platt = m.fit_calibrator("platt_shrink", over[:2000], y[:2000])
    half = m.apply_calibrator(platt, over[2000:], 0.5)
    assert np.allclose(half - 0.5, 0.5 * (m.apply_calibrator(platt, over[2000:]) - 0.5), atol=1e-9)


def test_the_calibration_and_champion_rules():
    def res(ll, hi_gap, hi_days=30):
        t = {"high": {"gap": hi_gap, "counted": hi_days >= 20, "ok": hi_days < 20 or abs(hi_gap) <= 0.10},
             "low": {"gap": 0.0, "counted": False, "ok": True}}
        return {"log_loss": ll, "tails": t}

    # Lowest log loss wins among methods whose counted tails are within 10 points.
    assert m.choose_calibration({"platt_shrink": res(0.690, 0.02), "spline": res(0.680, 0.15), "isotonic": res(0.685, 0.05)})[0] == "isotonic"
    # A tie (within 0.0005) goes to the smaller tail gap, then the order Platt, spline, isotonic.
    assert m.choose_calibration({"platt_shrink": res(0.6900, 0.06), "spline": res(0.6898, 0.02), "isotonic": res(0.6950, 0.0)})[0] == "spline"
    assert m.choose_calibration({"platt_shrink": res(0.69, 0.02), "spline": res(0.69, 0.02), "isotonic": res(0.69, 0.02)})[0] == "platt_shrink"
    # No method keeps its tails: log loss alone, and it says so.
    choice, why = m.choose_calibration({"platt_shrink": res(0.69, 0.2), "spline": res(0.68, 0.3), "isotonic": res(0.70, 0.2)})
    assert choice == "spline" and "log loss alone" in why
    # Settings and the champion: the first entry within 0.0005 of the best.
    assert m.pick([0.6905, 0.6901, 0.6900]) == 1 and m.pick([0.69, 0.68, 0.6802]) == 1
    assert m.tier_of(np.array([0.70, 0.60, 0.50, 0.40, 0.30])).tolist() == ["strong", "lean", "no_edge", "lean", "strong"]
