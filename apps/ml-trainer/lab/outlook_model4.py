"""Index outlook, new-data version (outlook-model 4; Drive spec "new-data version" v1, readings 52
and 53): cross-validation on 2016-2021 and the pre-commit, on feature table v2.

Everything outlook-model 3 fixed is carried over as it is (folds, purge, model types and grids,
calibration and its guards, nested discovery flags, champion rule, uncertainty, the section 8
computations); ``settings()`` starts from model 3's and lists what changed. What is new:

1. Columns: evening models add the after-hours family and the sentiment columns held at 21:30;
   pre-open models add the sentiment columns held at 09:10. The confirmed-only after-hours
   earnings columns are report rows, like the pre-open earnings variants (reading 21).
2. Pre-open and the after-hours family: by 09:10 the after-hours move is already inside the
   pre-market move. Each pre-open series is cross-validated without and with the family; the
   family is kept only when its champion's pooled CV log loss is lower by more than 0.0005
   (``PREOPEN_AFTERHOURS_RULE``, fixed before any result).
3. A new baseline, "after-hours move alone": a logistic on ``ah_move_traded`` (the move of the
   members whose after-hours move is read, renormalised, so it does not grow with coverage),
   fitted on each fold's rows like the pre-market baseline (owner, 2026-12-19 17:28 NY). Evening
   close-to-close and overnight must beat it as well as the base rate and VIX-only. ``ah_move``
   stays a model input.
4. Reports: what each new family adds (CV log loss with and without it, with month-block
   intervals), and ``ah_coverage``'s importance and partial effect by year, so it cannot act as a
   year proxy unseen; the pre-commit says when the champion uses it.
5. Judgement: 2022-2024 is a second look, labelled "second look — indicative", and section 8's
   Brier-skill rule needs DM t >= 2.5. A pass there makes a series "candidate — live check";
   "passed" needs 250 scored live days. 2025-01-02 on stays sealed.
6. The pre-commit names the accepted v2 table by its sha256 (and refuses any other), the
   after-hours rule version ("large-move 2"), the closing-print rule, and every setting carried
   over from outlook-model 3.

Checks (``tests/test_lab_outlook_model4.py``): flipping every label from 2022 leaves the pre-commit
identical; an evening model never reads a pre-open column, and a pre-open model reads the
after-hours family only when the rule chose it; the after-hours baseline is built for evening
close-to-close and overnight only, from ``ah_move_traded``; outlook-model 3's pre-commit is unchanged.

Nothing here touches the live companion, and nothing is fitted for live use: the walk-forward
(step 4) and the live fit of model 4 come in their own PRs after the owner's review.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np

from lab import outlook as ol
from lab import outlook_discovery as disc
from lab import outlook_model as om

MODEL_VERSION = "outlook-model 4"
VERSION_DIR = "v4"
FEATURE_DIR = "v2"
#: The table the owner accepted (2026-12-19 17:28 NY): built at ce7222e7 through 2026-12-18. The
#: pre-commit refuses any other, so a rebuild before the fit cannot slip in unseen.
ACCEPTED_TABLE = {
    "feature_version": "outlook-features 2",
    "features_sha256": "14c2d0b7f7e56c44b76e8593939c7ad5a60ffe8cbb141ee08e56fba3698e34ee",
    "history_sha256": "6e370103dcf8fe14cd292b295191f8e9057c3d89e98e22c0f014c1c907658f3a",
}
#: outlook-model 3's pre-commit, which this version carries its settings over from.
MODEL3_PRECOMMIT = "59d034e806589dc0e0ab57bfa0c9a039a62bb20c0a0d777bade80cd2b198dcc4"

NEW_FAMILIES = ("afterhours", "sentiment")
MODEL_FAMILIES = {
    "close": om.MODEL_FAMILIES["close"] + NEW_FAMILIES,
    "preopen": om.MODEL_FAMILIES["preopen"] + ("sentiment",),
}
PREOPEN_WITH_AFTERHOURS = {**MODEL_FAMILIES, "preopen": MODEL_FAMILIES["preopen"] + ("afterhours",)}
#: Report rows, never a model input: the pre-open earnings variants (model 3) and the confirmed-only
#: after-hours earnings columns (spec section 2a).
LEFT_OUT = disc.LEFT_OUT + ("ah_earn_weight_confirmed", "ah_earn_move_confirmed")
RAW_KEYS = om.RAW_KEYS + ("ah_move_traded",)
REQUIRED_COLUMNS = ("ah_move", "ah_move_traded", "ah_coverage")

PREOPEN_AFTERHOURS_RULE = (
    "each pre-open series is cross-validated twice, without and with the after-hours family, each with model 3's whole "
    f"procedure; the family is kept only when that run's champion has a pooled CV log loss lower by more than {om.TIE} "
    "on the same champion folds; otherwise (a tie included) the run without it is the series' result"
)
BASELINES = {
    "base": "up share of the fold's fit rows (model 3)",
    "yesterday": "base rate +/- 0.02 by the sign of the prior session's return (model 3)",
    "vix": "logistic on the VIX and its one-day change (model 3)",
    "premarket": "pre-open close-to-close: logistic on the pre-market move (model 3)",
    "afterhours": "evening close-to-close and overnight: logistic on ah_move_traded alone, fitted on the fold's fit rows like "
                  "the pre-market baseline (owner, 2026-12-19 17:28 NY); a row without ah_move_traded gets the base rate (in "
                  "2016-2024 every session has it; live, an evening whose after-hours were not read gets the base rate and "
                  "lists ah_move_traded as missing)",
}
REQUIRED_BASELINES = {
    "evening cc and co": ["base", "yesterday", "vix", "afterhours"],
    "evening oc": ["base", "yesterday", "vix"],
    "pre-open cc": ["base", "yesterday", "vix", "premarket"],
    "pre-open oc": ["base", "yesterday", "vix"],
    "rule": "cv_beats_best_baseline is judged against the best of these on the champion folds; every one is reported with its "
            "interval and DM t",
}
#: The after-hours data the table was built from (reading 52), named so the hash covers them.
AFTERHOURS_DATA = {
    "rule_version": "large-move 2",
    "window": "trades from 16:05 to 20:00 New York (13:05 to 20:00 on a half day), 5-minute bars",
    "closing_print_rule": "a bar whose open, high, low and close all equal the member's official close within 0.005 is a "
                          "closing or late print and is dropped before anything is read",
    "close_gate": "a day is read only when at least 95% of the members have an official close (not stored otherwise)",
    "large_move_rule": "a last price more than 5% from the official close counts only when a release was out by 21:25 that "
                       "evening (after the close; on a half day, during the session from 13:00) or at least 2 bars beyond 5% "
                       "on the same side; otherwise the member counts in ah_coverage but its move is not read",
    "store_note": "evenings with no move over 5% carry no rule mark because the rule changes nothing there (Mac's check on "
                  "the accepted table: none of the 1,365 unmarked evenings holds a move over 5%)",
}
#: Section 8 for this version's 2022-2024 walk-forward (spec section 3): a second look.
SECTION8: dict[str, Any] = copy.deepcopy(om.SECTION8)
SECTION8["diebold_mariano"]["pass_t"] = 2.5
SECTION8["log_loss"] = ("pooled log loss below every section 7 baseline's on the same days (base, yesterday, VIX-only; "
                        "pre-open close-to-close also the pre-market move; evening close-to-close and overnight also the "
                        "after-hours move alone)")
SECTION8["label"] = "second look — indicative"
SECTION8["pass_means"] = ("candidate — live check: a pass does not unseal 2025 on and does not make the series 'passed' "
                          "on the card")
LIVE_PASS = {
    "days": 250,
    "rule": "a series becomes 'passed' only after at least 250 scored live days on which it beats every baseline on log loss, "
            "with DM t >= 2 against the best one; the live comparison is reported monthly from the first day",
    "dm_t": 2.0,
}
SEALED = "labels from 2025-01-02 on are never read by this version; 2022-2024 is read once, by the walk-forward"
FAMILY_REPORT = ("for each new family a series reads: the champion's whole procedure (type, setting, calibration, k, flags) "
                 "rerun without the family's columns; daily log loss with minus without on the champion folds, pooled and by "
                 "year, with the month-block interval and DM t (negative: the family helps)")
COVERAGE_REPORT = ("ah_coverage, per scored year of the champion: logistic, its standardised coefficient and its missing "
                   "column's; trees, its split count and share of gain; both, the mean change in the model's raw probability "
                   "when ah_coverage moves from the 10th to the 90th percentile of the fit rows (the partial effect), and its "
                   "median by year; used_by_champion when any scored year's model reads it")
DISCLOSURE = (
    om.DISCLOSURE + " 2022-2024 has been read once, by outlook-model 3's walk-forward (step 4, 2026-12-19); this version's "
    "walk-forward on those years is a second look and is labelled so."
)


def settings() -> dict[str, Any]:
    """Model 3's settings with this version's changes; the lists of changed and carried-over keys
    are part of what the hash covers."""
    s3 = om.settings()
    s = dict(s3)
    s.update({
        "version": MODEL_VERSION,
        "families": MODEL_FAMILIES,
        "columns_by": "family and the column's snapshot tag; label_ columns and " + ", ".join(LEFT_OUT) + " never",
        "preopen_afterhours": PREOPEN_AFTERHOURS_RULE,
        "baselines": BASELINES,
        "required_baselines": REQUIRED_BASELINES,
        "feature_table": {**ACCEPTED_TABLE, "dir": f"features/{FEATURE_DIR}"},
        "afterhours_data": AFTERHOURS_DATA,
        "new_family_report": FAMILY_REPORT,
        "ah_coverage_report": COVERAGE_REPORT,
        "second_look": {"years": list(om.WALK_FORWARD_YEARS), "label": SECTION8["label"],
                        "dm_pass_t": SECTION8["diebold_mariano"]["pass_t"], "pass_means": SECTION8["pass_means"]},
        "live_pass": LIVE_PASS,
        "sealed": SEALED,
        "flags": {**s3["flags"], "families": "discovery v3's own families only (the new families enter discovery in the "
                                             "new-family search, after this pre-commit)"},
        "carried_from": {"version": om.MODEL_VERSION, "precommit_sha256": MODEL3_PRECOMMIT},
    })
    s["changed_from_model_3"] = sorted(k for k in s if k in s3 and om.canonical(s[k]) != om.canonical(s3[k]))
    s["new_in_model_4"] = sorted(k for k in s if k not in s3 and k not in ("changed_from_model_3",))
    s["carried_over_from_model_3"] = sorted(k for k in s3 if om.canonical(s[k]) == om.canonical(s3[k]))
    return s


def walk_forward_spec() -> dict[str, Any]:
    """What this version's step 4 does, fixed here (its own PR will refuse a pre-commit that differs)."""
    w = dict(om.walk_forward_spec())
    w["baselines"] += ("; evening close-to-close and overnight also the after-hours move alone (logistic on ah_move_traded, "
                       "base rate where it is missing)")
    w["labels"] = SEALED
    w["section8"] = SECTION8
    w["label"] = SECTION8["label"]
    w["result_means"] = SECTION8["pass_means"]
    w["live_pass"] = LIVE_PASS
    w["preopen_afterhours"] = "each pre-open series uses the column set its pre-commit entry names (with or without the after-hours family)"
    return w


