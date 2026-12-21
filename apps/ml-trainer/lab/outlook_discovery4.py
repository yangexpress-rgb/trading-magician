"""Index outlook: new-family discovery ("outlook-discovery 4.1"; Drive spec note v0.2, readings 54 and 56).

A second, smaller search on feature table v2, limited to rules that hold at least one condition
from the new families (after-hours and sentiment). Everything else is discovery v3's (readings 19,
20, 24, 38-43): the cut points, the rule shapes, the 2016-2020 / 2021 / 2022-2024 stages, the 2021
bar, the merge, the cap of 20 per series, both month-shuffle nulls. What differs:

1. Conditions: v3's families plus ``afterhours`` and ``sentiment``. A column tagged pre-open (SKEW
   and the VIX futures of the prior close) is a pre-open condition, so evening rules never read it.
   Left out as conditions: v3's and model 4's report-only columns, ``ah_coverage`` (it rises with
   the years, so a frozen cut point reads the year) and ``ah_move`` (weighted over all members, so
   its size grows with coverage too); ``ah_move_traded`` carries the after-hours move (owner,
   2026-12-20 00:18 UTC). Version 4.1 also leaves out ``pre_coverage``: it measures how much of
   the index traded before the open, not the market (owner, 2026-12-20 01:36 UTC). After 4.1 the
   conditions are frozen (reading 56).
2. Every rule holds at least one new-family condition: singles and pairs without one are neither
   scored nor extended, so they are not counted as tests. A pre-open rule also needs a condition
   first known at 09:10, as in v3.
3. Four Benjamini-Hochberg families: ``evening_ah`` (evening close-to-close and overnight, tested
   against the after-hours baseline on each rule's own days), ``evening_oc``, ``preopen_oc`` (base
   rate) and ``preopen_cc`` (the pre-market baseline, as v3). The after-hours baseline is a logistic
   on ``ah_move_traded`` alone per index and label, fitted on the evening rows of 2016-2021 like v3's
   pre-market one, the same model model 4 uses; both baseline families draw their nulls from it.
4. Stage 3: BH q = 0.05 within each family (v3: 0.10), also in the false-finds simulation and the
   needed up rates. It runs once, under the model 4 pre-commit (which lists "new-family discovery
   stage 3 (second look)"), with the stage-2 sha256 the owner names (``--stage2``); a rule that
   passes is "candidate — live check", never "passed". 2025-01-02 on stays sealed.
5. Reports: firing days by year for every kept rule (2016-2021 here, 2022-2024 in stage 3); for
   every new-family column a kept rule uses, its median and 10% / 90% points by year 2016-2021
   (features only); each kept rule's largest Jaccard overlap with discovery v3's 200 rules
   (reported only, never used to drop a rule).

Checks in ``tests/test_lab_outlook_discovery4.py``: stages 1-2 never read a label of 2022 on (flip
test); every rule holds a new-family condition; an evening rule never reads a pre-open column;
``ah_coverage`` and ``ah_move`` never appear; the after-hours baseline equals model 4's on the same
rows; the four families; stage 3 refuses without the model 4 pre-commit or the named stage-2 hash,
and runs once. Discovery v3 (``lab.outlook_discovery``) is unchanged by this module.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from lab import outlook as ol
from lab import outlook_discovery as disc
from lab import outlook_model4 as m4

DISCOVERY_VERSION = "outlook-discovery 4.1"
#: Its own folder: version 4's stage 2 (a13d92a8, superseded before stage 3, never goes to stage 3)
#: stays in discovery/v4 with its ledger line (owner, 2026-12-19 20:36 New York).
VERSION_DIR = "v4.1"
NEW_FAMILIES = m4.NEW_FAMILIES  # ("afterhours", "sentiment")
FAMILIES = disc.CLOSE_FAMILIES + disc.PREOPEN_FAMILIES + NEW_FAMILIES
#: Never a condition: v3's and model 4's report-only columns, and the two after-hours columns that
#: grow with coverage over the years (owner's choice, spec note v0.2).
LEFT_OUT = m4.LEFT_OUT + ("ah_coverage", "ah_move", "pre_coverage")
BH_Q = 0.05
BH_FAMILIES = ("evening_ah", "evening_oc", "preopen_oc", "preopen_cc")
BASELINE_FAMILIES = ("evening_ah", "preopen_cc")
AFTERHOURS_FEATURE = "ah_move_traded"
COLUMN_YEARS = (disc.DISCOVER_YEARS[0], disc.CONFIRM_YEAR)
REPORT_YEARS = tuple(range(disc.DISCOVER_YEARS[0], disc.CONFIRM_YEAR + 1))
RUNS_ONCE = "new-family discovery stage 3 (second look)"
NULL_NOTE = (
    "evening_oc and preopen_oc: one calendar-month order per run for both indexes and all labels (across years, and in the "
    "second null within each year); evening_ah and preopen_cc: labels drawn from their baseline with one uniform per "
    "calendar day shared by both indexes and every label, so the within-year run repeats that draw"
)


def bh_family(label: str, snapshot: str) -> str:
    if snapshot == "close":
        return "evening_ah" if label in m4.om.AFTERHOURS_BASELINE_LABELS else "evening_oc"
    return f"preopen_{label}"


# ---------------------------------------------------------------------------
# Search space


@dataclass
class Space(disc.SeriesSpace):
    need: np.ndarray  # the conditions from a new family: a rule holds at least one


def spaces(data: disc.Data, years: tuple[int, int] = disc.DISCOVER_YEARS) -> dict[tuple[str, str], Space]:
    out = {}
    for index, frame in data.frames.items():
        eligible = disc.coverage_years(frame)
        for label in ("cc", "oc", "co"):
            conds = disc.conditions_for(frame, data.columns, label, eligible, years, families=FAMILIES, left_out=LEFT_OUT,
                                        pre_by_snapshot=True)
            conds, M = disc.condition_masks(frame, conds)
            names = sorted({c.feature for c in conds})
            fid = {n: k for k, n in enumerate(names)}
            out[(index, label)] = Space(
                conds, M, np.array([fid[c.feature] for c in conds], np.int64), np.array([c.preopen for c in conds], bool),
                np.array([c.family == "premarket" for c in conds], bool), eligible,
                np.array([c.family in NEW_FAMILIES for c in conds], bool),
            )
    return out


def afterhours_baselines(data: disc.Data, years: tuple[int, int] = disc.DISCOVER_YEARS,
                         confirm_year: int = disc.CONFIRM_YEAR) -> dict[tuple[str, str], np.ndarray]:
    """Per (index, label) for the evening close-to-close and overnight series, the after-hours
    baseline's up probability on every row: a logistic of the up day on ``ah_move_traded`` alone,
    fitted on the evening rows of 2016-2021 with both a label and the move (labels of 2022 on are
    never read). A row without the move gets the fitted rows' up share. Fitted once on the real
    labels; the shuffled runs draw from it."""
    from lab.outlook_live import logistic_fit, logistic_p

    out = {}
    for index, frame in data.frames.items():
        x = frame.X.get(AFTERHOURS_FEATURE, np.full(len(frame.days), np.nan))
        for label in m4.om.AFTERHOURS_BASELINE_LABELS:
            y = frame.labels[label]
            win = disc.windows(frame, label, "close", disc.coverage_years(frame), years, confirm_year)
            fit = win["through_confirm"] & (frame.years >= years[0]) & np.isfinite(y) & np.isfinite(x)
            if fit.sum() < disc.MIN_DISCOVER_DAYS:
                out[(index, label)] = np.full(len(y), np.nan)
                continue
            model = logistic_fit([[v] for v in x[fit]], [bool(v > 0) for v in y[fit]])
            share = float((y[fit] > 0).mean())
            out[(index, label)] = np.array([logistic_p(model, [v]) if np.isfinite(v) else share for v in x])
    return out


@dataclass
class Baselines:
    afterhours: dict[tuple[str, str], np.ndarray]
    premarket: dict[str, np.ndarray]

    def of(self, index: str, label: str, snapshot: str) -> np.ndarray | None:
        family = bh_family(label, snapshot)
        if family == "evening_ah":
            return self.afterhours[(index, label)]
        if family == "preopen_cc":
            return self.premarket[index]
        return None


def fit_baselines(data: disc.Data) -> Baselines:
    return Baselines(afterhours_baselines(data), disc.premarket_baselines(data))


# ---------------------------------------------------------------------------
# Stages 1-3


def _days_by_year(F: np.ndarray, years: np.ndarray, report: tuple[int, ...]) -> dict[str, int]:
    return {str(y): int(F[years == y].sum()) for y in report}


def _fired(sp: Space, rules: np.ndarray, cols: np.ndarray, years: np.ndarray) -> list[dict[str, int]]:
    F = disc.rule_rows(sp.M, rules, cols) if len(rules) else np.zeros((0, len(cols)), bool)
    return [_days_by_year(F[a], years, REPORT_YEARS) for a in range(len(rules))]


def _record(sp: Space, found: disc.Found, c: dict[str, np.ndarray], r: int, fired_years: dict[str, int]) -> dict[str, Any]:
    rec = disc._rule_record(sp, found, c, r)
    rec["days_by_year"] = fired_years
    return rec


def run(data: disc.Data, labels: dict[tuple[str, str, str], np.ndarray] | None = None, *, stage3: bool = False,
        space: dict[tuple[str, str], Space] | None = None, beam: int = disc.BEAM, detail: bool = True,
        baselines: Baselines | None = None, extras: bool = True) -> dict[str, Any]:
    """Stages 1-2 (and 3 when ``stage3``) for the ten series, every rule holding a new-family
    condition. ``labels`` replaces the labels per target (the null runs)."""
    space = space or spaces(data)
    baselines = baselines or fit_baselines(data)
    out: dict[str, Any] = {"targets": {}}
    top: dict[tuple[str, str], np.ndarray] = {}
    reached: dict[str, list[tuple[str, int, float]]] = {f: [] for f in BH_FAMILIES}
    for index, label, snapshot in disc.TARGETS:
        t0 = time.time()
        frame = data.frames[index]
        sp = space[(index, label)]
        y = labels[(index, label, snapshot)] if labels is not None else frame.labels[label]
        win = disc.windows(frame, label, snapshot, sp.eligible)
        bases = top.get((index, label)) if snapshot == "preopen" else None
        if snapshot == "preopen" and labels is not None and labels.get((index, label, "close")) is not y:
            # Drawn labels of their own: the evening triples handed to the pre-open search come from them too.
            bases = disc.search(sp.M, sp.feat, sp.pre, sp.premarket, y, win["discover"], need_pre=False, allow=~sp.pre, beam=beam,
                                need=sp.need).top_triples
        key = f"{index}-{label}-{snapshot}"
        family = bh_family(label, snapshot)
        q_all = baselines.of(index, label, snapshot)
        found, c, s2, kept = disc._stages_1_2(sp, y, win, need_pre=snapshot == "preopen",
                                              allow=None if snapshot == "preopen" else ~sp.pre, bases=bases, beam=beam, q=q_all,
                                              need=sp.need)
        if snapshot == "close":
            top[(index, label)] = found.top_triples
        capped = disc.cap(found, c, kept)
        z2 = disc.confirm_z(c)
        lab_rows = np.isfinite(y)
        t: dict[str, Any] = {
            "bh_family": family, "tried": found.tried, "tried_total": int(sum(found.tried.values())),
            "stage1": len(found.rules), "unconfirmed": int((~c["checked"]).sum()),
            "stage2_before_merge": len(s2), "stage2": len(kept), "stage3_cap": len(capped),
            "cap_z2021": [round(float(v), 3) for v in z2[capped]],
            "rate": {"through_confirm": int((win["through_confirm"] & lab_rows).sum()),
                     "base_up": disc._share_up(y, win["through_confirm"]),
                     "base_up_discover": disc._share_up(y, win["discover"] & (frame.years >= disc.DISCOVER_YEARS[0])),
                     "base_up_confirm": disc._share_up(y, win["confirm"]),
                     "confirm_bar": ("baseline" if q_all is not None else
                                     [round(max(disc.CONFIRM_UP, c["base"]), 4), round(min(disc.CONFIRM_DOWN, c["base"]), 4)])},
        }
        tc16 = win["through_confirm"] & (frame.years >= disc.DISCOVER_YEARS[0])
        if detail:
            # Firing days by year, 2016-2021, on the series' own rows with a label (owner's report 3).
            cols = np.flatnonzero(tc16 & lab_rows)
            yrs = frame.years[cols]
            t["concentration"] = disc.concentration(sp, found.rules[capped], {**win, "through_confirm": tc16})
            t["survivors"] = [_record(sp, found, c, r, d) for r, d in zip(kept, _fired(sp, found.rules[kept], cols, yrs))]
            t["stage3_rules"] = [{"rank": a + 1, "z2021": round(float(z2[r]), 3), **_record(sp, found, c, r, d)}
                                 for a, (r, d) in enumerate(zip(capped, _fired(sp, found.rules[capped], cols, yrs)))]
        tc = win["through_confirm"] & lab_rows
        Fc = disc.rule_rows(sp.M, found.rules[capped], np.flatnonzero(tc)) if len(capped) else np.zeros((0, 0), bool)
        qc = q_all[np.flatnonzero(tc)] if q_all is not None else None
        base_up = t["rate"]["base_up"] if t["rate"]["base_up"] is not None else 0.5
        t["_cap_null"] = [
            (float(Fc[a].mean()), bool(c["up"][r]), float(qc[Fc[a]].mean()) if qc is not None and Fc[a].any() else base_up, base_up)
            for a, r in enumerate(capped)
        ]
        if stage3 and len(capped):
            F = disc.rule_rows(sp.M, found.rules[capped])
            v = win["validate"]
            qv = q_all[v] if q_all is not None else None
            res = [disc.validate_rule(F[a][v], y[v], frame.years[v], np.ones(int(v.sum()), bool), bool(c["up"][r]), qv)
                   for a, r in enumerate(capped)]
            if detail:
                for rec, r3 in zip(t["stage3_rules"], res):
                    rec["validate"] = r3
            reached[family].extend((key, a, r3["p"]) for a, r3 in enumerate(res))
            t["stage3_input"] = len(res)
            t["_res"] = res
        t["seconds"] = round(time.time() - t0, 1)
        out["targets"][key] = t
    if stage3:
        out["families"] = {}
        for family, rows in reached.items():
            rej = disc.bh(np.array([p for _, _, p in rows]), BH_Q)
            established = 0
            for (key, a, _p), ok in zip(rows, rej):
                r3 = out["targets"][key]["_res"][a]
                r3["bh"] = bool(ok)
                r3["established"] = bool(ok and r3["clear"] and r3["years_held"] >= disc.YEARS_TO_HOLD)
                established += r3["established"]
            out["families"][family] = {"tests": len(rows), "bh_q": BH_Q, "bh_rejections": int(rej.sum()), "established": int(established)}
        for t in out["targets"].values():
            res = t.pop("_res", [])
            t["established"] = int(sum(r["established"] for r in res))
        out["stage3_tests"] = int(sum(f["tests"] for f in out["families"].values()))
        out["established"] = int(sum(f["established"] for f in out["families"].values()))
    targets = out["targets"].values()
    out["stage2"] = int(sum(t["stage2"] for t in targets))
    out["by_family"] = {
        f: {k: int(sum(t[k] for t in targets if t["bh_family"] == f)) for k in ("tried_total", "stage1", "unconfirmed", "stage2", "stage3_cap")}
        for f in BH_FAMILIES
    }
    out["stage2_by_family"] = {f: v["stage2"] for f, v in out["by_family"].items()}
    out["cap_z2021_by_family"] = {
        f: round(float(np.mean([z for t in targets if t["bh_family"] == f for z in t["cap_z2021"]] or [np.nan])), 3) for f in BH_FAMILIES
    }
    out["tried"] = int(sum(t["tried_total"] for t in targets))
    if detail:
        out["columns_by_family"] = {
            f: disc._column_counts([rec for t in targets if t["bh_family"] == f for rec in t.get("stage3_rules", [])]) for f in BH_FAMILIES
        }
    if detail and extras:
        cap_null = {f: [x for t in targets if t["bh_family"] == f for x in t["_cap_null"]] for f in BH_FAMILIES}
        out["false_finds"] = disc.expected_false_finds(cap_null, baseline_families=BASELINE_FAMILIES, q=BH_Q)
        out["needed_up_rate"] = disc.needed_up_rates({f: len(v) for f, v in cap_null.items()}, baseline_families=BASELINE_FAMILIES, q=BH_Q)
    for t in targets:
        t.pop("_cap_null", None)
    return out


# ---------------------------------------------------------------------------
# Reports beside the rules


def column_spread(data: disc.Data, result: dict[str, Any]) -> dict[str, Any]:
    """For every new-family column that a kept rule (survivor or capped) uses as a condition: per
    index and year 2016-2021, the rows with a value, the median and the 10% and 90% points. From the
    features only (no label is read; owner's report 4)."""
    used = sorted({c["feature"] for t in result["targets"].values() for rec in t.get("survivors", []) + t.get("stage3_rules", [])
                   for c in rec["conditions"] if c["family"] in NEW_FAMILIES})
    out: dict[str, Any] = {}
    for name in used:
        per: dict[str, Any] = {}
        for index, frame in sorted(data.frames.items()):
            x = frame.X[name]
            rows = {}
            for yr in REPORT_YEARS:
                v = x[(frame.years == yr) & np.isfinite(x)]
                rows[str(yr)] = ({"rows": len(v), "p10": round(float(np.quantile(v, 0.1)), 6), "median": round(float(np.median(v)), 6),
                                  "p90": round(float(np.quantile(v, 0.9)), 6)} if len(v) else {"rows": 0})
            per[index] = rows
        out[name] = {"family": data.columns[name][0], "snapshot": data.columns[name][1], "by_index": per}
    return out


def v3_overlap(data: disc.Data, result: dict[str, Any], v3: dict[str, Any] | None) -> dict[str, Any] | None:
    """Each kept rule's largest Jaccard overlap of firing days (2016-2021) with any of discovery
    v3's capped rules on the same index, and which one (reported only, never used to drop a rule)."""
    if v3 is None:
        return None
    for key, t in result["targets"].items():
        index = key.split("-")[0]
        frame = data.frames[index]
        rows = (frame.years >= COLUMN_YEARS[0]) & (frame.years <= COLUMN_YEARS[1])
        theirs = [(k3, rec["rank"] if "rank" in rec else a + 1, disc.rule_flags(frame, rec["conditions"])[rows] > 0)
                  for k3, t3 in v3["result"]["targets"].items() if k3.split("-")[0] == index
                  for a, rec in enumerate(t3.get("stage3_rules", []))]
        for rec in t.get("survivors", []) + t.get("stage3_rules", []):
            mine = disc.rule_flags(frame, rec["conditions"])[rows] > 0
            best = (0.0, None, None)
            for k3, rank, f3 in theirs:
                union = int((mine | f3).sum())
                j = int((mine & f3).sum()) / union if union else 0.0
                if j > best[0]:
                    best = (j, k3, rank)
            rec["v3_overlap"] = {"jaccard": round(best[0], 4), "series": best[1], "rank": best[2]}
    return {"rules_compared": {k: len(t.get("stage3_rules", [])) for k, t in v3["result"]["targets"].items()},
            "v3_stage2_sha256": v3.get("stage2_sha256"), "years": list(COLUMN_YEARS)}


# ---------------------------------------------------------------------------
# Nulls


def shuffled(data: disc.Data, k: int, seed: int, baselines: Baselines, within_year: bool = False) -> dict[tuple[str, str, str], np.ndarray]:
    """One null run's labels per target: month blocks for the base-rate families, labels drawn from
    the baseline for the two baseline families (one uniform per calendar day for every target)."""
    order = disc.month_order(data, np.random.default_rng([seed, k] + ([1] if within_year else [])), within_year)
    all_days = np.unique(np.concatenate([f.days for f in data.frames.values()]))
    u_day = np.random.default_rng([seed, k, 99]).uniform(size=len(all_days))
    out: dict[tuple[str, str, str], np.ndarray] = {}
    for index, frame in sorted(data.frames.items()):
        moved = {label: disc.month_shuffle(frame.days, frame.labels[label], order) for label in ("cc", "oc", "co")}
        u = u_day[np.searchsorted(all_days, frame.days)]
        for _i, label, snapshot in (t for t in disc.TARGETS if t[0] == index):
            q = baselines.of(index, label, snapshot)
            out[(index, label, snapshot)] = disc.drawn(frame.labels[label], q, u) if q is not None else moved[label]
    return out


def null_runs(data: disc.Data, n: int, seed: int, *, stage3: bool, space: dict[tuple[str, str], Space], beam: int = disc.BEAM,
              baselines: Baselines | None = None, within_year: bool = False) -> list[dict[str, Any]]:
    baselines = baselines or fit_baselines(data)
    runs = []
    for k in range(n):
        r = run(data, shuffled(data, k, seed, baselines, within_year), stage3=stage3, space=space, beam=beam, detail=False,
                baselines=baselines)
        runs.append({
            "shuffle": k, "tried": r["tried"], "stage2": r["stage2"], "stage2_by_family": r["stage2_by_family"],
            "by_family": r["by_family"], "cap_z2021_by_family": r["cap_z2021_by_family"],
            **({"stage3_tests": r["stage3_tests"], "established": r["established"], "families": r["families"]} if stage3 else {}),
            "by_target": {t: {"stage1": v["stage1"], "unconfirmed": v["unconfirmed"], "stage2": v["stage2"], "cap_z2021": v["cap_z2021"],
                              **({"established": v["established"]} if stage3 else {})}
                          for t, v in r["targets"].items()},
        })
        disc.emit(stage="discovery4-null", within_year=within_year, shuffle=k, **({} if stage3 else {"stage2": r["stage2"]}))
    return runs


def null_by_family(runs: list[dict[str, Any]], stage3: bool) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for f in BH_FAMILIES:
        out[f] = {k: disc.distribution(r["by_family"][f][k] for r in runs) for k in ("stage1", "unconfirmed", "stage2", "stage3_cap")}
        z = np.array([r["cap_z2021_by_family"][f] for r in runs], float)
        out[f]["cap_z2021_mean"] = ({"min": round(float(np.nanmin(z)), 3), "median": round(float(np.nanmedian(z)), 3),
                                     "max": round(float(np.nanmax(z)), 3)} if np.isfinite(z).any() else {})
        if stage3:
            out[f]["established"] = disc.distribution(r["families"][f]["established"] for r in runs)
    return out


# ---------------------------------------------------------------------------
# Settings, files and the run-once rule


def settings() -> dict[str, Any]:
    s = dict(disc.settings())
    s.update({
        "version": DISCOVERY_VERSION, "bh_q": BH_Q, "bh_families": BH_FAMILIES, "left_out": LEFT_OUT,
        "families": FAMILIES, "new_families": NEW_FAMILIES,
        "rule_needs": "at least one condition from a new family (singles and pairs without one are neither scored nor extended); "
                      "a pre-open rule also at least one condition first known at 09:10 (pre-market, earnings or a pre-open-tagged column)",
        "condition_snapshot": "a column tagged pre-open is a pre-open condition; evening rules use close-tagged columns only",
        "left_out_why": "ah_coverage and ah_move grow with after-hours coverage over the years, so a cut frozen from 2016-2020 "
                        "would read the year (owner, 2026-12-20 00:18 UTC); ah_move_traded carries the move. pre_coverage "
                        "measures how much of the index traded before the open, not the market, and is left out from version "
                        "4.1 for the same reason (owner, 2026-12-20 01:36 UTC)",
        "conditions_frozen": "after version 4.1 the conditions are frozen: ah_volume_rel and the sent_skew level stay in (market "
                             "signals); their drift is handled by the firing-days-by-year report, not by another rerun",
        "baseline_families": {
            "evening_ah": f"one-sided Poisson-binomial p against the {AFTERHOURS_FEATURE}-only logistic per index and label, fitted on "
                          f"the evening rows of 2016-{disc.CONFIRM_YEAR} (model 4's after-hours baseline); stage 1 needs an excess of "
                          f"{disc.BASELINE_EXCESS} over it on the rule's days",
            "preopen_cc": s["preopen_cc_bar"],
        },
        "null": NULL_NOTE,
        "null_within_year": NULL_NOTE,
        "bh_q_also": "the expected-false-finds simulation and the needed up rates use the same q",
        "stage3": f"once, under the model 4 pre-commit (listing '{RUNS_ONCE}'), with the stage-2 sha256 the owner names; a rule "
                  "that passes is 'candidate — live check', never 'passed'",
        "reports": "firing days by year per kept rule (2016-2021 at stage 2, 2022-2024 at stage 3); per new-family condition column, "
                   "median and 10%/90% by year 2016-2021 (features only); each kept rule's largest Jaccard with discovery v3's capped "
                   "rules (reported only)",
        "feature_table": {**m4.ACCEPTED_TABLE, "dir": f"features/{m4.FEATURE_DIR}"},
        "sealed": "labels from 2022 are emptied before stages 1-2; from 2025-01-02 they are never read",
    })
    return s


def stage2_hash(result: dict[str, Any], inputs: dict[str, Any]) -> str:
    core = {"settings": settings(), "inputs": inputs,
            "survivors": {k: [s["conditions"] for s in v["survivors"]] for k, v in result["targets"].items()},
            "stage3_rules": {k: [s["conditions"] for s in v.get("stage3_rules", [])] for k, v in result["targets"].items()}}
    return hashlib.sha256(disc.canonical(core)).hexdigest()


def discovery_dir(home: Path) -> Path:
    return ol.outlook_dir(home) / "discovery" / VERSION_DIR


def discover(data: disc.Data, out_dir: Path, shuffles: int, seed: int, beam: int = disc.BEAM,
             v3: dict[str, Any] | None = None, accepted: dict[str, str] | None = None) -> dict[str, Any]:
    m4.check_table(data, m4.ACCEPTED_TABLE if accepted is None else accepted)
    sealed = disc.seal(data)
    space = spaces(sealed)
    baselines = fit_baselines(sealed)
    result = run(sealed, space=space, beam=beam, baselines=baselines)
    overlap = v3_overlap(sealed, result, v3)
    nulls = null_runs(sealed, shuffles, seed, stage3=False, space=space, beam=beam, baselines=baselines)
    nulls_year = null_runs(sealed, shuffles, seed, stage3=False, space=space, beam=beam, baselines=baselines, within_year=True)
    doc = {
        "version": DISCOVERY_VERSION, "stage": "discover", "at": disc._now(), "inputs": data.inputs, "settings": settings(),
        "seed": seed, "shuffles": shuffles,
        "premarket_years": {i: sorted(disc.coverage_years(f)) for i, f in data.frames.items()},
        "conditions": {f"{i}-{lab}": {"all": len(s.conds), "new_family": int(s.need.sum())} for (i, lab), s in space.items()},
        "result": result, "column_spread": column_spread(sealed, result), "v3_overlap": overlap,
        "null": {"runs": nulls, "stage2": disc.distribution(r["stage2"] for r in nulls), "by_family": null_by_family(nulls, False)},
        "null_within_year": {"runs": nulls_year, "stage2": disc.distribution(r["stage2"] for r in nulls_year),
                             "by_family": null_by_family(nulls_year, False), "note": NULL_NOTE},
    }
    doc["stage2_sha256"] = stage2_hash(result, data.inputs)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "stage2.json").write_text(json.dumps(doc, indent=1, default=str))
    return doc


