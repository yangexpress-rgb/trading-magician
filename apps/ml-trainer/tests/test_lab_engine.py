"""Pattern Lab engine on synthetic data (P1c/P1d, N747, N748).

A planted rule (feature 0 high and feature 1 low) lifts the outcome in every
year; the engine must find it out of sample, call it "Holds up", keep the
control run from finding anything as strong, and give the same result from
the same seed.
"""

from __future__ import annotations

import numpy as np

from lab.engine import Dataset, block_shuffle, deflated_sharpe, effective_count, episodes_of, hac_t, participation, run_discovery, screen, verdict, years_needed, Ledger


def synthetic(planted: bool = True, n_inst: int = 60, seed: int = 3, with_market: bool = False) -> Dataset:
    rng = np.random.default_rng(seed)
    days = []
    d = np.datetime64("2016-01-04")
    while d <= np.datetime64("2024-12-31"):
        if np.is_busday(d):
            days.append(str(d))
        d += np.timedelta64(1, "D")
    n_days = len(days)
    day = np.repeat(np.arange(n_days), n_inst)
    inst = np.tile(np.arange(n_inst), n_days)
    n = len(day)
    X = rng.normal(size=(n, 6)).astype(np.float32)
    X[rng.random(n) < 0.02, 2] = np.nan
    if with_market:
        # Two market-wide columns (same for every stock on a day), as SPY/QQQ context.
        X = np.concatenate([X, rng.normal(size=(n_days, 2)).astype(np.float32)[day]], axis=1)
    market = rng.normal(0, 0.01, n_days)[day]
    ret = market + rng.normal(0, 0.03, n)
    if planted:
        ret += np.where((X[:, 0] > 0.8) & (X[:, 1] < -0.5), 0.02, 0.0)
    exit_day = np.minimum(day + 10, n_days - 1)
    keep = exit_day < n_days - 1
    return Dataset(
        X=X[keep], ret=ret[keep], win=ret[keep] > 0.01,
        day=day[keep], exit_day=exit_day[keep], inst=inst[keep], days=days,
        columns=[f"f{i}" for i in range(X.shape[1])],
        left_index=(inst[keep] % 10 == 0), unpriced_by_year={y: 200 for y in range(2016, 2025)},
        market_cols=(6, 7) if with_market else (),
    )


def test_finds_the_planted_rule_and_it_holds_up():
    ds = synthetic()
    stages = []
    result, ledger = run_discovery(ds, seed=7, trial_cap=4_000, max_conditions=3, progress=lambda s, d, t: stages.append(s))
    # The search keeps its budget (half the cap); each pooled control run gets the same.
    assert 0 < result["trials"]["search"] <= 2_000
    assert result["trials"]["control"] > result["trials"]["search"]
    assert result["control"]["runs"] == 4 and len(result["control"]["p95Each"]) == 4
    assert min(result["control"]["p95Each"]) <= result["control"]["p95"] <= max(result["control"]["p95Each"]) + 1e-9
    assert 1 <= result["outOfSample"]["effective"] <= result["outOfSample"]["tested"]
    assert 1 <= result["trials"]["effective"] <= result["trials"]["search"]
    top = result["candidates"][0]
    cols = {a["column"] for a in top["atoms"]}
    assert {"f0", "f1"} <= cols
    assert top["verdict"]["code"] == "holds_up", top["verdict"]
    assert top["yearsPositive"] >= years_needed(top["oosYears"])
    assert top["t"] > result["control"]["p95"]
    assert {"screening", "searching", "control", "validating"} <= set(stages)
    stable = {f["column"] for f in result["features"] if f["stable"]}
    assert {"f0", "f1"} <= stable


def test_a_feature_empty_in_the_first_years_is_left_out_of_the_screen():
    # As the Mac's run 1 (2026-12-17): a 252-session look-back has no value in 2016,
    # so the 2017 fold's screen (fitted on 2016 alone) sees a column with nothing in it.
    ds = synthetic()
    year = np.array([int(d[:4]) for d in ds.days])[ds.day]
    ds.X[year < 2017, 5] = np.nan
    train = year < 2017
    out = screen(ds, train, ds.win, seed=7)
    assert out["importance"][5] == 0
    assert 5 not in out["top"]
    assert len(out["importance"]) == 6
    result, _ = run_discovery(ds, seed=7, trial_cap=4_000, max_conditions=3)
    assert result["trials"]["search"] > 0
    top = result["candidates"][0]
    assert {"f0", "f1"} <= {a["column"] for a in top["atoms"]}


def test_market_only_rules_are_never_picked_and_every_year_is_scored():
    # Run 1's trial on the Mac (2026-12-17): market-only rules (excess zero by construction)
    # and rules over a handful of days won the ranking and blew up the Sharpe spread, so no
    # rule could pass. A planted rule must still hold up with market columns present.
    ds = synthetic(with_market=True)
    result, ledger = run_discovery(ds, seed=7, trial_cap=4_000, max_conditions=3)
    for c in result["candidates"]:
        assert any(a["col"] not in (6, 7) for a in c["atoms"]), c["key"]
        assert [y["year"] for y in c["years"]] == result["folds"]
        oos = [y["year"] for y in c["years"] if y["outOfSample"]]
        assert oos == [y for y in result["folds"] if y >= c["firstChosen"]]
    assert result["varSharpe"] < 1.0
    top = result["candidates"][0]
    assert {"f0", "f1"} <= {a["column"] for a in top["atoms"]}
    assert top["verdict"]["code"] == "holds_up", top["verdict"]


