"""Meta-labeling v1 model (spec §3-§7): weights, purge, signal features, bootstrap, accounts, pass bar."""

from __future__ import annotations

import numpy as np

from lab import meta
from lab import meta_model as mm
from tests.test_lab_meta import calendar, cap_panel, flat_bars


def rows_for(n_days: int, labels: list[tuple[int, int, bool]]) -> mm.Rows:
    """Rows on a plain calendar: (signal day, exit day or -1, first) per row, one feature."""
    cal = calendar("2018-01-02", n_days)
    k = len(labels)
    cix = np.array([d for d, _, _ in labels])
    end = np.array([e for _, e, _ in labels])
    y = np.array([0.01 if e >= 0 else np.nan for _, e, _ in labels])
    sig = {
        "rule": np.array(["cap_strict"] * k, dtype=object),
        "day": cal[cix],
        "instrument_id": np.array([f"id-{i}" for i in range(k)], dtype=object),
        "symbol": np.array([f"S{i}" for i in range(k)], dtype=object),
        "first": np.array([f for _, _, f in labels]),
        "y_ret": y,
        "y_win": (y > 0).astype(float),
    }
    return mm.Rows(sig, np.zeros((k, 1), dtype=np.float32), ["x"], [], cal, cix, end)


def test_train_mask_purges_by_label_end_and_embargoes_ten_sessions() -> None:
    rows = rows_for(80, [(10, 15, True), (40, 45, True), (52, 57, True), (55, 62, True), (20, -1, True), (12, 17, False)])
    t = 60
    got = mm.train_mask(rows, t)
    # 10: ok; 40: ok (40 < 50, ends 45 < 60); 52: embargoed (in the 10 sessions before t); 55: label ends after t;
    # 20: no label; 12: not a first true day.
    assert got.tolist() == [True, True, False, False, False, False]


def test_rule_weights_cap_a_dominant_rule_at_half() -> None:
    rule = np.array(["a"] * 8 + ["b"] * 2, dtype=object)
    w = mm.rule_weights(rule)
    assert abs(w[rule == "a"].sum() / w.sum() - 0.5) < 1e-12 and abs(w.mean() - 1) < 1e-12
    even = np.array(["a"] * 5 + ["b"] * 5, dtype=object)
    assert np.allclose(mm.rule_weights(even), 1.0)


def test_signal_features_margins_crowding_and_days_since() -> None:
    cal = calendar("2022-03-01", 30)
    panel = cap_panel(cal, {"AAA": [3, 4, 12], "BBB": [4]}, ["AAA", "BBB"])
    rule = meta.RULES["cap_strict"]
    g = meta.generate(panel, rule, None)
    f = mm.signal_features(meta.Built(rule, panel, None, g))
    k = {(str(s), int(np.searchsorted(cal, d))): j for j, (s, d) in enumerate(zip(g["symbol"], g["day"]))}
    assert abs(f["sig_margin_rev_ret_1"][k[("AAA", 3)]] - 0.01) < 1e-12  # -0.06 against <= -0.05
    assert np.isnan(f["sig_margin_rev_rsi_2"][k[("AAA", 3)]])  # not one of cap_strict's conditions
    assert f["sig_crowding"][k[("AAA", 4)]] == 1 and f["sig_crowding"][k[("AAA", 3)]] == 0
    assert np.isnan(f["sig_days_since_prev"][k[("AAA", 3)]])
    assert f["sig_days_since_prev"][k[("AAA", 4)]] == 1  # the day after its first true day
    assert f["sig_days_since_prev"][k[("AAA", 12)]] == 9  # from the first true day on 3


def test_month_bootstrap_auc_separates_signal_from_noise() -> None:
    rng = np.random.default_rng(1)
    n = 600
    y = (rng.random(n) < 0.5).astype(float)
    months = np.array(["2022-%02d" % (1 + i % 12) for i in range(n)], dtype="datetime64[M]")
    good = mm.month_bootstrap_auc(y + rng.normal(0, 0.8, n), y, months, n=300)
    noise = mm.month_bootstrap_auc(rng.random(n), y, months, n=300)
    assert good["auc"] > 0.65 and good["p"] < 0.05
    assert noise["p"] > 0.05


def test_chained_years_and_pass_lines() -> None:
    a = {"nav": [11000.0, 9900.0]}
    b = {"nav": [10000.0, 12000.0]}
    c = mm.chained([a, b])
    assert abs(c["total_return"] - (1.1 * 0.9 * 1.0 * 1.2 - 1)) < 1e-12
    assert abs(c["max_drawdown"] - 0.1) < 1e-12
    years = lambda r: {str(y): {"return": r} for y in mm.TEST_YEARS}  # noqa: E731
    lines = mm.pass_lines(
        {"auc": 0.6, "p": 0.01},
        {"sharpe": 0.5, "max_drawdown": 0.2, "total_return": -0.10},
        {"sharpe": 0.8, "max_drawdown": 0.15, "total_return": -0.105},
        years(-0.03),
        years(-0.03),
    )
    assert [x["passed"] for x in lines] == [True, True, True, True, True]  # -10.5% is within 10% of -10%
    lines = mm.pass_lines({"auc": 0.56, "p": 0.2}, {"sharpe": 0.5, "max_drawdown": 0.2, "total_return": 0.3},
                          {"sharpe": 0.6, "max_drawdown": 0.25, "total_return": 0.2}, years(0.1), years(-0.1))
    assert [x["passed"] for x in lines] == [False, False, False, False, False]


