"""Index outlook Phase 2 step 2: setup discovery (spec section 6c) and its separation of years."""

from __future__ import annotations

import hashlib
import json

import numpy as np
import pytest

from lab import outlook_discovery as d

FAMILY = {
    "own_a": "own", "own_b": "own", "own_a_copy": "own", "vol_v": "vol", "mem_m": "members", "x_c": "cross",
    "cal_dow_0": "calendar", "pre_move": "premarket", "pre_coverage": "premarket", "earn_weight": "earnings",
    "earn_weight_confirmed": "earnings", "setup_washout": "setups",
}
PRE = {"pre_move", "pre_coverage", "earn_weight", "earn_weight_confirmed"}


def synth(seed: int = 1, planted: bool = True, from_year: str = "2012-01-02", until: str = "2024-12-31"):
    """Two indexes over business days 2012-2024 (to ``until``); 2012-2015 is member-free history. With
    ``planted``, own_a in its lowest 20% and own_b in its top 30% is an up day 90% of the time."""
    rng = np.random.default_rng(seed)
    days = np.arange(np.datetime64(from_year), np.datetime64(until))
    days = days[np.is_busday(days)]
    D = len(days)
    hist = int((days < np.datetime64("2016-01-05")).sum())
    columns = {n: (f, "preopen" if n in PRE else "close") for n, f in FAMILY.items()}
    columns |= {f"label_{lab}": ("label", "label") for lab in ("cc", "oc", "co")}
    frames = {}
    for index in ("spx", "ndx"):
        X = {n: rng.normal(size=D) for n in FAMILY}
        X["own_a_copy"] = X["own_a"] + rng.normal(0, 1e-3, D)
        X["cal_dow_0"] = (days.astype("datetime64[D]").view("int64") % 7 == 4).astype(float)  # Mondays
        X["pre_coverage"] = rng.uniform(0.6, 0.9, D)
        X["setup_washout"] = (rng.uniform(size=D) < 0.05).astype(float)
        for n in ("mem_m", "x_c", "pre_move", "pre_coverage", "earn_weight", "earn_weight_confirmed", "setup_washout"):
            X[n][:hist] = np.nan
        p = np.full(D, 0.53)
        if planted:
            a_lo = X["own_a"] <= np.quantile(X["own_a"], 0.2)
            b_hi = X["own_b"] >= np.quantile(X["own_b"], 0.7)
            p[a_lo & b_hi] = 0.9
        labels = {}
        for lab in ("cc", "oc", "co"):
            y = np.where(rng.uniform(size=D) < p, 0.01, -0.01)
            if lab != "cc":
                y = y.astype(float)
                y[:hist] = np.nan
            labels[lab] = y.astype(float)
        frames[index] = d.Frame(days, X, labels, hist)
    return d.Data(frames, columns, {"feature_version": "test", "features_sha256": "f" * 64})


def _with_labels(data, change):
    frames = {i: d.Frame(f.days, f.X, {k: change(f.days, v.copy()) for k, v in f.labels.items()}, f.history_rows) for i, f in data.frames.items()}
    return d.Data(frames, data.columns, data.inputs)


def _without_timing(result):
    """The run's output as JSON without each target's wall-clock "seconds", which a slow runner
    can round to 0.1 in one run and 0.0 in the other (CI on PR 730)."""
    targets = {k: {f: v for f, v in t.items() if f != "seconds"} for k, t in result["targets"].items()}
    return json.dumps({**result, "targets": targets}, sort_keys=True, default=str)


def test_stages_1_2_never_read_a_label_of_2022_or_later():
    data = synth()
    flipped = _with_labels(data, lambda days, y: np.where(days >= np.datetime64("2022-01-01"), -y, y))
    a = d.run(d.seal(data), beam=200)
    b = d.run(d.seal(flipped), beam=200)
    assert _without_timing(a) == _without_timing(b)
    assert d.stage2_hash(a, data.inputs) == d.stage2_hash(b, data.inputs)
    # The sealed data really holds no label from 2022 on.
    for f in d.seal(data).frames.values():
        late = f.days >= np.datetime64("2022-01-01")
        assert all(np.isnan(v[late]).all() for v in f.labels.values())


