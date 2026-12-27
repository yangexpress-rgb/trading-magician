"""The stability check of a discovery run (N876, ADR 0209 §9).

A rule that holds up must do so again when the inputs change by next to nothing. When the normal
run has rules that hold up, the whole run is repeated five times, each with every feature value
multiplied by its own random factor within one part in a million. A rule stays "Holds up" when in
at least four of the five reruns a rule that shares at least half of its trades holds up too. The
share is counted against the larger of the two rules, over every candidate tested, not only the
20 shown.

The numbers are PROVISIONAL (Yong, 2026-12-26): they were chosen on two planted rules.

The reruns work side by side, each in its own process on a copy of the normal run's dataset, so a
store that changes meanwhile can't change them.

    python -m lab.stability --run-id <id> --change 0

repeats a stored run and its reruns with no change, writes nothing to the store, and says whether
every rerun equals the run and the run equals its stored ledger. Since N884 (ADR 0225) that
comparison passes on T3, not on equal hashes: at least 99.9% of the trials equal the stored ledger
(figures within T3's feature tolerance count as equal) and the same rules hold up in every rerun
(each rule that holds up on one side has one on the other sharing at least half of the larger
rule's trades, the measure of `shared`). Whether the hashes were equal is still said ("exact").
The gate's own change of one part in a million and its four of five are its definition, not a
comparison, and stay.
"""

from __future__ import annotations

import argparse
import dataclasses
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .objective import source_of, win_bars
from .engine import Atom, Dataset, Ledger, atom_mask, run_discovery, thresholds
from .tolerances import same_feature, share_line
from .tolerances import settings as tolerance_settings

RERUNS = 5
CHANGE = 1e-6
NEED = 4
SHARE = 0.5
ARRAYS = ("X", "ret", "win", "day", "exit_day", "inst", "left_index")
# lab/stability.py -> apps/ml-trainer, where `python -m lab.stability` runs.
TRAINER = Path(__file__).resolve().parent.parent

#: done and total tries over the five reruns.
Progress = Callable[[int, int], None]
#: (dataset, settings, change, progress) -> one answer per rerun: {"holdUp": [atoms], "digest": str}.
Reruns = Callable[[Dataset, dict[str, int], float, Progress], list[dict[str, Any]]]


def perturb(X: np.ndarray, columns: list[str], seed: int, change: float) -> np.ndarray:
    """A changed copy of X. Equal values of a column get the same factor, so ties stay ties (a
    day's VIX is one number for every stock). Ranks stay within 0 to 1. Missing stays missing."""
    out = X.copy()
    if change == 0:
        return out
    rng = np.random.default_rng(seed)
    for c, name in enumerate(columns):
        ok = np.isfinite(X[:, c])
        values, back = np.unique(X[ok, c].astype(np.float64), return_inverse=True)
        moved = values * (1.0 + rng.uniform(-change, change, len(values)))
        if name.startswith("xrank:"):
            moved = np.clip(moved, 0.0, 1.0)
        out[ok, c] = moved[back].astype(X.dtype)
    return out


def rule_mask(ds: Dataset, atoms: list[dict[str, Any]]) -> np.ndarray:
    """The rule's trades in the normal run's data, at the whole search period's cut-offs."""
    m = np.ones(len(ds.day), bool)
    for a in atoms:
        col = ds.columns.index(a["column"])
        level = float(thresholds(ds.X[:, col], (a["q"],))[0])
        m &= atom_mask(ds.X, Atom(col, a["side"], a["q"]), level)
    return m


def shared(a: np.ndarray, b: np.ndarray) -> float:
    """Trades both rules make, against the larger of the two."""
    return float((a & b).sum()) / max(int(a.sum()), int(b.sum()), 1)


