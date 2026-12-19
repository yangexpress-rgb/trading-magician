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
    assert [f["validate"] for f in s["flag_folds"]] == [2019, 2020, 2021] == s["champion_folds"]
    # Calibration on every earlier out-of-sample year (owner's review of PR 721), main from 2017, flags from 2018.
    cy = s["calibration_years"]
    assert cy["cv"]["main"] == {2018: [2017], 2019: [2017, 2018], 2020: [2017, 2018, 2019], 2021: [2017, 2018, 2019, 2020]}
    assert cy["cv"]["flags"] == {2019: [2018], 2020: [2018, 2019], 2021: [2018, 2019, 2020]}
    assert cy["walk_forward"]["main"][2022] == [2017, 2018, 2019, 2020, 2021] and cy["walk_forward"]["main"][2024][-1] == 2023
    assert cy["walk_forward"]["flags"][2022] == [2018, 2019, 2020, 2021] and cy["walk_forward"]["fit"][2023] == list(range(2016, 2023))
    assert pc["walk_forward"] == m.walk_forward_spec()
    assert set(s["vs_baselines"]) == set(s["baseline_log_loss"]) and isinstance(s["cv_beats_best_baseline"], bool)
    assert s["best_baseline"] in s["vs_baselines"] and len(s["vs_baselines"]["base"]["interval"]) == 2
    assert set(s["cv_log_loss"]) == {"logistic", "lightgbm", "logistic+flags", "lightgbm+flags"}
    assert s["champion"] in s["cv_log_loss"] and len(s["shadow"]) == 3
    best = min(s["cv_log_loss"].values())
    assert s["cv_log_loss"][s["champion"]] <= best + m.TIE
    # The planted rule (own_a low and own_b high: 90% up) gives the models an edge on the base rate.
    assert s["cv_log_loss"][s["champion"]] < s["baseline_log_loss"]["base"]
    for t in s["types"].values():
        assert t["calibration"] in m.CALIBRATIONS
    # outlook-model 2 report fields: spread, no-model and too-flat flags, guards per candidate and fold.
    assert set(s["champion_spread"]) == {"sd", "outside_45_55", "outside_40_60"}
    assert isinstance(s["no_model"], bool) and isinstance(s["too_flat"], bool)
    assert ("too_flat_note" in s) == s["too_flat"] and ("no_model_note" in s) == s["no_model"]
    assert set(s["calibration_guards"]) == set(s["cv_log_loss"])
    assert all(set(g) == {"identity", "flat", "range_capped_days"} for g in s["calibration_guards"].values())
    assert set(pc["section8_simulation_reference"]) == {"0.03", "0.05", "0.08"}
    assert s["champion_in_words"].endswith(("in CV: yes", "in CV: no"))
    assert ("base rate (no model" in s["champion_in_words"]) == s["no_model"]
    if s["champion"].startswith("logistic"):
        assert set(s["champion_nonzero"]) == set(s["champion_folds"])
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
    assert fs[0].calibrate == (2017, 2018, 2019)
    a = m.oos_predictions(s, m.needed_years(fs), "logistic", 0.1)
    pa = m.calibrated(a, fs, "spline")[0]
    s.y[s.years == 2020] = 1 - s.y[s.years == 2020]
    b = m.oos_predictions(s, m.needed_years(fs), "logistic", 0.1)
    assert all(np.array_equal(a.p[u], b.p[u]) for u in a.p)
    assert np.array_equal(pa, m.calibrated(b, fs, "spline")[0])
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
    assert np.array_equal(m.oos_predictions(a, [2018], "logistic", 0.1).p[2018], m.oos_predictions(b, [2018], "logistic", 0.1).p[2018])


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
    assert [(f.validate, f.fit, f.calibrate) for f in fs] == [
        (v, tuple(range(2016, v)), tuple(range(2017, v))) for v in (2018, 2019, 2020, 2021)]
    # Pre-open with coverage from 2018 only: out-of-sample years from 2019, so the first fold is 2020.
    pre = m.folds({2018, 2019, 2020, 2021})
    assert [(f.validate, f.calibrate) for f in pre] == [(2020, (2019,)), (2021, (2019, 2020))]
    every = set(range(2016, 2022))
    ff = m.folds(every, flags_ok=m.flags_allowed(every, every))
    assert [(f.validate, f.calibrate) for f in ff] == [(2019, (2018,)), (2020, (2018, 2019)), (2021, (2018, 2019, 2020))]
    late = {2018, 2019, 2020, 2021}
    assert [f.validate for f in m.folds(late, flags_ok=m.flags_allowed(late, late))] == [2021]
    wf = m.folds(set(range(2016, 2025)), m.WALK_FORWARD_YEARS, last=2024)
    assert [(f.validate, f.calibrate[0], f.calibrate[-1], f.fit[-1]) for f in wf] == [(2022, 2017, 2021, 2021), (2023, 2017, 2022, 2022), (2024, 2017, 2023, 2023)]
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