def test_cut_points_come_from_the_discovery_years_only():
    data = synth()
    late = d.Data({i: d.Frame(f.days, {k: np.where(f.days >= np.datetime64("2021-01-01"), v * 5, v) for k, v in f.X.items()}, f.labels, f.history_rows)
                   for i, f in data.frames.items()}, data.columns, data.inputs)
    for label in ("cc", "oc"):
        a = d.conditions_for(data.frames["spx"], data.columns, label, {2016, 2017, 2018, 2019, 2020})
        b = d.conditions_for(late.frames["spx"], late.columns, label, {2016, 2017, 2018, 2019, 2020})
        assert [(c.feature, c.op, c.q, c.cut) for c in a] == [(c.feature, c.op, c.q, c.cut) for c in b]
    f = data.frames["spx"]
    cc = {(c.feature, c.q): c.cut for c in d.conditions_for(f, data.columns, "cc", set())}
    oc = {(c.feature, c.q): c.cut for c in d.conditions_for(f, data.columns, "oc", set())}
    yrs = f.years
    # Member-free columns of the close-to-close series use the history too; others 2016-2020.
    assert np.isclose(cc[("own_a", 0.1)], np.quantile(f.X["own_a"][yrs <= 2020], 0.1))
    assert np.isclose(oc[("own_a", 0.1)], np.quantile(f.X["own_a"][(yrs >= 2016) & (yrs <= 2020)], 0.1))
    assert np.isclose(cc[("mem_m", 0.9)], np.nanquantile(f.X["mem_m"][(yrs >= 2016) & (yrs <= 2020)], 0.9))
    names = {c.feature for c in d.conditions_for(f, data.columns, "cc", set(range(2016, 2025)))}
    assert "setup_washout" not in names and "earn_weight_confirmed" not in names and "cal_dow_0" in names


def test_the_planted_rule_is_found_merged_with_its_copy_and_established():
    data = synth()
    res = d.run(d.seal(data, d.HOLDOUT_FROM), stage3=True, beam=300)
    t = res["targets"]["spx-cc-close"]
    rules = [{(c["feature"], c["op"]) for c in s["conditions"]} for s in t["survivors"]]
    assert {("own_a", "le"), ("own_b", "ge")} in rules
    # own_a_copy fires on the same days as own_a: those rules were merged into own_a's.
    assert not any({("own_a_copy", "le"), ("own_b", "ge")} == r for r in rules)
    # Several cut points of the planted rule survive (q10/q20 x q70/q80); they rank among the 20
    # that go to stage 3 (reading 42), and the cleanest ones clear it.
    found = [s for s in t["stage3_rules"] if {(c["feature"], c["op"]) for c in s["conditions"]} == {("own_a", "le"), ("own_b", "ge")}]
    assert found and all(s["direction"] == "up" for s in found)
    assert any(s["validate"]["established"] and s["validate"]["years_held"] >= 2 for s in found)
    assert res["established"] >= 1 and res["stage3_tests"] == sum(len(tt["stage3_rules"]) for tt in res["targets"].values())
    assert all(len(tt["stage3_rules"]) <= d.STAGE3_CAP for tt in res["targets"].values())
    # Evening rules use close columns only; every pre-open rule has a pre-open condition.
    for key, tt in res["targets"].items():
        for s in tt["survivors"]:
            pre = [c["family"] in ("premarket", "earnings") for c in s["conditions"]]
            assert (any(pre) if key.endswith("preopen") else not any(pre)), (key, s["conditions"])
            assert not any(c["family"] == "premarket" for c in s["conditions"][3:]) or key.endswith("preopen")


def test_a_rule_flag_is_where_the_stored_rule_fires():
    data = synth()
    res = d.run(d.seal(data), beam=200)
    s = res["targets"]["ndx-oc-close"]["survivors"][0]
    flags = d.rule_flags(data.frames["ndx"], s["conditions"])
    f = data.frames["ndx"]
    win = d.windows(f, "oc", "close", d.coverage_years(f))["discover"] & np.isfinite(f.labels["oc"])
    on = (flags == 1) & win
    assert int(on.sum()) == s["discover"]["days"]
    assert np.isclose((f.labels["oc"][on] > 0).mean(), s["discover"]["up"], atol=1e-4)


