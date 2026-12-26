"""The LightGBM series trainer (ADR 0212): purge, embargo, weights, stages end to end, holdout once."""

from __future__ import annotations

import json
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pytest

pa = pytest.importorskip("pyarrow")
pq = pytest.importorskip("pyarrow.parquet")
pytest.importorskip("lightgbm")

from lab import model as m  # noqa: E402


# Lab series under test (named once so no line reads like a credential).
MAIN_SERIES = "ml_v1-lgbm-xs5-sp500"
NOIX_SERIES = MAIN_SERIES + "-noix"

def business_days(start: date, end: date) -> list[date]:
    out, d = [], start
    while d <= end:
        if d.weekday() < 5 and (d.month, d.day) != (1, 1):
            out.append(d)
        d += timedelta(days=1)
    return out


def write_store(home: Path, n_stocks: int = 24, end: date = date(2025, 6, 30)) -> list[date]:
    """A small ml_v1 store: one signal (rev_ret_5_1 predicts the next 5 days, reversed), noise."""
    rng = np.random.default_rng(1)
    days = business_days(date(2016, 1, 4), end)
    ids = [f"00000000-0000-4000-8000-{k:012d}" for k in range(n_stocks)]
    rows = {k: [] for k in ["date", "instrument_id", "symbol", "universe", "sector", "rev_ret_5_1", "rev_ret_1", "mom_ret_21",
                            "mkt_spy_ma_dist_200", "mkt_spy_ret_1", "mkt_vix", "ix_capitulation", "rev_ret_5_1__rank",
                            "rev_rsi_2", "rev_ma_dist_5", "ix_oversold_uptrend", "ix_drop_x_relvol", "ix_drop_x_regime",
                            "rev_ret_5_1__srank", "rev_ret_1__rank", "rev_ret_60_1"]}
    labels = {k: [] for k in m_labels()}
    for t, d in enumerate(days):
        spy = rng.normal(0, 0.01)
        regime = 0.05 * np.sin(t / 60)
        vix = 18 + 10 * abs(np.sin(t / 90))
        sig = rng.normal(0, 0.03, n_stocks)
        fwd = -0.3 * sig + rng.normal(0, 0.03, n_stocks)
        med = float(np.median(fwd))
        for k, iid in enumerate(ids):
            rows["date"].append(d)
            rows["instrument_id"].append(iid)
            rows["symbol"].append(f"S{k}")
            rows["universe"].append("sp500")
            rows["sector"].append(["Tech", "Health", "Energy"][k % 3])
            rows["rev_ret_5_1"].append(float(sig[k]))
            rows["rev_ret_1"].append(float(rng.normal(0, 0.02)))
            rows["mom_ret_21"].append(float(rng.normal(0, 0.05)))
            rows["mkt_spy_ma_dist_200"].append(regime)
            rows["mkt_spy_ret_1"].append(spy)
            rows["mkt_vix"].append(vix)
            rows["ix_capitulation"].append(float(sig[k] < -0.05))
            rows["rev_ret_5_1__rank"].append(float(k))
            rows["rev_rsi_2"].append(float(rng.uniform(0, 100)))
            rows["rev_ma_dist_5"].append(float(rng.normal(0, 0.02)))
            rows["ix_oversold_uptrend"].append(float(rng.random() < 0.05))
            rows["ix_drop_x_relvol"].append(float(rng.normal(0, 0.02)))
            rows["ix_drop_x_regime"].append(float(rng.normal(0, 0.02)))
            rows["rev_ret_5_1__srank"].append(float(np.argsort(np.argsort(sig))[k] / (n_stocks - 1)))
            rows["rev_ret_1__rank"].append(float(rng.random()))
            rows["rev_ret_60_1"].append(float(rng.normal(0, 0.1)))
            if t + 10 < len(days):
                labels["date"].append(d)
                labels["instrument_id"].append(iid)
                labels["symbol"].append(f"S{k}")
                labels["universe"].append("sp500")
                labels["y_fwd_ret_5"].append(float(fwd[k]))
                labels["y_fwd_ret_10"].append(float(fwd[k]))
                labels["y_fwd_ret_5_xs"].append(float(fwd[k] - med))
                labels["y_hit_up3_dn3_10"].append(float(fwd[k] > 0))
                labels["label_end_date_5"].append(days[t + 5])
                labels["label_end_date_10"].append(days[t + 10])
    root = home / "lab" / "ml" / "ml_v1"
    for table, sub in ((rows, ""), (labels, "labels")):
        t = pa.table(table)
        years = np.array([d.year for d in table["date"]])
        for y in sorted(set(years)):
            path = root / sub / f"year={y}" / "data.parquet" if sub else root / f"year={y}" / "data.parquet"
            path.parent.mkdir(parents=True, exist_ok=True)
            pq.write_table(t.filter(pa.array(years == y)), path)
    return days


