"""Index outlook Phase 2 step 3: cross-validation on 2016-2021 and the pre-commit (spec sections 6,
7 and 8; readings 6, 21, 40, 42, 43 and 44).

``precommit`` reads the step 1 feature table and the step 2 discovery result (``stage2.json``),
empties every label from 2022 before anything else touches them, and for each of the ten Phase 2
models (evening SPX/NDX close-to-close, open-to-close, overnight; pre-open SPX/NDX close-to-close,
open-to-close) chooses, on 2016-2021 cross-validation only:

1. the L1 logistic regression's C and the small LightGBM's settings (each by pooled CV log loss
   with Platt calibration; a setting within 0.0005 of the best gives way to a simpler one);
2. per model type, the calibration: Platt with a global shrink k against isotonic and a
   restricted cubic spline without shrink, on CV log loss and the >= 65% / <= 35% days;
3. a nested variant of each model type with up to 10 discovery flags per series, chosen by
   discovery's own capped procedure rerun inside each fit's years (reading 42);
4. the champion: lowest pooled nested-CV log loss of the four (logistic or LightGBM, without or
   with flags) on the folds all four are scored on; the other three run in shadow.

It writes the pre-commit (``precommit-<sha12>.json``: the settings, the code commit, the feature
and history hashes, the discovery stage-2 hash, and the choices per series; its content depends
only on these, so a rerun on the same inputs gives the same hash) and the CV report beside it,
and logs every start and result in ``precommit_ledger.jsonl``. Nothing here reads 2022 on: the
walk-forward (step 4) and discovery's stage 3 each run once per pre-commit, in their own PRs.

Folds: a validation year V is scored by the model fitted on every year before V, and calibrated on
the out-of-sample probabilities of every earlier year u that has one, each from the same settings
fitted on every year before u (owner's review of PR 721; the walk-forward and live do the same).
The last session before each predicted block is purged from its training rows (1-day purge); the
expanding window has no training day after a scored day, so the 5-day embargo cuts nothing.
Validation years are 2018-2021 (2017 has no earlier out-of-sample year to calibrate on); the flag
variant needs a nested search confirmed in the year before each year it predicts, from 2017, so its
out-of-sample years start in 2018, it is scored on 2019-2021, and the champion is chosen on those
three. Every pooled comparison with a baseline carries a month-block bootstrap interval and a
Diebold-Mariano t, and ``section8`` and ``walk_forward_spec`` fix step 4's computations.

Checks (``tests/test_lab_outlook_model.py``): flipping every label from 2022 leaves the pre-commit
identical; flipping a validation year's labels leaves that year's predictions unchanged; an
evening model never reads a pre-open column (changing them changes no evening prediction);
``label_`` columns, the confirmed/shifted earnings variants and discovery flags never enter a main
model; a model restored from its stored form gives the same probabilities (replay).
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import subprocess
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

from lab import outlook as ol
from lab import outlook_discovery as disc
from lab.outlook_live import P_RANGE, YESTERDAY_STEP, logistic_fit

MODEL_VERSION = "outlook-model 3"
VERSION_DIR = "v3"

FIRST_YEAR = 2016
LAST_CV_YEAR = disc.CONFIRM_YEAR  # 2021: nothing later is read
CV_YEARS = (2018, 2019, 2020, 2021)
FIRST_FLAG_CONFIRM = 2017  # a nested flag search needs a discovery year from 2016 before its confirm year
PURGE_DAYS = 1
EMBARGO_DAYS = 5
MIN_COLUMN_ROWS = 60  # a column with fewer values in a fit's rows is left out of that fit
MIN_FIT_ROWS = 120

#: Feature families per snapshot (section 5, reading 37). Evening models read close-snapshot
#: columns only; pre-open models add the pre-market and earnings columns. The named section 6a
#: setups are features the model may use (section 6a's last line); discovery flags are not, except
#: in the nested flag variant (reading 42).
MODEL_FAMILIES = {
    "close": ("own", "vol", "members", "cross", "calendar", "setups"),
    "preopen": ("own", "vol", "members", "cross", "calendar", "setups", "premarket", "earnings"),
}
#: One earnings variant in every model: all rows (reading 21). The confirmed-only and shifted runs
#: are report rows (``earnings_variants``), never a choice.
EARNINGS_VARIANTS = ("", "_confirmed", "_shifted")

#: L1 logistic regression on standardised features: C, simplest (strongest penalty) first.
C_GRID = (0.003, 0.01, 0.03, 0.1, 0.3, 1.0)
#: The small LightGBM (section 6: depth <= 3, <= 200 trees, strong min_child_samples), simplest first.
LGBM_FIXED: dict[str, Any] = {
    "objective": "binary", "max_depth": 3, "num_leaves": 7, "subsample": 0.8, "subsample_freq": 1,
    "colsample_bytree": 0.8, "reg_lambda": 1.0, "n_jobs": 1, "deterministic": True, "force_row_wise": True, "verbose": -1,
}
LGBM_GRID: tuple[dict[str, Any], ...] = tuple(
    {"n_estimators": n, "learning_rate": lr, "min_child_samples": m} for n in (100, 200) for lr in (0.03, 0.05) for m in (100, 50)
)
MODEL_TYPES = ("logistic", "lightgbm")
#: Calibration (section 6, condition 3 of the owner's go): Platt then p = 0.5 + k (p - 0.5) with k
#: from this grid, against isotonic and a restricted cubic spline on the logit, neither shrunk.
CALIBRATIONS = ("platt_shrink", "spline", "isotonic")
SHRINK_GRID = tuple(round(0.05 * i, 2) for i in range(21))
SPLINE_KNOTS = (0.05, 0.35, 0.65, 0.95)  # quantiles of the calibration year's logits
#: A calibration input with fewer distinct probabilities than this (an intercept-only model gives one
#: per year) carries no ranking to calibrate: the probabilities pass through unchanged (Mac's check of
#: pre-commit 7d7c1769, where a constant 2017 mapped 2018 to 1% or 99%).
CALIBRATION_MIN_DISTINCT = 20
#: No calibrated probability leaves the range of the calibrator's own fitted values on its calibration
#: rows by more than this (before Platt's shrink, which only pulls toward 50%): a guard against any
#: other degenerate fit (owner, 2026-12-18 23:39 NY).
CALIBRATION_RANGE_MARGIN = 0.05
TAIL_HI, TAIL_LO = 0.65, 0.35
TAIL_MIN_DAYS = 20
TAIL_TOLERANCE = 0.10
SE_MULT = 2.58  # a bucket or tail gap fails only beyond its points AND this many binomial standard errors
#: Section 8 calibration-rule simulation (owner, 2026-12-18 23:38 / 23:40 NY): the TRUE probabilities are
#: mean + sd x N(0, 1) (clipped to 2-98%), outcomes drawn from them; the reported probabilities are
#: ``factor`` times as far from the mean (factor 1 = calibrated). A run fails when the slope, bucket or
#: tail rule fails. Asserted at the reference spreads; reported at each champion's own spread.
SIM_DAYS = 750
SIM_RUNS = 1000
SIM_SEED = 2021
SIM_FACTORS = (1.0, 2.0, 3.0)
SIM_REFERENCE_SD = (0.03, 0.05, 0.08)
SIM_REFERENCE_MEAN = 0.53  # about the up share of the series
SIM_MAX_FALSE_FAIL = 0.05
SIM_MIN_CATCH_3X = 0.60
TOO_FLAT = "too flat to judge calibration"
TIE = 0.0005  # log loss within this of the best counts as a tie
SEED = 2021
#: CV uncertainty (owner's review of PR 721): paired bootstrap of calendar-month blocks.
BOOT_DRAWS = 2000
BOOT_SEED = 2021
BOOT_LEVEL = 0.95
WALK_FORWARD_YEARS = disc.VALIDATE_YEARS  # 2022, 2023, 2024
#: Section 8's pass bar as step 4 computes it (``section8``); written out so the pre-commit fixes it.
SECTION8: dict[str, Any] = {
    "days": "every 2022-2024 session of the series with a label; probabilities clipped to 1-99%",
    "brier_skill": "1 - mean daily Brier / mean daily Brier of the base-rate baseline; needs > 0",
    "diebold_mariano": {"loss_differential": "daily Brier of the base rate minus daily Brier of the model, in date order",
                        "statistic": "mean / sqrt(Newey-West long-run variance / n), Bartlett kernel, lag floor(4 (n/100)^(2/9))",
                        "pass_t": 2.0},
    "log_loss": "pooled log loss below every section 7 baseline's on the same days (base, yesterday, VIX-only; pre-open close-to-close also the pre-market move)",
    "calibration_slope": {"fit": "least squares of the 0/1 outcome on p, with an intercept",
                          "se": "Newey-West standard error of the slope (Bartlett kernel, the DM lag)",
                          "rule": "fails only if the 95% interval (slope +/- 1.96 SE) lies entirely outside [0.7, 1.3] (owner, 2026-12-18 23:38 NY)",
                          "band": [0.7, 1.3], "z": 1.96,
                          "no_spread": "p with variance <= 1e-12 (a constant): no slope; the check counts as not passed. A base-rate "
                                       "model fails section 8 anyway (Brier skill 0, no DM t), and one moved only by its yearly refits "
                                       "has a wide slope interval and is judged by Brier skill and the baselines"},
    "buckets": {"width": 0.1, "min_days": 30, "max_gap": 0.08, "se_mult": 2.58,
                "rule": "a 10-point bucket with at least 30 days fails only if its gap (up rate minus mean p) exceeds 8 points AND "
                        "2.58 x sqrt(mean p (1 - mean p) / days)"},
    "tails": {"high": 0.65, "low": 0.35, "min_days": 20, "max_gap": 0.10, "se_mult": 2.58,
              "rule": "each tail apart: with at least 20 days it fails only if its gap exceeds 10 points AND 2.58 x sqrt(mean p "
                      "(1 - mean p) / days); a tail with fewer days is not counted; the report says if no day left 0.40-0.60"},
    "reported_either_way": "the raw slope with its SE and interval; every bucket's and tail's gap with its SE and 95% interval",
    "years": {"need": 2, "rule": "Brier below the base rate's in at least 2 of 2022, 2023, 2024"},
    "reported_not_pass": ["accuracy", "AUC", "tiers by probability", "tiers with established setups (Strong when one fired, Mixed when the model points the other way, reading 9)"],
    "pass": "brier_skill (with the DM t), log_loss, calibration_slope, buckets, tails and years all hold",
}
FREEZE = {
    "evening": "21:30 New York, half days too (reading 38)",
    "preopen": "pre-market summaries and earnings at 09:05 New York, snapshot frozen 09:10",
}
DISCLOSURE = (
    "The Phase 1 setup report (2026-12-18) already showed 2016-2024 results, 2022-2024 included, for the "
    "named section 6a setups, which are features of these models. Their rules were fixed before that "
    "report and are not tuned here; nothing in this pre-commit reads a label from 2022 on."
)


def emit(**kw: Any) -> None:
    ol.emit(**kw)


# ---------------------------------------------------------------------------
# Rows and columns


def model_columns(columns: dict[str, tuple[str, str]], snapshot: str, families: dict[str, tuple[str, ...]] | None = None,
                  left_out: tuple[str, ...] | None = None) -> list[str]:
    """The columns a model of ``snapshot`` reads, in the manifest's order: its families, chosen by
    the column's snapshot tag (an evening model never reads a pre-open column), never a ``label_``
    column, never the confirmed or shifted earnings variants. ``families`` and ``left_out`` default
    to this version's (outlook-model 4 passes its own)."""
    fams = (families or MODEL_FAMILIES)[snapshot]
    out_ = disc.LEFT_OUT if left_out is None else left_out
    ok_snap = ("close",) if snapshot == "close" else ("close", "preopen")
    return [
        n for n, (f, s) in columns.items()
        if f in fams and s in ok_snap and not n.startswith("label_") and n not in out_
    ]


@dataclass
class Series:
    key: str
    index: str
    label: str
    snapshot: str
    rows: np.ndarray  # positions in the index's frame
    days: np.ndarray
    years: np.ndarray
    y: np.ndarray  # 1.0 up, 0.0 down (a tie is down, reading 24)
    columns: list[str]
    X: np.ndarray
    raw: dict[str, np.ndarray]  # the baselines' inputs on the same rows


def matrix(frame: disc.Frame, rows: np.ndarray, cols: list[str], variant: str = "") -> np.ndarray:
    """Feature values on ``rows``. ``variant`` swaps the earnings columns for a robustness run.
    The pre-market move of the members that reported is 0 when none reported (earnings weight 0):
    a structural zero, not a missing value (missing-value policy, reading 44)."""
    out = np.empty((len(rows), len(cols)))
    for j, c in enumerate(cols):
        src = c + variant if variant and c in ("earn_weight", "earn_pre_move") else c
        x = np.asarray(frame.X[src], float)[rows]
        if c == "earn_pre_move":
            w = np.asarray(frame.X["earn_weight" + (variant if variant else "")], float)[rows]
            x = np.where(np.isnan(x) & (w == 0), 0.0, x)
        out[:, j] = x
    return out