def test_the_dm_statistic_and_the_month_block_interval():
    rng = np.random.default_rng(1)
    days = np.arange(np.datetime64("2019-01-01"), np.datetime64("2021-12-31"))
    days = days[np.is_busday(days)]
    y = (rng.uniform(size=len(days)) < 0.55).astype(float)
    good = np.where(y == 1, 0.60, 0.48)  # better than the flat 0.55 on every day
    flat = np.full(len(days), 0.55)
    c = m.compare(good, flat, y, days)
    assert c["mean"] < 0 and c["dm_t"] < -2 and c["interval"][1] < 0 and c["excludes_zero"]
    assert set(c["by_year"]) == {2019, 2020, 2021}
    same = m.compare(flat, flat, y, days)
    assert same["mean"] == 0 and same["dm_t"] is None
    # The lag rule and a hand check of the HAC t with no autocorrelation.
    assert m.hac_lag(750) == 6 and m.hac_lag(100) == 4
    d = rng.normal(0.1, 1, 5000)
    assert abs(m.dm_t(d) - d.mean() / (d.std() / np.sqrt(len(d)))) < 0.6
    # The same seed gives the same interval (the pre-commit's hash depends on it).
    assert m.block_interval(d[:500], days[:500]) == m.block_interval(d[:500], days[:500])


def test_section_8_on_a_good_and_a_flat_model():
    # A calibrated model passes (the "gap AND 2.58 SE" rules of outlook-model 2; the simulation test
    # below holds their false-fail and catch rates).
    rng = np.random.default_rng(1)
    days = np.arange(np.datetime64("2022-01-03"), np.datetime64("2024-12-31"))
    days = days[np.is_busday(days)]
    truth = rng.uniform(0.2, 0.8, len(days))
    y = (rng.uniform(size=len(days)) < truth).astype(float)
    base = {"base": np.full(len(days), 0.53), "yesterday": np.full(len(days), 0.53), "vix": np.full(len(days), 0.52)}
    good = m.section8(truth, y, days, base)
    assert good["passed"] and all(good["checks"].values()) and good["dm_t"] >= 2
    sl = good["calibration_slope"]
    assert 0.7 <= sl["slope"] <= 1.3 and sl["se"] > 0 and sl["interval"][0] < sl["slope"] < sl["interval"][1]
    assert set(good["by_year"]) == {2022, 2023, 2024}
    assert all({"gap", "se", "interval"} <= set(b) for b in good["buckets"])
    flat = m.section8(np.full(len(days), 0.53), y, days, base)
    assert not flat["passed"] and not flat["checks"]["brier_skill"] and flat["never_beyond_40_60"]
    assert flat["calibration_slope"]["slope"] is None and not flat["checks"]["calibration_slope"]
    over = m.section8(np.clip(0.5 + 3 * (truth - 0.5), 0.01, 0.99), y, days, base)
    assert not over["checks"]["calibration_slope"] and not over["checks"]["tails"]
    # Setups: a fired up setup makes the day Strong, or Mixed when the model says down (reading 9).
    st = np.zeros(len(days))
    st[:10] = 1
    t = m.section8(np.r_[np.full(5, 0.52), np.full(len(days) - 5, 0.48)], y, days, base, st)["tiers_with_setups"]
    assert t["mixed"]["days"] == 5 and t["strong"]["days"] == 5