# ---------------------------------------------------------------------------
# Series, champion predictions and the reports


def build(data: disc.Data, index: str, label: str, snapshot: str, variant: str = "",
          families: dict[str, tuple[str, ...]] | None = None, without: str | None = None) -> om.Series:
    fams = families or MODEL_FAMILIES
    if without:
        fams = {k: tuple(f for f in v if f != without) for k, v in fams.items()}
    return om.build_series(data, index, label, snapshot, variant, fams, LEFT_OUT, RAW_KEYS)


def champion_predictions(s: om.Series, r: dict[str, Any], plan: om.FoldPlan,
                         flags: Callable[[int], np.ndarray | None] | None, keep: tuple[int, ...] = ()
                         ) -> tuple[om.OOS, list[om.Fold], np.ndarray, np.ndarray, np.ndarray]:
    """The champion's calibrated probabilities on its folds, exactly as ``cv_series`` scored it."""
    name = r["champion"]
    kind, flagged = name.split("+")[0], name.endswith("+flags")
    t = r["types"][kind]
    k = t["shrink_k"] if t["calibration"] == "platt_shrink" else 1.0
    if flagged:
        fsel = plan.ffs
        o = om.oos_predictions(s, om.needed_years(plan.ffs), kind, t["setting"], flags, keep=keep)
    else:
        fsel = [f for f in plan.fs if f.validate in r["champion_folds"]]
        o = om.oos_predictions(s, om.needed_years(plan.fs), kind, t["setting"], keep=keep)
    p, y, rows = om.calibrated(o, fsel, t["calibration"], k)
    return o, fsel, p, y, rows