#: The baselines' inputs (section 7). outlook-model 4 adds ``ah_move_traded`` for its after-hours baseline.
RAW_KEYS = ("own_ret_1", "vol_vix", "vol_vix_chg_1", "pre_move")
#: The series the after-hours baseline judges (outlook-model 4: evening close-to-close and overnight),
#: built only when the series carries ``ah_move_traded`` among its baseline inputs.
AFTERHOURS_BASELINE_LABELS = ("cc", "co")


def build_series(data: disc.Data, index: str, label: str, snapshot: str, variant: str = "",
                 families: dict[str, tuple[str, ...]] | None = None, left_out: tuple[str, ...] | None = None,
                 raw_keys: tuple[str, ...] = RAW_KEYS) -> Series:
    """One model's rows: sessions from 2016 with a label; pre-open models only in the years with
    pre-market coverage (reading 4). ``families``, ``left_out`` and ``raw_keys`` default to this
    version's (outlook-model 4 passes its own)."""
    frame = data.frames[index]
    yrs = frame.years
    y = frame.labels[label]
    ok = (np.arange(len(yrs)) >= frame.history_rows) & (yrs >= FIRST_YEAR) & np.isfinite(y)
    if snapshot == "preopen":
        ok &= np.isin(yrs, sorted(disc.coverage_years(frame)))
    rows = np.flatnonzero(ok)
    cols = model_columns(data.columns, snapshot, families, left_out)
    raw = {k: np.asarray(frame.X[k], float)[rows] if k in frame.X else np.full(len(rows), np.nan)
           for k in raw_keys}
    return Series(f"{index}-{label}-{snapshot}", index, label, snapshot, rows, frame.days[rows], yrs[rows],
                  (y[rows] > 0).astype(float), cols, matrix(frame, rows, cols, variant), raw)


# ---------------------------------------------------------------------------
# Folds


@dataclass(frozen=True)
class Fold:
    """Validation year V: scored by the model fitted on ``fit`` (every year before V) and calibrated
    on the out-of-sample predictions of the ``calibrate`` years, each year u predicted by the same
    settings fitted on every year before u (owner's review of PR 721: all earlier years, not V-1 alone)."""

    validate: int
    fit: tuple[int, ...]
    calibrate: tuple[int, ...]

    def as_dict(self) -> dict[str, Any]:
        return {"validate": self.validate, "fit": list(self.fit), "calibrate": list(self.calibrate)}


def oos_years(have: list[int], flags_ok: Callable[[int], bool] | None = None) -> list[int]:
    """Years that get an out-of-sample prediction: a year before them to fit on, and for a flag
    variant a nested search confirmed in the year before (``flags_ok(u - 1)``)."""
    return [u for u in have if any(y < u for y in have) and (flags_ok is None or flags_ok(u - 1))]


def folds(years: set[int] | list[int], cv_years: tuple[int, ...] = CV_YEARS,
          flags_ok: Callable[[int], bool] | None = None, last: int = LAST_CV_YEAR) -> list[Fold]:
    have = sorted({int(y) for y in years if y <= last})
    oos = oos_years(have, flags_ok)
    out = []
    for v in cv_years:
        cal = tuple(u for u in oos if u < v)
        if v in oos and cal:
            out.append(Fold(v, tuple(y for y in have if y < v), cal))
    return out


def flags_allowed(eligible: set[int], have: set[int]) -> Callable[[int], bool]:
    """A nested flag search confirmed in year c needs c from 2017, labels in c, and a discovery
    year (from 2016, with pre-market coverage for pre-open) before c."""
    return lambda c: c >= FIRST_FLAG_CONFIRM and c in have and any(y in eligible for y in range(FIRST_YEAR, c))


def train_rows(s: Series, years: tuple[int, ...]) -> np.ndarray:
    """Rows of ``years``, less the last session before the next block (the 1-day purge)."""
    r = np.flatnonzero(np.isin(s.years, years))
    return r[: max(len(r) - PURGE_DAYS, 0)]


# ---------------------------------------------------------------------------
# Models (each stores a plain form the replay restores exactly)


def _logistic_estimator(C: float):
    import sklearn
    from sklearn.linear_model import LogisticRegression

    major, minor = (int(x) for x in sklearn.__version__.split(".")[:2])
    l1 = {"l1_ratio": 1.0} if (major, minor) >= (1, 8) else {"penalty": "l1"}
    return LogisticRegression(C=C, solver="liblinear", intercept_scaling=100.0, max_iter=5000, tol=1e-6, random_state=SEED, **l1)


def _kept(X: np.ndarray) -> np.ndarray:
    return np.flatnonzero(np.isfinite(X).sum(0) >= MIN_COLUMN_ROWS)


@dataclass
class Linear:
    """L1 logistic on standardised features. Missing values: the fit rows' median, plus a 0/1
    "missing" column for every column with a missing value in the fit rows; median, mean and
    scale come from the fit rows only (reading 44)."""

    keep: np.ndarray
    median: np.ndarray
    flagged: np.ndarray
    mean: np.ndarray
    sd: np.ndarray
    coef: np.ndarray
    intercept: float

    def design(self, X: np.ndarray) -> np.ndarray:
        Xk = X[:, self.keep]
        miss = np.isnan(Xk)
        Z = np.c_[np.where(miss, self.median, Xk), miss[:, self.flagged].astype(float)]
        return (Z - self.mean) / self.sd

    def p(self, X: np.ndarray) -> np.ndarray:
        return _sigmoid(self.design(X) @ self.coef + self.intercept)

    def to_dict(self) -> dict[str, Any]:
        return {"type": "logistic", **{k: np.asarray(getattr(self, k)).tolist() for k in ("keep", "median", "flagged", "mean", "sd", "coef")},
                "intercept": float(self.intercept)}


def fit_logistic(X: np.ndarray, y: np.ndarray, C: float) -> Linear:
    keep = _kept(X)
    Xk = X[:, keep]
    med = np.nanmedian(Xk, 0)
    miss = np.isnan(Xk)
    flagged = np.flatnonzero(miss.any(0))
    Z = np.c_[np.where(miss, med, Xk), miss[:, flagged].astype(float)]
    mean, sd = Z.mean(0), Z.std(0)
    sd[sd == 0] = 1.0
    est = _logistic_estimator(C).fit((Z - mean) / sd, y.astype(int))
    coef = est.coef_[0].copy()
    intercept = float(est.intercept_[0])
    if not coef.any():
        # No column kept: the penalty also pulls liblinear's intercept a little (0.3-0.7 points on
        # the Mac's data); the model is then set to be exactly the fit rows' up share (base rate).
        intercept = float(logit(np.array([float(np.mean(y))]))[0])
    return Linear(keep, med, flagged, mean, sd, coef, intercept)


@dataclass
class Trees:
    """The small LightGBM; missing values go down LightGBM's own learned branch (reading 44)."""

    keep: np.ndarray
    model: str  # the booster as text
    _booster: Any = None

    def p(self, X: np.ndarray) -> np.ndarray:
        if self._booster is None:
            from lab.model import lightgbm

            self._booster = lightgbm().Booster(model_str=self.model)
        return np.asarray(self._booster.predict(X[:, self.keep]), float)

    def to_dict(self) -> dict[str, Any]:
        return {"type": "lightgbm", "keep": self.keep.tolist(), "model": self.model}

    def used(self) -> int:
        """Columns the trees split on."""
        if self._booster is None:
            from lab.model import lightgbm

            self._booster = lightgbm().Booster(model_str=self.model)
        return int((np.asarray(self._booster.feature_importance("split")) > 0).sum())


def fit_lightgbm(X: np.ndarray, y: np.ndarray, h: dict[str, Any]) -> Trees:
    from lab.model import lightgbm

    keep = _kept(X)
    clf = lightgbm().LGBMClassifier(**LGBM_FIXED, **h, random_state=SEED)
    clf.fit(X[:, keep], y.astype(int))
    return Trees(keep, clf.booster_.model_to_string(), clf.booster_)


def restore(d: dict[str, Any]) -> Linear | Trees:
    if d["type"] == "logistic":
        return Linear(np.asarray(d["keep"], int), np.asarray(d["median"], float), np.asarray(d["flagged"], int),
                      np.asarray(d["mean"], float), np.asarray(d["sd"], float), np.asarray(d["coef"], float), float(d["intercept"]))
    return Trees(np.asarray(d["keep"], int), d["model"])


def fit_model(kind: str, X: np.ndarray, y: np.ndarray, h: Any) -> Linear | Trees:
    return fit_logistic(X, y, h) if kind == "logistic" else fit_lightgbm(X, y, h)


# ---------------------------------------------------------------------------
# Calibration


def clip(p: np.ndarray) -> np.ndarray:
    return np.clip(np.asarray(p, float), *P_RANGE)


def logit(p: np.ndarray) -> np.ndarray:
    q = np.clip(np.asarray(p, float), 1e-6, 1 - 1e-6)
    return np.log(q / (1 - q))


def _lp(m: dict[str, Any], Z: np.ndarray) -> np.ndarray:
    coef = np.asarray(m["coef"])
    z = coef[0] + ((Z - np.asarray(m["mean"])) / np.asarray(m["sd"])) @ coef[1:]
    return _sigmoid(z)


def _sigmoid(z: np.ndarray) -> np.ndarray:
    return 1 / (1 + np.exp(-np.clip(z, -500, 500)))


def rcs_basis(x: np.ndarray, knots: np.ndarray) -> np.ndarray:
    """Restricted (natural) cubic spline basis: x and k-2 cubic terms, linear beyond the end knots."""
    t = np.asarray(knots, float)
    k = len(t)
    scale = (t[-1] - t[0]) ** 2
    cols = [x]
    for j in range(k - 2):
        c = (np.maximum(x - t[j], 0) ** 3
             - np.maximum(x - t[-2], 0) ** 3 * (t[-1] - t[j]) / (t[-1] - t[-2])
             + np.maximum(x - t[-1], 0) ** 3 * (t[-2] - t[j]) / (t[-1] - t[-2]))
        cols.append(c / scale)
    return np.column_stack(cols)


def fit_calibrator(method: str, p: np.ndarray, y: np.ndarray, base: float | None = None) -> dict[str, Any]:
    """A calibrator fitted on the calibration years' out-of-sample probabilities (stored plainly).

    Guards (outlook-model 2, owner 2026-12-18 23:39 NY):
    - fewer than ``CALIBRATION_MIN_DISTINCT`` distinct probabilities: no ranking to calibrate, the
      probabilities pass through unchanged (``identity``);
    - slope floor of zero for Platt and the spline: when a one-input Platt fit on the calibration
      rows has a slope below zero (the model ranked days the wrong way), the calibrator is flat at
      ``base``, the up share of the scoring model's fit rows (``flat``; outlook-model 3, which had
      been the calibration rows' up share); isotonic is non-decreasing already;
    - ``range``: the calibrator's fitted values on its own rows; ``apply_calibrator`` keeps every
      output within ``CALIBRATION_RANGE_MARGIN`` of it."""
    p = np.asarray(p, float)
    x = logit(p)
    yb = [bool(v) for v in y]
    if len(np.unique(np.round(x, 9))) < CALIBRATION_MIN_DISTINCT:
        c: dict[str, Any] = {"method": method, "identity": True}
    elif method in ("platt_shrink", "spline"):
        platt = logistic_fit([[v] for v in x], yb)
        if platt["coef"][1] < 0:
            # Flat at the base rate: the up share of the rows the scoring model was fitted on (outlook-model 3),
            # so a flat champion equals the base-rate baseline exactly; without ``base``, the calibration rows'.
            c = {"method": method, "flat": float(np.mean(np.asarray(y, float)) if base is None else base)}
        elif method == "platt_shrink":
            c = {"method": method, **platt}
        else:
            knots = np.quantile(x, SPLINE_KNOTS)
            if np.all(np.diff(knots) > 1e-9):
                c = {"method": method, "knots": knots.tolist(), **logistic_fit(rcs_basis(x, knots).tolist(), yb)}
            else:
                c = {"method": method, "knots": None, **platt}
    else:
        from sklearn.isotonic import IsotonicRegression

        iso = IsotonicRegression(y_min=0.0, y_max=1.0, out_of_bounds="clip").fit(p, np.asarray(y, float))
        c = {"method": method, "x": iso.X_thresholds_.tolist(), "y": iso.y_thresholds_.tolist()}
    fitted = _calibrate(c, p)
    c["range"] = [float(fitted.min()), float(fitted.max())] if len(fitted) else [0.0, 1.0]
    return c


def _calibrate(c: dict[str, Any], p: np.ndarray) -> np.ndarray:
    """The calibrator's curve before the range guard and before Platt's shrink."""
    if c.get("identity"):
        return clip(p)
    if "flat" in c:
        return clip(np.full(len(p), c["flat"]))
    x = logit(p)
    if c["method"] == "platt_shrink":
        return clip(_lp(c, x[:, None]))
    if c["method"] == "spline":
        return clip(_lp(c, rcs_basis(x, np.asarray(c["knots"])) if c["knots"] is not None else x[:, None]))
    return clip(np.interp(p, c["x"], c["y"]))