def m_labels() -> list[str]:
    return ["date", "instrument_id", "symbol", "universe", "y_fwd_ret_5", "y_fwd_ret_10", "y_fwd_ret_5_xs",
            "y_hit_up3_dn3_10", "label_end_date_5", "label_end_date_10"]


@pytest.fixture()
def fast(monkeypatch):
    monkeypatch.setattr(m, "GRID", [{"num_leaves": 7, "min_data_in_leaf": 200, "lambda_l2": 1.0},
                                    {"num_leaves": 15, "min_data_in_leaf": 200, "lambda_l2": 10.0}])
    monkeypatch.setattr(m, "MAX_TREES", 40)
    monkeypatch.setattr(m, "EARLY_STOP", 10)


def test_purge_and_embargo_on_every_refit(tmp_path: Path) -> None:
    write_store(tmp_path, n_stocks=6, end=date(2020, 12, 31))
    data = m.load(tmp_path, m.SERIES[MAIN_SERIES])
    for t in m.refit_days(data.days)[1:]:
        mask = m.train_mask(data, t)
        if not mask.any():
            continue
        # Purge: every training label ends before the prediction date.
        assert data.label_end[mask].max() < data.days[t]
        # Embargo: nothing dated within the 10 trading days before it.
        assert data.day_ix[mask].max() < t - m.EMBARGO_DAYS
    assert str(data.days[m.first_refit(data)]) == "2019-02-01"


def test_day_weights_average_one_and_days_count_equally() -> None:
    day_ix = np.array([0, 0, 0, 0, 1, 2, 2])
    w = m.day_weights(day_ix)
    assert w.mean() == pytest.approx(1.0)
    sums = [w[day_ix == d].sum() for d in (0, 1, 2)]
    assert sums == pytest.approx([sums[0]] * 3)


def test_metrics() -> None:
    x = np.arange(50, dtype=float)
    assert m.spearman(x, 2 * x + 1) == pytest.approx(1.0)
    assert m.spearman(x, -x) == pytest.approx(-1.0)
    assert m.decile_spread(x, x) == pytest.approx(45.0)
    assert m.newey_west_t(np.ones(20)) != m.newey_west_t(np.r_[np.ones(10), -np.ones(10)])


def test_stages_end_to_end(tmp_path: Path, fast) -> None:
    write_store(tmp_path)
    key = MAIN_SERIES
    with pytest.raises(SystemExit):
        m.main(["walk", "--home", str(tmp_path)])  # settings not frozen yet
    m.main(["cv", "--home", str(tmp_path)])
    with pytest.raises(SystemExit):
        m.main(["cv", "--home", str(tmp_path)])  # frozen once
    with pytest.raises(SystemExit):
        m.main(["holdout", "--home", str(tmp_path)])  # walk first
    m.main(["walk", "--home", str(tmp_path)])
    runs = sorted((tmp_path / "lab/ml/models" / key / "runs").glob("*.json"))
    assert runs[0].stem == "2019-02-01" and runs[-1].stem == "2024-12-02"
    for path in runs:
        r = json.loads(path.read_text())
        run = r["run"]
        assert run["maxLabelEnd"] < run["predictionDate"] <= run["servesTo"] < m.HOLDOUT_FROM
        assert all(run["predictionDate"] <= d <= run["servesTo"] for _, _, d in r["predictions"])
    m.main(["holdout", "--home", str(tmp_path)])
    with pytest.raises(SystemExit):
        m.main(["holdout", "--home", str(tmp_path)])  # scored once
    with pytest.raises(SystemExit):
        m.main(["walk", "--home", str(tmp_path)])  # closed after the holdout
    holdout = json.loads((tmp_path / "lab/ml/models" / key / "holdout.json").read_text())
    settings = json.loads((tmp_path / "lab/ml/models" / key / "settings.json").read_text())
    assert holdout["started_at"] > settings["frozen_at"]
    m.main(["report", "--home", str(tmp_path)])
    report = json.loads((tmp_path / "lab/ml/models" / key / "report.json").read_text())
    walk = report["periods"]["walk_2019_2024"]
    # The planted signal is found, and beats nothing-but-noise baselines' sign.
    assert walk["model"]["mean_ic"] > 0.1
    assert "rev_ret_5_1 (−, reversal)" in walk["baselines"]
    assert walk["portfolio"]["top10"]["annual_return"] > walk["portfolio"]["ew_universe"]["annual_return"]
    assert "holdout" in report["periods"] and report["verdict"]["promoted"] in (True, False)
    assert (tmp_path / "lab/ml/models" / key / "report.md").read_text().startswith(f"# {key}")
    # §10.2: a past month refits to the same predictions.
    out = m.stage_repro(tmp_path, m.SERIES[key], "2021-06")
    assert out["run"] and out["missing"] == 0 and out["max_abs_diff"] == 0.0
    # The no-interaction series copies the frozen settings and leaves ix_ columns out.
    noix = m.load(tmp_path, m.SERIES[NOIX_SERIES])
    assert not any(f.startswith("ix_") for f in noix.features)
    assert m.frozen_settings(tmp_path, m.SERIES[NOIX_SERIES])["trees"] == settings["trees"]