def test_no_rule_survives_without_an_edge_more_often_than_the_shuffles_say():
    data = synth(planted=False)
    res = d.run(d.seal(data, d.HOLDOUT_FROM), stage3=True, beam=150)
    nulls = d.null_runs(d.seal(data, d.HOLDOUT_FROM), 3, 5, stage3=True, space=d.spaces(d.seal(data, d.HOLDOUT_FROM)), beam=150)
    assert res["established"] <= 2 and all(r["established"] <= 3 for r in nulls)
    assert len({r["stage2"] for r in nulls}) > 1  # each shuffle is a different labelling
    assert set(res["families"]) == set(d.BH_FAMILIES) and set(d.null_by_family(nulls, True)) == set(d.BH_FAMILIES)


def test_months_move_whole():
    rng = np.random.default_rng(0)
    days = np.arange(np.datetime64("2020-01-01"), np.datetime64("2021-12-31"))
    y = rng.normal(size=len(days))
    y[10] = np.nan
    months = np.unique(days.astype("datetime64[M]"))
    order = dict(zip(months.tolist(), np.random.default_rng(1).permutation(len(months)).tolist()))
    out = d.month_shuffle(days, y, order)
    assert np.isnan(out[10]) and np.allclose(np.sort(out[np.isfinite(out)]), np.sort(y[np.isfinite(y)]))
    assert not np.allclose(out[np.isfinite(out)], y[np.isfinite(y)])
    # Each month's labels stay together and in their own order.
    months = days.astype("datetime64[M]")
    finite = out[np.isfinite(out)]
    pos = {round(v, 12): k for k, v in enumerate(finite)}
    for m in np.unique(months):
        src = y[(months == m) & np.isfinite(y)]
        at = [pos[round(v, 12)] for v in src]
        assert at == list(range(at[0], at[0] + len(at))), m
    # One order for every series: a second index's labels (here twice the first) move the same way.
    assert np.allclose(d.month_shuffle(days, 2 * y, order)[np.isfinite(y)], 2 * out[np.isfinite(y)])


def test_one_null_run_moves_both_indexes_and_all_labels_by_one_month_order():
    data = synth(planted=False)
    same = d.Data({i: d.Frame(f.days, f.X, dict(data.frames["spx"].labels), f.history_rows) for i, f in data.frames.items()}, data.columns, data.inputs)
    lab = d.shuffled(same, 0, 3, d.premarket_baselines(same))
    # Identical labels in both indexes stay identical after the shuffle; the pre-open
    # close-to-close family is drawn from the baseline instead.
    for label, snap in (("cc", "close"), ("oc", "close"), ("co", "close"), ("oc", "preopen")):
        assert np.array_equal(lab[("spx", label, snap)], lab[("ndx", label, snap)], equal_nan=True), (label, snap)
    assert lab[("spx", "oc", "close")] is lab[("spx", "oc", "preopen")]
    drawn = lab[("spx", "cc", "preopen")]
    assert set(np.unique(drawn[np.isfinite(drawn)])) <= {-1.0, 1.0}


def test_a_validation_year_needs_five_firing_days():
    yrs = np.repeat(np.array(d.VALIDATE_YEARS), 100)
    y = np.where(np.arange(300) % 2 == 0, 1.0, -1.0)
    fired = np.zeros(300, bool)
    fired[0:20] = True  # 2022: 20 days, 10 up of 20 against a 50% base -> failed
    fired[100:104] = y[100:104] > 0  # 2023: 2 up days only -> too few days
    fired[200:220] = y[200:220] > 0  # 2024: 10 up days -> held
    r = d.validate_rule(fired, y, yrs, np.ones(300, bool), True)
    assert [r["years"][str(x)]["status"] for x in d.VALIDATE_YEARS] == ["failed", "too few days", "held"]
    assert r["years_held"] == 1 and r["years_with_enough_days"] == 2


def test_the_poisson_binomial_p_value():
    from scipy.stats import binom

    q = np.full(40, 0.6)
    assert np.isclose(d.poisson_binomial_p(30, q, True), binom.sf(29, 40, 0.6))
    assert np.isclose(d.poisson_binomial_p(20, q, False), binom.cdf(20, 40, 0.6))
    assert d.poisson_binomial_p(0, np.array([0.3, 0.9]), True) == 1.0