def apply_calibrator(c: dict[str, Any], p: np.ndarray, k: float = 1.0) -> np.ndarray:
    """Calibrated probabilities, kept within ``CALIBRATION_RANGE_MARGIN`` of the calibrator's fitted
    range; Platt's shrink k then pulls a fitted Platt curve toward 50%. An identity or flat calibrator
    is never shrunk (outlook-model 3): with no ranking to calibrate the output stays the base rate."""
    q = _calibrate(c, np.asarray(p, float))
    lo, hi = c.get("range", [0.0, 1.0])
    q = np.clip(q, lo - CALIBRATION_RANGE_MARGIN, hi + CALIBRATION_RANGE_MARGIN)
    if c["method"] == "platt_shrink" and not c.get("identity") and "flat" not in c:
        q = 0.5 + k * (q - 0.5)
    return clip(q)


def in_words(s: Series, out: dict[str, Any], p: np.ndarray, years: np.ndarray, scored: list[int],
             bl: dict[str, np.ndarray], used: dict[int, int]) -> str:
    """One line on what the champion is (owner, 2026-12-19 00:00 NY): "base rate", "follows the
    pre-market move", or "small ... model, N columns", with the years it was the base rate, and
    whether it beats its best baseline in CV."""
    flat_years = [u for u in scored if len(np.unique(np.round(p[years == u], 12))) <= 1]
    kind = out["champion"].split("+")[0]
    if out["no_model"]:
        what = "base rate (no model beats the base rate in CV)"
    else:
        moving = [u for u in scored if u not in flat_years]
        n = max((used.get(u) or 0) for u in moving) if moving else 0
        r, move = None, None
        for name, words in (("premarket", "pre-market"), ("afterhours", "after-hours")):
            if name in bl and np.std(p) > 0 and np.std(bl[name]) > 0:
                r, move = float(np.corrcoef(p, bl[name])[0, 1]), words
                break
        if r is not None and r >= 0.9:
            what = f"follows the {move} move (correlation {r:.2f} with the {move} baseline; {kind}, up to {n} columns)"
        elif kind == "logistic":
            what = f"small logistic model, up to {n} columns"
        else:
            what = f"small tree model, splits on up to {n} columns"
        if out["champion"].endswith("+flags"):
            what += ", with discovery flags"
        if flat_years:
            what += "; base rate in " + " and ".join(str(u) for u in flat_years)
    beats = "yes" if out["cv_beats_best_baseline"] else "no"
    return f"{what}; beats its best baseline ({out['best_baseline']}) in CV: {beats}"


def constant_within_years(p: np.ndarray, years: np.ndarray, scored: list[int]) -> bool:
    """True when ``p`` takes one value within each scored year (the "no model" rule)."""
    return bool(all(len(np.unique(np.round(p[years == u], 12))) <= 1 for u in scored))


def capped_days(c: dict[str, Any], p: np.ndarray) -> int:
    """Days on which the range guard moved a calibrated probability."""
    q = _calibrate(c, np.asarray(p, float))
    lo, hi = c.get("range", [0.0, 1.0])
    return int(((q < lo - CALIBRATION_RANGE_MARGIN - 1e-12) | (q > hi + CALIBRATION_RANGE_MARGIN + 1e-12)).sum())


# ---------------------------------------------------------------------------
# Scores


def log_loss(p: np.ndarray, y: np.ndarray) -> float:
    q = clip(p)
    return float(-np.mean(y * np.log(q) + (1 - y) * np.log(1 - q))) if len(y) else float("nan")


def auc(p: np.ndarray, y: np.ndarray) -> float | None:
    pos, neg = y == 1, y == 0
    if not pos.any() or not neg.any():
        return None
    from scipy.stats import rankdata

    r = rankdata(p)
    return float((r[pos].sum() - pos.sum() * (pos.sum() + 1) / 2) / (pos.sum() * neg.sum()))


def gap_test(p: np.ndarray, y: np.ndarray, max_gap: float) -> dict[str, Any]:
    """One bucket's or tail's gap (up rate minus mean p) with its binomial SE and 95% interval; it
    fails only beyond ``max_gap`` AND ``SE_MULT`` standard errors (owner, 2026-12-18 23:38 NY)."""
    n = len(p)
    mp, rate = float(p.mean()), float(y.mean())
    gap = rate - mp
    se = float(np.sqrt(mp * (1 - mp) / n))
    return {"days": n, "mean_p": _r(mp), "up_rate": _r(rate), "gap": _r(gap), "se": _r(se),
            "interval": [_r(gap - 1.96 * se), _r(gap + 1.96 * se)], "fails": bool(abs(gap) > max_gap and abs(gap) > SE_MULT * se)}


def tails(p: np.ndarray, y: np.ndarray) -> dict[str, Any]:
    """The >= 65% and <= 35% days: a tail counts with at least 20 days and then fails only when its
    gap exceeds 10 points AND 2.58 standard errors (section 8's tail rule, on CV days too)."""
    out = {}
    for name, sel in (("high", p >= TAIL_HI), ("low", p <= TAIL_LO)):
        n = int(sel.sum())
        if not n:
            out[name] = {"days": 0, "mean_p": None, "up_rate": None, "gap": None, "se": None, "interval": None,
                         "counted": False, "ok": True}
            continue
        g = gap_test(p[sel], y[sel], TAIL_TOLERANCE)
        counted = n >= TAIL_MIN_DAYS
        out[name] = {**{k: v for k, v in g.items() if k != "fails"}, "counted": counted, "ok": not (counted and g["fails"])}
    return out


def buckets(p: np.ndarray, y: np.ndarray) -> list[dict[str, Any]]:
    """10-point buckets; one with at least 30 days fails only beyond 8 points AND 2.58 SE."""
    out = []
    for lo in np.round(np.arange(0.0, 1.0, 0.1), 1):
        sel = (p >= lo) & (p < lo + 0.1) if lo < 0.9 else p >= lo
        n = int(sel.sum())
        if n:
            g = gap_test(p[sel], y[sel], SECTION8["buckets"]["max_gap"])
            out.append({"from": float(lo), **{k: v for k, v in g.items() if k != "fails"},
                        "counted": n >= SECTION8["buckets"]["min_days"], "fails": n >= SECTION8["buckets"]["min_days"] and g["fails"]})
    return out


def calibration_slope(q: np.ndarray, y: np.ndarray) -> dict[str, Any]:
    """Least-squares slope of the 0/1 outcome on p with its Newey-West SE (the DM lag) and 95%
    interval; fails only if the interval lies entirely outside [0.7, 1.3]."""
    q, y = np.asarray(q, float), np.asarray(y, float)
    n = len(q)
    v = float(q.var())
    if n < 3 or v <= 1e-12:
        return {"slope": None, "se": None, "interval": None, "fails": False,
                "note": "no spread in p: the slope rule cannot be tested and the check counts as not passed"}
    qc = q - q.mean()
    b = float(qc @ (y - y.mean()) / (qc @ qc))
    e = (y - y.mean()) - b * qc
    u = qc * e
    L = min(hac_lag(n), n - 1)
    lrv = float(u @ u) / n + 2 * sum((1 - lag / (L + 1)) * float(u[lag:] @ u[:-lag]) / n for lag in range(1, L + 1))
    se = float(np.sqrt(max(lrv, 0.0) / n) / v)
    z = SECTION8["calibration_slope"]["z"]
    lo_b, hi_b = SECTION8["calibration_slope"]["band"]
    lo, hi = b - z * se, b + z * se
    return {"slope": _r(b, 4), "se": _r(se, 4), "interval": [_r(lo, 4), _r(hi, 4)], "fails": bool(hi < lo_b or lo > hi_b)}


def simulate_calibration_rules(mean: float, sd: float, days: int = SIM_DAYS, runs: int = SIM_RUNS,
                               seed: int = SIM_SEED) -> dict[str, Any]:
    """Share of runs in which section 8's calibration rules (slope, buckets, tails) fail a model whose
    reported probabilities are 1x (calibrated), 2x and 3x as far from ``mean`` as the true ones."""
    rates: dict[str, float | None] = {}
    if not np.isfinite(sd) or sd <= 1e-9:
        rates = {f"{f:g}x": None for f in SIM_FACTORS}
        return {"mean": _r(mean), "sd": _r(sd, 4), "days": days, "runs": runs, "fail_rate": rates, "too_flat": True,
                "note": "no spread in p: no slope to test; counted as too flat"}
    rng = np.random.default_rng([seed, round(sd * 1e6)])
    fails = {f: 0 for f in SIM_FACTORS}
    for _ in range(runs):
        true = np.clip(mean + sd * rng.standard_normal(days), 0.02, 0.98)
        y = (rng.uniform(size=days) < true).astype(float)
        for f in SIM_FACTORS:
            q = clip(mean + f * (true - mean))
            fails[f] += any(calibration_fails(q, y).values())
    rates = {f"{f:g}x": _r(fails[f] / runs) for f in SIM_FACTORS}
    return {"mean": _r(mean), "sd": _r(sd, 4), "days": days, "runs": runs, "fail_rate": rates,
            "too_flat": bool(rates["3x"] < SIM_MIN_CATCH_3X)}


def spread(p: np.ndarray) -> dict[str, Any]:
    """How far a model moves from the base rate: sd of its probabilities and the share of days
    outside 45-55% and outside 40-60%."""
    p = np.asarray(p, float)
    if not len(p):
        return {"sd": None, "outside_45_55": None, "outside_40_60": None}
    return {"sd": _r(float(p.std()), 4), "outside_45_55": _r(float(((p < 0.45) | (p > 0.55)).mean())),
            "outside_40_60": _r(float(((p < 0.40) | (p > 0.60)).mean()))}


def calibration_fails(q: np.ndarray, y: np.ndarray) -> dict[str, bool]:
    """Section 8's three calibration rules on one set of days (each True when it fails)."""
    return {"slope": calibration_slope(q, y)["fails"], "buckets": any(b["fails"] for b in buckets(q, y)),
            "tails": not all(t["ok"] for t in tails(q, y).values())}


def tier_of(p: np.ndarray) -> np.ndarray:
    """Section 10a's tiers from the probability alone (no established setup exists before stage 3)."""
    return np.where((p >= TAIL_HI) | (p <= TAIL_LO), "strong", np.where((p >= 0.55) | (p <= 0.45), "lean", "no_edge"))


def tiers(p: np.ndarray, y: np.ndarray, setups: np.ndarray | None = None) -> dict[str, Any]:
    """Per tier: days, hit rate, mean probability, up rate. With ``setups`` (+1 / -1 where an
    established up / down setup fired): a fired setup makes the day Strong, or Mixed when the model
    points the other way (reading 9)."""
    t = tier_of(p)
    names: tuple[str, ...] = ("strong", "lean", "no_edge")
    if setups is not None:
        st = np.asarray(setups)
        mixed = (st != 0) & (np.sign(p - 0.5) == -st)
        t = np.where(mixed, "mixed", np.where(st != 0, "strong", t))
        names += ("mixed",)
    out = {}
    for name in names:
        sel = t == name
        n = int(sel.sum())
        hit = ((p[sel] > 0.5) == (y[sel] == 1)).mean() if n else None
        out[name] = {"days": n, "hit_rate": _r(hit), "mean_p": _r(float(p[sel].mean()) if n else None),
                     "up_rate": _r(float(y[sel].mean()) if n else None)}
    return out


def score(p: np.ndarray, y: np.ndarray, full: bool = True) -> dict[str, Any]:
    q = clip(p)
    out: dict[str, Any] = {"days": len(y), "log_loss": _r(log_loss(q, y), 6), "brier": _r(float(np.mean((q - y) ** 2)), 6)}
    if full:
        out |= {"accuracy": _r(float(((q > 0.5) == (y == 1)).mean()) if len(y) else None), "auc": _r(auc(q, y)),
                "share_beyond_65_35": _r(float(((q >= TAIL_HI) | (q <= TAIL_LO)).mean()) if len(y) else None),
                "p_min": _r(float(q.min()) if len(y) else None), "p_max": _r(float(q.max()) if len(y) else None),
                "tails": tails(q, y), "buckets": buckets(q, y), "tiers": tiers(q, y)}
    return out


def _r(v: Any, nd: int = 4) -> Any:
    return None if v is None or (isinstance(v, float) and not np.isfinite(v)) else round(float(v), nd)


# ---------------------------------------------------------------------------
# Baselines (section 7), fitted on each fold's training years


def baselines(s: Series, fit: np.ndarray, rows: np.ndarray) -> dict[str, np.ndarray]:
    yb = s.y[fit]
    base = float(yb.mean())
    sign = np.sign(np.nan_to_num(s.raw["own_ret_1"][rows]))
    out = {"base": np.full(len(rows), base), "yesterday": base + YESTERDAY_STEP * sign}

    def one(names: tuple[str, ...]) -> np.ndarray:
        F = np.column_stack([s.raw[n] for n in names])
        okf = np.isfinite(F[fit]).all(1)
        if okf.sum() < MIN_FIT_ROWS:
            return np.full(len(rows), base)
        m = logistic_fit(F[fit][okf].tolist(), [bool(v) for v in yb[okf]])
        Fr = F[rows]
        okr = np.isfinite(Fr).all(1)
        p = np.full(len(rows), base)
        if okr.any():
            p[okr] = _lp(m, Fr[okr])
        return p

    out["vix"] = one(("vol_vix", "vol_vix_chg_1"))
    if s.label == "cc" and s.snapshot == "preopen":
        out["premarket"] = one(("pre_move",))
    # outlook-model 4: the after-hours move alone, a logistic on ah_move_traded fitted like the
    # pre-market baseline (owner, 2026-12-19 17:28 NY). A row without it gets the base rate.
    if "ah_move_traded" in s.raw and s.snapshot == "close" and s.label in AFTERHOURS_BASELINE_LABELS:
        out["afterhours"] = one(("ah_move_traded",))
    return {k: clip(v) for k, v in out.items()}