def test_two_tier_sizes_halve_the_lower_tier() -> None:
    cal = calendar("2022-03-01", 20)
    panel = cap_panel(cal, {"AAA": [3], "BBB": [3]}, ["AAA", "BBB"])
    rule = meta.RULES["cap_strict"]
    bars = flat_bars(cal, ["id-AAA", "id-BBB"])
    g = meta.generate(panel, rule, bars)
    score = np.where(g["symbol"] == "AAA", 0.7, 0.55)
    sizes = mm.tier_sizes(score, 0.5, 0.6)
    r = meta.app_account(rule, g, bars, None, 0, 19, sizes=sizes)
    spent = {t["symbol"]: t["shares"] * t["entry_px"] for t in r["trades"]}
    assert 1900 < spent["AAA"] <= 2000 and 900 < spent["BBB"] <= 1000


def test_removed_trades_lists_losses_avoided_and_wins_missed() -> None:
    t = lambda s, d, r: {"symbol": s, "entry_day": d, "exit_day": d, "return": r}  # noqa: E731
    as_is = [t("A", "1", -0.2), t("B", "1", 0.1), t("C", "2", -0.05), t("D", "2", 0.3)]
    got = mm.removed_trades(as_is, [t("B", "1", 0.1)])
    assert got["count"] == 3
    assert [x["symbol"] for x in got["losses_avoided"]] == ["A", "C"]
    assert [x["symbol"] for x in got["wins_missed"]] == ["D"]


def test_fit_learns_a_planted_signal() -> None:
    lgb = mm.m.lightgbm()
    rng = np.random.default_rng(3)
    n = 3000
    x = rng.normal(size=n)
    y = (x + rng.normal(0, 0.7, n) > 0).astype(float)
    rows = rows_for(3100, [(i, i + 5, True) for i in range(n)])
    rows.X = np.c_[np.zeros(n), x].astype(np.float32)
    rows.features = ["rule_code", "x"]
    rows.categorical = [0]
    rows.sig["y_win"] = y
    rows.sig["y_ret"] = np.where(y > 0, 0.02, -0.02)
    s = mm.SERIES["win"]
    train = np.arange(n) < 2000
    model = mm.fit(lgb, rows, s, train, {"num_leaves": 7, "min_data_in_leaf": 50, "lambda_l2": 1.0, "num_threads": 1}, 60)
    test = ~train
    assert mm.m.auc(model.predict(rows.X[test]), y[test]) > 0.75


def test_rule_gets_own_cutoff_only_with_30_signal_days(monkeypatch) -> None:
    # cap_strict: 40 signals on 5 days (one event); pullback_v3b: 40 signals on 40 days.
    days = [10] * 8 + [11] * 8 + [12] * 8 + [13] * 8 + [14] * 8 + list(range(20, 60))
    rows = rows_for(300, [(d, d + 5, True) for d in days])
    rows.sig["rule"] = np.array(["cap_strict"] * 40 + ["pullback_v3b"] * 40, dtype=object)
    score = np.linspace(0.3, 0.7, 80)
    best = {"cap_strict": 0.5, "pullback_v3b": 0.6}

    def fake_account(rows, rule, c0, c1, keep=None, sizes=None):
        if keep is None:
            return {"sharpe": 0.0, "trades": [{}]}
        th = float(score[keep].min()) if keep.any() else 1.0
        return {"sharpe": -abs(th - best.get(rule, 0.45)), "trades": [{}]}

    monkeypatch.setattr(mm, "account", fake_account)
    assert mm.signal_days(rows, "cap_strict", (2018,)) == 5
    assert mm.signal_days(rows, "pullback_v3b", (2018,)) == 40
    got = mm.choose_thresholds(rows, mm.SERIES["win"], score, (2018,))
    assert got["pullback_v3b"]["cutoff_from"] == "own" and abs(got["pullback_v3b"]["p_star"] - 0.6) < 0.03
    assert got["cap_strict"]["cutoff_from"] == "pooled"
    assert got["cap_strict"]["p_star"] == got["pooled"]["p_star"]
    assert abs(got["cap_strict"]["own"]["p_star"] - 0.5) < 0.03
    assert got["pooled"]["rules"] == list(mm.MODEL_RULES)


def test_main_runs_a_stage_whose_result_has_its_own_seconds(monkeypatch, tmp_path) -> None:
    # The Mac's first walk crashed here: walk's result carries "seconds" too.
    monkeypatch.setattr(mm, "stage_walk", lambda home, url, s: {"series": s.key, "seconds": 1.5, "refits": 72})
    assert mm.main(["walk", "--home", str(tmp_path)]) == 0