def probe(seed: int, signal: bool, noise_columns: int = 30):
    """The owner's probe (review of PR 712): evening columns that are pure noise, and a
    close-to-close label driven by the pre-market move when ``signal``."""
    rng = np.random.default_rng(seed)
    days = np.arange(np.datetime64("2016-01-04"), np.datetime64("2024-12-31"))
    days = days[np.is_busday(days)]
    D = len(days)
    names = [f"own_{k}" for k in range(noise_columns)]
    columns = {n: ("own", "close") for n in names} | {"pre_move": ("premarket", "preopen"), "pre_coverage": ("premarket", "preopen")}
    columns |= {f"label_{lab}": ("label", "label") for lab in ("cc", "oc", "co")}
    frames = {}
    for index in ("spx", "ndx"):
        X = {n: rng.normal(size=D) for n in names}
        X["pre_move"] = rng.normal(size=D)
        X["pre_coverage"] = rng.uniform(0.6, 0.9, D)
        p = 1 / (1 + np.exp(-2.5 * X["pre_move"])) if signal else np.full(D, 0.53)
        labels = {lab: np.where(rng.uniform(size=D) < (p if lab == "cc" else 0.53), 0.01, -0.01) for lab in ("cc", "oc", "co")}
        frames[index] = d.Frame(days, X, labels, 0)
    return d.Data(frames, columns, {"feature_version": "test", "features_sha256": "f" * 64})


@pytest.mark.parametrize("seed", [1, 2])
def test_a_strong_pre_market_signal_does_not_establish_evening_rules(seed, monkeypatch):
    # Pooled with the pre-open close-to-close rules, the evening rules' Benjamini-Hochberg bar
    # loosened to 7-33 false evening finds per run in the owner's probe; per family, none.
    data = probe(seed, signal=True)
    res = d.run(d.seal(data, d.HOLDOUT_FROM), stage3=True, beam=150)
    fam = res["families"]
    assert fam["evening"]["established"] == 0
    # The pre-open close-to-close rules restate the pre-market move: tested against the
    # pre-market baseline, they are not new findings. With 20 tests per series (reading 42) the
    # family's bar is about 0.1/40, so a chance find on a noise column can pass in a rare run
    # (seed 1: one down rule, p 0.0018), as q = 0.10 allows; never a pre-market restatement.
    assert fam["preopen_cc"]["tests"] > 0 and fam["preopen_cc"]["established"] <= 1
    for key in ("spx-cc-preopen", "ndx-cc-preopen"):
        for r in res["targets"][key]["stage3_rules"]:
            assert not (r["validate"]["established"] and "pre-market only" in r["tags"]), r
    # Screened against the baseline in stages 1-2 too (reading 41): far fewer survivors reach
    # stage 3 than under the flat 60%/55% bars, which carried hundreds that restate pre_move.
    for key in ("spx-cc-preopen", "ndx-cc-preopen"):
        t = res["targets"][key]
        assert t["stage2"] * 4 < t["flat_bars"]["stage2"], (key, t["stage2"], t["flat_bars"])
        assert all("baseline" in s["discover"] for s in t["survivors"])
    # The probe sees the fault: one pooled family with a flat bar and no stage-3 cap (as before
    # readings 41 and 42) establishes false evening rules.
    monkeypatch.setattr(d, "bh_family", lambda label, snapshot: "evening")
    monkeypatch.setattr(d, "STAGE3_CAP", 10**9)
    pooled = d.run(d.seal(data, d.HOLDOUT_FROM), stage3=True, beam=150)
    assert sum(t["established"] for k, t in pooled["targets"].items() if k.endswith("-close")) > 0


def test_benjamini_hochberg():
    p = np.array([0.001, 0.008, 0.039, 0.041, 0.042, 0.06, 0.074, 0.205, 0.212, 0.216])
    assert d.bh(p, 0.05).tolist() == [True, True] + [False] * 8
    assert d.bh(p, 0.10).sum() == 6
    assert d.bh(np.array([]), 0.1).tolist() == []


