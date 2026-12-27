"""What came before the winners (N901): signs ranked against the average stock on the same day."""

from __future__ import annotations

import numpy as np

from lab.engine import Dataset, SignCounts, day_win_rate, run_discovery

from tests.test_lab_engine import synthetic


def test_finds_the_planted_pair_and_reports_its_figures():
    ds = synthetic(with_market=True)
    result, ledger = run_discovery(ds, seed=7, trial_cap=50_000, max_conditions=3, source={"kind": "precursor", "keep": 4})
    assert result["source"] == "precursor"
    folds = len(result["folds"])
    # At most keep singles and keep pairs a fold.
    assert result["trials"]["search"] <= 8 * folds
    main = [t for t in ledger.trials if not t.control]
    market = set(ds.market_cols)
    # A market-wide condition is never a rule by itself.
    assert all(any(a.col not in market for a in t.atoms) for t in main)
    assert all(len(t.atoms) <= 2 for t in ledger.trials)
    best = {frozenset(a["column"] for a in c["atoms"]): c for c in result["candidates"]}
    pair = best[frozenset({"f0", "f1"})]
    assert pair["verdict"]["code"] == "holds_up", pair["verdict"]
    p = pair["precursor"]
    assert p["winnersWithSign"] > p["othersWithSign"]
    assert p["winRateWithSign"] > p["baseRate"]
    assert p["timesSameDay"] > 1.2
    assert not any(c["verdict"]["code"] == "holds_up" for c in result["candidates"] if "f0" not in {a["column"] for a in c["atoms"]} and "f1" not in {a["column"] for a in c["atoms"]})


def test_nothing_holds_up_without_a_pattern():
    result, _ = run_discovery(synthetic(planted=False), seed=7, trial_cap=50_000, max_conditions=2, source={"kind": "precursor", "keep": 4})
    assert all(c["verdict"]["code"] != "holds_up" for c in result["candidates"])


def test_a_sign_on_busy_days_only_is_not_counted_as_often():
    # Two days, two stocks each: day 0 every stock wins, day 1 none does. A sign on day 0 only
    # wins more often than all rows (base 50%), but exactly as often as the average stock that day.
    ds = Dataset(
        X=np.zeros((4, 1), np.float32), ret=np.zeros(4), win=np.array([True, True, False, False]),
        day=np.array([0, 0, 1, 1]), exit_day=np.array([1, 1, 1, 1]), inst=np.array([0, 1, 0, 1]),
        days=["2020-01-02", "2020-01-03"], columns=["f0"],
    )
    rows = np.ones(4, bool)
    sign = SignCounts()
    sign.add(ds, rows, np.array([True, True, False, False]), ds.win)
    f = sign.figures()
    assert f["winRateWithSign"] == 1.0 and f["baseRate"] == 0.5
    assert f["timesSameDay"] == 1.0
    assert list(day_win_rate(ds, rows, ds.win)[:2]) == [1.0, 0.0]
