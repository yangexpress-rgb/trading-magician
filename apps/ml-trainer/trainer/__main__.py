"""Catch up every registered model series (ML brief v1 §3, §9).

For each prediction date with snapshots and no active run, refit and write a
run with its predictions; then evaluate runs whose labels have realised; then
write the report. Resumable and idempotent: a date with an active run is never
rewritten, so the historical backfill and the monthly run are the same command.
Off unless ML_TRAINER_ENABLED=on.
"""

from __future__ import annotations

import argparse
from contextlib import nullcontext
import json
import os
import sys
import time

from . import __version__, db, protocol, report


def log(msg: str, **fields: object) -> None:
    print(json.dumps({"msg": msg, **fields}, default=str), flush=True)


def code_version() -> str:
    sha = os.environ.get("RAILWAY_GIT_COMMIT_SHA") or os.environ.get("GIT_SHA")
    return f"ml-trainer {__version__}" + (f" @ {sha[:12]}" if sha else "")


def reason_kind(reason: str) -> str:
    """A skip reason without its per-date numbers, so skips can be counted by kind."""
    if "cross-sections with realised labels" in reason:
        return f"fewer than {protocol.MIN_CROSS_SECTIONS} cross-sections with realised labels since the training start"
    return reason


def skip_summary(skipped: dict[str, str]) -> dict[str, object]:
    """Dates that couldn't be served, counted by reason, with the latest one quoted.

    Every pending date is tried on every run, oldest first, and a date that can't
    be served never holds up a later one. Quoting the latest skip (not the oldest)
    says how close the series is to its next servable date.
    """
    dates = sorted(skipped)
    by_reason: dict[str, int] = {}
    for d in dates:
        kind = reason_kind(skipped[d])
        by_reason[kind] = by_reason.get(kind, 0) + 1
    return {
        "notTrainable": len(dates),
        "notTrainableRange": [dates[0], dates[-1]] if dates else None,
        "notTrainableByReason": by_reason,
        "latestNotTrainable": {"date": dates[-1], "reason": skipped[dates[-1]]} if dates else None,
    }


def catch_up(conn, *, research=None, model_keys: list[str] | None = None, until_year: int | None = None, write_report: bool = True, force_report: bool = False) -> dict[str, object]:
    out: dict[str, object] = {}
    version = code_version()
    # Core: models, runs, predictions. Research: training data, evaluations, reports (ADR 0115).
    research = research if research is not None else conn
    for model in db.registered_models(conn):
        if model_keys and model.key not in model_keys:
            continue
        data = db.dataset(research, model)
        served = db.served_dates(conn, model)
        pending = [d for d in sorted(data.snapshots) if d not in served]
        if until_year is not None:
            pending = [d for d in pending if int(d[:4]) <= until_year]
        written, skipped = [], {}
        # Chunked by calendar year, each date committed on its own (§9: resumable).
        for year in sorted({d[:4] for d in pending}):
            for date in [d for d in pending if d.startswith(year)]:
                try:
                    fit = protocol.fit_for(data, date)
                except protocol.NotTrainable as e:
                    skipped[date] = str(e)
                    continue
                db.freeze_date(research, model, date)
                run_id, run_no = db.write_run(conn, model, fit, version)
                written.append(date)
                log("run written", model=model.key, date=date, run=run_no, alpha=fit.alpha,
                    rows=fit.rows_trained, predicted=len(fit.scores), maxLabelEnd=fit.max_label_end)
            log("year done", model=model.key, year=year, written=len([d for d in written if d.startswith(year)]))
        evaluated = 0
        for run_id, date in db.runs_to_evaluate(conn, research, model):
            scores = db.run_scores(conn, run_id)
            ev = protocol.evaluate(scores, len(data.snapshots.get(date, [])), data.labels.get(date, {}))
            db.write_evaluation(research, run_id, date, ev)
            evaluated += 1
        summary = None
        if write_report and (written or evaluated or force_report):
            markdown, summary = report.build(model.key, model.name, model.feature_names, model.availability, db.report_inputs(conn, research, model))
            db.write_report(research, model, markdown, summary, version)
            report_dir = os.environ.get("ML_REPORT_DIR")
            if report_dir:
                os.makedirs(report_dir, exist_ok=True)
                with open(os.path.join(report_dir, f"{model.key}.md"), "w", encoding="utf-8") as f:
                    f.write(markdown)
        out[model.key] = {
            "written": len(written),
            "evaluated": evaluated,
            **skip_summary(skipped),
            "lastServed": max(served | set(written), default=None),
            "latestSnapshot": max(data.snapshots, default=None),
            "summary": summary,
        }
        log("model done", model=model.key, **{k: v for k, v in out[model.key].items() if k != "summary"})
    return out