def test_stage_3_needs_the_precommit_and_runs_once(tmp_path):
    out = tmp_path / "disc"
    out.mkdir()
    data = synth()
    sealed = d.seal(data)
    res = d.run(sealed, beam=100)
    stage2 = {"stage2_sha256": d.stage2_hash(res, data.inputs), "inputs": data.inputs}
    (out / "stage2.json").write_text(json.dumps(stage2))
    wrong = tmp_path / "wrong.json"
    wrong.write_text(json.dumps({"discovery_stage2_sha256": "0" * 64}))
    with pytest.raises(SystemExit, match="pre-commit names stage 2"):
        d.validate(data, out, wrong, 0, 1, beam=100)
    pc = tmp_path / "precommit.json"
    pc.write_text(json.dumps({"discovery_stage2_sha256": stage2["stage2_sha256"]}))
    pc_sha = hashlib.sha256(pc.read_bytes()).hexdigest()
    # A start that crashed before a result: logged, and a restart is allowed.
    assert d.ledger_start(out / "stage3_ledger.jsonl", pc_sha, stage2["stage2_sha256"]) == 0
    doc = d.validate(data, out, pc, 1, 1, beam=100)
    assert doc["precommit_sha256"] == pc_sha and (out / "stage3.json").exists()
    log = [json.loads(x) for x in (out / "stage3_ledger.jsonl").read_text().splitlines()]
    assert [x["event"] for x in log] == ["start", "start", "result"] and log[1]["restart"] == 1
    with pytest.raises(SystemExit, match="already ran"):
        d.validate(data, out, pc, 1, 1, beam=100)
    # Changed feature files are refused too.
    other = d.Data(data.frames, data.columns, {**data.inputs, "features_sha256": "e" * 64})
    (out / "stage3_ledger.jsonl").unlink()
    with pytest.raises(SystemExit, match="feature files changed"):
        d.validate(other, out, pc, 1, 1, beam=100)


def test_a_rule_of_pre_market_conditions_only_is_tagged():
    pm = d.Condition("pre_move", "ge", 0.9, 1.0, True, "premarket")
    cov = d.Condition("pre_coverage", "ge", 0.7, 0.8, True, "premarket")
    own = d.Condition("own_a", "le", 0.1, -1.0, False, "own")
    sp = d.SeriesSpace([pm, cov, own], np.zeros((3, 1), bool), np.arange(3), np.array([True, True, False]), np.array([True, True, False]), set())
    found = d.Found(np.array([[0, 1, -1, -1], [0, 2, -1, -1]]), np.array([70, 70]), np.array([50, 50]), {}, np.zeros((0, 3), int))
    c = {"up": np.array([True, True]), "n": np.array([20, 20]), "k": np.array([12, 12]), "checked": np.array([True, True])}
    assert d._rule_record(sp, found, c, 0)["tags"] == ["pre-market only"]
    assert d._rule_record(sp, found, c, 1)["tags"] == []


def test_the_baseline_null_draws_the_same_uniforms_for_both_indexes():
    data = probe(3, signal=True)
    base = d.premarket_baselines(d.seal(data))
    same = {i: base["spx"] for i in base}  # the same probabilities in both: the draws must match
    lab = d.shuffled(data, 0, 5, same)
    a, b = lab[("spx", "cc", "preopen")], lab[("ndx", "cc", "preopen")]
    assert np.array_equal(a, b, equal_nan=True)


def test_a_year_holds_against_the_baseline_on_its_own_firing_days():
    yrs = np.repeat(np.array(d.VALIDATE_YEARS), 20)
    y = np.tile(np.r_[np.ones(14), -np.ones(6)], 3)  # 70% up every year
    q = np.r_[np.full(20, 0.6), np.full(20, 0.8), np.full(20, 0.6)]  # the baseline expects 80% in 2023
    r = d.validate_rule(np.ones(60, bool), y, yrs, np.ones(60, bool), True, q)
    assert [r["years"][str(x)]["status"] for x in d.VALIDATE_YEARS] == ["held", "failed", "held"]
    assert r["years"]["2023"]["baseline"] == 0.8


def test_a_rule_unconfirmed_in_2021_never_reaches_stage_3_or_the_merge():
    # Reading 42: the 2021 skip of reading 20 is withdrawn. Rule 0 (simplest) has 10 days in
    # 2021 and would absorb rule 1 in the merge; it is left out first, so rule 1 stays.
    found = d.Found(np.array([[0, -1, -1, -1], [0, 1, -1, -1]]), np.array([100, 90]), np.array([70, 64]), {}, np.zeros((0, 3), int))
    c = {"n": np.array([10, 40]), "k": np.array([9, 30]), "up": np.array([True, True]), "checked": np.array([False, True]),
         "passed": np.array([True, True])}
    s2 = np.flatnonzero(c["passed"] & c["checked"])
    assert s2.tolist() == [1]
    assert d.cap(found, c, s2).tolist() == [1]
    rec = d._rule_record(type("S", (), {"conds": [d.Condition("own_a", "le", 0.1, 0.0, False, "own")] * 2})(), found, c, 0)
    assert "unconfirmed" in rec["tags"]


