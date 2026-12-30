"""Runs one Pattern Lab discovery run on the ML host (N747, N748).

    python -m lab --run-id <id> --out <result.json>

Reads the run's spec and labels from the local store (DATABASE_URL), runs the
engine, keeps the trial ledger in `lab.trial` (a benchmark's in
`lab.benchmark_trial`) and writes the result as JSON.
Progress goes to stdout as JSON lines {"stage", "done", "total"} for the
companion to report.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import time

import psycopg

from . import db, stability
from .engine import lockbox_figures, run_discovery
from .objective import check_runnable, period_of, source_of, win_bars

ENGINE_VERSION = "lab-engine 1"
#: The store is being worked out again (N842): the companion lets the run wait and starts it later.
WAIT_EXIT = 75


def emit(**fields: object) -> None:
    print(json.dumps(fields, default=str), flush=True)


def clean(x: object) -> object:
    """JSON without NaN or infinities (the cloud's parser refuses them): those become null."""
    if isinstance(x, float):
        return x if math.isfinite(x) else None
    if isinstance(x, dict):
        return {str(k): clean(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [clean(v) for v in x]
    if hasattr(x, "item"):  # numpy scalars
        return clean(x.item())
    return x


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--run-id", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--lockbox", help="JSON {from, to, atoms}: score a frozen candidate on lockbox labels")
    a = p.parse_args()
    if a.lockbox:
        return lockbox(a.run_id, json.loads(a.lockbox), a.out)
    started = time.time()
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        spec = db.load_spec(conn, a.run_id)
        # A benchmark (N807) reads the repeated run's own spec and labels, so its fingerprint
        # can be compared with that run's, and keeps its trials in a ledger of its own.
        source = spec.get("benchmarkOf")
        inputs = db.load_spec(conn, source["id"]) if source else spec
        obj = inputs["objective"]
        check_runnable(obj)
        emit(stage="preparing", done=0, total=1, message="Loading features and labels")
        # N949: a run starts during a data update too, leaving out what the update may still change.
        # A benchmark repeats a finished run exactly, so it still waits for a finished store.
        with db.finished_store(conn, during_update=not source) as during:
            load = {"1h": db.load_dataset_1h, "5m": db.load_dataset_5m, "1m": db.load_dataset_1m}.get(period_of(obj), db.load_dataset)
            ds = load(conn, source["id"] if source else a.run_id, obj["searchFrom"], obj["searchTo"], during)
        if len(ds.day) == 0:
            raise SystemExit("No labelled member rows in the search period")
        ds.horizon = win_bars(obj["win"])
        loaded = time.time()
        fp = db.fingerprint(ds, inputs)
        note = f". {during.message()}" if during else ""
        emit(stage="screening", done=0, total=1, message=f"{len(ds.day):,} rows, {ds.X.shape[1]} features{note}")
        settings = {
            "seed": int(inputs["seed"]),
            "trial_cap": int(inputs["trialCap"]),
            "max_conditions": int(inputs["maxConditions"]),
            "source": source_of(obj),
        }
        result, ledger = run_discovery(
            ds,
            **settings,
            progress=lambda stage, done, total: emit(stage=stage, done=done, total=total),
        )
        stability.check(
            ds, result, ledger, settings,
            progress=lambda done, total: emit(
                stage="validating", done=done, total=total,
                message=f"Stability check: {stability.RERUNS} reruns on slightly changed data",
            ),
        )
        emit(stage="reporting", done=0, total=1, message="Saving the trial ledger")
        db.save_ledger(
            conn, a.run_id, ledger, ds.columns, table=db.BENCHMARK_LEDGER if source else db.LEDGER
        )
        result.update(
            {
                "runId": a.run_id,
                "engine": ENGINE_VERSION,
                "seed": inputs["seed"],
                "fingerprint": fp,
                "seconds": {"load": round(loaded - started, 1), "total": round(time.time() - started, 1)},
                **({"duringUpdate": {"before": during.before, "leftOut": len(during.skip)}} if during else {}),
            }
        )
    with open(a.out, "w") as f:
        json.dump(clean(result), f, allow_nan=False)
    emit(stage="reporting", done=1, total=1, message="Done")


def lockbox(label_run_id: str, task: dict, out: str) -> None:
    """The lockbox result of one frozen candidate: labels under `label_run_id`, no search."""
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        with db.finished_store(conn):
            ds = db.load_dataset(conn, label_run_id, task["from"], task["to"])
    if len(ds.day) == 0:
        raise SystemExit("No labelled member rows in the lockbox")
    ds.horizon = int(task.get("sessions", ds.horizon))
    figures = {"from": task["from"], "to": task["to"], **lockbox_figures(ds, task["atoms"])}
    with open(out, "w") as f:
        json.dump(clean(figures), f, allow_nan=False)
    emit(stage="reporting", done=1, total=1, message="Lockbox scored")


if __name__ == "__main__":
    try:
        main()
    except db.StoreUnfinished as unfinished:
        print(unfinished, flush=True)
        raise SystemExit(WAIT_EXIT) from None
