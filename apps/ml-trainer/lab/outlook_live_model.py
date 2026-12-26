"""Index outlook Phase 2 step 6: the pre-commit's models in the live runs (owner, 2026-12-19).

    python -m lab.outlook_live_model fit    --home H --precommit FILE [--check-year 2024]
    python -m lab.outlook_live_model parity --home H --precommit FILE --events F [--sessions N] [--day D ...]

No series passed step 4, so the card leads with each series' best simple baseline (the one the
pre-commit names, from 2016-2021 cross-validation) and shows the trained model beside it, marked as
not having passed its test (owner, 2026-12-19). The model still runs every day, so the live record
can decide later (outlook-model 4 spec section 3: 250 scored live days).

``fit`` fits each series' champion and shadows once, the way the walk-forward fitted a year, for
the first sealed year (2025): the model on every labelled year 2016-2024 (less the 1-day purge),
the calibrator on the out-of-sample probabilities of every earlier year (2017-2024, each from the
same settings fitted on the years before it), the pre-commit's method and k, and for a flag variant
the nested search confirmed in 2024. Labels from 2025-01-02 stay sealed: every label from then on is
emptied before anything is read, and nothing is refitted on them (outlook-model 4 spec: the holdout
is kept for a later version). Before anything is written, every step-4 check runs (``prepare``: the
pre-commit's version, settings, rules, inputs, columns, folds and the champion's CV log loss), and
the same code is held to step 4: with ``--check-year 2024`` it rebuilds the walk-forward's 2024
models and must give step 4's stored ones exactly. The result, ``live-<pc12>.json``, also carries
each series' step-4 result (passed or not), its best baseline and the rules stage 3 established.

``parity`` holds the live path to the training path: for past sessions it builds the session's row
the way the live snapshot does (``live_row``: the store cut at the prior close, the app's quotes
read as live) and again the way the feature table is built (``table_row``: the whole store, no
quotes), both from the store as it is now. Every column must be equal, and so must every model's
probability from the two rows. The stored table is compared apart: a dividend or split re-bases an
instrument's adjusted history after the table was built, so the columns read from adjusted prices
(``reads_adjusted_prices``) may differ from it and are listed; any other column that differs from
the stored table fails the check (reading 60).
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import time
from pathlib import Path
from typing import Any

import numpy as np

from lab import outlook as ol
from lab import outlook_discovery as disc
from lab import outlook_features as of
from lab import outlook_inputs as oi
from lab import outlook_model as m

#: The first sealed year: the live model is the one the walk-forward would fit for it.
LIVE_YEAR = 2025
#: What the card says of a model that has not passed step 4 (owner, 2026-12-19).
NOT_PASSED = "did not pass its test"
#: What the card says of a discovery rule stage 3 established (owner, 2026-12-19; spec 6c).
CANDIDATE_RULE = "Candidate rule — being checked live"
#: A live row and the stored one count as the same within this (relative) difference.
PARITY_TOL = 1e-9


def live_dir(home: Path) -> Path:
    return m.model_dir(home)


def live_path(home: Path, pc_sha: str) -> Path:
    return live_dir(home) / f"live-{pc_sha[:12]}.json"


def live_folds(frame: disc.Frame, snapshot: str, year: int) -> tuple[m.Fold, m.Fold | None]:
    """The fold the walk-forward would use for ``year``: fitted on every earlier year, calibrated on
    every earlier out-of-sample year (and for a flag variant, those with a nested search confirmed
    the year before). Years from the calendar and pre-market coverage, never from labels."""
    eligible = disc.coverage_years(frame) if snapshot == "preopen" else set(range(m.FIRST_YEAR, year + 1))
    have = sorted(y for y in range(m.FIRST_YEAR, year) if y in eligible) + [year]
    main = m.folds(have, (year,), last=year)
    flags = m.folds(have, (year,), flags_ok=m.flags_allowed(eligible, set(have)), last=year)
    if not main:
        raise SystemExit(f"no fold for {year}")
    return main[0], (flags[0] if flags else None)


def established_rules(stage3: dict[str, Any], key: str) -> list[dict[str, Any]]:
    """The rules stage 3 established for a series, with their 2022-2024 record (shown on the card
    only on the days they fire; the other rules stay in the record and the reports)."""
    out = []
    for a, rec in enumerate(stage3["result"]["targets"].get(key, {}).get("stage3_rules", [])):
        v = rec.get("validate") or {}
        if not v.get("established"):
            continue
        out.append({
            "rule": a,  # its place in stage3_rules, as in stage3_days
            "direction": rec.get("direction", "up"),
            "conditions": rec["conditions"],
            "label": CANDIDATE_RULE,
            "test_period": {"years": list(disc.VALIDATE_YEARS), "days": v.get("days"), "up_days": v.get("up_days"),
                            "expected_up_days": v.get("baseline_expected_up_days"), "p": v.get("p")},
        })
    return out


def fit_live(data: disc.Data, pc: dict[str, Any], pc_sha: str, stage2: dict[str, Any], stage3: dict[str, Any],
             wf_doc: dict[str, Any], year: int = LIVE_YEAR, beam: int = disc.BEAM,
             keys: list[str] | None = None) -> dict[str, Any]:
    """Every series' champion and shadows fitted for ``year`` under the pre-commit, nothing chosen
    here. Labels from 2025-01-02 are emptied before anything is read (``prepare`` seals them)."""
    if wf_doc.get("precommit_sha256") != pc_sha:
        raise SystemExit("the walk-forward result was not run under this pre-commit")
    if year > LIVE_YEAR:
        raise SystemExit(f"{year}: the labels from {disc.HOLDOUT_FROM} stay sealed (outlook-model 4 spec section 3)")
    flags_for = m.flag_source(data, pc, beam)
    prepared = m.prepare(data, pc, pc_sha, stage2, stage3, flags_for, keys)
    return live_doc(fit_prepared(prepared, flags_for, stage3, wf_doc, year), pc_sha, wf_doc, data, year)


def live_doc(series: dict[str, Any], pc_sha: str, wf_doc: dict[str, Any], data: disc.Data, year: int = LIVE_YEAR) -> dict[str, Any]:
    """The live file around the fitted series."""
    return {"model_version": m.MODEL_VERSION, "precommit_sha256": pc_sha, "year": year,
            "fit_through": f"{year - 1}-12-31", "labels_sealed_from": str(disc.HOLDOUT_FROM), "inputs": data.inputs,
            "walk_forward_passed": {k: v.get("passed") for k, v in wf_doc["series"].items()}, "series": series}


def fit_prepared(prepared: list[m.Prepared], flags_for: Any, stage3: dict[str, Any], wf_doc: dict[str, Any], year: int) -> dict[str, Any]:
    """The fits of ``fit_live`` for series already prepared (labels sealed, settings the pre-commit's)."""
    out: dict[str, Any] = {}
    for pr in prepared:
        t0 = time.time()
        s, ps, key = pr.s, pr.ps, pr.key
        main, flagged_fold = live_folds(pr.frame, pr.snapshot, year)

        def flag_x(c: int, key=key, s=s, frame=pr.frame) -> np.ndarray | None:
            return m.flag_matrix(frame, s.rows, flags_for(c, key))

        cands: dict[str, Any] = {}
        for name in [ps["champion"], *ps["shadow"]]:
            kind, flagged = name.split("+")[0], name.endswith("+flags")
            fold = flagged_fold if flagged else main
            if fold is None:
                continue
            t = ps["types"][kind]
            k = t["shrink_k"] if t["shrink_k"] is not None else 1.0
            o = m.oos_predictions(s, m.needed_years([fold]), kind, t["setting"], flag_x if flagged else None,
                                  last=year, keep=(year,))
            c = m.fit_calibrator(t["calibration"], np.concatenate([o.p[u] for u in fold.calibrate]),
                                 np.concatenate([o.y[u] for u in fold.calibrate]), o.base.get(year))
            cands[name] = {"model": o.models[year], "calibrator": c, "k": k if t["calibration"] == "platt_shrink" else 1.0,
                           "flags": flags_for(year - 1, key) if flagged else None}
        wf = wf_doc["series"].get(key, {})
        out[key] = {
            "index": pr.index, "label": s.label, "snapshot": pr.snapshot, "columns": s.columns,
            "champion": ps["champion"], "shadow": ps["shadow"], "candidates": cands,
            "fit_years": list(main.fit), "calibration_years": {"main": list(main.calibrate),
                                                              "flags": list(flagged_fold.calibrate) if flagged_fold else None},
            "best_baseline": ps["best_baseline"], "no_model": bool(ps.get("no_model")),
            "champion_in_words": ps.get("champion_in_words"),
            "passed": bool(wf.get("passed")), "status": "passed" if wf.get("passed") else NOT_PASSED,
            "established_rules": established_rules(stage3, key),
        }
        m.emit(event="live_fit", key=key, seconds=round(time.time() - t0, 1))
    return out


def same_as_step4(doc: dict[str, Any], models: dict[str, Any], year: int) -> list[str]:
    """Where a fit for ``year`` differs from step 4's stored models of that year (none: same code)."""
    bad = []
    for key, sr in doc["series"].items():
        for name, c in sr["candidates"].items():
            ref = models.get(key, {}).get(name, {}).get(str(year))
            if ref is None or m.canonical(c) != m.canonical(ref):
                bad.append(f"{key} {name}")
    return bad


# ---------------------------------------------------------------------------
# The live row and its probabilities


def live_inputs(conn: Any, events: dict[str, set[dt.date]], day: dt.date, prior: dt.date, v: oi.InputSet | None = None) -> of.Inputs:
    """What the snapshot for ``day`` may read: the store cut at the close of ``prior`` (the
    session's own pre-market summaries and releases up to their own times aside), the app's
    closing quotes standing in for a publisher's row not posted yet (reading 29). ``v``: the inputs
    in force (reading 68)."""
    return oi.load_inputs(conn, v, events, prior, next_day=day, quotes=True)


def live_row(inp: of.Inputs, day: dt.date) -> of.Built:
    return of.build(inp, only=day)


def table_row(inp: of.Inputs, day: dt.date) -> of.Built:
    """The session's row the way the feature table is built, from the whole store ``inp``."""
    return of.build(inp, only=day)


def frames_of(built: of.Built) -> dict[str, disc.Frame]:
    """The built row(s) as the discovery frames the models and rules read."""
    table: dict[str, Any] = {}
    names = sorted({n for cols in built.columns.values() for n in cols})
    days, idx = [], []
    cols: dict[str, list[np.ndarray]] = {n: [] for n in names}
    for index, c in built.columns.items():
        days += list(built.days)
        idx += [index] * len(built.days)
        for n in names:
            cols[n].append(np.asarray(c.get(n, np.full(len(built.days), np.nan)), float))
    table["day"] = np.array(days, dtype="datetime64[D]")
    table["index"] = np.array(idx)
    for n in names:
        table[n] = np.concatenate(cols[n])
    return disc.frames_from(table, None, built.families)


def predict(sr: dict[str, Any], frame: disc.Frame, row: int) -> dict[str, Any]:
    """Every candidate's raw and calibrated probability for one row of ``frame``, the calibrator
    in force, whether the range guard capped it, and for a flag variant the flags that fired."""
    rows = np.array([row])
    X = m.matrix(frame, rows, sr["columns"])
    out: dict[str, Any] = {}
    for name, c in sr["candidates"].items():
        F = m.flag_matrix(frame, rows, c["flags"]) if c["flags"] else None
        Xc = X if F is None else np.c_[X, F]
        raw = m.restore(c["model"]).p(Xc)
        q = m._calibrate(c["calibrator"], raw)
        lo, hi = c["calibrator"].get("range", [0.0, 1.0])
        cal = c["calibrator"]
        out[name] = {
            "raw_p": float(raw[0]),
            "p": float(m.apply_calibrator(cal, raw, c["k"])[0]),
            "calibrator": "identity" if cal.get("identity") else "flat" if "flat" in cal else "fitted",
            "range_capped": bool(q[0] < lo - m.CALIBRATION_RANGE_MARGIN - 1e-12 or q[0] > hi + m.CALIBRATION_RANGE_MARGIN + 1e-12),
            "flags_fired": [i for i, v in enumerate(F[0]) if v > 0] if F is not None else None,
        }
    return out


def inputs_of(sr: dict[str, Any], frame: disc.Frame, row: int) -> dict[str, float | None]:
    """The model's input row as read (stored in the daily record, so a day can be replayed)."""
    X = m.matrix(frame, np.array([row]), sr["columns"])[0]
    return {c: (float(v) if np.isfinite(v) else None) for c, v in zip(sr["columns"], X)}


def rules_fired(sr: dict[str, Any], frame: disc.Frame, row: int) -> list[dict[str, Any]]:
    return [
        {k: r[k] for k in ("rule", "direction", "label", "test_period")}
        for r in sr["established_rules"]
        if disc.rule_flags(frame, r["conditions"])[row] > 0
    ]


#: A pre-open model is withheld for the day when either is missing (owner's review of PR 726).
PREOPEN_REQUIRED = ("pre_move", "pre_coverage")


def fit_missing(data: disc.Data, doc: dict[str, Any]) -> dict[str, list[str]]:
    """Per series, the model columns with any missing value in its fit rows (the labelled rows
    of its fit years, labels from the holdout sealed): a column missing at a freeze that was
    never missing in fitting is marked as such on the record and the card."""
    sealed = disc.seal(data, disc.HOLDOUT_FROM)
    out = {}
    for key, sr in doc["series"].items():
        s = m.build_series(sealed, sr["index"], sr["label"], sr["snapshot"])
        rows = np.isin(s.years, sr["fit_years"])
        X = s.X[rows]
        out[key] = [c for j, c in enumerate(s.columns) if not np.isfinite(X[:, j]).all()]
    return out


def fit_missing_path(folder: Path, live_sha: str) -> Path:
    return folder / f"fit-missing-{live_sha[:12]}.json"


def fit_missing_cached(home: Path, doc: dict[str, Any], live_sha: str,
                       data: disc.Data | None = None, v: oi.InputSet | None = None) -> dict[str, list[str]]:
    """``fit_missing`` for a live file, worked out once from the stored feature table and kept
    beside it (``fit-missing-<live12>.json``). The fit and parity runs write it, so a live
    snapshot only reads it and never loads the feature table inside its time budget."""
    v = v or oi.InputSet(home)
    path = fit_missing_path(v.model_dir, live_sha)
    v.check(path.name)
    if path.exists():
        return json.loads(path.read_text())
    out = fit_missing(data if data is not None else disc.load(v.features_dir), doc)
    tmp = path.with_name(f".tmp-{path.name}")
    tmp.write_text(json.dumps(out, indent=1, sort_keys=True))
    tmp.rename(path)
    return out


def live_numbers(doc: dict[str, Any], built: of.Built, day: dt.date, snapshot: str,
                 ever_missing: dict[str, list[str]] | None = None) -> dict[str, Any]:
    """Per series of this snapshot: the champion's probability (the number the card shows beside
    the baseline), every candidate's, the input row, the inputs missing at the freeze (marked
    when never missing in the fit rows), and the established rules that fire. A pre-open
    series without the pre-market move or its coverage is withheld for the day."""
    frames = frames_of(built)
    out: dict[str, Any] = {}
    for key, sr in doc["series"].items():
        if sr["snapshot"] != snapshot:
            continue
        frame = frames[sr["index"]]
        row = int(np.flatnonzero(frame.days == np.datetime64(day))[0])
        inputs = inputs_of(sr, frame, row)
        known = (ever_missing or {}).get(key)
        missing = [{"column": c, "never_missing_in_fit": (c not in known) if known is not None else None}
                   for c, v in inputs.items() if v is None]
        gone = [c for c in PREOPEN_REQUIRED if snapshot == "preopen" and not np.isfinite(frame.X.get(c, np.array([np.nan] * (row + 1)))[row])]
        if gone:
            out[key] = {"index": sr["index"], "label": sr["label"], "champion": sr["champion"], "p": None,
                        "no_model": sr["no_model"], "status": sr["status"], "best_baseline": sr["best_baseline"],
                        "withheld": f"{' and '.join(gone)} missing at the freeze", "candidates": None,
                        "inputs": inputs, "missing": missing, "rules_fired": []}
            continue
        cands = predict(sr, frame, row)
        out[key] = {
            "index": sr["index"], "label": sr["label"], "champion": sr["champion"],
            "p": cands[sr["champion"]]["p"], "no_model": sr["no_model"], "status": sr["status"],
            "best_baseline": sr["best_baseline"], "withheld": None, "candidates": cands, "inputs": inputs,
            "missing": missing, "rules_fired": rules_fired(sr, frame, row),
        }
    return out


# ---------------------------------------------------------------------------
# Next-day reconciliation (owner's review of PR 726)

#: A champion whose probability moves more than this between the frozen and the rebuilt row is flagged.
RECONCILE_FLAG = 0.02
#: Families read from an index's prior close, and from the VIX family's: where a quote (or the
#: member rebuild) stood in for the publisher's close at the freeze.
CLOSE_FAMILIES = {"own", "setups"}
VOL_FAMILIES = {"vol"}


def _differs(a: float | None, b: float | None) -> bool:
    if a is None or b is None:
        return (a is None) != (b is None)
    return not abs(a - b) <= PARITY_TOL * max(1.0, abs(a))


def reconcile(doc: dict[str, Any], frozen: dict[str, Any], built: of.Built, day: dt.date) -> dict[str, Any]:
    """The session's row rebuilt from the complete store against the input rows frozen in the
    snapshot: per series the columns that differ, why (not yet posted at the freeze, missing after
    the freeze, the app's quote or the member rebuild in place of the publisher's close, or
    revised since), and the change in each candidate's probability; a champion moving more than
    2 points is flagged."""
    return compare_frozen(doc, frozen, frames_of(built), built.families, day)


def compare_frozen(doc: dict[str, Any], frozen: dict[str, Any], frames: dict[str, disc.Frame],
                   families: dict[str, tuple[str, str]], day: dt.date) -> dict[str, Any]:
    """``reconcile`` against any frames holding the day's row: the row rebuilt the next day, or
    the stored table after a rebuild (``table_diff``)."""
    sources = {i: frozen.get(i, {}) for i in ol.INDEXES}
    out: dict[str, Any] = {}
    for key, fz in (frozen.get("model") or {}).get("series", {}).items():
        sr = doc["series"].get(key)
        if sr is None or fz.get("inputs") is None:
            continue
        frame = frames[sr["index"]]
        row = int(np.flatnonzero(frame.days == np.datetime64(day))[0])
        now = inputs_of(sr, frame, row)
        src = sources[sr["index"]]
        diffs = []
        for c, a in fz["inputs"].items():
            b = now.get(c)
            if not _differs(a, b):
                continue
            family = families.get(c, ("", ""))[0]
            if a is None:
                why = "not yet posted"
            elif b is None:
                why = "missing after the freeze"
            elif family in CLOSE_FAMILIES and src.get("close_source") in ("quote", "rebuilt"):
                why = f"{src['close_source']} vs publisher"
            elif family in VOL_FAMILIES and src.get("vix_source") == "quote":
                why = "quote vs publisher"
            else:
                why = "revised"
            diffs.append({"column": c, "frozen": a, "rebuilt": b, "reason": why})
        moves: dict[str, float | None] = {}
        if fz.get("candidates"):
            cands = predict(sr, frame, row)
            moves = {n: cands[n]["p"] - fz["candidates"][n]["p"] for n in cands if n in fz["candidates"]}
        champ = moves.get(sr["champion"])
        out[key] = {"columns": diffs, "p_change": moves, "champion": sr["champion"], "champion_change": champ,
                    "flagged": bool(champ is not None and abs(champ) > RECONCILE_FLAG)}
    return {"day": str(day), "series": out, "columns_differ": sum(len(v["columns"]) for v in out.values()),
            "champion_flags": sum(v["flagged"] for v in out.values())}


def table_diff(doc: dict[str, Any], frozen_by_day: list[tuple[dt.date, str, dict[str, Any]]],
               data: disc.Data) -> dict[str, Any]:
    """The monthly check after the feature table is rebuilt (owner's review of PR 727): each live
    snapshot's frozen input rows against the table's row for that day, so a vendor's later
    correction shows; the outcome run's reconciliation sees only what was in the next day."""
    days = []
    for day, kind, frozen in frozen_by_day:
        if not any(np.datetime64(day) in f.days for f in data.frames.values()):
            days.append({"day": str(day), "snapshot": kind, "result": None, "reason": "not in the table yet"})
            continue
        days.append({"day": str(day), "snapshot": kind, "result": compare_frozen(doc, frozen, data.frames, data.columns, day)})
    done = [d["result"] for d in days if d["result"]]
    why: dict[str, int] = {}
    for r in done:
        for v in r["series"].values():
            for c in v["columns"]:
                why[c["reason"]] = why.get(c["reason"], 0) + 1
    return {"snapshots": len(days), "compared": len(done), "with_changes": sum(r["columns_differ"] > 0 for r in done),
            "columns_by_reason": why, "champion_flags": [f"{d['day']} {d['snapshot']}" for d in days
                                                         if d["result"] and d["result"]["champion_flags"]],
            "days": days}


def frozen_snapshots(conn: Any, month: str | None) -> list[tuple[dt.date, str, dict[str, Any]]]:
    """The live snapshots that carried model numbers, from the daily record."""
    rows = conn.execute(
        "select day, snapshot, features from lab.outlook_snapshot where jsonb_typeof(features -> 'model' -> 'series') = 'object'"
        + (" and to_char(day, 'YYYY-MM') = %s" if month else "") + " order by day, snapshot",
        (month,) if month else (),
    ).fetchall()
    return [(r[0], r[1], r[2] if isinstance(r[2], dict) else json.loads(r[2])) for r in rows]


# ---------------------------------------------------------------------------
# Parity: the live path against the stored table


def parity_days(data: disc.Data, sessions: int, seed: int) -> list[dt.date]:
    """The newest ``sessions // 3`` sessions of the table and a seeded draw from 2016-11 on."""
    days = sorted({d for f in data.frames.values() for d in f.days[f.history_rows:].astype("datetime64[D]").tolist()})
    days = [d for d in days if d >= dt.date(2016, 11, 1)]
    newest = days[-max(1, sessions // 3):]
    rest = days[: -len(newest)]
    rng = np.random.default_rng(seed)
    drawn = [rest[i] for i in sorted(rng.choice(len(rest), size=min(sessions - len(newest), len(rest)), replace=False))]
    return sorted(drawn + newest)


#: The feature columns read from the adjusted daily bars (members' and context funds' opens and
#: closes). Every other column reads values that a dividend or split never restates: the
#: publishers' index and volatility closes, FRED, prices as traded, filed share counts, the
#: pre-market and after-hours bars, releases and the calendar.
ADJUSTED_PREFIXES = ("mem_", "sec_", "setup_dip_", *(f"x_{e.lower()}_" for e in of.CROSS_ASSET))


def reads_adjusted_prices(column: str) -> bool:
    return column == "own_gap_prior_open" or column.startswith(ADJUSTED_PREFIXES)


def differing(a: dict[str, disc.Frame], b: dict[str, disc.Frame], day: dt.date,
              columns: dict[str, tuple[str, str]]) -> list[tuple[str, str, float, float]]:
    """(index, column, value in ``a``, value in ``b``) for each of the day's columns that differ."""
    bad = []
    t = np.datetime64(day)
    for index, fa in a.items():
        i = int(np.flatnonzero(fa.days == t)[0])
        fb = b[index]
        j = int(np.flatnonzero(fb.days == t)[0])
        for name, (family, _) in columns.items():
            if family == "label":
                continue
            x = float(fa.X[name][i]) if name in fa.X else float("nan")
            y = float(fb.X[name][j]) if name in fb.X else float("nan")
            if not ((np.isnan(x) and np.isnan(y)) or abs(x - y) <= PARITY_TOL * max(1.0, abs(x))):
                bad.append((index, name, x, y))
    return bad


def model_differences(doc: dict[str, Any], a: dict[str, disc.Frame], b: dict[str, disc.Frame],
                      day: dt.date) -> dict[str, dict[str, float]]:
    """Per series, the largest difference in any candidate's raw or calibrated probability between
    the day's rows in ``a`` and ``b``, and the champion's calibrated one (the number shown). The
    stored live models only predict here: nothing is fitted."""
    t = np.datetime64(day)
    out = {}
    for key, sr in doc["series"].items():
        fa, fb = a[sr["index"]], b[sr["index"]]
        pa = predict(sr, fa, int(np.flatnonzero(fa.days == t)[0]))
        pb = predict(sr, fb, int(np.flatnonzero(fb.days == t)[0]))
        out[key] = {
            "max": max(max(abs(pa[n]["p"] - pb[n]["p"]), abs(pa[n]["raw_p"] - pb[n]["raw_p"])) for n in pa),
            "champion": abs(pa[sr["champion"]]["p"] - pb[sr["champion"]]["p"]),
        }
    return out


def compare_baselines(table: dict[str, disc.Frame], inp: of.Inputs, day: dt.date, prior: dt.date,
                      not_ready: list[str] | None = None) -> list[str]:
    """The headline baselines' inputs and the named setups as the live snapshot reads them
    (``outlook_live.baseline_inputs``, both snapshots) against the table's row: pre_move,
    vol_vix, vol_vix_chg_1, own_ret_1 and every setup_* column (owner's review of PR 726). A
    snapshot that would not have gone out is listed in ``not_ready``, not as a mismatch
    (owner's review of PR 727)."""
    from lab import outlook_live as olive

    events = set().union(*inp.events.values()) if inp.events else set()
    t = np.datetime64(day)
    bad = []
    for kind in ("close", "preopen"):
        try:
            got = olive.baseline_inputs(inp.lake, inp.series, inp.premarket.get(day, {}), events, day, prior, kind)
        except olive.NotReady as e:
            (not_ready if not_ready is not None else bad).append(f"{kind} snapshot not ready: {e}")
            continue
        for index, row in got.items():
            f = table[index]
            i = int(np.flatnonzero(f.days == t)[0])
            for name, b in row.items():
                if name not in f.X:
                    continue
                a = float(f.X[name][i])
                b = float(b)
                if not ((np.isnan(a) and np.isnan(b)) or abs(a - b) <= PARITY_TOL * max(1.0, abs(a))):
                    bad.append(f"{kind} {index}:{name} table {a!r} vs snapshot {b!r}")
    return bad


def parity(conn: Any, events: dict[str, set[dt.date]], data: disc.Data, doc: dict[str, Any] | None,
           days: list[dt.date], v: oi.InputSet | None = None) -> dict[str, Any]:
    whole = oi.load_inputs(conn, v, events)
    all_days = data.frames["spx"].days.astype("datetime64[D]").tolist()
    report = []
    for day in days:
        prior = all_days[all_days.index(day) - 1]
        t0 = time.time()
        inp = live_inputs(conn, events, day, prior, v)
        report.append({**compare_day(data, doc, frames_of(live_row(inp, day)), frames_of(table_row(whole, day)), inp, day, prior),
                       "seconds": round(time.time() - t0, 1)})
        print("  " + day_line(report[-1], doc is not None))
    return summary(report)


def compare_day(data: disc.Data, doc: dict[str, Any] | None, live: dict[str, disc.Frame], table: dict[str, disc.Frame],
                inp: of.Inputs, day: dt.date, prior: dt.date) -> dict[str, Any]:
    """One session: the live row and the baselines' inputs against the row built the table's way
    from the same store, and the stored table's row against that one, listed apart. A re-adjusted
    price moves a value and never empties one, so a value missing on one side only is not excused."""
    waits: list[str] = []
    base_bad = compare_baselines(table, inp, day, prior, waits)
    drift = [(*d, reads_adjusted_prices(d[1]) and bool(np.isfinite(d[2]) and np.isfinite(d[3])))
             for d in differing(data.frames, table, day, data.columns)]
    code = model_differences(doc, table, live, day) if doc is not None else {}
    moved = model_differences(doc, data.frames, table, day) if doc is not None else {}
    show = [f"{i}:{n} {a!r} vs {b!r}" for i, n, a, b in differing(table, live, day, data.columns)]
    return {
        "day": str(day), "differences": show, "baseline_differences": base_bad, "not_ready": waits,
        "max_p_difference": max((v["max"] for v in code.values()), default=0.0),
        "stored_table": {
            "adjusted_prices": [{"index": i, "column": n, "stored": a, "now": b} for i, n, a, b, excused in drift if excused],
            "other": [f"{i}:{n} {a!r} vs {b!r}" for i, n, a, b, excused in drift if not excused],
            "p_change": moved, "flagged": sorted(k for k, v in moved.items() if v["champion"] > RECONCILE_FLAG),
        },
    }


def day_line(r: dict[str, Any], models: bool) -> str:
    def shown(bad: list[str]) -> str:
        return "same" if not bad else f"{len(bad)} differ: " + "; ".join(bad[:6])

    st = r["stored_table"]
    return (f"{r['day']}: live row {shown(r['differences'])}"
            + (f"; models' probabilities differ by at most {r['max_p_difference']:.2e}" if models else "")
            + f"; baselines and setups {shown(r['baseline_differences'])}"
            + (f"; {len(st['adjusted_prices'])} value(s) moved with re-adjusted prices since the table was built" if st["adjusted_prices"] else "")
            + (f"; STORED TABLE, not explained by adjusted prices: {shown(st['other'])}" if st["other"] else "")
            + (f"; NOT READY: {'; '.join(r['not_ready'])}" if r["not_ready"] else ""))


def summary(report: list[dict[str, Any]]) -> dict[str, Any]:
    n = len(report)
    same = sum(not r["differences"] for r in report)
    base_same = sum(not r["baseline_differences"] for r in report)
    worst = max((r["max_p_difference"] for r in report), default=0.0)
    waiting = [{"day": r["day"], "reasons": r["not_ready"]} for r in report if r["not_ready"]]
    stored = [r["stored_table"] for r in report]
    columns: dict[str, dict[str, Any]] = {}
    for st in stored:
        for name in {d["column"] for d in st["adjusted_prices"]}:
            gaps = [abs(d["stored"] - d["now"]) for d in st["adjusted_prices"] if d["column"] == name]
            c = columns.setdefault(name, {"sessions": 0, "max_difference": 0.0})
            c["sessions"] += 1
            c["max_difference"] = max([c["max_difference"], *gaps])
    other = sum(bool(st["other"]) for st in stored)
    series = sorted({k for st in stored for k in st["p_change"]})
    flags = [f"{r['day']} {k}" for r in report for k in r["stored_table"]["flagged"]]
    drifted = sum(bool(st["adjusted_prices"] or st["other"]) for st in stored)
    return {
        "passed": bool(same == base_same == n > 0 and worst == 0 and other == 0),
        "data_drift": "flagged" if flags or other else "reported" if drifted else "none",
        "sessions": n, "identical": same, "baselines_identical": base_same, "not_ready": waiting, "max_p_difference": worst,
        "stored_table": {
            "identical": n - drifted,
            "sessions_with_other_differences": other,
            "adjusted_price_columns": dict(sorted(columns.items())),
            "p_change": {k: {w: max(st["p_change"][k][w] for st in stored) for w in ("max", "champion")} for k in series},
            "champion_flags": flags,
        },
        "days": report,
    }


def verdict(rep: dict[str, Any], models: bool) -> list[str]:
    """The run's closing lines: the code check, then the data drift, always both."""
    n, st = rep["sessions"], rep["stored_table"]
    lines = [
        f"Code check {'PASSED' if rep['passed'] else 'FAILED'}: {rep['identical']} of {n} sessions' live rows identical to the row built the "
        f"table's way from the same store, every column; the snapshot's baseline inputs and named setups identical on {rep['baselines_identical']}"
        + (f" ({len(rep['not_ready'])} session(s) with a snapshot that would not have gone out, listed under not_ready)" if rep["not_ready"] else "")
        + (f"; models' probabilities differ by at most {rep['max_p_difference']:.2e}" if models else
           "; no live model file yet, so only the rows were compared")
    ]
    if rep["data_drift"] == "none":
        return [*lines, f"Data drift none: the stored table is the same on all {n} sessions"]
    lines.append(f"Data drift {rep['data_drift'].upper()}: the stored table differs on {n - st['identical']} of {n} sessions, in "
                 f"{len(st['adjusted_price_columns'])} column(s) read from adjusted prices"
                 + (f" ({', '.join(st['adjusted_price_columns'])})" if st["adjusted_price_columns"] else "")
                 + f"; any other column on {st['sessions_with_other_differences']} session(s)")
    lines += [f"  {k}: any model by at most {100 * v['max']:.2f} points, the champion by {100 * v['champion']:.2f}" for k, v in st["p_change"].items()]
    if st["champion_flags"]:
        lines.append(f"  A champion moved by over {100 * RECONCILE_FLAG:.0f} points on: {', '.join(st['champion_flags'])}")
    return lines


# ---------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_live_model")
    p.add_argument("stage", choices=("fit", "parity", "table-diff"))
    p.add_argument("--home", required=True)
    p.add_argument("--precommit", required=True)
    p.add_argument("--beam", type=int, default=disc.BEAM)
    p.add_argument("--check-year", type=int, help="fit: rebuild this walk-forward year and hold it to step 4's models")
    p.add_argument("--events", help="parity: JSON {FOMC|CPI|NFP: [days]}")
    p.add_argument("--sessions", type=int, default=60)
    p.add_argument("--seed", type=int, default=2026)
    p.add_argument("--day", action="append", default=[], help="parity: a session to check (repeat)")
    p.add_argument("--inputs", choices=(oi.STORED, oi.VERSION), help="parity, table-diff: these inputs (default: those in use)")
    p.add_argument("--month", help="table-diff: YYYY-MM (default: every month with live model numbers)")
    a = p.parse_args(argv)
    from lab.model import lightgbm  # its first load restarts the process on the Mac

    lightgbm()
    home = Path(a.home)
    pc_bytes = Path(a.precommit).read_bytes()
    pc_sha = hashlib.sha256(pc_bytes).hexdigest()
    pc = json.loads(pc_bytes)
    # A fit is always the stored inputs' own; the checks read what the live runs read (reading 68).
    v = oi.InputSet(home) if a.stage == "fit" else oi.named(home, None if a.inputs == oi.STORED else a.inputs) if a.inputs else oi.in_force(home)
    data = disc.load(v.newest_table)
    out_dir = v.model_dir
    t0 = time.time()
    if a.stage == "fit":
        stage2 = json.loads((disc.discovery_dir(home) / "stage2.json").read_text())
        stage3 = json.loads((disc.discovery_dir(home) / "stage3.json").read_text())
        outputs = m.wf_outputs(out_dir, pc_sha)
        if not outputs["result"].exists():
            raise SystemExit("step 4 has not run under this pre-commit (no walk-forward result)")
        wf_doc = json.loads(outputs["result"].read_text())
        if a.check_year:
            doc = fit_live(data, pc, pc_sha, stage2, stage3, wf_doc, a.check_year, a.beam)
            bad = same_as_step4(doc, json.loads(outputs["models"].read_text()), a.check_year)
            n = sum(len(s["candidates"]) for s in doc["series"].values())
            print(f"{a.check_year}: {n - len(bad)} of {n} models identical to step 4's" + (f"; differ: {', '.join(bad)}" if bad else ""))
            return 0 if not bad else 1
        doc = fit_live(data, pc, pc_sha, stage2, stage3, wf_doc, LIVE_YEAR, a.beam)
        code = m.code_commit(Path(__file__).resolve().parent.parent)
        doc["code_commit"] = code[0]
        body = json.dumps(doc, indent=1, sort_keys=True, default=m._plain).encode()
        path = live_path(home, pc_sha)
        sha = hashlib.sha256(body).hexdigest()
        if path.exists() and hashlib.sha256(path.read_bytes()).hexdigest() != sha:
            # A refit for the same pre-commit gives the same file; anything else is a new version.
            raise SystemExit(f"{path.name} exists and differs from this fit: a change is a new version")
        tmp = path.with_name(f".tmp-{path.name}")
        tmp.write_bytes(body)
        tmp.rename(path)
        fit_missing_cached(home, doc, sha, data)
        m.log(out_dir / "live_ledger.jsonl", {"event": "fit", "precommit_sha256": pc_sha, "live_sha256": sha, "file": path.name,
                                               "year": LIVE_YEAR, "code_commit": code[0], "seconds": round(time.time() - t0)})
        print(f"Live models for {LIVE_YEAR} on (fitted on 2016-{LIVE_YEAR - 1}, labels from {disc.HOLDOUT_FROM} sealed) "
              f"under pre-commit {pc_sha[:12]}: {path.name}, sha256 {sha}")
        for key, s in doc["series"].items():
            print(f"  {key}: champion {s['champion']}, {s['status']}; headline baseline {s['best_baseline']}"
                  + (f"; {len(s['established_rules'])} established rule(s)" if s["established_rules"] else ""))
        return 0
    import os

    import psycopg

    if a.stage == "table-diff":
        path = out_dir / live_path(home, pc_sha).name
        if not path.exists():
            raise SystemExit(f"no live model file {path.name}")
        body = path.read_bytes()
        live_sha = hashlib.sha256(body).hexdigest()
        with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
            snaps = frozen_snapshots(conn, a.month)
        own = [s for s in snaps if (s[2].get("model") or {}).get("sha256") == live_sha]
        rep = table_diff(json.loads(body), own, data)
        rep |= {"month": a.month, "live_file": path.name, "other_live_files": len(snaps) - len(own),
                "feature_inputs": data.inputs}
        name = f"table-diff-{a.month or 'all'}.json"
        (out_dir / name).write_text(json.dumps(rep, indent=1, default=m._plain))
        reasons = ", ".join(f"{n} {k}" for k, n in rep["columns_by_reason"].items())
        print(f"Table check{' for ' + a.month if a.month else ''}: {rep['compared']} of {rep['snapshots']} snapshot(s) against the "
              f"rebuilt table, {rep['with_changes']} with input columns that changed" + (f" ({reasons})" if reasons else "")
              + f"; champion moved over 2 points on {len(rep['champion_flags'])}"
              + (f" ({', '.join(rep['champion_flags'])})" if rep["champion_flags"] else "") + f". Written to {out_dir / name}")
        return 0
    events = of.load_events(Path(a.events) if a.events else None)
    path = out_dir / live_path(home, pc_sha).name
    doc = json.loads(path.read_text()) if path.exists() else None
    days = [dt.date.fromisoformat(d) for d in a.day] or parity_days(data, a.sessions, a.seed)
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        rep = parity(conn, events, data, doc, days, v)
    rep["live_file"] = path.name if doc is not None else None
    if doc is not None:
        # The inputs never missing in the fit rows, kept beside the live file for the snapshots.
        live_sha = hashlib.sha256(path.read_bytes()).hexdigest()
        fit_missing_cached(home, doc, live_sha, data, v)
        rep["fit_missing_file"] = f"fit-missing-{live_sha[:12]}.json"
    (out_dir / "parity.json").write_text(json.dumps(rep, indent=1))
    for line in verdict(rep, doc is not None):
        print(line)
    print(f"{time.time() - t0:.0f} s; written to {out_dir / 'parity.json'}")
    return 1 if not rep["passed"] else 2 if rep["data_drift"] == "flagged" else 0


if __name__ == "__main__":
    raise SystemExit(main())