def baseline_predictions(s: om.Series, fsel: list[om.Fold]) -> dict[str, np.ndarray]:
    out: dict[str, list[np.ndarray]] = {}
    for f in fsel:
        for name, p in om.baselines(s, om.train_rows(s, f.fit), np.flatnonzero(s.years == f.validate)).items():
            out.setdefault(name, []).append(p)
    return {k: np.concatenate(v) for k, v in out.items()}


def required(s: om.Series) -> list[str]:
    if s.snapshot == "close":
        return REQUIRED_BASELINES["evening cc and co"] if s.label in om.AFTERHOURS_BASELINE_LABELS else REQUIRED_BASELINES["evening oc"]
    return REQUIRED_BASELINES["pre-open cc"] if s.label == "cc" else REQUIRED_BASELINES["pre-open oc"]


def family_effect(full: om.Series, without: om.Series, r: dict[str, Any], plan: om.FoldPlan,
                  flags: Callable[[int], np.ndarray | None] | None) -> dict[str, Any]:
    """The champion's procedure with and without one family's columns, on the same days."""
    gone = [c for c in full.columns if c not in without.columns]
    _, _, p, y, rows = champion_predictions(full, r, plan, flags)
    _, _, p0, y0, rows0 = champion_predictions(without, r, plan, flags)
    assert np.array_equal(rows, rows0) and np.array_equal(y, y0)
    return {"columns": gone, "log_loss_with": om._r(om.log_loss(p, y), 6), "log_loss_without": om._r(om.log_loss(p0, y), 6),
            "with_minus_without": om.compare(p, p0, y, full.days[rows])}


def coverage_report(s: om.Series, r: dict[str, Any], plan: om.FoldPlan,
                    flags: Callable[[int], np.ndarray | None] | None) -> dict[str, Any] | None:
    """``ah_coverage`` in the champion's model of each scored year (owner, 2026-12-19 17:28 NY)."""
    if "ah_coverage" not in s.columns:
        return None
    j = s.columns.index("ah_coverage")
    flagged = r["champion"].endswith("+flags")
    scored = list(r["champion_folds"])
    o, _, _, _, _ = champion_predictions(s, r, plan, flags, keep=tuple(scored))
    have = sorted({int(v) for v in s.years if v <= om.LAST_CV_YEAR})
    cov = s.X[:, j]
    by_year: dict[int, Any] = {}
    for u in scored:
        model = om.restore(o.models[u])
        X = om._with_flags(s, flags(u - 1) if (flagged and flags) else None)
        fit = om.train_rows(s, tuple(y for y in have if y < u))
        ru = np.flatnonzero(s.years == u)
        row: dict[str, Any] = {}
        kept = [int(v) for v in model.keep]
        if isinstance(model, om.Linear):
            i = kept.index(j) if j in kept else None
            coef = float(model.coef[i]) if i is not None else 0.0
            flagged_cols = [int(v) for v in model.flagged]
            miss = float(model.coef[len(kept) + flagged_cols.index(i)]) if (i is not None and i in flagged_cols) else 0.0
            row |= {"coef_standardised": om._r(coef, 6), "missing_coef": om._r(miss, 6), "used": bool(coef != 0 or miss != 0)}
        else:
            model.used()  # loads the booster
            split = np.asarray(model._booster.feature_importance("split"), float)
            gain = np.asarray(model._booster.feature_importance("gain"), float)
            i = kept.index(j) if j in kept else None
            row |= {"splits": int(split[i]) if i is not None else 0,
                    "gain_share": om._r(float(gain[i] / gain.sum()) if (i is not None and gain.sum() > 0) else 0.0, 6),
                    "used": bool(i is not None and split[i] > 0)}
        v = cov[fit][np.isfinite(cov[fit])]
        if len(v) and len(ru):
            lo, hi = np.quantile(v, [0.1, 0.9])
            Xl, Xh = X[ru].copy(), X[ru].copy()
            Xl[:, j], Xh[:, j] = lo, hi
            row |= {"q10": om._r(float(lo), 4), "q90": om._r(float(hi), 4),
                    "partial_effect": om._r(float(np.mean(model.p(Xh) - model.p(Xl))), 6)}
        by_year[u] = row
    yrs = sorted({int(v) for v in s.years if v <= om.LAST_CV_YEAR})
    median = {y: om._r(float(np.nanmedian(cov[s.years == y])) if np.isfinite(cov[s.years == y]).any() else None, 4) for y in yrs}
    used = any(v.get("used") for v in by_year.values())
    return {"by_year": by_year, "median_by_year": median, "used_by_champion": used,
            "note": ("the champion reads ah_coverage in at least one scored year: its partial effect by year is above"
                     if used else "the champion never reads ah_coverage")}