def note_run(started: float, ok: bool | None, result: str, ended: bool = True) -> None:
    """Patterns › Setup's run history (N911): this run in setup_run, newest 14 kept. Never in the
    way of the run itself: no database or an older one without the table is ignored."""
    url = os.environ.get("DATABASE_WORKER_URL") or os.environ.get("DATABASE_URL")
    if not url:
        return
    try:
        import datetime as dt

        start = dt.datetime.fromtimestamp(started, dt.timezone.utc)
        with db.connect(url) as conn, conn.cursor() as cur:
            cur.execute(
                "insert into setup_run (job_id, started_at, ended_at, ok, result, host) "
                "values ('railway.ml-trainer', %s, case when %s then now() end, %s, %s, 'railway') "
                "on conflict (job_id, started_at) do update set ended_at = excluded.ended_at, "
                "ok = excluded.ok, result = excluded.result",
                (start, ended, ok, result[:240]),
            )
            cur.execute(
                "delete from setup_run where job_id = 'railway.ml-trainer' and started_at not in "
                "(select started_at from setup_run where job_id = 'railway.ml-trainer' "
                "order by started_at desc limit 14)"
            )
            conn.commit()
    except Exception as e:  # noqa: BLE001
        log("run not noted for Setup", error=type(e).__name__)


def main(argv: list[str] | None = None) -> int:
    started = time.time()
    note_run(started, None, "started", ended=False)
    try:
        code, result = _main(argv)
    except Exception as e:
        note_run(started, False, f"failed: {type(e).__name__}: {e}")
        raise
    note_run(started, code == 0, result)
    return code


def _main(argv: list[str] | None = None) -> tuple[int, str]:
    parser = argparse.ArgumentParser(prog="trainer", description=__doc__)
    parser.add_argument("--model", action="append", help="only this model key (repeatable)")
    parser.add_argument("--until-year", type=int, help="stop after this calendar year (backfill in steps)")
    parser.add_argument("--no-report", action="store_true")
    parser.add_argument("--report", action="store_true", help="write the report even when nothing changed")
    args = parser.parse_args(argv)
    ml_on = os.environ.get("ML_TRAINER_ENABLED", "off") == "on"
    # Pattern discovery's miner runs in the same batch service (pattern brief §11, ADR 0091).
    patterns_on = os.environ.get("PATTERN_MINER_ENABLED", "off") == "on"
    # Research handed over to the Local Companion (ADR 0121): it trains, mines and scores decay.
    if os.environ.get("RESEARCH_MODE", "cloud") == "companion":
        log("research runs on the Local Companion (RESEARCH_MODE=companion); nothing done here")
        return 0, "nothing to do: research runs on the Studio"
    if not ml_on and not patterns_on:
        log("trainer is switched off (ML_TRAINER_ENABLED and PATTERN_MINER_ENABLED are not 'on'); nothing done")
        return 0, "switched off: nothing done"
    url = os.environ.get("DATABASE_WORKER_URL") or os.environ.get("DATABASE_URL")
    if not url:
        log("no DATABASE_WORKER_URL set")
        return 2, "no database address set"
    # The Research Store (ADR 0115), when it has its own database.
    research_url = os.environ.get("RESEARCH_DATABASE_WORKER_URL")
    started = time.time()
    with db.connect(url) as conn, (db.connect(research_url) if research_url else nullcontext(conn)) as research:
        if ml_on:
            result = catch_up(conn, research=research, model_keys=args.model, until_year=args.until_year, write_report=not args.no_report, force_report=args.report)
            log("trainer finished", seconds=round(time.time() - started, 1),
                models={k: {kk: vv for kk, vv in v.items() if kk != "summary"} for k, v in result.items()})  # type: ignore[union-attr]
        else:
            log("ML training is switched off (ML_TRAINER_ENABLED is not 'on')")
        if patterns_on:
            from miner import __version__ as miner_version
            from miner.run import run_decay, run_queued

            version = f"miner {miner_version}" + code_version().removeprefix(f"ml-trainer {__version__}")
            # The miner's tables all live in the Research Store.
            scans = run_queued(research, version)
            scored = run_decay(research, version)
            log("pattern miner finished", scans=len(scans), scored=len(scored))
    return 0, f"finished in {time.time() - started:.0f} s"


if __name__ == "__main__":
    sys.exit(main())