def _same_value(a: Any, b: Any) -> bool:
    """Two ledger figures equal within T3's feature tolerance; anything else equal as it is."""
    if isinstance(a, bool) or isinstance(b, bool) or not isinstance(a, (int, float)) or not isinstance(b, (int, float)):
        if isinstance(a, dict) and isinstance(b, dict):
            return a.keys() == b.keys() and all(_same_value(a[k], b[k]) for k in a)
        if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
            return len(a) == len(b) and all(_same_value(x, y) for x, y in zip(a, b))
        return a == b
    return same_feature(float(a), float(b))


def same_trial(a: tuple[Any, ...], b: tuple[Any, ...]) -> bool:
    """A trial as computed against one as stored, within T3 (N884)."""
    return len(a) == len(b) and all(_same_value(x, y) for x, y in zip(a, b))


def rules_match(ours: list[np.ndarray], theirs: list[np.ndarray], share: float | None = None) -> bool:
    """Whether every rule that holds up on one side has one on the other that shares at least
    ``share`` of the larger rule's trades (T3's discovery line, N884)."""
    need = tolerance_settings()["t3"]["discoverySharedTrades"] if share is None else share
    if len(ours) != len(theirs) and (not ours or not theirs):
        return False
    one = all(max((shared(a, b) for b in theirs), default=0.0) >= need for a in ours)
    two = all(max((shared(b, a) for a in ours), default=0.0) >= need for b in theirs)
    return one and two