# ---------------------------------------------------------------------------
# The pre-commit


def check_table(data: disc.Data, accepted: dict[str, str]) -> None:
    for k, v in accepted.items():
        if data.inputs.get(k) != v:
            raise SystemExit(f"the feature table's {k} is {data.inputs.get(k)}, not the accepted {v}; "
                             "a rebuilt table needs the owner's acceptance first")
    missing = [c for c in REQUIRED_COLUMNS if c not in data.columns]
    if missing:
        raise SystemExit(f"the feature table has no {', '.join(missing)}: it is not version 2")


def cv_run(sealed: disc.Data, index: str, label: str, snapshot: str, families: dict[str, tuple[str, ...]],
           flags_for: Callable[[int], dict[str, list[list[dict[str, Any]]]]]
           ) -> tuple[om.Series, om.FoldPlan, dict[str, Any], Callable[[int], np.ndarray | None] | None]:
    """Model 3's cross-validation of one series on ``families``' columns."""
    key = f"{index}-{label}-{snapshot}"
    frame = sealed.frames[index]
    s = build(sealed, index, label, snapshot, families=families)
    plan = om.fold_plan(s, frame, snapshot)

    def flags(confirm_year: int) -> np.ndarray | None:
        return om.flag_matrix(frame, s.rows, flags_for(confirm_year).get(key, []))

    variants = ({v: build(sealed, index, label, snapshot, v, families) for v in om.EARNINGS_VARIANTS
                 if all(f"{c}{v}" in frame.X for c in ("earn_weight", "earn_pre_move") if c in s.columns)}
                if snapshot == "preopen" else None)
    fl = flags if plan.ffs else None
    r = om.cv_series(s, plan.fs, plan.ffs, fl, variants)
    r["flags_by_confirm_year"] = {u - 1: flags_for(u - 1).get(key, []) for u in om.needed_years(plan.ffs)}
    return s, plan, r, fl