def test_step_4_refuses_a_pre_commit_its_code_does_not_match():
    pc = {"model_version": m.MODEL_VERSION, "settings": json.loads(m.canonical(m.settings())),
          "walk_forward": json.loads(m.canonical(m.walk_forward_spec()))}
    m.check_walk_forward(pc)  # read back from JSON, it still matches
    for name, change in (("walk_forward", {"years": [2022, 2023]}), ("settings", {"cv_years": [2019, 2020, 2021]})):
        bad = json.loads(json.dumps(pc))
        bad[name].update(change)
        with pytest.raises(SystemExit):
            m.check_walk_forward(bad)
    with pytest.raises(SystemExit):
        m.check_walk_forward({**pc, "model_version": "outlook-model 0"})


def test_the_section_8_calibration_rules_in_simulation():
    """Owner's tables (2026-12-18 23:38 NY), 750 days: the TRUE probabilities are mean + sd x N(0, 1),
    outcomes drawn from them; the reported ones are 3 times as far from the mean. A run fails when the
    slope, bucket or tail rule fails. A calibrated model fails at most 5%, a 3x overconfident one is
    caught at least 60% of the time, at sd 0.03, 0.05 and 0.08."""
    for sd in m.SIM_REFERENCE_SD:
        r = m.simulate_calibration_rules(m.SIM_REFERENCE_MEAN, sd)
        assert r["fail_rate"]["1x"] <= m.SIM_MAX_FALSE_FAIL, (sd, r)
        assert r["fail_rate"]["3x"] >= m.SIM_MIN_CATCH_3X, (sd, r)
        assert r["fail_rate"]["1x"] <= r["fail_rate"]["2x"] <= r["fail_rate"]["3x"] and not r["too_flat"]
    assert m.simulate_calibration_rules(0.53, 0.008)["too_flat"]  # the flat models' spread: cannot be judged
    const = m.simulate_calibration_rules(0.53, 0.0)
    assert const["too_flat"] and const["fail_rate"]["1x"] is None
    # Deterministic: the pre-commit's hash does not move with it.
    assert m.simulate_calibration_rules(0.53, 0.03) == m.simulate_calibration_rules(0.53, 0.03)


def test_an_intercept_only_model_is_the_base_rate_in_every_fold():
    """Pre-commit 7d7c1769: a constant 2017 mapped 2018 to 1% or 99%. Now an intercept-only model is
    the fit rows' up share and its calibrators pass it through, never shrunk: its CV log loss equals the
    base-rate baseline's within 1e-6 in every fold, for every calibration method and any k (owner,
    2026-12-19 00:00 NY). A flat calibrator (a model ranking days backwards) gives the same."""
    s = m.build_series(d.seal(synth()), "spx", "oc", "close")
    fs = m.folds(set(s.years.tolist()))
    o = m.oos_predictions(s, m.needed_years(fs), "logistic", 1e-5)
    assert all(v == 0 for v in o.nonzero.values())
    for f in fs:
        base = m.baselines(s, m.train_rows(s, f.fit), np.flatnonzero(s.years == f.validate))["base"]
        ll_base = m.log_loss(base, o.y[f.validate])
        for method in m.CALIBRATIONS:
            for k in (1.0, 0.55):
                p = m.calibrated(o, [f], method, k)[0]
                assert abs(m.log_loss(p, o.y[f.validate]) - ll_base) <= 1e-6, (f.validate, method, k)
            assert m.guards_hit(o, [f], method)["identity"] == [f.validate]
    # Flat: every calibration year ranked backwards, the validation year moving; Platt and the spline
    # go flat at the scoring model's fit-row up share, which is the base-rate baseline.
    b = m.oos_predictions(s, m.needed_years(fs), "logistic", 0.1)
    for u in b.p:
        b.p[u] = np.clip(0.5 - 0.2 * (b.y[u] - 0.5) + 0.001 * np.arange(len(b.y[u])) / len(b.y[u]), 0.01, 0.99)
    for f in fs:
        base = m.baselines(s, m.train_rows(s, f.fit), np.flatnonzero(s.years == f.validate))["base"]
        for method in ("platt_shrink", "spline"):
            assert m.guards_hit(b, [f], method)["flat"] == [f.validate]
            p = m.calibrated(b, [f], method, 0.55)[0]
            assert abs(m.log_loss(p, b.y[f.validate]) - m.log_loss(base, b.y[f.validate])) <= 1e-6, (f.validate, method)