# ---------------------------------------------------------------------------
# Cross-validation


@dataclass
class OOS:
    """Out-of-sample probabilities per year u, each from the model fitted on every year before u."""

    p: dict[int, np.ndarray]
    y: dict[int, np.ndarray]
    rows: dict[int, np.ndarray]
    nonzero: dict[int, int | None]  # logistic: non-zero coefficients (columns and missing flags)
    base: dict[int, float] = field(default_factory=dict)  # up share of the rows the model predicting u was fitted on
    used: dict[int, int] = field(default_factory=dict)  # columns the model uses (logistic: non-zero; trees: split on)
    models: dict[int, dict[str, Any]] = field(default_factory=dict)  # the fitted models of ``keep`` years (step 4's replay)


def _with_flags(s: Series, flag_X: np.ndarray | None) -> np.ndarray:
    return s.X if flag_X is None else np.c_[s.X, flag_X]


def oos_predictions(s: Series, years: list[int], kind: str, h: Any,
                    flags: Callable[[int], np.ndarray | None] | None = None, last: int = LAST_CV_YEAR,
                    keep: tuple[int, ...] = ()) -> OOS:
    """Raw probabilities of each year in ``years`` from a model fitted on every earlier year (purged).
    ``flags(c)`` gives the flag columns chosen by the nested search confirmed in year c; the model
    predicting u uses the search confirmed in u - 1."""
    have = sorted({int(v) for v in s.years if v <= last})
    o = OOS({}, {}, {}, {})
    for u in years:
        X = _with_flags(s, flags(u - 1) if flags else None)
        r = train_rows(s, tuple(y for y in have if y < u))
        model = fit_model(kind, X[r], s.y[r], h)
        ru = np.flatnonzero(s.years == u)
        # A year with no labelled rows (the live year, sealed) still gets its fitted model.
        o.p[u], o.y[u], o.rows[u] = (model.p(X[ru]) if len(ru) else np.zeros(0)), s.y[ru], ru
        o.nonzero[u] = int((model.coef != 0).sum()) if isinstance(model, Linear) else None
        o.base[u] = float(s.y[r].mean())
        if u in keep:
            o.models[u] = model.to_dict()
        o.used[u] = o.nonzero[u] if isinstance(model, Linear) else model.used()
    return o


def needed_years(fs: list[Fold]) -> list[int]:
    return sorted({u for f in fs for u in f.calibrate} | {f.validate for f in fs})


def calibrated(o: OOS, fs: list[Fold], method: str, k: float = 1.0) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Each fold's validation year, calibrated on all its earlier out-of-sample years; pooled."""
    ps, ys, rs = [], [], []
    for f in fs:
        c = fit_calibrator(method, np.concatenate([o.p[u] for u in f.calibrate]), np.concatenate([o.y[u] for u in f.calibrate]),
                           o.base.get(f.validate))
        ps.append(apply_calibrator(c, o.p[f.validate], k))
        ys.append(o.y[f.validate])
        rs.append(o.rows[f.validate])
    if not ps:
        return np.zeros(0), np.zeros(0), np.zeros(0, int)
    return np.concatenate(ps), np.concatenate(ys), np.concatenate(rs)


def _raw(o: OOS, fs: list[Fold]) -> tuple[np.ndarray, np.ndarray]:
    """The validation years' uncalibrated probabilities, pooled (for the report beside the grid)."""
    if not fs:
        return np.zeros(0), np.zeros(0)
    return np.concatenate([o.p[f.validate] for f in fs]), np.concatenate([o.y[f.validate] for f in fs])


def guards_hit(o: OOS, fs: list[Fold], method: str) -> dict[str, Any]:
    """The validation years whose calibrator passed probabilities through or went flat, and the days
    the range guard capped per year (only years with a capped day)."""
    out: dict[str, Any] = {"identity": [], "flat": [], "range_capped_days": {}}
    for f in fs:
        c = fit_calibrator(method, np.concatenate([o.p[u] for u in f.calibrate]), np.concatenate([o.y[u] for u in f.calibrate]),
                           o.base.get(f.validate))
        if c.get("identity"):
            out["identity"].append(f.validate)
        elif "flat" in c:
            out["flat"].append(f.validate)
        n = capped_days(c, o.p[f.validate])
        if n:
            out["range_capped_days"][f.validate] = n
    return out


def pick(values: list[float], tie: float = TIE) -> int:
    """The first (simplest) entry within ``tie`` of the lowest value."""
    v = np.asarray(values, float)
    best = np.nanmin(v)
    return int(np.flatnonzero(v <= best + tie)[0])


def choose_shrink(o: OOS, fs: list[Fold]) -> tuple[float, list[float]]:
    """k for Platt + shrink: the lowest pooled CV log loss over the grid; a tie goes to the larger k
    (less shrink), so a shrink is never what flattens the tails without a gain."""
    lls = [log_loss(*calibrated(o, fs, "platt_shrink", k)[:2]) for k in SHRINK_GRID]
    v = np.asarray(lls)
    i = int(np.flatnonzero(v <= v.min() + 1e-9)[-1])
    return SHRINK_GRID[i], [round(x, 6) for x in lls]


def choose_calibration(results: dict[str, dict[str, Any]]) -> tuple[str, str]:
    """Condition 3 of the owner's go: methods whose counted tails (>= 20 days at >= 65% or <= 35%)
    all pass section 8's tail rule (a gap fails only beyond 10 points AND 2.58 SE) come first; among them the lowest pooled CV log loss wins, a tie
    (0.0005) goes to the smaller largest tail gap, then the order Platt + shrink, spline, isotonic.
    With no method passing the tails, the same on log loss alone (and the report says so)."""

    def tail_ok(m: str) -> bool:
        return all(t["ok"] for t in results[m]["tails"].values())

    def gap(m: str) -> float:
        g = [abs(t["gap"]) for t in results[m]["tails"].values() if t["counted"]]
        return max(g) if g else 0.0

    ok = [m for m in CALIBRATIONS if tail_ok(m)]
    pool = ok or list(CALIBRATIONS)
    best = min(results[m]["log_loss"] for m in pool)
    near = [m for m in pool if results[m]["log_loss"] <= best + TIE]
    choice = min(near, key=lambda m: (gap(m), CALIBRATIONS.index(m)))
    why = "counted tails pass (10 points and 2.58 SE)" if ok else "no method passed the tail rule on its counted tails: log loss alone"
    return choice, why


def grid_for(kind: str) -> tuple[Any, ...]:
    return C_GRID if kind == "logistic" else LGBM_GRID


# ---------------------------------------------------------------------------
# Uncertainty (owner's review of PR 721) and the section 8 computations (fixed here for step 4)


def daily_log_loss(p: np.ndarray, y: np.ndarray) -> np.ndarray:
    q = clip(p)
    return -(y * np.log(q) + (1 - y) * np.log(1 - q))


def hac_lag(n: int) -> int:
    """Newey-West lag: floor(4 (n / 100) ^ (2 / 9))."""
    return int(np.floor(4 * (n / 100) ** (2 / 9))) if n > 0 else 0


def dm_t(d: np.ndarray) -> float | None:
    """Diebold-Mariano t of a daily loss differential (in date order): the mean over the square root
    of the Newey-West long-run variance (Bartlett kernel, ``hac_lag``) divided by n."""
    d = np.asarray(d, float)
    n = len(d)
    if n < 2:
        return None
    e = d - d.mean()
    L = min(hac_lag(n), n - 1)
    lrv = float(e @ e) / n + 2 * sum((1 - lag / (L + 1)) * float(e[lag:] @ e[:-lag]) / n for lag in range(1, L + 1))
    return float(d.mean() / np.sqrt(lrv / n)) if lrv > 0 else None


def block_interval(d: np.ndarray, days: np.ndarray, draws: int = BOOT_DRAWS, seed: int = BOOT_SEED,
                   level: float = BOOT_LEVEL) -> tuple[float, float] | None:
    """Percentile interval of the mean of ``d`` from a paired bootstrap of calendar-month blocks."""
    if len(d) < 2:
        return None
    month = np.asarray(days, dtype="datetime64[D]").astype("datetime64[M]")
    _, inv = np.unique(month, return_inverse=True)
    sums, counts = np.bincount(inv, weights=d), np.bincount(inv)
    idx = np.random.default_rng(seed).integers(0, len(sums), size=(draws, len(sums)))
    stats = sums[idx].sum(1) / counts[idx].sum(1)
    lo, hi = np.quantile(stats, [(1 - level) / 2, 1 - (1 - level) / 2])
    return float(lo), float(hi)


def compare(p: np.ndarray, ref: np.ndarray, y: np.ndarray, days: np.ndarray) -> dict[str, Any]:
    """The model's daily log loss minus a reference's on the same days (negative: the model is
    better): mean, DM t, month-block interval, and the same by year."""
    order = np.argsort(days, kind="stable")
    d = (daily_log_loss(p, y) - daily_log_loss(ref, y))[order]
    dd = np.asarray(days)[order]
    yrs = dd.astype("datetime64[Y]").astype(int) + 1970
    iv = block_interval(d, dd)
    out: dict[str, Any] = {"days": len(d), "mean": _r(float(d.mean()) if len(d) else None, 6), "dm_t": _r(dm_t(d), 3),
                           "interval": [_r(iv[0], 6), _r(iv[1], 6)] if iv else None,
                           "excludes_zero": bool(iv is not None and (iv[1] < 0 or iv[0] > 0))}
    out["by_year"] = {}
    for y_ in np.unique(yrs):
        m = yrs == y_
        ivy = block_interval(d[m], dd[m])
        out["by_year"][int(y_)] = {"days": int(m.sum()), "mean": _r(float(d[m].mean()), 6), "dm_t": _r(dm_t(d[m]), 3),
                                   "interval": [_r(ivy[0], 6), _r(ivy[1], 6)] if ivy else None}
    return out


def section8(p: np.ndarray, y: np.ndarray, days: np.ndarray, base: dict[str, np.ndarray],
             setups: np.ndarray | None = None, rules: dict[str, Any] | None = None) -> dict[str, Any]:
    """Section 8's pass bar on one series' 2022-2024 days (step 4 calls this; it is fixed by the
    pre-commit's code commit and its rules are written out in ``SECTION8``). ``base`` holds every
    section 7 baseline's probabilities on the same days ("base" is the base rate). ``setups``: per
    day +1 / -1 when an established up / down setup fired, else 0 (for the tiers of reading 9).
    ``rules``: the pass bar's numbers (default this version's ``SECTION8``; outlook-model 4's second
    look needs DM t >= 2.5). Its Diebold-Mariano test runs against the base rate; ``against`` in its
    rules names further baselines it must also pass, each as a check of its own."""
    rules = SECTION8 if rules is None else rules
    q = clip(p)
    order = np.argsort(days, kind="stable")
    q, y, days = q[order], np.asarray(y, float)[order], np.asarray(days)[order]
    base = {k: clip(v)[order] for k, v in base.items()}
    yrs = days.astype("datetime64[Y]").astype(int) + 1970
    brier_t, base_t = (q - y) ** 2, (base["base"] - y) ** 2
    bss = 1 - brier_t.mean() / base_t.mean() if base_t.mean() > 0 else None
    dm = dm_t(base_t - brier_t)
    ll = log_loss(q, y)
    ll_b = {k: log_loss(v, y) for k, v in base.items()}
    slope = calibration_slope(q, y)
    bk = buckets(q, y)
    bucket_fail = [b for b in bk if b["fails"]]
    tl = tails(q, y)
    by_year = {}
    for y_ in np.unique(yrs):
        m = yrs == y_
        by_year[int(y_)] = {"days": int(m.sum()), "brier": _r(float(brier_t[m].mean()), 6), "base_brier": _r(float(base_t[m].mean()), 6),
                            "beats_base": bool(brier_t[m].mean() < base_t[m].mean())}
    checks = {
        "brier_skill": bss is not None and bss > 0 and dm is not None and dm >= rules["diebold_mariano"]["pass_t"],
        "log_loss": all(ll < v for v in ll_b.values()),
        "calibration_slope": slope["slope"] is not None and not slope["fails"],
        "buckets": not bucket_fail,
        "tails": all(t["ok"] for t in tl.values()),
        "years": sum(v["beats_base"] for v in by_year.values()) >= rules["years"]["need"],
    }
    dms = {k: dm if k == "base" else dm_t((base[k] - y) ** 2 - brier_t) for k in rules["diebold_mariano"].get("against", ())}
    checks |= {f"dm_vs_{k}": t is not None and t >= rules["diebold_mariano"]["pass_t"] for k, t in dms.items() if k != "base"}
    out = {
        "days": len(y), "brier": _r(float(brier_t.mean()), 6), "brier_skill": _r(bss, 6), "dm_t": _r(dm, 3),
        "log_loss": _r(ll, 6), "baseline_log_loss": {k: _r(v, 6) for k, v in ll_b.items()}, "calibration_slope": slope,
        "buckets": bk, "buckets_failed": bk and bucket_fail, "tails": tl, "by_year": by_year,
        "never_beyond_40_60": bool(((q >= 0.4) & (q <= 0.6)).all()), "accuracy": _r(float(((q > 0.5) == (y == 1)).mean())), "auc": _r(auc(q, y)),
        "tiers": tiers(q, y), "checks": checks, "passed": all(checks.values()),
    }
    if dms:
        out["dm_t_against"] = {k: _r(t, 3) for k, t in dms.items()}
    if setups is not None:
        out["tiers_with_setups"] = tiers(q, y, np.asarray(setups)[order])
    return out