def precommit(data: disc.Data, stage2: dict[str, Any], v1_inputs: dict[str, Any], code: tuple[str, bool],
              beam: int = disc.BEAM, keys: list[str] | None = None,
              accepted: dict[str, str] | None = None) -> tuple[dict[str, Any], dict[str, Any]]:
    """The cross-validation, the reports and the choices per series; returns (pre-commit, report).
    ``stage2`` is discovery v3's (on table v1, ``v1_inputs``): its procedure gives the nested flags
    and its first 10 stage-3 rules are walk-forward 2022's, as in model 3."""
    check_table(data, ACCEPTED_TABLE if accepted is None else accepted)
    if stage2.get("version") != disc.DISCOVERY_VERSION:
        raise SystemExit(f"stage 2 is {stage2.get('version')}, this code expects {disc.DISCOVERY_VERSION}")
    if stage2.get("inputs") != v1_inputs:
        raise SystemExit("discovery v3's stage 2 was not run on the table v1 named here")
    sealed = disc.seal(data)  # every label from 2022 emptied before anything reads them
    flag_cache: dict[int, dict[str, list[list[dict[str, Any]]]]] = {}

    def flags_for(confirm_year: int) -> dict[str, list[list[dict[str, Any]]]]:
        if confirm_year not in flag_cache:
            t0 = time.time()
            flag_cache[confirm_year] = om.nested_flags(sealed, confirm_year, beam)
            om.emit(event="nested_flags", confirm_year=confirm_year, seconds=round(time.time() - t0, 1))
        return flag_cache[confirm_year]

    series_out: dict[str, Any] = {}
    report: dict[str, Any] = {}
    for index, label, snapshot in disc.TARGETS:
        key = f"{index}-{label}-{snapshot}"
        if keys is not None and key not in keys:
            continue
        t0 = time.time()
        s, plan, r, fl = cv_run(sealed, index, label, snapshot, MODEL_FAMILIES, flags_for)
        choice = None
        if snapshot == "preopen" and "skipped" not in r:
            s_ah, plan_ah, r_ah, fl_ah = cv_run(sealed, index, label, snapshot, PREOPEN_WITH_AFTERHOURS, flags_for)
            ll = r["candidates"][r["champion"]]["score"]["log_loss"]
            ll_ah = r_ah["candidates"][r_ah["champion"]]["score"]["log_loss"]
            keep_ah = ll_ah < ll - om.TIE
            _, _, p0, y0, rows0 = champion_predictions(s, r, plan, fl)
            _, _, p1, _, rows1 = champion_predictions(s_ah, r_ah, plan_ah, fl_ah)
            assert np.array_equal(rows0, rows1)
            choice = {"without": {"champion": r["champion"], "log_loss": ll}, "with": {"champion": r_ah["champion"], "log_loss": ll_ah},
                      "with_minus_without": om.compare(p1, p0, y0, s.days[rows0]),
                      "chosen": "with the after-hours family" if keep_ah else "without the after-hours family", "rule": PREOPEN_AFTERHOURS_RULE}
            report[f"{key}:without_afterhours" if keep_ah else f"{key}:with_afterhours"] = r if keep_ah else r_ah
            if keep_ah:
                s, plan, r, fl = s_ah, plan_ah, r_ah, fl_ah
        report[key] = r
        om.emit(event="series", key=key, champion=r.get("champion"), seconds=round(time.time() - t0, 1))
        entry = om.series_entry(r, plan, stage2, key)
        if "skipped" not in r:
            fams = PREOPEN_WITH_AFTERHOURS if (choice and choice["chosen"].startswith("with ")) else MODEL_FAMILIES
            fsel = [f for f in plan.fs if f.validate in r["champion_folds"]]
            bl = baseline_predictions(s, fsel)
            need = required(s)
            entry["required_baselines"] = need
            entry["cv_beats"] = {n: r["vs_baselines"][n]["interval"] is not None and r["vs_baselines"][n]["interval"][1] < 0 for n in need}
            if "afterhours" in bl:
                y = np.concatenate([s.y[s.years == f.validate] for f in fsel])
                days = np.concatenate([s.days[s.years == f.validate] for f in fsel])
                entry["afterhours_baseline_vs_base"] = om.compare(bl["afterhours"], bl["base"], y, days)
                entry["afterhours_baseline_beats_base_cv"] = bool(entry["afterhours_baseline_vs_base"]["excludes_zero"]
                                                                  and entry["afterhours_baseline_vs_base"]["mean"] < 0)
            effects = {}
            for fam in NEW_FAMILIES + (("afterhours",) if fams is PREOPEN_WITH_AFTERHOURS else ()):
                if fam in effects or not any(data.columns[c][0] == fam for c in s.columns):
                    continue
                effects[fam] = family_effect(s, build(sealed, index, label, snapshot, families=fams, without=fam), r, plan, fl)
            r["new_families"] = effects
            entry["new_families"] = {f: {"log_loss_with": e["log_loss_with"], "log_loss_without": e["log_loss_without"],
                                         **{k: e["with_minus_without"][k] for k in ("mean", "dm_t", "interval")}}
                                     for f, e in effects.items()}
            cov = coverage_report(s, r, plan, fl)
            if cov is not None:
                r["ah_coverage"] = cov
                entry["ah_coverage_used_by_champion"] = cov["used_by_champion"]
                if cov["used_by_champion"]:
                    entry["champion_in_words"] += "; reads ah_coverage (see the coverage report by year)"
            if choice:
                entry["preopen_afterhours"] = {k: choice[k] for k in ("without", "with", "chosen")} | {
                    "with_minus_without": {k: choice["with_minus_without"][k] for k in ("mean", "dm_t", "interval")}}
                r["preopen_afterhours"] = choice
        series_out[key] = entry
    report_sha = hashlib.sha256(om.canonical(report)).hexdigest()
    pc = {
        "model_version": MODEL_VERSION, "code_commit": code[0], "code_clean": code[1],
        "inputs": data.inputs, "accepted_table": ACCEPTED_TABLE if accepted is None else accepted,
        "afterhours_data": AFTERHOURS_DATA,
        "discovery_version": disc.DISCOVERY_VERSION, "discovery_stage2_sha256": stage2["stage2_sha256"], "discovery_stage2_inputs": v1_inputs,
        "settings": settings(), "walk_forward": walk_forward_spec(), "series": series_out, "cv_report_sha256": report_sha,
        "disclosure": DISCLOSURE,
        "section8_simulation_reference": {f"{sd:g}": om.simulate_calibration_rules(om.SIM_REFERENCE_MEAN, sd) for sd in om.SIM_REFERENCE_SD},
        "runs_once_on_this_hash": ["walk-forward 2022-2024, second look (step 4 of model 4)",
                                   "new-family discovery stage 3 (second look)"],
    }
    return pc, report


def model_dir(home: Path) -> Path:
    return ol.outlook_dir(home) / "model" / VERSION_DIR


# ---------------------------------------------------------------------------
# Step 4: the walk-forward on 2022-2024, a second look (spec section 3, reading 55)

DAY_BASELINES = om.DAY_BASELINES + (("afterhours", "afterhours_p"),)
WF_RUNS_ONCE = "walk-forward 2022-2024, second look (step 4 of model 4)"
DISCOVERY4_DIR = "v4.1"  # discovery 4.1 (reading 56); version 4 was superseded before stage 3
CONFIDENT = {"high": om.TAIL_HI, "low": om.TAIL_LO}
HASH_NOTE = ("file_sha256: the stored file's own bytes (what `shasum -a 256` gives); canonical_sha256: sha256 of the file's "
             "parsed JSON written with sorted keys and no spaces (json.dumps(obj, sort_keys=True, separators=(',', ':'))), "
             "the form a pre-commit names; the daily Parquet file has file bytes only (they are deterministic)")