def check_precommit(pc: dict[str, Any], data: disc.Data) -> None:
    if pc.get("model_version") != m4.MODEL_VERSION:
        raise SystemExit(f"stage 3 of {DISCOVERY_VERSION} runs under the {m4.MODEL_VERSION} pre-commit, not {pc.get('model_version')}")
    if RUNS_ONCE not in pc.get("runs_once_on_this_hash", []):
        raise SystemExit(f"the pre-commit does not list '{RUNS_ONCE}'")
    if pc.get("inputs") != data.inputs:
        raise SystemExit("the pre-commit was made on another feature table")


def validate(data: disc.Data, out_dir: Path, precommit: Path, stage2_sha: str, shuffles: int, seed: int, beam: int = disc.BEAM,
             accepted: dict[str, str] | None = None) -> dict[str, Any]:
    m4.check_table(data, m4.ACCEPTED_TABLE if accepted is None else accepted)
    pc_bytes = precommit.read_bytes()
    pc = json.loads(pc_bytes)
    check_precommit(pc, data)
    s2 = json.loads((out_dir / "stage2.json").read_text())
    if s2.get("version") != DISCOVERY_VERSION:
        raise SystemExit(f"the stored stage 2 is {s2.get('version')}, this code is {DISCOVERY_VERSION}")
    if stage2_sha != s2["stage2_sha256"]:
        raise SystemExit(f"the owner named stage 2 {stage2_sha[:12]}, the stored stage 2 is {s2['stage2_sha256'][:12]}")
    if s2["inputs"] != data.inputs:
        raise SystemExit("the feature files changed since stage 2; run discovery again as a new version")
    pc_sha = hashlib.sha256(pc_bytes).hexdigest()
    ledger = out_dir / "stage3_ledger.jsonl"
    days_path = out_dir / f"stage3_days-{pc_sha[:12]}.parquet"
    for p in (out_dir / "stage3.json", days_path):
        if p.exists():
            raise SystemExit(f"{p.name} exists already: stage 3 already ran; a change needs a new version, not a re-run")
    disc.ledger_start(ledger, pc_sha, s2["stage2_sha256"])
    data = disc.seal(data, disc.HOLDOUT_FROM)
    space = spaces(data)
    baselines = fit_baselines(data)
    result = run(data, space=space, stage3=True, beam=beam, baselines=baselines)
    if stage2_hash({"targets": {k: {"survivors": v["survivors"], "stage3_rules": v["stage3_rules"]} for k, v in result["targets"].items()}},
                   data.inputs) != s2["stage2_sha256"]:
        raise SystemExit("stages 1-2 did not reproduce the committed survivors; nothing was scored")
    nulls = null_runs(data, shuffles, seed, stage3=True, space=space, beam=beam, baselines=baselines)
    nulls_year = null_runs(data, shuffles, seed, stage3=True, space=space, beam=beam, baselines=baselines, within_year=True)
    doc = {
        "version": DISCOVERY_VERSION, "stage": "validate", "at": disc._now(), "inputs": data.inputs, "settings": settings(),
        "precommit_sha256": pc_sha, "stage2_sha256": s2["stage2_sha256"], "seed": seed, "shuffles": shuffles,
        "label": "second look — indicative; an established rule is 'candidate — live check'",
        "result": result,
        "null": {"runs": nulls, "established": disc.distribution(r["established"] for r in nulls),
                 "stage2": disc.distribution(r["stage2"] for r in nulls), "by_family": null_by_family(nulls, True)},
        "null_within_year": {"runs": nulls_year, "established": disc.distribution(r["established"] for r in nulls_year),
                             "stage2": disc.distribution(r["stage2"] for r in nulls_year), "by_family": null_by_family(nulls_year, True),
                             "note": NULL_NOTE},
    }
    body = json.dumps(doc, indent=1, default=str)
    days_body = disc.stage3_days_bytes(disc.stage3_days(data, result))
    tmp_doc, tmp_days = out_dir / ".tmp-stage3.json", out_dir / f".tmp-{days_path.name}"
    tmp_doc.write_text(body)
    tmp_days.write_bytes(days_body)
    tmp_doc.rename(out_dir / "stage3.json")
    tmp_days.rename(days_path)
    disc.ledger_result(ledger, pc_sha, hashlib.sha256(body.encode()).hexdigest(),
                       days_sha256=hashlib.sha256(days_body).hexdigest(), days_file=days_path.name)
    return doc