def cv_series(s: Series, fs: list[Fold], ffs: list[Fold], flags: Callable[[int], np.ndarray | None] | None,
              variants: dict[str, Series] | None = None) -> dict[str, Any]:
    """Everything chosen for one series, with the numbers behind each choice."""
    out: dict[str, Any] = {"key": s.key, "rows": len(s.y), "columns": s.columns,
                           "folds": [f.as_dict() for f in fs], "flag_folds": [f.as_dict() for f in ffs],
                           "years": sorted({int(v) for v in s.years if v <= LAST_CV_YEAR})}
    if not fs:
        out["skipped"] = "no fold: too few years with labels (pre-open: with pre-market coverage)"
        return out
    years = needed_years(fs)
    types: dict[str, Any] = {}
    oos: dict[str, OOS] = {}
    for kind in MODEL_TYPES:
        grid = grid_for(kind)
        grid_rows = []
        for h in grid:
            o = oos_predictions(s, years, kind, h)
            row: dict[str, Any] = {"setting": h, "log_loss": _r(log_loss(*calibrated(o, fs, "platt_shrink")[:2]), 6),
                                   "uncalibrated_log_loss": _r(log_loss(*_raw(o, fs)), 6),
                                   "calibration_guards": guards_hit(o, fs, "platt_shrink")}
            if kind == "logistic":
                nz = list(o.nonzero.values())
                row |= {"fits": len(nz), "intercept_only_fits": int(sum(v == 0 for v in nz)), "nonzero_by_year": dict(o.nonzero)}
            grid_rows.append(row)
        h = grid[pick([r["log_loss"] for r in grid_rows])]
        o = oos_predictions(s, years, kind, h)
        oos[kind] = o
        k, k_ll = choose_shrink(o, fs)
        res = {}
        for m in CALIBRATIONS:
            p, y, _ = calibrated(o, fs, m, k if m == "platt_shrink" else 1.0)
            res[m] = score(p, y)
        method, why = choose_calibration(res)
        types[kind] = {"setting": h, "grid": grid_rows, "shrink_k": k, "shrink_grid_log_loss": k_ll, "calibration": method,
                       "calibration_rule": why, "calibrations": res,
                       "calibration_guards": {m: guards_hit(o, fs, m) for m in CALIBRATIONS}}
        if kind == "logistic":
            types[kind]["nonzero_by_year"] = dict(o.nonzero)
        if variants and s.snapshot == "preopen":
            kk = k if method == "platt_shrink" else 1.0
            types[kind]["earnings_variants"] = {
                (v or "all rows"): score(*calibrated(oos_predictions(vs, years, kind, h), fs, method, kk)[:2], full=False)
                for v, vs in variants.items()
            }
    out["types"] = types
    out["grid_note"] = ("the logistic grid's smallest C can keep no column (the intercept alone, the base rate); "
                        "LightGBM's grid has no such no-model setting, so only its calibration can flatten it")

    def baseline_p(fsel: list[Fold]) -> dict[str, np.ndarray]:
        bl: dict[str, list[np.ndarray]] = {}
        for f in fsel:
            for name, p in baselines(s, train_rows(s, f.fit), np.flatnonzero(s.years == f.validate)).items():
                bl.setdefault(name, []).append(p)
        return {k: np.concatenate(v) for k, v in bl.items()}

    yv = np.concatenate([s.y[s.years == f.validate] for f in fs])
    out["baselines"] = {name: score(p, yv, full=False) for name, p in baseline_p(fs).items()}
    # The four candidates on the folds all four are scored on (reading 42), then the champion.
    with_flags = bool(ffs) and flags is not None
    common_years = [f.validate for f in ffs] if with_flags else [f.validate for f in fs]
    main_common = [f for f in fs if f.validate in common_years]
    out["champion_folds"] = common_years
    scored: dict[str, Any] = {}
    preds: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]] = {}
    for kind in MODEL_TYPES:
        for flagged in (False, True):
            if flagged and not with_flags:
                continue
            t = types[kind]
            k = t["shrink_k"] if t["calibration"] == "platt_shrink" else 1.0
            fsel = ffs if flagged else main_common
            o = oos_predictions(s, needed_years(ffs), kind, t["setting"], flags) if flagged else oos[kind]
            p, y, rows = calibrated(o, fsel, t["calibration"], k)
            name = f"{kind}{'+flags' if flagged else ''}"
            preds[name] = (p, y, rows)
            scored[name] = {"score": score(p, y),
                            "by_fold": {f.validate: score(calibrated(o, [f], t["calibration"], k)[0], o.y[f.validate], full=False) for f in fsel},
                            "calibration_guards": guards_hit(o, fsel, t["calibration"]),
                            "nonzero_by_year": ({u: o.nonzero[u] for u in sorted(o.nonzero)} if kind == "logistic" else None),
                            "columns_used_by_year": {u: o.used[u] for u in sorted(o.used)}}
    names = [n for n in ("logistic", "lightgbm", "logistic+flags", "lightgbm+flags") if n in scored]
    out["candidates"] = {n: scored[n] for n in names}
    bl = baseline_p(main_common)
    yc = np.concatenate([s.y[s.years == f.validate] for f in main_common])
    out["baselines_champion_folds"] = {name: score(p, yc, full=False) for name, p in bl.items()}
    i = pick([scored[n]["score"]["log_loss"] for n in names])
    out["champion"] = names[i]
    out["shadow"] = [n for n in names if n != names[i]]
    out["champion_rule"] = ("lowest pooled CV log loss on the champion folds; within 0.0005 the order "
                            "logistic, lightgbm, logistic+flags, lightgbm+flags decides (no flags first, then logistic)")
    # Uncertainty: the champion against every baseline on the same days (rows in fold order).
    p, y, rows = preds[out["champion"]]
    rows_main = np.concatenate([np.flatnonzero(s.years == f.validate) for f in main_common])
    assert np.array_equal(rows, rows_main)
    days = s.days[rows]
    best = min(bl, key=lambda n: log_loss(bl[n], yc))
    out["vs_baselines"] = {name: compare(p, ref, y, days) for name, ref in bl.items()}
    out["best_baseline"] = best
    out["cv_beats_base"] = out["vs_baselines"]["base"]["interval"] is not None and out["vs_baselines"]["base"]["interval"][1] < 0
    out["cv_beats_best_baseline"] = out["vs_baselines"][best]["interval"] is not None and out["vs_baselines"][best]["interval"][1] < 0
    champ_kind = out["champion"].split("+")[0]
    nz = scored[out["champion"]]["nonzero_by_year"]
    scored_years = [f.validate for f in main_common]
    out["champion_nonzero"] = {u: nz[u] for u in scored_years} if nz is not None else None
    # No model (outlook-model 3): the champion's calibrated probability is one value within every
    # scored year, whatever the model type (an intercept-only logistic, or any model whose
    # calibrator passed a constant through or went flat).
    out["no_model"] = constant_within_years(p, s.years[rows], scored_years)
    out["champion_type"] = champ_kind
    if out["no_model"]:
        out["no_model_note"] = "no model beats the base rate in CV"
    out["champion_in_words"] = in_words(s, out, p, s.years[rows], scored_years, bl, scored[out["champion"]]["columns_used_by_year"])
    out["champion_spread"] = spread(p)
    sim = simulate_calibration_rules(float(np.mean(p)), float(np.std(p)))
    out["section8_simulation"] = sim
    out["too_flat"] = sim["too_flat"]
    if sim["too_flat"]:
        out["too_flat_note"] = (f"{TOO_FLAT}: a 3x overconfident model at this spread fails section 8's calibration rules in under "
                                f"{SIM_MIN_CATCH_3X:.0%} of {SIM_DAYS}-day runs; the model still needs Brier skill with DM t >= 2 "
                                "and to beat every baseline")
    out["selection_note"] = ("intervals hold the champion's choice fixed: picking it among four candidates and the settings "
                             "among the grids moves CV log loss by roughly 0.0025 with no signal (owner's probe)")
    return out


# ---------------------------------------------------------------------------
# Nested discovery flags (reading 42)


def nested_flags(data: disc.Data, confirm_year: int, beam: int = disc.BEAM) -> dict[str, list[list[dict[str, Any]]]]:
    """Per series, the conditions of up to 10 flags chosen by discovery's capped procedure with
    ``confirm_year`` in 2021's part and 2016 (1990 for member-free close-to-close rules) to the
    year before in 2016-2020's. Every label after ``confirm_year`` is emptied first."""
    sealed = disc.seal(data, dt.date(confirm_year + 1, 1, 1))
    years = (FIRST_YEAR, confirm_year - 1)
    res = disc.run(sealed, years=years, confirm_year=confirm_year, beam=beam, detail=True, extras=False)
    return {k: [r["conditions"] for r in t["stage3_rules"][: disc.FLAG_CAP]] for k, t in res["targets"].items()}


def flag_matrix(frame: disc.Frame, rows: np.ndarray, rules: list[list[dict[str, Any]]]) -> np.ndarray | None:
    if not rules:
        return None
    return np.column_stack([disc.rule_flags(frame, r)[rows] for r in rules])


# ---------------------------------------------------------------------------
# The pre-commit


def settings() -> dict[str, Any]:
    return {
        "version": MODEL_VERSION, "first_year": FIRST_YEAR, "last_cv_year": LAST_CV_YEAR, "cv_years": CV_YEARS,
        "fold": "validation year V is scored by the model fitted on every year before V; its calibrator is fitted on the "
                "out-of-sample probabilities of every earlier year u that has one, each from the same settings fitted on every "
                "year before u (main models from 2017, flag variants from 2018)",
        "purge_days": PURGE_DAYS, "embargo_days": EMBARGO_DAYS,
        "embargo_note": "an expanding window has no training day after a scored day, so the embargo cuts nothing",
        "families": MODEL_FAMILIES, "columns_by": "family and the column's snapshot tag; label_ columns and "
        f"{', '.join(disc.LEFT_OUT)} never", "earnings_variant": "all rows (reading 21); confirmed-only and shifted are report rows",
        "missing_values": {
            "logistic": "median of the fit rows plus a 0/1 missing column for every column with a missing value in them; "
                        "standardised with the fit rows' mean and scale; all fitted inside each fold's fit rows only",
            "lightgbm": "missing values left missing (LightGBM learns their branch)",
            "member_columns_2016": "rows kept from 2016-01-05 (columns that need 50 or 200 bars are missing early and handled as above), "
                                   f"never imputed from later years; a column with fewer than {MIN_COLUMN_ROWS} values in a fit's rows is left out of it",
            "earn_pre_move": "0 when no member reported (earnings weight 0), for both model types; missing when the weight itself or the "
                             "pre-market data is missing",
        },
        "logistic": {"penalty": "L1", "solver": "liblinear", "C_grid": C_GRID},
        "lightgbm": {"fixed": LGBM_FIXED, "grid": LGBM_GRID, "seed": SEED},
        "setting_rule": f"lowest pooled CV log loss with Platt (k = 1) over the validation years; within {TIE} the simpler setting "
                        "(grid order: smaller C; fewer trees, lower rate, larger min_child_samples)",
        "calibrations": CALIBRATIONS, "shrink_grid": SHRINK_GRID, "spline_knots": SPLINE_KNOTS,
        "calibration_rule": f"counted tails (>= {TAIL_MIN_DAYS} days at >= {TAIL_HI} or <= {TAIL_LO}) passing section 8's tail rule "
                            f"(a gap fails only beyond {TAIL_TOLERANCE} AND {SE_MULT} SE) first; "
                            f"then lowest pooled CV log loss; ties ({TIE}) to the smaller largest tail gap, then Platt + shrink, spline, isotonic; "
                            "shrink k by lowest log loss, ties to the larger k",
        "calibration_guards": {"identity": f"calibration rows with fewer than {CALIBRATION_MIN_DISTINCT} distinct probabilities "
                                           "pass the probabilities through unchanged (all three methods)",
                               "slope_floor": "Platt and spline: when a one-input Platt fit on the calibration rows has a slope "
                                              "below zero, the calibrator is flat at the up share of the scoring model's fit rows "
                                              "(the base-rate baseline's rows); "
                                              "isotonic is non-decreasing already",
                               "range": f"no calibrated probability leaves the calibrator's fitted values on its own rows by more than "
                                        f"{CALIBRATION_RANGE_MARGIN} (before Platt's shrink)",
                               "intercept_only": "a logistic fit that keeps no column is set to the fit rows' up share exactly",
                               "no_shrink": "Platt's k applies to a fitted Platt curve only, never to an identity or flat calibrator"},
        "no_model_rule": "no model when the champion's calibrated probability is one value within every scored year, whatever the "
                         "model type; the pre-commit then says 'no model beats the base rate in CV'",
        "flags": {"cap": disc.FLAG_CAP, "procedure": "discovery stages 1-2 and the cap rerun with the fit's last year as the confirm year "
                  "and the years before it as discovery years; the model predicting year u uses the search confirmed in u-1",
                  "first_confirm_year": FIRST_FLAG_CONFIRM,
                  "discovery_version": disc.DISCOVERY_VERSION},
        "champion_rule": "lowest pooled log loss of logistic, lightgbm, logistic+flags, lightgbm+flags on the folds all are scored on; "
                         f"within {TIE} that order decides; the others run in shadow",
        "probability_range": P_RANGE, "tiers": {"strong": [TAIL_LO, TAIL_HI], "lean": [0.45, 0.55]},
        "freeze": FREEZE, "sealed_from": str(disc.SEALED_FROM), "holdout_from": str(disc.HOLDOUT_FROM),
        "uncertainty": {"what": "champion's daily log loss minus each baseline's on the champion folds, pooled and by year",
                        "interval": f"paired bootstrap of calendar-month blocks, {BOOT_DRAWS} draws, seed {BOOT_SEED}, {BOOT_LEVEL:.0%} percentile",
                        "dm": "Diebold-Mariano t with the Newey-West lag of SECTION8", "flag": "cv_beats_best_baseline: the interval "
                        "against the best baseline (lowest pooled log loss on the same days) lies below zero"},
        "section8_simulation": {"days": SIM_DAYS, "runs": SIM_RUNS, "seed": SIM_SEED, "factors": SIM_FACTORS,
                                "reference_sd": SIM_REFERENCE_SD, "reference_mean": SIM_REFERENCE_MEAN, "max_false_fail": SIM_MAX_FALSE_FAIL, "min_catch_3x": SIM_MIN_CATCH_3X,
                                "definition": "true p = mean + sd x N(0,1) clipped to 2-98%, outcomes drawn from it; reported p = mean + "
                                              "factor x (true p - mean); a run fails when the slope, bucket or tail rule fails",
                                "per_series": f"at the champion's mean and sd of calibrated CV probabilities; '{TOO_FLAT}' when the 3x "
                                              f"catch rate is under {SIM_MIN_CATCH_3X:.0%} (or p has no spread)"},
        "grid_note": "the logistic grid's smallest C can keep no column (intercept only, the base rate); LightGBM's grid has no "
                     "no-model setting, so only its calibration can flatten it",
    }