def test_no_calibrated_probability_leaves_the_calibration_range():
    rng = np.random.default_rng(3)
    # Few distinct values just above the guard, far-out validation inputs: any degenerate fit stays
    # within the margin of what the calibrator fitted on its own rows.
    p = np.repeat(np.linspace(0.52, 0.53, m.CALIBRATION_MIN_DISTINCT), 30)
    y = (rng.uniform(size=len(p)) < 0.53).astype(float)
    far = np.array([0.01, 0.2, 0.5, 0.8, 0.99])
    for method in m.CALIBRATIONS:
        c = json.loads(json.dumps(m.fit_calibrator(method, p, y)))
        lo, hi = c["range"]
        q = m.apply_calibrator(c, far)
        assert (q >= lo - m.CALIBRATION_RANGE_MARGIN - 1e-12).all() and (q <= hi + m.CALIBRATION_RANGE_MARGIN + 1e-12).all(), method
    # Slope floor: a model that ranks days the wrong way gets a flat calibrator at the up share.
    true = rng.uniform(0.3, 0.7, 3000)
    y = (rng.uniform(size=3000) < true).astype(float)
    backwards = 1 - true
    for method in ("platt_shrink", "spline"):
        c = m.fit_calibrator(method, backwards, y)
        assert c["flat"] == pytest.approx(y.mean()) and np.allclose(m.apply_calibrator(c, backwards), y.mean())
    # outlook-model 3: an identity or flat calibrator is never shrunk (k = 1), so no model is the base rate.
    assert np.allclose(m.apply_calibrator(m.fit_calibrator("platt_shrink", backwards, y), backwards, 0.5), y.mean())
    const = np.full(300, 0.553)
    ident = m.fit_calibrator("platt_shrink", const, y[:300])
    assert ident["identity"] and np.allclose(m.apply_calibrator(ident, const, 0.55), 0.553)
    # Isotonic is non-decreasing: it comes out flat too, near the up share.
    iso = m.apply_calibrator(m.fit_calibrator("isotonic", backwards, y), backwards)
    assert iso.max() - iso.min() < 0.1


def test_no_model_means_one_value_within_every_scored_year():
    years = np.repeat([2019, 2020, 2021], 4)
    per_year = np.repeat([0.548, 0.564, 0.566], 4)  # a flat calibrator each year, any model type
    assert m.constant_within_years(per_year, years, [2019, 2020, 2021])
    moved = per_year.copy()
    moved[-1] += 0.01
    assert not m.constant_within_years(moved, years, [2019, 2020, 2021])


def test_range_capped_days_are_counted():
    rng = np.random.default_rng(4)
    p = rng.uniform(0.5, 0.56, 600)
    y = (rng.uniform(size=600) < p).astype(float)
    c = m.fit_calibrator("isotonic", p, y)
    lo = c["range"][0]
    assert m.capped_days(c, np.array([0.53, 0.55])) == 0
    c2 = {**c, "range": [lo, lo]}  # a narrower range than the curve: the guard binds
    assert m.capped_days(c2, np.array([0.01, 0.99])) >= 1


# ---------------------------------------------------------------------------
# Step 4: the walk-forward (reading 47)


@pytest.fixture
def step4(small, tmp_path):
    """Stage 2, the pre-commit (written and read back as JSON), then stage 3 under it."""
    return _step4(synth(), tmp_path)


def _step4(data, tmp_path):
    disc_dir = tmp_path / "disc"
    st2 = d.discover(data, disc_dir, 0, 7, beam=100)
    pc, report = m.precommit(data, st2, ("c0ffee", True), beam=100, keys=KEYS)
    path, sha = m.write(tmp_path / "model", pc, report)
    st3 = d.validate(data, disc_dir, path, 0, 1, beam=100)
    return data, json.loads(path.read_bytes()), sha, st2, st3