def test_stage_3_takes_the_20_strongest_in_2021_with_fixed_ties():
    R = 25
    rules = np.full((R, 4), -1)
    rules[:, 0] = np.arange(R)
    rules[::2, 1] = 99  # even rules have two conditions
    n = np.full(R, 40)
    k = np.array([30] * 10 + [24] * 15)  # ten strong in 2021, fifteen weaker
    k[3] = 20  # a down-direction pick below: rule 3 is a down rule with 20 of 40 up (z against 45%)
    up = np.ones(R, bool)
    up[3] = False
    found = d.Found(rules, np.full(R, 100), np.full(R, 65), {}, np.zeros((0, 3), int))
    c = {"n": n, "k": k, "up": up, "checked": np.ones(R, bool), "passed": np.ones(R, bool)}
    z = d.confirm_z(c)
    assert np.isclose(z[0], (30 - 40 * 0.55) / np.sqrt(40 * 0.55 * 0.45))
    assert np.isclose(z[3], -(20 - 40 * 0.45) / np.sqrt(40 * 0.45 * 0.55))
    picked = d.cap(found, c, np.arange(R))
    assert len(picked) == d.STAGE3_CAP
    # The strong ones first, one-condition rules before two-condition ones at equal z, then ids.
    assert picked[:9].tolist() == [1, 5, 7, 9, 0, 2, 4, 6, 8]
    assert set(picked[9:].tolist()) <= set(range(10, R)) | {3}
    assert d.cap(found, c, np.arange(R)).tolist() == picked.tolist()
    # Against the baseline: (k - sum q) / sqrt(sum q(1-q)).
    cb = {**c, "s": np.full(R, 20.0), "v": np.full(R, 10.0)}
    assert np.isclose(d.confirm_z(cb)[0], (30 - 20) / np.sqrt(10)) and np.isclose(d.confirm_z(cb)[3], -(20 - 20) / np.sqrt(10))


def test_the_expected_false_finds_and_the_needed_up_rates():
    # No edge: 40 rules firing 8% of days at a 53% base rate; stage 3 rarely establishes one.
    rules = {"evening": [(0.08, True, 0.53, 0.53)] * 40, "preopen_oc": [], "preopen_cc": [(0.08, False, 0.5, 0.53)] * 40}
    ff = d.expected_false_finds(rules, sims=400)
    assert ff["preopen_oc"] == {"tests": 0}
    assert ff["evening"]["established_mean"] < 0.1 and ff["preopen_cc"]["established_mean"] < 0.2
    assert 55 < ff["evening"]["validation_days_mean"] < 66  # 8% of 3 x 252
    # A planted edge is found: 75% up at 8% of days.
    hot = d.expected_false_finds({"evening": [(0.08, True, 0.75, 0.53)] * 5}, sims=200)
    assert hot["evening"]["established_mean"] > 4
    need = d.needed_up_rates({"evening": 120, "preopen_cc": 40})
    e60 = need["evening"]["days"]["60"]
    assert e60["wilson"] <= e60["bh_all_rejected"] <= e60["bh_only_rejection"]
    from scipy.stats import binom

    k = round(e60["bh_only_rejection"] * 60)
    assert binom.sf(k - 1, 60, 0.55) <= 0.1 / 120 < binom.sf(k - 2, 60, 0.55)