def walk_forward_spec() -> dict[str, Any]:
    """What step 4 does, fixed by the pre-commit (owner's review of PR 721): step 4 reads this from
    the pre-commit and refuses to run when its own code says otherwise (``check_walk_forward``)."""
    return {
        "years": list(WALK_FORWARD_YEARS),
        "fit": "the model scoring year Y (2022, 2023, 2024) is refitted once, on every labelled row of 2016 to Y-1 (pre-open: "
               "the pre-market coverage years only), less the last session before Y (1-day purge); the pre-commit's settings "
               "(C, LightGBM parameters, calibration method, k) are used as they are, never chosen again",
        "calibration": "year Y's calibrator is fitted on the out-of-sample probabilities of every earlier year u that has one "
                       "(main models from 2017, flag variants from 2018), each from the same settings fitted on 2016 to u-1 with the "
                       "same purge; from 2023 that includes the walk-forward's own probabilities of 2022 (and 2023)",
        "flags": "the +flags variants re-search their flags each year: the model scoring Y uses the nested search confirmed in Y-1 "
                 "(2022: 2021, which is discovery's own first 10 stage-3 rules; 2023: 2022; 2024: 2023), run with every label after "
                 "Y-1 emptied; each calibration year u uses the search confirmed in u-1. Why: cross-validation scored exactly this "
                 "procedure (every fold's search confirmed in the year before the one it predicts); a list fixed in 2021 was never scored",
        "baselines": "fitted on the same rows as the model scoring Y: base rate (up share), yesterday (base rate +/- 0.02 by the "
                     "sign of the prior session's return), VIX-only (logistic on the VIX and its one-day change), and for pre-open "
                     "close-to-close the pre-market move alone",
        "champion": "the pre-commit's champion per series is judged; the shadows are scored and reported the same way",
        "labels": "labels from 2025-01-02 (holdout) are never read",
        "section8": SECTION8,
        "tiers": "by probability (strong >= 0.65 or <= 0.35, lean 0.55-0.65 or 0.35-0.45, no edge between); with the setups "
                 "established by discovery's stage 3 under this pre-commit: Strong when one fired, Mixed when the model points the other way",
        "runs_once": "every start and the result are logged; a start after a written result is refused (a change is a new version); "
                     "LightGBM is loaded before anything is logged, because on the Mac its first load restarts the process",
    }


def check_walk_forward(pc: dict[str, Any]) -> None:
    """Step 4's guard: the pre-commit's version, settings and walk-forward rules must be this code's."""
    for name, mine in (("model_version", MODEL_VERSION), ("settings", settings()), ("walk_forward", walk_forward_spec())):
        if canonical(pc.get(name)) != canonical(mine):
            raise SystemExit(f"the pre-commit's {name} differs from this code's; a change is a new version, not a re-run")


def canonical(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=_plain).encode()


def _plain(v: Any) -> Any:
    if isinstance(v, np.generic):
        return v.item()
    if isinstance(v, np.ndarray):
        return v.tolist()
    return str(v)