def test_the_walk_forward_scores_every_candidate_with_the_pre_commit_settings(step4, tmp_path):
    data, pc, sha, st2, st3 = step4
    doc, days, models = m.walk_forward(data, pc, sha, st2, st3, beam=100, keys=KEYS)
    assert doc["precommit_sha256"] == sha and doc["years"] == [2022, 2023, 2024]
    table = m.days_table(days)
    assert table.column_names == list(m.DAY_COLUMNS)
    for key in KEYS:
        s = doc["series"][key]
        assert s["champion"] == pc["series"][key]["champion"] and s["shadow"] == pc["series"][key]["shadow"]
        # The parity check reproduced the pre-commit's CV log loss of the champion.
        assert abs(s["cv_parity"] - pc["series"][key]["cv_log_loss"][s["champion"]]) <= 1e-6
        for name, c in s["candidates"].items():
            s8 = c["section8"]
            assert set(s8["by_year"]) == {2022, 2023, 2024}
            assert set(s8["checks"]) == {"brier_skill", "log_loss", "calibration_slope", "buckets", "tails", "years"}
            assert s8["tiers_with_setups_note"].startswith("in-sample")
            assert set(c["calibration_guards"]) == {"identity", "flat", "range_capped_days"}
            assert set(c["log_loss_by_year"]) == {2022, 2023, 2024}
            assert all(len(v["interval"]) == 2 and all(len(b["interval"]) == 2 for b in v["by_year"].values())
                       for v in c["vs_baselines"].values())
            # The daily rows hold everything section 8 needs: its log loss and Brier recompute from them.
            sel = [i for i in range(len(days["date"])) if days["series"][i] == key and days["candidate"][i] == name]
            p = m.clip(np.array([days["p"][i] for i in sel]))
            y = np.array([days["y"][i] for i in sel], float)
            assert len(sel) == s8["days"] and abs(m.log_loss(p, y) - s8["log_loss"]) < 1e-6
            assert abs(float(((p - y) ** 2).mean()) - s8["brier"]) < 1e-6
            assert {days["calibrator"][i] for i in sel} <= {"fitted", "identity", "flat"}
            # Replay: the stored model and calibrator give the stored probability of a day exactly.
            yr = days["year"][sel[0]]
            rec = models[key][name][yr]
            row = m.build_series(d.seal(data, d.HOLDOUT_FROM), *key.split("-"))
            i0 = int(np.flatnonzero(row.days == np.datetime64(days["date"][sel[0]]))[0])
            X = row.X
            if rec["flags"]:
                frame = data.frames[key.split("-")[0]]
                X = np.c_[X, np.column_stack([d.rule_flags(frame, r)[row.rows] for r in rec["flags"]])]
            raw = m.restore(json.loads(json.dumps(rec["model"]))).p(X[i0:i0 + 1])
            assert raw[0] == pytest.approx(days["raw_p"][sel[0]], abs=1e-12)
            cal = m.apply_calibrator(json.loads(json.dumps(rec["calibrator"], default=m._plain)), raw, rec["k"])
            assert cal[0] == pytest.approx(days["p"][sel[0]], abs=1e-12)
        flagged = s["candidates"].get("logistic+flags")
        if flagged is not None:
            # 2022 takes the pre-commit's named list (discovery's own stage-3 rules), 2023 and 2024 a new search.
            assert set(flagged["flags_by_confirm_year"]) == {2021, 2022, 2023}
            assert flagged["flags_by_confirm_year"][2021] == pc["series"][key]["walk_forward_2022_flags"]
    # Stage 3's daily file: every capped rule's firing days in 2022-2024 with the outcome.
    sd = (tmp_path / "disc").glob("stage3_days-*.parquet")
    import pyarrow.parquet as pq

    st = pq.read_table(next(sd))
    assert set(st.column_names) == set(d.STAGE3_DAY_COLUMNS) and set(st.column("year").to_pylist()) <= {2022, 2023, 2024}


def test_a_walk_forward_year_never_reads_a_later_years_label(step4):
    data, pc, sha, st2, st3 = step4
    a = m.walk_forward(data, pc, sha, st2, st3, beam=100, keys=KEYS)[0]
    b = m.walk_forward(_flip_from(data, "2024-01-01"), pc, sha, st2, st3, beam=100, keys=KEYS)[0]
    for key in KEYS:
        for name, c in a["series"][key]["candidates"].items():
            ya, yb = c["section8"]["by_year"], b["series"][key]["candidates"][name]["section8"]["by_year"]
            assert ya[2022] == yb[2022] and ya[2023] == yb[2023], (key, name)