def test_the_2021_bar_is_the_higher_of_55_percent_and_the_years_base_rate():
    # Reading 43: 2021 is up on 62% of its 100 days. An up rule at 60% in 2021 cleared the flat
    # 55% bar but not the year's own rate; at 70% it passes, and its z is taken against 62%.
    D = 100
    y = np.where(np.arange(D) < 62, 0.01, -0.01)
    M = np.zeros((2, D), bool)
    M[0, 32:62] = True
    M[0, 62:82] = True  # 30 up + 20 down = 60%
    M[1, 27:62] = True
    M[1, 62:77] = True  # 35 up + 15 down = 70%
    rules = np.array([[0, -1, -1, -1], [1, -1, -1, -1]])
    c = d.confirm(M, rules, np.array([100, 100]), np.array([65, 65]), y, np.ones(D, bool))
    assert np.isclose(c["base"], 0.62) and np.allclose(c["bar"], 0.62)
    assert c["passed"].tolist() == [False, True]
    z = d.confirm_z(c)
    assert np.isclose(z[1], (35 - 50 * 0.62) / np.sqrt(50 * 0.62 * 0.38))
    # A down rule keeps 45% when the year is above it; in a down year the bar falls with it.
    down = d.confirm(M, rules, np.array([100, 100]), np.array([35, 35]), y, np.ones(D, bool))
    assert np.allclose(down["bar"], 0.45)
    low = d.confirm(M, rules, np.array([100, 100]), np.array([35, 35]), -y, np.ones(D, bool))
    assert np.isclose(low["base"], 0.38) and np.allclose(low["bar"], 0.38)


def test_the_within_year_null_keeps_every_years_base_rate():
    data = d.seal(synth())
    base = d.premarket_baselines(data)
    a = d.shuffled(data, 3, 7, base)
    b = d.shuffled(data, 3, 7, base, within_year=True)
    moved_rate = False
    for (index, label, snapshot), yb in b.items():
        f = data.frames[index]
        y = f.labels[label]
        if d.bh_family(label, snapshot) == "preopen_cc":
            # Not applicable: the baseline draw, the same in both nulls.
            assert np.array_equal(yb, a[(index, label, snapshot)], equal_nan=True)
            continue
        assert not np.array_equal(yb, y, equal_nan=True)
        for yr in np.unique(f.years):
            m = (f.years == yr) & np.isfinite(y)
            assert (yb[m] > 0).sum() == (y[m] > 0).sum()
            moved_rate |= (a[(index, label, snapshot)][m] > 0).sum() != (y[m] > 0).sum()
    assert moved_rate  # the across-years order does change years' rates


def test_the_report_counts_the_most_frequent_column_and_the_overlap():
    days = np.arange(np.datetime64("2016-01-04"), np.datetime64("2016-01-14"))
    conds = [d.Condition("a", "is", None, 1.0, False, "own"), d.Condition("b", "is", None, 1.0, False, "own"),
             d.Condition("c", "is", None, 1.0, False, "own")]
    M = np.array([[1, 1, 1, 1, 0, 0, 0, 0, 0, 0], [1, 1, 0, 0, 1, 1, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 1, 1, 1, 1]], bool)
    sp = d.SeriesSpace(conds, M, np.arange(3), np.zeros(3, bool), np.zeros(3, bool), set())
    rules = np.array([[0, -1, -1, -1], [0, 1, -1, -1], [2, -1, -1, -1]])
    win = {"through_confirm": np.ones(len(days), bool), "confirm": np.ones(len(days), bool)}
    con = d.concentration(sp, rules, win)
    assert con["most_frequent"] == {"features": ["a"], "rules": 2}
    # Jaccard: rule 0 (4 days) vs rule 1 (2 days, both shared) 0.5; both vs rule 2: 0.
    assert np.isclose(con["overlap_through_confirm"], 0.5 / 3, atol=1e-4)
    assert 1.5 < con["independent_through_confirm"] <= 3


def test_the_reported_base_rate_and_overlap_cover_2016_on_only():
    # The close-to-close search reads 1990 on for member-free rules, but the report's base rate
    # is that of 2016-2020 (the Mac's check of PR 720).
    data = d.seal(synth())
    res = d.run(data, beam=100, extras=False)
    f = data.frames["spx"]
    y = f.labels["cc"]
    m = (f.years >= 2016) & (f.years <= 2020) & np.isfinite(y)
    assert res["targets"]["spx-cc-close"]["rate"]["base_up_discover"] == round(float((y[m] > 0).mean()), 4)
    # The capped rules' overlap and independent bets are over 2016-2021 too.
    t = res["targets"]["spx-cc-close"]
    rows = (f.years >= 2016) & (f.years <= 2021) & np.isfinite(y)
    F = np.array([d.rule_flags(f, r["conditions"])[rows] == 1 for r in t["stage3_rules"]])
    assert t["concentration"]["overlap_through_confirm"] == d._overlap(F)
    assert t["concentration"]["independent_through_confirm"] == d._effective(F)