def series_families(ps: dict[str, Any]) -> dict[str, tuple[str, ...]]:
    """The families a series' pre-commit entry was chosen on (pre-open: with or without after-hours)."""
    chosen = (ps.get("preopen_afterhours") or {}).get("chosen", "")
    return PREOPEN_WITH_AFTERHOURS if chosen.startswith("with ") else MODEL_FAMILIES


def check_walk_forward_inputs(pc: dict[str, Any], data: disc.Data, stage2: dict[str, Any], pc_sha: str,
                              setups: dict[str, Any] | None, accepted: dict[str, str] | None = None) -> None:
    """The second look refuses to run unless the pre-commit, this code, the accepted table and
    discovery v3's stage 2 (its flags) agree; a new-family discovery stage 3 used for the tiers'
    setups must have run under this pre-commit."""
    for name, mine in (("model_version", MODEL_VERSION), ("settings", settings()), ("walk_forward", walk_forward_spec())):
        if om.canonical(pc.get(name)) != om.canonical(mine):
            raise SystemExit(f"the pre-commit's {name} differs from this code's; a change is a new version, not a re-run")
    if WF_RUNS_ONCE not in pc.get("runs_once_on_this_hash", []):
        raise SystemExit(f"the pre-commit does not list '{WF_RUNS_ONCE}'")
    check_table(data, ACCEPTED_TABLE if accepted is None else accepted)
    if pc.get("inputs") != data.inputs:
        raise SystemExit("the feature files differ from the pre-commit's; a change is a new version, not a re-run")
    if pc.get("discovery_version") != disc.DISCOVERY_VERSION or pc.get("discovery_stage2_sha256") != stage2.get("stage2_sha256"):
        raise SystemExit("discovery v3's version or stage-2 hash differs from the pre-commit's")
    if setups is not None and setups.get("precommit_sha256") != pc_sha:
        raise SystemExit("the new-family discovery stage 3 was not run under this pre-commit")


def walk_forward_prepare(data: disc.Data, pc: dict[str, Any], pc_sha: str, stage2: dict[str, Any], setups: dict[str, Any] | None,
                         flags_for: Callable[[int, str], list[list[dict[str, Any]]]], keys: list[str] | None = None,
                         accepted: dict[str, str] | None = None) -> list[om.Prepared]:
    """Every check before the ledger's start line (``om.prepare``'s per-series checks: columns,
    folds, the champion's CV log loss to 1e-6), with this version's checks and columns."""
    return om.prepare(data, pc, pc_sha, stage2, setups or {}, flags_for, keys,
                      check=lambda: check_walk_forward_inputs(pc, data, stage2, pc_sha, setups, accepted),
                      build=lambda dd, i, lab, snap, ps: build(dd, i, lab, snap, families=series_families(ps)))


def _rows_of(days: dict[str, list[Any]], key: str, name: str) -> list[int]:
    return [i for i in range(len(days["date"])) if days["series"][i] == key and days["candidate"][i] == name]


def confident_days(p: np.ndarray, y: np.ndarray, years: np.ndarray) -> dict[str, Any]:
    """The days at or beyond 65% and at or below 35%: days, mean forecast, up share, pooled and by year."""
    q = om.clip(p)
    out: dict[str, Any] = {}
    for side, sel in (("high", q >= CONFIDENT["high"]), ("low", q <= CONFIDENT["low"])):
        def one(m: np.ndarray, sel: np.ndarray = sel) -> dict[str, Any]:
            n = int((sel & m).sum())
            return {"days": n, "mean_forecast": om._r(float(q[sel & m].mean())) if n else None,
                    "up_share": om._r(float(y[sel & m].mean())) if n else None}
        out[side] = {**one(np.ones(len(q), bool)), "by_year": {int(u): one(years == u) for u in om.WALK_FORWARD_YEARS}}
    return out


def second_look_reports(doc: dict[str, Any], days: dict[str, list[Any]]) -> None:
    """The owner's additions beside each series' section 8 (2026-12-19 19:20 New York), from the
    daily rows: (a) evening close-to-close and overnight, the after-hours baseline against the base
    rate (mean daily log-loss difference, month-block interval, DM t, by year); (b) overnight, every
    candidate's confident days (>= 65% and <= 35%: days, mean forecast, up share)."""
    for key, s in doc["series"].items():
        if "skipped" in s:
            continue
        _index, label, snapshot = key.split("-")
        champ = _rows_of(days, key, s["champion"])
        dd = np.array([days["date"][i] for i in champ], dtype="datetime64[D]")
        y = np.array([days["y"][i] for i in champ], float)
        if snapshot == "close" and label in om.AFTERHOURS_BASELINE_LABELS:
            ah = np.array([days["afterhours_p"][i] for i in champ], float)
            base = np.array([days["base_p"][i] for i in champ], float)
            s["afterhours_baseline_vs_base"] = {
                **om.compare(ah, base, y, dd),
                "log_loss": {"afterhours": om._r(om.log_loss(ah, y), 6), "base": om._r(om.log_loss(base, y), 6)},
                "reads": "daily log loss of the after-hours baseline minus the base rate's on the same days (negative: the "
                         "after-hours move alone does better); both fitted each year on the champion's fit rows",
            }
        if snapshot == "close" and label == "co":
            s["confident_days"] = {}
            for name in s["candidates"]:
                rows = _rows_of(days, key, name)
                s["confident_days"][name] = confident_days(np.array([days["p"][i] for i in rows], float),
                                                           np.array([days["y"][i] for i in rows], float),
                                                           np.array([days["year"][i] for i in rows]))