def held_up(tested: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [c for c in tested if c["verdict"]["code"] == "holds_up"]


def check(
    ds: Dataset,
    result: dict[str, Any],
    ledger: Ledger,
    settings: dict[str, Any],
    progress: Progress = lambda done, total: None,
    reruns: Reruns | None = None,
) -> None:
    """Adds `stability` to the result and to each rule that held up; one that fails gets the
    verdict "unstable". settings: seed, trial_cap and max_conditions of the normal run."""
    held = held_up(ledger.tested)
    passed = 0
    if held:
        answers = (reruns or side_by_side)(ds, settings, CHANGE, progress)
        again = [[rule_mask(ds, atoms) for atoms in a["holdUp"]] for a in answers]
        for c in held:
            own = rule_mask(ds, c["atoms"])
            best = [max((shared(own, m) for m in masks), default=0.0) for masks in again]
            n = sum(s >= SHARE for s in best)
            c["stability"] = {"again": n, "shares": best}
            if n >= NEED:
                passed += 1
            else:
                c["verdict"] = {
                    "code": "unstable",
                    "text": f"Not stable: held up again in {n} of {RERUNS} slightly changed reruns; needs {NEED}",
                }
    result["stability"] = {
        "provisional": True,
        "ran": bool(held),
        "reruns": RERUNS,
        "need": NEED,
        "change": CHANGE,
        "share": SHARE,
        "heldUp": len(held),
        "passed": passed,
    }


def save(ds: Dataset, folder: Path) -> None:
    for name in ARRAYS:
        value = getattr(ds, name)
        if value is not None:
            np.save(folder / f"{name}.npy", value)
    meta = {
        f.name: getattr(ds, f.name) for f in dataclasses.fields(ds) if f.init and f.name not in ARRAYS
    }
    (folder / "meta.json").write_text(json.dumps(meta))


def load(folder: Path) -> Dataset:
    arrays = {n: np.load(folder / f"{n}.npy") for n in ARRAYS if (folder / f"{n}.npy").exists()}
    meta = json.loads((folder / "meta.json").read_text())
    meta["unpriced_by_year"] = {int(y): n for y, n in meta["unpriced_by_year"].items()}
    meta["market_cols"] = tuple(meta["market_cols"])
    return Dataset(**arrays, **meta)


def ledger_rows(ledger: Ledger, columns: list[str]) -> list[tuple[Any, ...]]:
    """The trials as `db.save_ledger` stores them, without the run's id."""
    return [
        (
            t.no, t.fold, t.control,
            " and ".join(f"{columns[a.col]} {'>=' if a.side == 'ge' else '<='} q{a.q:.1f}" for a in t.atoms),
            [float(v) for v in t.levels], t.train.as_dict(), t.test.as_dict(),
        )
        for t in ledger.trials
    ]


def digest(result: dict[str, Any], ledger: Ledger, columns: list[str]) -> str:
    """One hash over every trial and every figure of a run (floats at full precision)."""
    h = hashlib.sha256()
    for row in ledger_rows(ledger, columns):
        h.update(repr(row).encode())
    h.update(json.dumps(result, sort_keys=True, default=float).encode())
    h.update(json.dumps(ledger.tested, sort_keys=True, default=float).encode())
    return h.hexdigest()


def side_by_side(
    ds: Dataset, settings: dict[str, Any], change: float, progress: Progress
) -> list[dict[str, Any]]:
    """The reruns, each in its own process with its share of the cores."""
    folder = Path(tempfile.mkdtemp(prefix="tm-lab-stability-"))
    threads = str(max(1, (os.cpu_count() or RERUNS) // RERUNS))
    env = {
        **{k: v for k, v in os.environ.items() if k != "DATABASE_URL"},
        "OMP_NUM_THREADS": threads,
        "OPENBLAS_NUM_THREADS": threads,
        "VECLIB_MAXIMUM_THREADS": threads,
    }
    children: list[subprocess.Popen[bytes]] = []

    def stop(*_: object) -> None:
        raise SystemExit(143)

    # A cancelled run is ended with SIGTERM: leave through `finally`, so nothing stays behind.
    before = signal.signal(signal.SIGTERM, stop)
    try:
        save(ds, folder)
        for n in range(1, RERUNS + 1):
            args = {"folder": str(folder), "n": n, "change": change, **settings}
            with open(folder / f"{n}.log", "wb") as log:
                children.append(
                    subprocess.Popen(
                        [sys.executable, "-m", "lab.stability", "--rerun", json.dumps(args)],
                        cwd=TRAINER, env=env, stdout=log, stderr=log,
                    )
                )
        while any(c.poll() is None for c in children):
            for n, c in enumerate(children, 1):
                if c.poll() not in (None, 0):
                    _failed(folder, n, c.returncode)
            counts = [_counts(folder / f"{n}.progress") for n in range(1, RERUNS + 1)]
            progress(sum(d for d, _ in counts), max(1, sum(t for _, t in counts)))
            time.sleep(1)
        answers = []
        for n, c in enumerate(children, 1):
            if c.returncode != 0:
                _failed(folder, n, c.returncode)
            answers.append(json.loads((folder / f"{n}.json").read_text()))
        return answers
    finally:
        for c in children:
            if c.poll() is None:
                c.kill()
                c.wait()
        shutil.rmtree(folder, ignore_errors=True)
        signal.signal(signal.SIGTERM, before)


def _failed(folder: Path, n: int, code: int) -> None:
    last = (folder / f"{n}.log").read_text(errors="replace").strip().splitlines()[-1:]
    raise RuntimeError(f"Stability rerun {n} stopped (exit {code}): {' '.join(last) or 'no output'}")


def _counts(path: Path) -> tuple[int, int]:
    try:
        done, total = path.read_text().split()
        return int(done), int(total)
    except (OSError, ValueError):  # not there yet, or read while it is written
        return 0, 0


def _end_with_parent(folder: Path) -> None:
    """Ends this rerun when the run that started it is gone (killed without a chance to tidy)."""
    parent = os.getppid()

    def watch() -> None:
        while os.getppid() == parent:
            time.sleep(2)
        shutil.rmtree(folder, ignore_errors=True)
        os._exit(1)

    threading.Thread(target=watch, daemon=True).start()


def rerun(
    folder: Path, n: int, change: float, seed: int, trial_cap: int, max_conditions: int,
    source: dict[str, Any] | None = None,
) -> None:
    ds = load(folder)
    ds.X = perturb(ds.X, ds.columns, n, change)
    result, ledger = run_discovery(
        ds, seed, trial_cap, max_conditions, source=source,
        progress=lambda stage, done, total: (folder / f"{n}.progress").write_text(f"{done} {total}"),
    )
    answer = {
        "holdUp": [
            [{"column": a["column"], "side": a["side"], "q": a["q"]} for a in c["atoms"]]
            for c in held_up(ledger.tested)
        ],
        "digest": digest(result, ledger, ds.columns),
    }
    (folder / f"{n}.json").write_text(json.dumps(answer))


def compare(run_id: str, change: float) -> dict[str, Any]:
    """A stored run again, its reruns with the given change, and what is equal. Reads only."""
    import psycopg

    from . import db

    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        spec = db.load_spec(conn, run_id)
        obj = spec["objective"]
        with db.finished_store(conn):
            ds = db.load_dataset(conn, run_id, obj["searchFrom"], obj["searchTo"])
        ds.horizon = win_bars(obj["win"])
        stored = conn.execute(
            f"select trial_no, fold, control, rule, levels, train, test from {db.LEDGER} where run_id = %s order by trial_no",
            (run_id,),
        ).fetchall()
    settings = {
        "seed": int(spec["seed"]),
        "trial_cap": int(spec["trialCap"]),
        "max_conditions": int(spec["maxConditions"]),
        "source": source_of(obj),
    }
    result, ledger = run_discovery(ds, **settings)
    normal = digest(result, ledger, ds.columns)
    rows = ledger_rows(ledger, ds.columns)
    answers = side_by_side(ds, settings, change, lambda done, total: None)
    unlike = sum(a != tuple(b) for a, b in zip(rows, stored)) + abs(len(rows) - len(stored))
    # N884: T3, not equal hashes. Trials within tolerance count as equal.
    same = sum(same_trial(a, tuple(b)) for a, b in zip(rows, stored))
    trials_ok, trials_line = share_line("trials", same, max(len(rows), len(stored)), tolerance_settings()["t3"]["discoverySameShare"])
    own = [rule_mask(ds, c["atoms"]) for c in held_up(ledger.tested)]
    rules = [rules_match(own, [rule_mask(ds, atoms) for atoms in a["holdUp"]]) for a in answers]
    passed = trials_ok and all(rules)
    exact = unlike == 0 and all(a["digest"] == normal for a in answers)
    return {
        "fingerprint": db.fingerprint(ds, spec),
        "trials": len(rows),
        "storedTrials": len(stored),
        "trialsUnlikeStored": unlike,
        "holdUp": len(held_up(ledger.tested)),
        "change": change,
        "digest": normal,
        "rerunDigests": [a["digest"] for a in answers],
        "rerunsEqual": sum(a["digest"] == normal for a in answers),
        "rerunsHoldUp": [len(a["holdUp"]) for a in answers],
        "t3": {
            "passed": passed,
            "exact": exact,
            "trialsSame": same,
            "rerunsSameRules": sum(rules),
            "line": f"{trials_line} The same rules hold up in {sum(rules)} of {len(rules)} reruns. "
                    f"{'PASSES' if passed else 'STOPS'}; exact: {'yes' if exact else 'no'}.",
        },
    }


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--rerun", help=argparse.SUPPRESS)
    p.add_argument("--run-id", help="A stored run to repeat, with its reruns")
    p.add_argument("--change", type=float, default=0.0, help="Largest relative change of an input (0: none)")
    a = p.parse_args()
    if a.rerun:
        args = json.loads(a.rerun)
        folder = Path(args.pop("folder"))
        _end_with_parent(folder)
        rerun(folder, **args)
    elif a.run_id:
        print(json.dumps(compare(a.run_id, a.change), indent=1))
    else:
        p.error("--run-id is needed")


if __name__ == "__main__":
    main()