def code_commit(directory: Path) -> tuple[str, bool]:
    """The checked-out commit and whether the trainer's tracked files are unchanged."""
    try:
        sha = subprocess.run(["git", "-C", str(directory), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
        dirty = subprocess.run(["git", "-C", str(directory), "status", "--porcelain", "--untracked-files=no", "--", "."],
                               capture_output=True, text=True, check=True).stdout.strip()
        return sha, not dirty
    except (OSError, subprocess.CalledProcessError):
        return "unknown", False


@dataclass(frozen=True)
class FoldPlan:
    """A series' cross-validation folds (main and flag variants) and the walk-forward's."""

    fs: list[Fold]
    ffs: list[Fold]
    wf: list[Fold]
    wff: list[Fold]


def fold_plan(s: Series, frame: disc.Frame, snapshot: str) -> FoldPlan:
    last_wf = WALK_FORWARD_YEARS[-1]
    eligible = disc.coverage_years(frame) if snapshot == "preopen" else set(range(FIRST_YEAR, last_wf + 1))
    have = {int(v) for v in s.years.tolist()}
    ok = flags_allowed(eligible, have)
    # The walk-forward's years (2022 on: their labels are sealed here, so the years come from
    # the calendar and pre-market coverage, never from labels).
    wf_have = sorted(y for y in range(FIRST_YEAR, last_wf + 1) if y in eligible)
    wf_ok = flags_allowed(eligible, set(wf_have))
    return FoldPlan(folds(have), folds(have, flags_ok=ok), folds(wf_have, WALK_FORWARD_YEARS, last=last_wf),
                    folds(wf_have, WALK_FORWARD_YEARS, flags_ok=wf_ok, last=last_wf))


def series_entry(r: dict[str, Any], plan: FoldPlan, stage2: dict[str, Any], key: str) -> dict[str, Any]:
    """A series' choices as the pre-commit records them."""
    if "skipped" in r:
        return {"skipped": r["skipped"], "years": r["years"]}
    fs, ffs, wf, wff = plan.fs, plan.ffs, plan.wf, plan.wff
    return {
        "columns": r["columns"], "years": r["years"], "folds": r["folds"], "flag_folds": r["flag_folds"],
        "champion_folds": r["champion_folds"],
        "calibration_years": {
            "cv": {"main": {f.validate: list(f.calibrate) for f in fs}, "flags": {f.validate: list(f.calibrate) for f in ffs}},
            "walk_forward": {"main": {f.validate: list(f.calibrate) for f in wf}, "flags": {f.validate: list(f.calibrate) for f in wff},
                             "fit": {f.validate: list(f.fit) for f in wf}},
        },
        "types": {kind: {"setting": t["setting"], "calibration": t["calibration"],
                         "shrink_k": t["shrink_k"] if t["calibration"] == "platt_shrink" else None}
                  for kind, t in r["types"].items()},
        "champion": r["champion"], "shadow": r["shadow"],
        "cv_log_loss": {n: c["score"]["log_loss"] for n, c in r["candidates"].items()},
        "baseline_log_loss": {n: b["log_loss"] for n, b in r["baselines_champion_folds"].items()},
        "vs_baselines": {n: {k: v[k] for k in ("mean", "dm_t", "interval")} for n, v in r["vs_baselines"].items()},
        "best_baseline": r["best_baseline"], "cv_beats_base": r["cv_beats_base"],
        "cv_beats_best_baseline": r["cv_beats_best_baseline"],
        "champion_nonzero": r["champion_nonzero"], "no_model": r["no_model"],
        **({"no_model_note": r["no_model_note"]} if r["no_model"] else {}),
        "champion_in_words": r["champion_in_words"],
        "champion_spread": r["champion_spread"], "too_flat": r["too_flat"],
        **({"too_flat_note": r["too_flat_note"]} if r["too_flat"] else {}),
        "calibration_guards": {n: c["calibration_guards"] for n, c in r["candidates"].items()},
        # Walk-forward 2022: model "b" takes the flags confirmed in 2021, which are discovery's own
        # stage-3 rules (first 10 of 20); named here so step 4 reads them, not a new search.
        "walk_forward_2022_flags": [x["conditions"] for x in stage2["result"]["targets"].get(key, {}).get("stage3_rules", [])[: disc.FLAG_CAP]],
    }


def precommit(data: disc.Data, stage2: dict[str, Any], code: tuple[str, bool], beam: int = disc.BEAM,
              keys: list[str] | None = None) -> tuple[dict[str, Any], dict[str, Any]]:
    """The cross-validation and the choices per series; returns (pre-commit, report)."""
    if stage2.get("version") != disc.DISCOVERY_VERSION:
        raise SystemExit(f"stage 2 is {stage2.get('version')}, this code expects {disc.DISCOVERY_VERSION}")
    if stage2.get("inputs") != data.inputs:
        raise SystemExit("the feature files changed since discovery's stage 2; run discovery again first")
    sealed = disc.seal(data)  # every label from 2022 emptied before anything reads them
    flag_cache: dict[int, dict[str, list[list[dict[str, Any]]]]] = {}

    def flags_for(confirm_year: int) -> dict[str, list[list[dict[str, Any]]]]:
        if confirm_year not in flag_cache:
            t0 = time.time()
            flag_cache[confirm_year] = nested_flags(sealed, confirm_year, beam)
            emit(event="nested_flags", confirm_year=confirm_year, seconds=round(time.time() - t0, 1))
        return flag_cache[confirm_year]

    series_out: dict[str, Any] = {}
    report: dict[str, Any] = {}
    for index, label, snapshot in disc.TARGETS:
        key = f"{index}-{label}-{snapshot}"
        if keys is not None and key not in keys:
            continue
        t0 = time.time()
        s = build_series(sealed, index, label, snapshot)
        frame = sealed.frames[index]
        plan = fold_plan(s, frame, snapshot)

        def flags(confirm_year: int, key=key, frame=frame, s=s) -> np.ndarray | None:
            return flag_matrix(frame, s.rows, flags_for(confirm_year).get(key, []))

        variants = ({v: build_series(sealed, index, label, snapshot, v) for v in EARNINGS_VARIANTS
                     if all(f"{c}{v}" in frame.X for c in ("earn_weight", "earn_pre_move") if c in s.columns)}
                    if snapshot == "preopen" else None)
        r = cv_series(s, plan.fs, plan.ffs, flags if plan.ffs else None, variants)
        r["flags_by_confirm_year"] = {u - 1: flags_for(u - 1).get(key, []) for u in needed_years(plan.ffs)}
        report[key] = r  # no timing in it: the report's hash depends on the inputs alone
        emit(event="series", key=key, champion=r.get("champion"), seconds=round(time.time() - t0, 1))
        series_out[key] = series_entry(r, plan, stage2, key)
    report_sha = hashlib.sha256(canonical(report)).hexdigest()
    pc = {
        "model_version": MODEL_VERSION, "code_commit": code[0], "code_clean": code[1],
        "inputs": data.inputs, "discovery_version": disc.DISCOVERY_VERSION, "discovery_stage2_sha256": stage2["stage2_sha256"],
        "settings": settings(), "walk_forward": walk_forward_spec(), "series": series_out, "cv_report_sha256": report_sha, "disclosure": DISCLOSURE,
        "section8_simulation_reference": {f"{sd:g}": simulate_calibration_rules(SIM_REFERENCE_MEAN, sd) for sd in SIM_REFERENCE_SD},
        "runs_once_on_this_hash": ["walk-forward 2022-2024 (step 4)", "discovery stage 3 (ml-outlook validate)"],
    }
    return pc, report


def model_dir(home: Path) -> Path:
    return ol.outlook_dir(home) / "model" / VERSION_DIR


def _now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


def log(path: Path, row: dict[str, Any]) -> None:
    with path.open("a") as fh:
        fh.write(json.dumps({"at": _now(), **row}) + "\n")


def write(out_dir: Path, pc: dict[str, Any], report: dict[str, Any]) -> tuple[Path, str]:
    out_dir.mkdir(parents=True, exist_ok=True)
    body = json.dumps(pc, indent=1, sort_keys=True, default=_plain).encode()
    sha = hashlib.sha256(body).hexdigest()
    path = out_dir / f"precommit-{sha[:12]}.json"
    if not path.exists():
        path.write_bytes(body)
    (out_dir / f"cv_report-{pc['cv_report_sha256'][:12]}.json").write_text(json.dumps(report, indent=1, sort_keys=True, default=_plain))
    return path, sha


def summary(pc: dict[str, Any]) -> list[str]:
    lines = []
    for key, s in pc["series"].items():
        if "skipped" in s:
            lines.append(f"  {key}: skipped ({s['skipped']})")
            continue
        t = s["types"]
        ll = s["cv_log_loss"]
        bl = s["baseline_log_loss"]
        lines.append(
            f"  {key}: champion {s['champion']} ({ll[s['champion']]:.4f} on {s['champion_folds']}); "
            + ", ".join(f"{n} {v:.4f}" for n, v in ll.items() if n != s["champion"])
            + "; baselines " + ", ".join(f"{n} {v:.4f}" for n, v in bl.items())
            + f"; logistic C {t['logistic']['setting']} {t['logistic']['calibration']} (k {t['logistic']['shrink_k']})"
            + f", lightgbm {t['lightgbm']['calibration']} (k {t['lightgbm']['shrink_k']})"
            + f"; vs best baseline ({s['best_baseline']}) {s['vs_baselines'][s['best_baseline']]['mean']} "
            + f"{s['vs_baselines'][s['best_baseline']]['interval']}, beats it: {s['cv_beats_best_baseline']}"
            + f"; {s['champion_in_words']}; spread {s['champion_spread']}"
            + (f"; {s['no_model_note']}" if s.get("no_model") else "")
            + (f"; {TOO_FLAT}" if s.get("too_flat") else "")
        )
    return lines

# ---------------------------------------------------------------------------
# Step 4: the walk-forward on 2022-2024, once per pre-commit (reading 47)


def wf_folds(s: Series, frame: disc.Frame, snapshot: str) -> tuple[list[Fold], list[Fold]]:
    """The walk-forward folds exactly as the pre-commit derived them (years from the calendar and
    pre-market coverage, never from labels)."""
    last_wf = WALK_FORWARD_YEARS[-1]
    eligible = disc.coverage_years(frame) if snapshot == "preopen" else set(range(FIRST_YEAR, last_wf + 1))
    wf_have = sorted(y for y in range(FIRST_YEAR, last_wf + 1) if y in eligible)
    wf_ok = flags_allowed(eligible, set(wf_have))
    return (folds(wf_have, WALK_FORWARD_YEARS, last=last_wf),
            folds(wf_have, WALK_FORWARD_YEARS, flags_ok=wf_ok, last=last_wf))


def check_inputs(pc: dict[str, Any], data: disc.Data, stage2: dict[str, Any], stage3: dict[str, Any], pc_sha: str) -> None:
    """Step 4 refuses to run unless the pre-commit, the code, the feature files, discovery's stage 2
    and its stage 3 (run under this pre-commit) all agree."""
    check_walk_forward(pc)  # model version, every setting and every walk-forward rule
    if pc.get("inputs") != data.inputs:
        raise SystemExit("the feature files differ from the pre-commit's; a change is a new version, not a re-run")
    if pc.get("discovery_version") != disc.DISCOVERY_VERSION or pc.get("discovery_stage2_sha256") != stage2.get("stage2_sha256"):
        raise SystemExit("discovery's version or stage-2 hash differs from the pre-commit's")
    if stage3.get("precommit_sha256") != pc_sha or stage3.get("stage2_sha256") != pc["discovery_stage2_sha256"]:
        raise SystemExit("discovery's stage 3 was not run under this pre-commit; run `ml-outlook validate --precommit` first")


def established_setups(stage3: dict[str, Any], key: str, frame: disc.Frame, rows: np.ndarray) -> np.ndarray:
    """+1 / -1 on the rows where an up / down rule established by stage 3 fires, 0 where none (or
    rules of both directions) fire: the setups of the tiers (reading 9)."""
    up = np.zeros(len(rows), bool)
    down = np.zeros(len(rows), bool)
    for rec in stage3["result"]["targets"].get(key, {}).get("stage3_rules", []):
        if (rec.get("validate") or {}).get("established"):
            fired = disc.rule_flags(frame, rec["conditions"])[rows] > 0
            if rec.get("direction") == "down":
                down |= fired
            else:
                up |= fired
    return np.where(up & ~down, 1.0, np.where(down & ~up, -1.0, 0.0))


TIERS_WITH_SETUPS_NOTE = "in-sample: the setups were established by stage 3 on these same 2022-2024 days"


def calibrated_days(o: OOS, fs: list[Fold], method: str, k: float) -> dict[str, Any]:
    """``calibrated`` with what step 4 stores per day and per year: the raw and calibrated
    probability, the calibrator in force (fitted / identity / flat), whether the range guard capped
    the day, and each year's calibrator (for the replay)."""
    cols: dict[str, list[np.ndarray]] = {"raw": [], "p": [], "y": [], "rows": [], "kind": [], "capped": []}
    calibrators: dict[int, dict[str, Any]] = {}
    for f in fs:
        c = fit_calibrator(method, np.concatenate([o.p[u] for u in f.calibrate]), np.concatenate([o.y[u] for u in f.calibrate]),
                           o.base.get(f.validate))
        raw = o.p[f.validate]
        q = _calibrate(c, raw)
        lo, hi = c.get("range", [0.0, 1.0])
        n = len(raw)
        cols["raw"].append(raw)
        cols["p"].append(apply_calibrator(c, raw, k))
        cols["y"].append(o.y[f.validate])
        cols["rows"].append(o.rows[f.validate])
        cols["kind"].append(np.full(n, "identity" if c.get("identity") else "flat" if "flat" in c else "fitted", dtype=object))
        cols["capped"].append((q < lo - CALIBRATION_RANGE_MARGIN - 1e-12) | (q > hi + CALIBRATION_RANGE_MARGIN + 1e-12))
        calibrators[f.validate] = c
    out: dict[str, Any] = {k_: np.concatenate(v) if v else np.zeros(0) for k_, v in cols.items()}
    out["calibrators"] = calibrators
    return out


def day_tiers(p: np.ndarray, setups: np.ndarray) -> np.ndarray:
    """Each day's tier as ``tiers`` counts it with the established setups."""
    t = tier_of(p)
    mixed = (setups != 0) & (np.sign(p - 0.5) == -setups)
    return np.where(mixed, "mixed", np.where(setups != 0, "strong", t))


@dataclass
class Prepared:
    """One series, checked against the pre-commit before anything is logged."""

    key: str
    index: str
    snapshot: str
    s: Series
    frame: disc.Frame
    wf: list[Fold]
    wff: list[Fold]
    ps: dict[str, Any]
    cv_parity: float


def prepare(data: disc.Data, pc: dict[str, Any], pc_sha: str, stage2: dict[str, Any], stage3: dict[str, Any],
            flags_for: Callable[[int, str], list[list[dict[str, Any]]]], keys: list[str] | None = None, *,
            check: Callable[[], None] | None = None,
            build: Callable[[disc.Data, str, str, str, dict[str, Any]], Series] | None = None) -> list[Prepared]:
    """Every check of step 4, for every series, before the ledger's start line: the pre-commit's
    version, settings, walk-forward rules, inputs and discovery hashes (``check_inputs``), and per
    series its columns, its walk-forward folds and the champion's CV log loss (parity, 1e-6).
    ``check`` and ``build`` default to this version's (outlook-model 4 passes its own: its checks,
    and each series' columns as its pre-commit entry names them)."""
    if check is None:
        check_inputs(pc, data, stage2, stage3, pc_sha)
    else:
        check()
    if build is None:
        def build(dd: disc.Data, index: str, label: str, snapshot: str, _ps: dict[str, Any]) -> Series:
            return build_series(dd, index, label, snapshot)
    sealed = disc.seal(data, disc.HOLDOUT_FROM)
    cv_sealed = disc.seal(data)
    out = []
    for index, label, snapshot in disc.TARGETS:
        key = f"{index}-{label}-{snapshot}"
        if keys is not None and key not in keys:
            continue
        ps = pc["series"].get(key)
        if ps is None or "skipped" in ps:
            continue
        frame = sealed.frames[index]
        s = build(sealed, index, label, snapshot, ps)
        if s.columns != ps["columns"]:
            raise SystemExit(f"{key}: the model's columns differ from the pre-commit's")
        wf, wff = wf_folds(s, frame, snapshot)
        mine = {"main": {f.validate: list(f.calibrate) for f in wf}, "flags": {f.validate: list(f.calibrate) for f in wff},
                "fit": {f.validate: list(f.fit) for f in wf}}
        if canonical(mine) != canonical(ps["calibration_years"]["walk_forward"]):
            raise SystemExit(f"{key}: the walk-forward folds differ from the pre-commit's")
        # Parity: this code reproduces the pre-commit's CV log loss of the champion (labels through 2021 only).
        champ = ps["champion"]
        kind, flagged = champ.split("+")[0], champ.endswith("+flags")
        t = ps["types"][kind]
        k = t["shrink_k"] if t["shrink_k"] is not None else 1.0
        cs = build(cv_sealed, index, label, snapshot, ps)
        have = {int(v) for v in cs.years.tolist()}
        eligible = disc.coverage_years(frame) if snapshot == "preopen" else set(range(FIRST_YEAR, WALK_FORWARD_YEARS[-1] + 1))
        cv_f = [f for f in (folds(have, flags_ok=flags_allowed(eligible, have)) if flagged else folds(have))
                if f.validate in ps["champion_folds"]]
        cv_flag = (lambda c, key=key, cs=cs, frame=frame: flag_matrix(frame, cs.rows, flags_for(c, key))) if flagged else None
        cv_ll = log_loss(*calibrated(oos_predictions(cs, needed_years(cv_f), kind, t["setting"], cv_flag), cv_f, t["calibration"], k)[:2])
        if abs(cv_ll - ps["cv_log_loss"][champ]) > 1e-6:
            raise SystemExit(f"{key}: this code gives CV log loss {cv_ll:.6f} for the champion, the pre-commit {ps['cv_log_loss'][champ]:.6f}")
        out.append(Prepared(key, index, snapshot, s, frame, wf, wff, ps, cv_ll))
    return out


def flag_source(data: disc.Data, pc: dict[str, Any], beam: int) -> Callable[[int, str], list[list[dict[str, Any]]]]:
    """The flags confirmed in year c: the pre-commit's named list for 2021, else the nested search
    (which empties every label after c itself)."""
    sealed = disc.seal(data, disc.HOLDOUT_FROM)
    cache: dict[int, dict[str, list[list[dict[str, Any]]]]] = {}

    def flags_for(c: int, key: str) -> list[list[dict[str, Any]]]:
        if c == LAST_CV_YEAR:
            return pc["series"][key]["walk_forward_2022_flags"]
        if c not in cache:
            t0 = time.time()
            cache[c] = nested_flags(sealed, c, beam)
            emit(event="nested_flags", confirm_year=c, seconds=round(time.time() - t0, 1))
        return cache[c].get(key, [])

    return flags_for


DAY_COLUMNS = ("date", "year", "series", "candidate", "label_return", "y", "raw_p", "p", "base_p", "yesterday_p", "vix_p",
               "premarket_p", "calibrator", "range_capped", "tier", "setup", "flags_fired")
#: The baselines stored per day (outlook-model 4 adds ``("afterhours", "afterhours_p")``).
DAY_BASELINES = (("base", "base_p"), ("yesterday", "yesterday_p"), ("vix", "vix_p"), ("premarket", "premarket_p"))


def walk_forward(data: disc.Data, pc: dict[str, Any], pc_sha: str, stage2: dict[str, Any], stage3: dict[str, Any],
                 beam: int = disc.BEAM, keys: list[str] | None = None,
                 prepared: list[Prepared] | None = None, *, section8_rules: dict[str, Any] | None = None,
                 day_baselines: tuple[tuple[str, str], ...] = DAY_BASELINES,
                 ) -> tuple[dict[str, Any], dict[str, list[Any]], dict[str, Any]]:
    """Section 8 on 2022-2024 for every series' champion and shadows, with nothing chosen here:
    settings, calibration, k, champion, folds and flags rules all come from the pre-commit. Returns
    the result document, the daily rows (one per day x series x candidate) and the fitted models
    and calibrators of each scored year. Nothing is printed per series but its key and time.
    ``section8_rules`` (section 8's pass bar) and ``day_baselines`` default to this version's; outlook-model 4
    passes its own (``prepared`` then comes from its own checks)."""
    flags_for = flag_source(data, pc, beam)
    if prepared is None:
        prepared = prepare(data, pc, pc_sha, stage2, stage3, flags_for, keys)
    out: dict[str, Any] = {}
    columns = day_columns(day_baselines)
    days_out: dict[str, list[Any]] = {c: [] for c in columns}
    models: dict[str, Any] = {}
    for pr in prepared:
        t0 = time.time()
        s, frame, ps, key = pr.s, pr.frame, pr.ps, pr.key
        label_ret = np.asarray(frame.labels[s.label], float)

        def flag_x(c: int, key=key, s=s, frame=frame) -> np.ndarray | None:
            return flag_matrix(frame, s.rows, flags_for(c, key))

        series: dict[str, Any] = {"champion": ps["champion"], "shadow": ps["shadow"], "cv_parity": _r(pr.cv_parity, 6), "candidates": {}}
        models[key] = {}
        for name in [ps["champion"], *ps["shadow"]]:
            kind, flagged = name.split("+")[0], name.endswith("+flags")
            t = ps["types"][kind]
            k = t["shrink_k"] if t["shrink_k"] is not None else 1.0
            fsel = pr.wff if flagged else pr.wf
            o = oos_predictions(s, needed_years(fsel), kind, t["setting"], flag_x if flagged else None,
                                last=WALK_FORWARD_YEARS[-1], keep=tuple(f.validate for f in fsel))
            cd = calibrated_days(o, fsel, t["calibration"], k)
            p, y, rows = cd["p"], cd["y"], cd["rows"].astype(int)
            base: dict[str, list[np.ndarray]] = {}
            for f in fsel:
                for b, v in baselines(s, train_rows(s, f.fit), np.flatnonzero(s.years == f.validate)).items():
                    base.setdefault(b, []).append(v)
            bp = {b: np.concatenate(v) for b, v in base.items()}
            setups = established_setups(stage3, key, frame, s.rows[rows])
            days = s.days[rows]
            s8 = section8(p, y, days, bp, setups, section8_rules)
            s8["tiers_with_setups_note"] = TIERS_WITH_SETUPS_NOTE
            yrs = s.years[rows]
            fl = {f.validate - 1: flags_for(f.validate - 1, key) for f in fsel} if flagged else None
            series["candidates"][name] = {
                "section8": s8,
                "log_loss_by_year": {int(u): _r(log_loss(p[yrs == u], y[yrs == u]), 6) for u in WALK_FORWARD_YEARS if (yrs == u).any()},
                "vs_baselines": {b: compare(p, v, y, days) for b, v in bp.items()},
                "calibration_guards": guards_hit(o, fsel, t["calibration"]),
                "columns_used_by_year": {u: o.used[u] for u in sorted(o.used) if u in WALK_FORWARD_YEARS},
                "flags_by_confirm_year": fl,
            }
            models[key][name] = {int(f.validate): {"model": o.models[f.validate], "calibrator": cd["calibrators"][f.validate],
                                                    "k": k if t["calibration"] == "platt_shrink" else 1.0,
                                                    "flags": fl[f.validate - 1] if fl else None} for f in fsel}
            fired = [""] * len(rows)
            if flagged:
                for j, f in enumerate(fsel):
                    m = yrs == f.validate
                    rules = fl[f.validate - 1]
                    if rules:
                        F = np.column_stack([disc.rule_flags(frame, r)[s.rows[rows[m]]] for r in rules]) > 0
                        idx = np.flatnonzero(m)
                        for i, row in zip(idx, F):
                            fired[i] = ",".join(str(a) for a in np.flatnonzero(row))
            tier = day_tiers(clip(p), setups)
            n = len(rows)
            days_out["date"] += list(days)
            days_out["year"] += [int(v) for v in yrs]
            days_out["series"] += [key] * n
            days_out["candidate"] += [name] * n
            days_out["label_return"] += [float(v) for v in label_ret[s.rows[rows]]]
            days_out["y"] += [int(v) for v in y]
            days_out["raw_p"] += [float(v) for v in cd["raw"]]
            days_out["p"] += [float(v) for v in p]
            for b, col in day_baselines:
                days_out[col] += [float(v) for v in bp[b]] if b in bp else [None] * n
            days_out["calibrator"] += [str(v) for v in cd["kind"]]
            days_out["range_capped"] += [bool(v) for v in cd["capped"]]
            days_out["tier"] += [str(v) for v in tier]
            days_out["setup"] += [int(v) for v in setups]
            days_out["flags_fired"] += fired if flagged else [None] * n
        c8 = series["candidates"][ps["champion"]]["section8"]
        series["passed"] = c8["passed"]
        series["checks"] = c8["checks"]
        out[key] = series
        emit(event="walk_forward", key=key, seconds=round(time.time() - t0, 1))  # no result before the files are saved
    doc = {"model_version": MODEL_VERSION, "precommit_sha256": pc_sha, "precommit_code_commit": pc.get("code_commit"),
           "inputs": data.inputs, "discovery_stage2_sha256": pc["discovery_stage2_sha256"], "years": list(WALK_FORWARD_YEARS),
           "section8": SECTION8, "tiers_with_setups_note": TIERS_WITH_SETUPS_NOTE, "series": out}
    return doc, days_out, models


def day_columns(day_baselines: tuple[tuple[str, str], ...] = DAY_BASELINES) -> tuple[str, ...]:
    """The daily file's columns: this version's, with any further baseline columns after premarket_p."""
    extra = tuple(col for _b, col in day_baselines if col not in DAY_COLUMNS)
    at = DAY_COLUMNS.index("premarket_p") + 1
    return DAY_COLUMNS[:at] + extra + DAY_COLUMNS[at:]


def days_table(days: dict[str, list[Any]]):
    """The daily rows as an Arrow table with fixed types, sorted by series, candidate, date."""
    import pyarrow as pa

    types = {"date": pa.date32(), "year": pa.int16(), "series": pa.string(), "candidate": pa.string(), "y": pa.int8(),
             "calibrator": pa.string(), "range_capped": pa.bool_(), "tier": pa.string(), "setup": pa.int8(), "flags_fired": pa.string()}
    names = list(days)  # in the order ``walk_forward`` made them (``day_columns``)
    schema = pa.schema([(c, types.get(c, pa.float64())) for c in names])
    n = len(days["date"])
    order = sorted(range(n), key=lambda i: (days["series"][i], days["candidate"][i], days["date"][i]))
    cols = {c: [days[c][i] for i in order] for c in names}
    cols["date"] = [np.datetime64(d, "D").astype(object) for d in cols["date"]]
    return pa.table(cols, schema=schema)


def write_parquet(table: Any, path: Path) -> bytes:
    """Deterministic bytes: fixed schema and row order, no pandas metadata, one row group."""
    import io

    import pyarrow.parquet as pq

    buf = io.BytesIO()
    pq.write_table(table, buf, compression="zstd", row_group_size=max(len(table), 1), write_statistics=False,
                   store_schema=False)
    body = buf.getvalue()
    path.write_bytes(body)
    return body


def wf_outputs(out_dir: Path, pc_sha: str) -> dict[str, Path]:
    tag = pc_sha[:12]
    return {"result": out_dir / f"walk_forward-{tag}.json", "days": out_dir / f"walk_forward_days-{tag}.parquet",
            "models": out_dir / f"walk_forward_models-{tag}.json"}


def wf_ledger_start(path: Path, pc_sha: str, code: str, outputs: dict[str, Path] | None = None) -> int:
    """Log a walk-forward start; refuse when a walk-forward result exists in this model version, or
    any of its output files does (a crash between the files and the result line), since it runs
    once and a change is a new version. Returns the earlier starts that crashed before any file."""
    for p in (outputs or {}).values():
        if p.exists():
            raise SystemExit(f"{p.name} exists already: the walk-forward already ran; a change is a new version, not a re-run")
    rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()] if path.exists() else []
    if any(r.get("event") == "result" for r in rows):
        done = next(r for r in rows if r.get("event") == "result")
        raise SystemExit(f"the walk-forward already ran under pre-commit {str(done.get('precommit_sha256'))[:12]}; "
                         "a change is a new version, not a re-run")
    earlier = sum(r.get("event") == "start" and r.get("precommit_sha256") == pc_sha for r in rows)
    log(path, {"event": "start", "precommit_sha256": pc_sha, "code_commit": code, "restart": earlier})
    return earlier


def wf_summary(doc: dict[str, Any]) -> list[str]:
    lines = []
    for key, s in doc["series"].items():
        if "skipped" in s:
            lines.append(f"  {key}: skipped")
            continue
        c8 = s["candidates"][s["champion"]]["section8"]
        failed = [k for k, v in c8["checks"].items() if not v]
        lines.append(f"  {key}: champion {s['champion']}; log loss {c8['log_loss']} vs " + ", ".join(f"{b} {v}" for b, v in c8["baseline_log_loss"].items())
                     + f"; Brier skill {c8['brier_skill']} (DM t {c8['dm_t']}); section 8 " + ("PASSED" if c8["passed"] else "failed: " + ", ".join(failed)))
    return lines



def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_model")
    p.add_argument("stage", choices=("precommit", "walkforward"))
    p.add_argument("--home", required=True)
    p.add_argument("--beam", type=int, default=disc.BEAM)
    p.add_argument("--precommit", help="walkforward: the pre-commit file")
    a = p.parse_args(argv)
    # Load LightGBM before anything is logged: on the Mac its first load restarts the process.
    from lab.model import lightgbm

    lightgbm()
    home = Path(a.home)
    feature_dir = ol.outlook_dir(home) / "features" / "v1"
    out_dir = model_dir(home)
    out_dir.mkdir(parents=True, exist_ok=True)
    ledger = out_dir / "precommit_ledger.jsonl"
    code = code_commit(Path(__file__).resolve().parent.parent)
    if not code[1]:
        raise SystemExit(f"the trainer's files differ from commit {code[0][:12]}; a pre-commit names a clean commit")
    t0 = time.time()
    data = disc.load(feature_dir)
    stage2 = json.loads((disc.discovery_dir(home) / "stage2.json").read_text())
    if a.stage == "walkforward":
        if not a.precommit:
            raise SystemExit("walkforward needs --precommit")
        pc_bytes = Path(a.precommit).read_bytes()
        pc_sha = hashlib.sha256(pc_bytes).hexdigest()
        pc = json.loads(pc_bytes)
        stage3_path = disc.discovery_dir(home) / "stage3.json"
        if not stage3_path.exists():
            raise SystemExit("discovery's stage 3 has not run; run `ml-outlook validate --precommit` first")
        stage3 = json.loads(stage3_path.read_text())
        outputs = wf_outputs(out_dir, pc_sha)
        flags_for = flag_source(data, pc, a.beam)
        # Every check, for every series, before the start line: a refused run leaves no mark.
        prepared = prepare(data, pc, pc_sha, stage2, stage3, flags_for)
        wf_ledger = out_dir / "walk_forward_ledger.jsonl"
        wf_ledger_start(wf_ledger, pc_sha, code[0], outputs)
        doc, days, models = walk_forward(data, pc, pc_sha, stage2, stage3, a.beam, prepared=prepared)
        doc["code_commit"] = code[0]
        # Written under temporary names and renamed together, then the result line; nothing is
        # printed before both.
        shas = {}
        tmp = {n: p.with_name(f".tmp-{p.name}") for n, p in outputs.items()}
        body = json.dumps(doc, indent=1, sort_keys=True, default=_plain).encode()
        tmp["result"].write_bytes(body)
        shas["walk_forward_sha256"] = hashlib.sha256(body).hexdigest()
        shas["days_sha256"] = hashlib.sha256(write_parquet(days_table(days), tmp["days"])).hexdigest()
        mbody = json.dumps(models, sort_keys=True, default=_plain).encode()
        tmp["models"].write_bytes(mbody)
        shas["models_sha256"] = hashlib.sha256(mbody).hexdigest()
        for n, p in outputs.items():
            tmp[n].rename(p)
        log(wf_ledger, {"event": "result", "precommit_sha256": pc_sha, **shas, "files": {n: p.name for n, p in outputs.items()},
                        "seconds": round(time.time() - t0)})
        print(f"Walk-forward 2022-2024 under pre-commit {pc_sha[:12]} ({MODEL_VERSION}; code {code[0][:12]}); sha256 {shas['walk_forward_sha256']}")
        print(f"daily rows {shas['days_sha256']}; models {shas['models_sha256']}")
        print("\n".join(wf_summary(doc)))
        print(f"{time.time() - t0:.0f} s; written to {out_dir}")
        return 0
    log(ledger, {"event": "start", "code_commit": code[0], "inputs": data.inputs, "discovery_stage2_sha256": stage2.get("stage2_sha256")})
    pc, report = precommit(data, stage2, code, a.beam)
    path, sha = write(out_dir, pc, report)
    log(ledger, {"event": "result", "precommit_sha256": sha, "file": path.name, "seconds": round(time.time() - t0)})
    print(f"Pre-commit {sha} ({MODEL_VERSION}; code {code[0][:12]}; labels through {LAST_CV_YEAR} only)")
    print("\n".join(summary(pc)))
    print(f"{time.time() - t0:.0f} s; written to {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