def walk_forward(data: disc.Data, pc: dict[str, Any], pc_sha: str, stage2: dict[str, Any], setups: dict[str, Any] | None,
                 beam: int = disc.BEAM, keys: list[str] | None = None, prepared: list[om.Prepared] | None = None,
                 accepted: dict[str, str] | None = None) -> tuple[dict[str, Any], dict[str, list[Any]], dict[str, Any]]:
    """Model 3's step 4 (``om.walk_forward``) on this version's pre-commit: every setting, fold,
    calibration and flag rule comes from it; section 8 is judged with DM t >= 2.5 and the
    after-hours baseline among the log-loss baselines; the result is a second look."""
    flags_for = om.flag_source(data, pc, beam)
    if prepared is None:
        prepared = walk_forward_prepare(data, pc, pc_sha, stage2, setups, flags_for, keys, accepted)
    none = {"result": {"targets": {}}}  # no setup established under this pre-commit
    doc, days, models = om.walk_forward(data, pc, pc_sha, stage2, setups or none, beam, keys, prepared,
                                        section8_rules=SECTION8, day_baselines=DAY_BASELINES)
    second_look_reports(doc, days)
    for s in doc["series"].values():
        if "passed" in s:
            s["result"] = SECTION8["pass_means"] if s["passed"] else "did not pass its second look"
    doc.update({
        "model_version": MODEL_VERSION, "section8": SECTION8, "label": SECTION8["label"], "pass_means": SECTION8["pass_means"],
        "live_pass": LIVE_PASS, "sealed": SEALED, "accepted_table": pc.get("accepted_table"),
        "setups": ({"source": f"new-family discovery stage 3 under this pre-commit ({setups.get('version')})",
                    "stage2_sha256": setups.get("stage2_sha256")} if setups else
                   {"source": "none: no new-family discovery stage 3 had run under this pre-commit, so no setup was established "
                              "under it and the tiers with setups equal the tiers by probability"}),
    })
    return doc, days, models


def wf_write(out_dir: Path, pc_sha: str, doc: dict[str, Any], days: dict[str, list[Any]], models: dict[str, Any]) -> dict[str, Any]:
    """The three files under temporary names, renamed together; returns both hash kinds per file
    (the Mac's ask: no hand-written ledger line next time)."""
    outputs = om.wf_outputs(out_dir, pc_sha)
    tmp = {n: p.with_name(f".tmp-{p.name}") for n, p in outputs.items()}
    files: dict[str, Any] = {}
    body = json.dumps(doc, indent=1, sort_keys=True, default=om._plain).encode()
    tmp["result"].write_bytes(body)
    files["result"] = {"file": outputs["result"].name, "file_sha256": hashlib.sha256(body).hexdigest(),
                       "canonical_sha256": hashlib.sha256(om.canonical(json.loads(body))).hexdigest()}
    dbody = om.write_parquet(om.days_table(days), tmp["days"])
    files["days"] = {"file": outputs["days"].name, "file_sha256": hashlib.sha256(dbody).hexdigest(), "canonical_sha256": None,
                     "rows": len(days["date"])}
    mbody = json.dumps(models, sort_keys=True, default=om._plain).encode()
    tmp["models"].write_bytes(mbody)
    files["models"] = {"file": outputs["models"].name, "file_sha256": hashlib.sha256(mbody).hexdigest(),
                       "canonical_sha256": hashlib.sha256(om.canonical(json.loads(mbody))).hexdigest()}
    for n, p in outputs.items():
        tmp[n].rename(p)
    return files


def copy_out(out_dir: Path, files: dict[str, Any], to: Path) -> Path:
    """Copies the three files to ``to`` (on the Mac, ~/Downloads/ml_store/outlook_model4/) with a
    SHA256SUMS of the copies' bytes, checked against the ledger's."""
    import shutil

    to.mkdir(parents=True, exist_ok=True)
    lines = []
    for f in files.values():
        dst = to / f["file"]
        shutil.copyfile(out_dir / f["file"], dst)
        sha = hashlib.sha256(dst.read_bytes()).hexdigest()
        if sha != f["file_sha256"]:
            raise SystemExit(f"the copy of {f['file']} differs from the stored file")
        lines.append(f"{sha}  {f['file']}")
    (to / "SHA256SUMS").write_text("\n".join(lines) + "\n")
    return to / "SHA256SUMS"


def wf_summary(doc: dict[str, Any]) -> list[str]:
    lines = om.wf_summary(doc)
    for key, s in doc["series"].items():
        a = s.get("afterhours_baseline_vs_base")
        if a:
            lines.append(f"  {key}: after-hours baseline minus base rate {a['mean']} {a['interval']} (DM t {a['dm_t']})")
        for name, c in (s.get("confident_days") or {}).items():
            lines.append(f"  {key} {name}: >=65% {c['high']['days']} days (forecast {c['high']['mean_forecast']}, up "
                         f"{c['high']['up_share']}); <=35% {c['low']['days']} days (forecast {c['low']['mean_forecast']}, up "
                         f"{c['low']['up_share']})")
    return lines


