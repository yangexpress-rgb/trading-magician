"""The stability check of a discovery run (N876, ADR 0209 §9): the counting rule on hand-made
answers, the changed copy, and the reruns in their own processes on a small run."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import pytest

from lab import stability
from lab.engine import Dataset, Ledger, run_discovery
from tests.test_lab_engine import synthetic

SETTINGS = {"seed": 7, "trial_cap": 400, "max_conditions": 2}


def atoms(*names: str, q: float = 0.7) -> list[dict]:
    return [{"column": n, "side": "ge", "q": q} for n in names]


def small() -> Dataset:
    """One feature: "f0 at or above its q" makes (1 - q) of the trades, so shares are known."""
    n = 1_000
    return Dataset(
        X=np.arange(n, dtype=np.float32).reshape(-1, 1), ret=np.zeros(n), win=np.zeros(n, bool),
        day=np.zeros(n, int), exit_day=np.zeros(n, int), inst=np.arange(n), days=["2020-01-02"], columns=["f0"],
    )


def planted(years: int, n_inst: int) -> Dataset:
    """The engine tests' planted rule over fewer years: each test year is one more search."""
    ds = synthetic(n_inst=n_inst)
    keep = ds.year < 2016 + years
    n_days = int(ds.day[keep].max()) + 1
    return Dataset(
        X=ds.X[keep], ret=ds.ret[keep], win=ds.win[keep], day=ds.day[keep],
        exit_day=np.minimum(ds.exit_day[keep], n_days - 1), inst=ds.inst[keep], days=ds.days[:n_days],
        columns=ds.columns, left_index=ds.left_index[keep],
        unpriced_by_year={y: 20 for y in range(2016, 2016 + years)},
    )


def checked(held_again: list[list[list[dict]]], rule: list[dict]) -> tuple[dict, dict]:
    ledger = Ledger(10, 1)
    candidate = {"atoms": rule, "verdict": {"code": "holds_up", "text": "Holds up"}}
    ledger.tested = [candidate, {"atoms": atoms("f0"), "verdict": {"code": "control", "text": ""}}]
    result: dict = {}
    stability.check(small(), result, ledger, SETTINGS, reruns=lambda *_: [{"holdUp": h} for h in held_again])
    return result["stability"], candidate


def test_a_rule_passes_with_four_of_five_and_half_the_trades():
    rule = atoms("f0", q=0.7)
    same, half, less = [rule], [atoms("f0", q=0.85)], [atoms("f0", q=0.9)]
    info, c = checked([same, half, half, half, []], rule)
    assert c["verdict"]["code"] == "holds_up" and c["stability"]["again"] == 4
    assert c["stability"]["shares"] == [1.0, 0.5, 0.5, 0.5, 0.0]
    assert (info["heldUp"], info["passed"], info["ran"], info["provisional"]) == (1, 1, True, True)

    info, c = checked([same, half, half, less, []], rule)
    assert c["verdict"] == {
        "code": "unstable",
        "text": "Not stable: held up again in 3 of 5 slightly changed reruns; needs 4",
    }
    assert (info["heldUp"], info["passed"]) == (1, 0)


def test_a_broad_rule_does_not_stand_in_for_a_narrow_one():
    # Every trade of the narrow rule is in the broad one, but that is a third of the broad one's.
    _, c = checked([[atoms("f0", q=0.7)]] * 5, atoms("f0", q=0.9))
    assert c["stability"]["again"] == 0 and c["verdict"]["code"] == "unstable"


def test_nothing_is_repeated_when_nothing_holds_up():
    ledger = Ledger(10, 1)
    ledger.tested = [{"atoms": atoms("f0"), "verdict": {"code": "control", "text": ""}}]
    result: dict = {}
    stability.check(small(), result, ledger, SETTINGS, reruns=lambda *_: pytest.fail("no rerun is needed"))
    assert result["stability"]["ran"] is False and result["stability"]["heldUp"] == 0