def test_nothing_holds_up_without_a_pattern():
    result, _ = run_discovery(synthetic(planted=False), seed=7, trial_cap=4_000, max_conditions=2)
    assert all(c["verdict"]["code"] != "holds_up" for c in result["candidates"])


def test_same_seed_same_result():
    ds = synthetic(n_inst=30)
    a, la = run_discovery(ds, seed=11, trial_cap=1_500, max_conditions=2)
    b, lb = run_discovery(ds, seed=11, trial_cap=1_500, max_conditions=2)
    assert [t.rule_key() for t in la.trials] == [t.rule_key() for t in lb.trials]
    assert a["candidates"][0]["key"] == b["candidates"][0]["key"]
    assert a["candidates"][0]["t"] == b["candidates"][0]["t"]


def test_control_keeps_each_stock_and_moves_dates_in_blocks():
    ds = synthetic(n_inst=5)
    excess, win, ok = block_shuffle(ds, 3)
    assert ok.mean() > 0.95
    assert not np.allclose(excess[ok], ds.excess[ok])
    # A stock's shuffled outcomes are its own outcomes from other dates.
    for i in range(5):
        rows = (ds.inst == i) & ok
        assert set(np.round(excess[rows], 12)) <= set(np.round(ds.excess[ds.inst == i], 12))


def test_deflated_sharpe_falls_with_more_trials():
    rng = np.random.default_rng(1)
    s = rng.normal(0.002, 0.01, 1_000)
    assert deflated_sharpe(s, 1, 0.01) > deflated_sharpe(s, 10_000, 0.01)


def test_identical_trials_count_once():
    ledger = Ledger(1_000, 1)
    m = np.zeros(1_000, bool)
    m[:300] = True
    from lab.engine import Trial, Stats, Atom
    z = Stats(0, 0, 0, 0, 0, 0)
    for k in range(50):
        ledger.add(Trial(k, 2017, False, (Atom(0, "ge", 0.8),), (0.0,), z, z), m if k % 2 else ~m)
    eff, _ = effective_count(ledger, 50)
    assert eff < 3


def test_lockbox_scores_the_frozen_rule_only():
    from lab.engine import lockbox_figures

    ds = synthetic()
    figs = lockbox_figures(ds, [
        {"column": "f0", "side": "ge", "q": 0.8, "level": 0.8},
        {"column": "f1", "side": "le", "q": 0.3, "level": -0.5},
    ])
    assert figs["events"] > 1_000 and figs["mean"] > 0.01 and figs["t"] > 10
    assert [y["year"] for y in figs["years"]][0] == 2016


def test_overlapping_holds_shrink_t_and_the_deflated_sharpe():
    # A 10-session hold: each day's outcome shares most of its path with its neighbours'.
    rng = np.random.default_rng(1)
    shocks = rng.normal(0.0004, 0.01, 2_010)
    series = np.convolve(shocks, np.ones(10), "valid")
    iid_t = series.mean() / series.std(ddof=1) * np.sqrt(len(series))
    assert hac_t(series, 9) < iid_t / 2
    # Above the benchmark, fewer independent days mean less certainty that it is real.
    assert 0.5 < deflated_sharpe(series, 2, 1e-8, lag=9) < deflated_sharpe(series, 2, 1e-8, lag=0)


def test_few_spells_and_in_sample_years_do_not_pass():
    has = np.zeros(500, bool)
    has[100:121] = True  # one burst of 21 sessions
    assert episodes_of(has, 10) <= 3
    base = {
        "events": 5_000, "days": 400, "episodes": 40, "dsrEffective": 0.99, "t": 9.0,
        "yearsPositive": 6, "oosYears": 8, "bias": {"worstDsrEffective": 0.99, "worstMean": 0.001},
    }
    assert verdict(base, 3.0)["code"] == "holds_up"
    assert verdict({**base, "episodes": 3}, 3.0)["code"] == "too_few"
    assert verdict({**base, "days": 21}, 3.0)["code"] == "too_few"
    # Steadiness counts out-of-sample years only, needs at least 3 of them, and 75% positive.
    v = verdict({**base, "yearsPositive": 2, "oosYears": 2}, 3.0)
    assert v["code"] == "too_few" and "out-of-sample years: 2" in v["text"]
    assert verdict({**base, "yearsPositive": 3, "oosYears": 3}, 3.0)["code"] == "holds_up"
    assert verdict({**base, "yearsPositive": 3, "oosYears": 4}, 3.0)["code"] == "holds_up"
    v = verdict({**base, "yearsPositive": 2, "oosYears": 3}, 3.0)
    assert v["code"] == "unsteady" and "2 of 3 out-of-sample" in v["text"] and "needs 3" in v["text"]
    assert verdict({**base, "yearsPositive": 5, "oosYears": 8}, 3.0)["code"] == "unsteady"
    assert [years_needed(n) for n in range(3, 9)] == [3, 3, 4, 5, 6, 6]


def test_out_of_sample_correction_counts_alike_candidates_once():
    rng = np.random.default_rng(3)
    base = rng.normal(size=500)
    alike = np.array([base + rng.normal(scale=0.01, size=500) for _ in range(10)])
    apart = rng.normal(size=(10, 500))
    eff_alike, _ = participation(alike, 10)
    eff_apart, _ = participation(apart, 10)
    assert eff_alike < 2 and eff_apart > 8