def summary(pc: dict[str, Any]) -> list[str]:
    lines = om.summary(pc)
    for key, s in pc["series"].items():
        if "skipped" in s:
            continue
        bits = [f"beats {', '.join(n for n, v in s['cv_beats'].items() if v) or 'none'} of {', '.join(s['required_baselines'])}"]
        if "afterhours_baseline_beats_base_cv" in s:
            bits.append(f"after-hours baseline beats the base rate: {s['afterhours_baseline_beats_base_cv']}")
        for f, e in s["new_families"].items():
            bits.append(f"{f} adds {e['mean']} {e['interval']}")
        if "ah_coverage_used_by_champion" in s:
            bits.append(f"reads ah_coverage: {s['ah_coverage_used_by_champion']}")
        if "preopen_afterhours" in s:
            bits.append(s["preopen_afterhours"]["chosen"])
        lines.append(f"  {key}: " + "; ".join(bits))
    return lines


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_model4")
    p.add_argument("stage", choices=("precommit", "walkforward"))
    p.add_argument("--home", required=True)
    p.add_argument("--beam", type=int, default=disc.BEAM)
    p.add_argument("--precommit", help="walkforward: the model 4 pre-commit file")
    p.add_argument("--copy-to", help="walkforward: also copy the three files here with a SHA256SUMS (the Mac's ml_store)")
    a = p.parse_args(argv)
    # Load LightGBM before anything is logged: on the Mac its first load restarts the process.
    from lab.model import lightgbm

    lightgbm()
    home = Path(a.home)
    features = ol.outlook_dir(home) / "features"
    out_dir = model_dir(home)
    out_dir.mkdir(parents=True, exist_ok=True)
    ledger = out_dir / "precommit_ledger.jsonl"
    code = om.code_commit(Path(__file__).resolve().parent.parent)
    if not code[1]:
        raise SystemExit(f"the trainer's files differ from commit {code[0][:12]}; a pre-commit names a clean commit")
    t0 = time.time()
    data = disc.load(features / FEATURE_DIR)
    check_table(data, ACCEPTED_TABLE)  # before the start line: a refused run leaves no mark
    v1 = json.loads((features / "v1" / "manifest.json").read_text())
    v1_inputs = {"feature_version": v1["feature_version"], "features_sha256": v1["data_sha256"],
                 **({"history_sha256": v1["history"]["data_sha256"]} if "history" in v1 else {})}
    stage2 = json.loads((disc.discovery_dir(home) / "stage2.json").read_text())
    if a.stage == "walkforward":
        return main_walk_forward(a, home, out_dir, data, stage2, code, t0)
    om.log(ledger, {"event": "start", "code_commit": code[0], "inputs": data.inputs, "discovery_stage2_sha256": stage2.get("stage2_sha256")})
    pc, report = precommit(data, stage2, v1_inputs, code, a.beam)
    path, sha = om.write(out_dir, pc, report)
    om.log(ledger, {"event": "result", "precommit_sha256": sha, "file": path.name, "seconds": round(time.time() - t0)})
    print(f"Pre-commit {sha} ({MODEL_VERSION}; code {code[0][:12]}; table {data.inputs['features_sha256'][:12]}; labels through "
          f"{om.LAST_CV_YEAR} only)")
    print("\n".join(summary(pc)))
    print(f"{time.time() - t0:.0f} s; written to {path}")
    return 0


def main_walk_forward(a: argparse.Namespace, home: Path, out_dir: Path, data: disc.Data, stage2: dict[str, Any],
                      code: tuple[str, bool], t0: float) -> int:
    if not a.precommit:
        raise SystemExit("walkforward needs --precommit")
    pc_bytes = Path(a.precommit).read_bytes()
    pc_sha = hashlib.sha256(pc_bytes).hexdigest()
    pc = json.loads(pc_bytes)
    s3 = ol.outlook_dir(home) / "discovery" / DISCOVERY4_DIR / "stage3.json"
    setups = json.loads(s3.read_text()) if s3.exists() else None
    outputs = om.wf_outputs(out_dir, pc_sha)
    flags_for = om.flag_source(data, pc, a.beam)
    # Every check, for every series, before the start line: a refused run leaves no mark.
    prepared = walk_forward_prepare(data, pc, pc_sha, stage2, setups, flags_for)
    wf_ledger = out_dir / "walk_forward_ledger.jsonl"
    om.wf_ledger_start(wf_ledger, pc_sha, code[0], outputs)
    doc, days, models = walk_forward(data, pc, pc_sha, stage2, setups, a.beam, prepared=prepared)
    doc["code_commit"] = code[0]
    files = wf_write(out_dir, pc_sha, doc, days, models)
    om.log(wf_ledger, {"event": "result", "precommit_sha256": pc_sha, "files": files, "hash_note": HASH_NOTE,
                       "seconds": round(time.time() - t0)})
    print(f"Walk-forward 2022-2024, second look, under pre-commit {pc_sha[:12]} ({MODEL_VERSION}; code {code[0][:12]})")
    for n, f in files.items():
        print(f"  {n}: {f['file']} file sha256 {f['file_sha256']}" + (f", canonical {f['canonical_sha256']}" if f["canonical_sha256"] else ""))
    print("\n".join(wf_summary(doc)))
    if a.copy_to:
        print(f"copied, with {copy_out(out_dir, files, Path(a.copy_to).expanduser())}")
    print(f"{time.time() - t0:.0f} s; written to {out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