def test_the_change_is_small_and_keeps_ties_ranks_and_gaps():
    rng = np.random.default_rng(1)
    X = np.stack([rng.normal(size=500), rng.choice([0.0, 0.5, 1.0], 500)], axis=1).astype(np.float64)
    X[3, 0] = np.nan
    names = ["f0", "xrank:f0"]
    out = stability.perturb(X, names, 1, 1e-6)
    ok = np.isfinite(X)
    assert np.isnan(out[3, 0]) and (np.abs(out[ok] - X[ok]) <= 1e-6 * np.abs(X[ok]) * 1.001).all()
    assert (out[ok] != X[ok]).any() and out[:, 1].max() <= 1.0
    assert all(len(np.unique(out[X[:, 1] == v, 1])) == 1 for v in (0.0, 0.5, 1.0))
    assert (stability.perturb(X, names, 1, 0)[ok] == X[ok]).all()
    assert not np.array_equal(out[ok], stability.perturb(X, names, 2, 1e-6)[ok])


def test_without_a_change_every_rerun_equals_the_run():
    ds = planted(years=2, n_inst=20)
    result, ledger = run_discovery(ds, **SETTINGS)
    seen: list[tuple[int, int]] = []
    answers = stability.side_by_side(ds, SETTINGS, 0.0, lambda done, total: seen.append((done, total)))
    assert [a["digest"] for a in answers] == [stability.digest(result, ledger, ds.columns)] * 5
    assert all(len(a["holdUp"]) == len(stability.held_up(ledger.tested)) for a in answers)
    assert seen and all(done <= total for done, total in seen)
    # And the hash sees a change.
    ds.X = stability.perturb(ds.X, ds.columns, 1, 1e-3)
    changed, trials = run_discovery(ds, **SETTINGS)
    assert stability.digest(changed, trials, ds.columns) != answers[0]["digest"]


def test_a_planted_rule_passes_and_no_copy_of_the_data_stays(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(stability.tempfile, "tempdir", str(tmp_path))
    ds = planted(years=4, n_inst=40)
    result, ledger = run_discovery(ds, **SETTINGS)
    assert stability.held_up(ledger.tested)
    stability.check(ds, result, ledger, SETTINGS)
    assert result["stability"]["ran"] and result["stability"]["passed"] >= 1
    top = next(c for c in result["candidates"] if "stability" in c)
    assert len(top["stability"]["shares"]) == 5
    json.dumps(result, default=float)
    assert os.listdir(tmp_path) == []


def test_a_rerun_that_stops_fails_the_run(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(stability.tempfile, "tempdir", str(tmp_path))
    with pytest.raises(RuntimeError, match="Stability rerun"):
        stability.side_by_side(small(), {**SETTINGS, "unknown": 1}, 0.0, lambda done, total: None)
    assert os.listdir(tmp_path) == []


@pytest.mark.parametrize("sent", [signal.SIGTERM, signal.SIGKILL])
def test_a_cancelled_run_leaves_no_rerun_and_no_copy_behind(tmp_path: Path, sent: signal.Signals):
    code = (
        "from tests.test_lab_stability import SETTINGS, planted\n"
        "from lab import stability\n"
        "ds = planted(years=9, n_inst=40)\n"
        "stability.side_by_side(ds, SETTINGS, 0.0, lambda done, total: None)\n"
    )
    run = subprocess.Popen([sys.executable, "-c", code], env={**os.environ, "TMPDIR": str(tmp_path)}, cwd=stability.TRAINER)

    def wait_for(done) -> None:
        until = time.time() + 60
        while not done():
            assert time.time() < until and run.poll() in (None, 143, -sent)
            time.sleep(0.2)

    wait_for(lambda: len(list(tmp_path.glob("*/*.progress"))) == 5)
    run.send_signal(sent)
    run.wait(timeout=30)
    # After a kill the reruns see that their run is gone and end by themselves.
    wait_for(lambda: os.listdir(tmp_path) == [])