def test_report_names_each_folds_early_stopping_and_scored_trees() -> None:
    r = {
        "series": "win", "objective": "binary", "excluded_signals": [], "counts": {},
        "settings": {"chosen_by": "x", "trees": 50}, "fold_trees": {"2019": 1, "2020": 1, "2021": 80},
        "fold_trees_used": {"2019": 50, "2020": 50, "2021": 80},
        "cv_grid": [], "thresholds": {}, "walk": {"first_refit": "2019-01-02", "started_late": False, "refits": 72, "scored": 1},
        "auc_by_year": {}, "rules": {}, "calibration": [], "importance": {},
    }
    mm.meta.counts_markdown = lambda c: ""  # noqa: ARG005
    md = mm.markdown(r)
    assert "2019: early stopping 1, scored with 50" in md and "2021: early stopping 80, scored with 80" in md


def test_a_year_without_trades_counts_as_cash(monkeypatch) -> None:
    # pullback_v3b on the Mac: 0.70 traded only in 2021 (Sharpe 2.09) and won on that year alone.
    days = list(range(10, 50)) + list(range(260, 300)) + list(range(520, 560))
    rows = rows_for(800, [(d, d + 5, True) for d in days])
    rows.sig["rule"] = np.array(["pullback_v3b"] * len(days), dtype=object)
    score = np.where(np.array(days) >= 520, 0.72, 0.66)
    year = lambda c0: int(str(rows.calendar[c0])[:4])  # noqa: E731
    table = {0.65: {2018: 0.75, 2019: 2.25, 2020: 1.82}, 0.70: {2020: 2.09}}

    def fake_account(rows, rule, c0, c1, keep=None, sizes=None):
        th = 0.0 if keep is None else min(t for t in table if (score[keep] >= t).all()) if keep.any() else 1.0
        y = year(c0)
        if keep is not None and not (keep & (rows.cix >= c0) & (rows.cix <= c1)).any():
            return {"sharpe": None, "trades": []}
        v = table.get(th, {}).get(y, 0.5)
        return {"sharpe": v, "trades": [{}]}

    monkeypatch.setattr(mm, "account", fake_account)
    s = mm.MetaSeries("t", "binary", "binary_logloss", (0.65, 0.70))
    got = mm.choose_thresholds(rows, s, score, (2018, 2019, 2020))
    assert got["pullback_v3b"]["trades_at_cutoff"] == {"2018": 1, "2019": 1, "2020": 1}
    assert got["pullback_v3b"]["p_star"] == 0.65  # 0.70 averages 0, 0, 2.09 = 0.70 < 1.61


def test_cv_folds_score_with_at_least_the_refits_tree_floor() -> None:
    assert mm.fold_tree_count(1) == mm.MIN_TREES == 50
    assert mm.fold_tree_count(120) == 120


def test_a_cutoff_must_keep_40_percent_of_the_trades(monkeypatch) -> None:
    # 0.70 keeps 1 trade in 10 with a great Sharpe; the floor rules it out and 0.65 (keeps 6) wins.
    days = list(range(10, 50))
    rows = rows_for(300, [(d, d + 5, True) for d in days])
    rows.sig["rule"] = np.array(["pullback_v3b"] * len(days), dtype=object)
    score = np.array([0.72] * 4 + [0.66] * 20 + [0.5] * 16)
    kept = {None: 10, 0.65: 6, 0.70: 1}
    sharpe = {None: 0.5, 0.65: 1.0, 0.70: 3.0}

    def fake_account(rows, rule, c0, c1, keep=None, sizes=None):
        th = None if keep is None else (0.70 if score[keep].min() >= 0.70 else 0.65)
        return {"sharpe": sharpe[th], "trades": [{}] * kept[th]}

    monkeypatch.setattr(mm, "account", fake_account)
    s = mm.MetaSeries("t", "binary", "binary_logloss", (0.65, 0.70))
    got = mm.choose_thresholds(rows, s, score, (2018,))
    e = got["pullback_v3b"]
    assert e["p_star"] == 0.65 and abs(e["keep_share"] - 0.6) < 1e-9 and e["keep_floor_met"]
    grid = {g["threshold"]: g for g in e["grid"]}
    assert grid[0.70]["meets_keep_floor"] is False and abs(grid[0.70]["keep_share"] - 0.1) < 1e-9
    # Pooled share counts the trades of every rule together.
    assert abs(got["pooled"]["keep_share"] - 0.6) < 1e-9


def test_no_cutoff_keeping_40_percent_falls_back_to_the_lowest(monkeypatch) -> None:
    days = list(range(10, 50))
    rows = rows_for(300, [(d, d + 5, True) for d in days])
    rows.sig["rule"] = np.array(["pullback_v3b"] * len(days), dtype=object)
    score = np.full(len(days), 0.9)

    def fake_account(rows, rule, c0, c1, keep=None, sizes=None):
        return {"sharpe": 1.0, "trades": [{}] * (10 if keep is None else 1)}

    monkeypatch.setattr(mm, "account", fake_account)
    s = mm.MetaSeries("t", "binary", "binary_logloss", (0.65, 0.70))
    e = mm.choose_thresholds(rows, s, score, (2018,))["pullback_v3b"]
    assert e["p_star"] == 0.65 and e["keep_floor_met"] is False
