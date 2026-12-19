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


def synth(seed: int = 1, planted: bool = True, from_year: str = "2012-01-02"):
    """Two indexes over business days 2012-2024; 2012-2015 is member-free history. With
    ``planted``, own_a in its lowest 20% and own_b in its top 30% is an up day 90% of the time."""
    rng = np.random.default_rng(seed)
    days = np.arange(np.datetime64(from_year), np.datetime64("2024-12-31"))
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


def test_stages_1_2_never_read_a_label_of_2022_or_later():
    data = synth()
    flipped = _with_labels(data, lambda days, y: np.where(days >= np.datetime64("2022-01-01"), -y, y))
    a = d.run(d.seal(data), beam=200)
    b = d.run(d.seal(flipped), beam=200)
    assert json.dumps(a, sort_keys=True, default=str) == json.dumps(b, sort_keys=True, default=str)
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
    # Several cut points of the planted rule survive (q10/q20 x q70/q80); the cleanest ones clear stage 3.
    found = [s for s in t["survivors"] if {(c["feature"], c["op"]) for c in s["conditions"]} == {("own_a", "le"), ("own_b", "ge")}]
    assert all(s["direction"] == "up" for s in found)
    assert any(s["validate"]["established"] and s["validate"]["years_held"] >= 2 for s in found)
    assert res["established"] >= 1 and res["stage3_tests"] >= len(t["survivors"])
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


def test_months_move_whole():
    rng = np.random.default_rng(0)
    days = np.arange(np.datetime64("2020-01-01"), np.datetime64("2021-12-31"))
    y = rng.normal(size=len(days))
    y[10] = np.nan
    out = d.month_shuffle(days, y, np.random.default_rng(1))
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