def test_the_holdout_labels_never_reach_step_4(small, tmp_path):
    """Owner's test (2026-12-19 04:29 NY): flipping every label from 2025-01-02 leaves the walk-forward
    document and its daily file byte-identical."""
    data, pc, sha, st2, st3 = _step4(synth(until="2025-07-01"), tmp_path)
    flipped = _flip_from(data, "2025-01-02")
    out = []
    for dd in (data, flipped):
        doc, days, models = m.walk_forward(dd, pc, sha, st2, st3, beam=100, keys=KEYS)
        out.append((json.dumps(doc, sort_keys=True, default=m._plain).encode(),
                    m.write_parquet(m.days_table(days), tmp_path / "days.parquet"),
                    json.dumps(models, sort_keys=True, default=m._plain).encode()))
    assert out[0] == out[1]
    assert not any(str(v).startswith("2025") for v in m.days_table(m.walk_forward(data, pc, sha, st2, st3, beam=100, keys=KEYS)[1]).column("date").to_pylist())


def test_step_4_refuses_anything_the_pre_commit_does_not_name(step4):
    data, pc, sha, st2, st3 = step4
    bad = [
        ({**pc, "inputs": {**pc["inputs"], "features_sha256": "0" * 64}}, sha, st2, st3),  # other feature files
        ({**pc, "discovery_stage2_sha256": "1" * 64}, sha, st2, st3),  # another stage 2
        (pc, "2" * 64, st2, st3),  # stage 3 ran under another pre-commit
        ({**pc, "settings": {**pc["settings"], "C_grid": [1.0]}}, sha, st2, st3),  # other settings
        ({**pc, "walk_forward": {**pc["walk_forward"], "flags": "a list fixed in 2021"}}, sha, st2, st3),
        ({**pc, "model_version": "outlook-model 2"}, sha, st2, st3),
    ]
    flags_for = m.flag_source(data, pc, 100)
    for args in bad:
        with pytest.raises(SystemExit):
            m.prepare(data, *args, flags_for, keys=KEYS)
    key = KEYS[0]
    other_cols = json.loads(json.dumps(pc))
    other_cols["series"][key]["columns"] = other_cols["series"][key]["columns"][:-1]
    with pytest.raises(SystemExit, match="columns"):
        m.prepare(data, other_cols, sha, st2, st3, flags_for, keys=[key])
    other_folds = json.loads(json.dumps(pc))
    other_folds["series"][key]["calibration_years"]["walk_forward"]["main"]["2022"] = [2021]
    with pytest.raises(SystemExit, match="folds"):
        m.prepare(data, other_folds, sha, st2, st3, flags_for, keys=[key])
    other_ll = json.loads(json.dumps(pc))
    champ = other_ll["series"][key]["champion"]
    other_ll["series"][key]["cv_log_loss"][champ] += 0.01
    with pytest.raises(SystemExit, match="CV log loss"):
        m.prepare(data, other_ll, sha, st2, st3, flags_for, keys=[key])


def test_the_walk_forward_runs_once(tmp_path):
    ledger = tmp_path / "walk_forward_ledger.jsonl"
    outputs = m.wf_outputs(tmp_path, "a" * 64)
    assert m.wf_ledger_start(ledger, "a" * 64, "c0ffee", outputs) == 0
    assert m.wf_ledger_start(ledger, "a" * 64, "c0ffee", outputs) == 1  # a crash before any file may restart, logged
    outputs["days"].write_bytes(b"x")  # a crash between the files and the result line still counts as a run
    with pytest.raises(SystemExit, match="exists already"):
        m.wf_ledger_start(ledger, "a" * 64, "c0ffee", outputs)
    outputs["days"].unlink()
    m.log(ledger, {"event": "result", "precommit_sha256": "a" * 64})
    for pc_sha in ("a" * 64, "b" * 64):
        with pytest.raises(SystemExit, match="already ran"):
            m.wf_ledger_start(ledger, pc_sha, "c0ffee")