def summary(doc: dict[str, Any]) -> list[str]:
    lines = disc.summary(doc)
    lines = [ln.replace(f"(q = {disc.BH_Q})", f"(q = {BH_Q})") for ln in lines]
    for name, c in (doc.get("column_spread") or {}).items():
        med = {i: [v.get("median") for v in rows.values()] for i, rows in c["by_index"].items()}
        lines.append(f"  {name} ({c['family']}, {c['snapshot']}): median by year 2016-2021 " +
                     "; ".join(f"{i} {', '.join('-' if m is None else f'{m:.4g}' for m in ms)}" for i, ms in med.items()))
    return lines


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_discovery4")
    p.add_argument("stage", choices=("discover", "validate"))
    p.add_argument("--home", required=True)
    p.add_argument("--shuffles", type=int, default=disc.SHUFFLES)
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--precommit", help="validate: the model 4 pre-commit file")
    p.add_argument("--stage2", help="validate: the stage-2 sha256 the owner named")
    a = p.parse_args(argv)
    home = Path(a.home)
    feature_dir = ol.outlook_dir(home) / "features" / m4.FEATURE_DIR
    out_dir = discovery_dir(home)
    t0 = time.time()
    data = disc.load(feature_dir)
    if a.stage == "discover":
        v3_path = disc.discovery_dir(home) / "stage2.json"
        v3 = json.loads(v3_path.read_text()) if v3_path.exists() else None
        doc = discover(data, out_dir, a.shuffles, a.seed, v3=v3)
        print(f"Stages 1-2 on labels through 2021 ({DISCOVERY_VERSION}); stage-2 sha256 {doc['stage2_sha256']}")
        if v3 is None:
            print("discovery v3's stage2.json was not found: no overlap with v3 reported")
    else:
        if not (a.precommit and a.stage2):
            raise SystemExit("validate needs --precommit (the model 4 pre-commit) and --stage2 (the sha256 the owner named)")
        doc = validate(data, out_dir, Path(a.precommit), a.stage2, a.shuffles, a.seed)
        print(f"Stage 3 on 2022-2024 under pre-commit {doc['precommit_sha256'][:12]} (second look)")
    print("\n".join(summary(doc)))
    print(f"{time.time() - t0:.0f} s; written to {out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