def test_sleeve_risk_reads_the_swings_inside_five_days() -> None:
    """Alternating +-4% 5-day sleeves: the smoothed daily curve looks calm, non-overlapping returns don't."""
    sleeves = {d: (0.04 if (d // 5) % 2 == 0 else -0.04) for d in range(0, 500)}
    risk = m.sleeve_risk(sleeves)
    assert risk["volatility"] == pytest.approx(0.04 * np.sqrt(252 / 5), rel=0.02)
    assert abs(risk["sharpe"]) < 0.2
    assert risk["max_drawdown"] >= 0.04
    # A day without a sleeve is cash at 0, not skipped.
    gaps = m.sleeve_risk({0: 0.10, 10: 0.10})
    assert gaps["volatility"] > 0

def test_lightgbm_reruns_with_sklearn_libomp_on_a_mac(monkeypatch):
    """On macOS, a libomp loaded by path doesn't satisfy lib_lightgbm's @rpath: the
    command runs again with scikit-learn's .dylibs on DYLD_FALLBACK_LIBRARY_PATH."""
    import builtins
    import os
    import sys

    from lab import model

    real_import = builtins.__import__

    def failing(name, *args, **kwargs):
        if name == "lightgbm":
            raise OSError("Library not loaded: @rpath/libomp.dylib")
        return real_import(name, *args, **kwargs)

    calls = []

    class Ran(Exception):
        pass

    def execve(path, argv, env):
        calls.append((path, argv, env))
        raise Ran

    monkeypatch.setattr(builtins, "__import__", failing)
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(os, "execve", execve)
    monkeypatch.delenv("DYLD_FALLBACK_LIBRARY_PATH", raising=False)
    try:
        model.lightgbm()
    except Ran:
        pass
    assert len(calls) == 1
    path, argv, env = calls[0]
    assert path == sys.executable
    assert env["DYLD_FALLBACK_LIBRARY_PATH"].endswith("sklearn/.dylibs")

    # Already on the path: no second run, the plain error instead.
    monkeypatch.setenv("DYLD_FALLBACK_LIBRARY_PATH", env["DYLD_FALLBACK_LIBRARY_PATH"])
    try:
        model.lightgbm()
        raise AssertionError("expected RuntimeError")
    except RuntimeError as e:
        assert "libomp" in str(e)
    assert len(calls) == 1


def test_events_counts_v2_event_rows_per_year_before_the_holdout(tmp_path: Path) -> None:
    write_store(tmp_path, end=date(2025, 3, 31))
    out = m.stage_events(tmp_path)
    assert "2025" not in out["years"] and "2016" in out["years"]
    y = out["years"]["2019"]
    assert 0 < y["event_rows"] <= y["member_days"]
    assert max(y[t] for t in m.EVENT_TYPES) <= y["event_rows"] <= sum(y[t] for t in m.EVENT_TYPES)
    # rsi2 < 10 alone is ~10% of rows (uniform 0-100 in the fixture).
    assert 0.07 < y["rsi2"] / y["member_days"] < 0.13


def test_walk_only_verdict_is_not_promoted_and_names_the_numbers() -> None:
    walk = {"model": {"mean_ic": 0.0041, "nw_t": 0.48}, "portfolio": {"top10": {"annual_return": -0.039}, "ew_universe": {"annual_return": 0.105}}}
    v = m.verdict({"periods": {"walk_2019_2024": walk}}, holdout_done=False)
    assert v["promoted"] is False
    assert "0.0041" in v["why"] and "does not beat" in v["why"] and "holdout kept sealed" in v["why"]


V2_RANK = ("ml_v2-rank-xs5-sp500", "ml_v2-rank-xs10-sp500")
V2_EVENT = ("ml_v2-event-hit10-sp500", "ml_v2-event-fwd5-sp500")


def fake_bars(store_url, data, grant=None):
    """Bars for the fixture: a random walk per instrument on the full calendar."""
    from lab import model_v2 as v2

    cal = data.calendar
    rng = np.random.default_rng(3)
    out = {}
    for iid in sorted({str(x) for x in data.instrument}):
        c = 100 * np.cumprod(1 + rng.normal(0, 0.01, len(cal)))
        o = c * (1 + rng.normal(0, 0.002, len(cal)))
        out[iid] = [(str(d), float(a), float(b)) for d, a, b in zip(cal, o, c)]
    return v2.make_bars(cal, out)


@pytest.fixture()
def v2_fast(monkeypatch):
    """Two grid points and few trees per v2 series, so the stages run in seconds."""
    import dataclasses

    series = dict(m.SERIES)
    for key in (*V2_RANK, *V2_EVENT):
        s = series[key]
        grid = s.grid[:2] if key in V2_RANK else tuple({**g, "min_data_in_leaf": 20} for g in s.grid[:2])
        series[key] = dataclasses.replace(s, grid=grid, max_trees=60, min_trees=12)
    monkeypatch.setattr(m, "SERIES", series)
    monkeypatch.setattr(m, "EARLY_STOP", 10)
    from lab import model_v2 as v2

    monkeypatch.setattr(v2, "load_bars", fake_bars)
    monkeypatch.setattr(v2, "RANDOM_SEEDS", 2)


def test_v2_rank_features_are_ranks_and_flags_only(tmp_path: Path) -> None:
    write_store(tmp_path, end=date(2019, 12, 31))
    data = m.load(tmp_path, m.SERIES["ml_v2-rank-xs5-sp500"])
    assert "sector" not in data.features and data.categorical == []
    assert all(f.endswith(("__rank", "__srank")) or f in m.IX_FLAGS for f in data.features)
    assert "ix_drop_x_relvol__rank" in data.features and "rev_ret_5_1" not in data.features
    q = data.yq[np.isfinite(data.yq)]
    assert set(np.unique(q)) == {0, 1, 2, 3, 4}
    # xs10: the 10-day return less the day's median, purged on its 10-day end.
    d10 = m.load(tmp_path, m.SERIES["ml_v2-rank-xs10-sp500"])
    day = d10.day_ix == 5
    assert abs(np.nanmedian(d10.y[day])) < 1e-12 and d10.hold == 10


def test_v2_event_series_keep_event_rows_only(tmp_path: Path) -> None:
    write_store(tmp_path, end=date(2019, 12, 31))
    full = m.load(tmp_path, m.SERIES[MAIN_SERIES])
    ev = m.load(tmp_path, m.SERIES["ml_v2-event-hit10-sp500"])
    assert len(ev.y) == int(m.event_rows(full).sum()) and m.event_rows(ev).all()
    assert len(ev.calendar) == len(full.days)
    assert set(np.unique(ev.y[np.isfinite(ev.y)])) <= {0.0, 1.0}
    assert "y_fwd_ret_5_xs" in ev.extra


def sim_data(n_days: int, per_day: int, hold: int = 5):
    """per_day events on each of the first n_days days, instrument k on day d = id d*per_day+k."""
    from lab import model_v2 as v2

    cal = np.array([np.datetime64("2022-01-03") + np.timedelta64(i, "D") for i in range(n_days + 12)])
    n = n_days * per_day
    ids = np.array([f"i{r}" for r in range(n)], dtype=object)
    data = m.Data(days=cal[:n_days], day_ix=np.repeat(np.arange(n_days), per_day), instrument=ids,
                  symbol=ids.copy(), X=np.zeros((n, 1), dtype=np.float32), features=["x"], categorical=[],
                  y=np.zeros(n), ret5=np.full(n, np.nan), label_end=np.full(n, np.datetime64("NaT", "D")),
                  hold=hold, calendar=cal)
    flat = {iid: [(str(d), 100.0, 100.0) for d in cal] for iid in ids}
    return v2, data, cal, flat


def test_event_run_slots_fills_exits_and_halts() -> None:
    v2, data, cal, flat = sim_data(20, 4)
    # i0 (day 0, best score) rises to 110 at its exit open; i1 halts after day 2 at close 90.
    flat["i0"] = [(str(d), 100.0 if k < 6 else 110.0, 100.0 if k < 5 else 110.0) for k, d in enumerate(cal)]
    flat["i1"] = [(str(d), 100.0, 100.0 if k < 2 else 90.0) for k, d in enumerate(cal) if k <= 2]
    # i2 has no bar at its entry open (day 1): no fill.
    flat["i2"] = [(str(d), 100.0, 100.0) for k, d in enumerate(cal) if k != 1]
    bars = v2.make_bars(cal, flat)
    signals = v2.signals_by_day(data, bars, np.arange(len(data.y)), np.tile([4.0, 3.0, 2.0, 1.0], 20))
    run = v2.event_run(data, bars, signals, 0, 19, cost=0.0)
    # day 0 takes 3 (i2 then doesn't fill), day 1 two more (5 slots), days 2-4 none; the day-0
    # positions leave at the open of day 6, so day 5's close takes 2 again, and so on.
    assert run["picked"][:3] == [0, 1, 2] and run["picked"][3:5] == [4, 5]
    pnl = run["total_return"] * 10000
    # i0: 20 shares +$10 each = +200; i1 sold at its last close 90: 20 x -10 = -200; rest flat.
    assert pnl == pytest.approx(0.0, abs=1e-6)
    assert run["max_drawdown"] > 0  # the halted name is marked down before its sale


def test_event_run_no_rebuy_and_fresh_years() -> None:
    v2, data, cal, flat = sim_data(10, 1)
    data.instrument[:] = "same"  # one name signalling every day
    bars = v2.make_bars(cal, {"same": flat["i0"]})
    signals = v2.signals_by_day(data, bars, np.arange(10), np.ones(10))
    run = v2.event_run(data, bars, signals, 0, 9, cost=0.0)
    # Held days 1..6, sold at the open of day 6; day 5's close may buy it again (slot frees at 6).
    assert run["trades"] == 2


def test_v2_stages_end_to_end_and_holdout_needs_a_pass(tmp_path: Path, v2_fast) -> None:
    write_store(tmp_path)
    for key in (*V2_RANK, *V2_EVENT):
        m.main(["cv", "--home", str(tmp_path), "--series", key])
        settings = json.loads((tmp_path / "lab/ml/models" / key / "settings.json").read_text())
        assert settings["trees"] >= 12
        m.main(["walk", "--home", str(tmp_path), "--series", key])
        m.main(["report", "--home", str(tmp_path), "--series", key])
        report = json.loads((tmp_path / "lab/ml/models" / key / "report.json").read_text())
        assert report["spec"] == "v2" and "holdout" not in report["periods"]
        assert set(report["pass"]) == {"ic", "portfolio", "years", "passed"}
        recent = report["periods"]["walk_2022_2024"]
        if key in V2_EVENT:
            assert recent["extra"]["monthly_pooled_ic"]["months"] > 0
            assert "all event rows, random order (20 seeds)" in recent["portfolio"]
            assert any("S00429 rule" in k for k in recent["portfolio_info"])
            assert set(recent["portfolio"]["model"]["by_year"]) == {"2022", "2023", "2024"}
            assert report["event_counts"]["2019"]["event_rows"] > 0
        else:
            assert "SPY" in recent["portfolio"] and "equal-weighted universe" in recent["portfolio"]
        md = (tmp_path / "lab/ml/models" / key / "report.md").read_text()
        assert "§5 pass bar" in md
        if not report["pass"]["passed"]:
            with pytest.raises(SystemExit):
                m.main(["holdout", "--home", str(tmp_path), "--series", key])
            assert not (tmp_path / "lab/ml/models" / key / "holdout.json").exists()
    m.main(["summary", "--home", str(tmp_path)])
    assert (tmp_path / "lab/ml/models/ml_v2-summary.md").exists()


def test_auc_and_day_ranks() -> None:
    assert m.auc(np.array([0.1, 0.2, 0.8, 0.9]), np.array([0, 0, 1, 1])) == pytest.approx(1.0)
    assert m.auc(np.array([0.9, 0.8, 0.2, 0.1]), np.array([0, 0, 1, 1])) == pytest.approx(0.0)
    r = m.day_pct_rank(np.array([0, 0, 0, 1, 1]), np.array([3.0, 1.0, 2.0, 5.0, np.nan]))
    assert list(r[:3]) == [1.0, 0.0, 0.5] and r[3] == 0.0 and np.isnan(r[4])
