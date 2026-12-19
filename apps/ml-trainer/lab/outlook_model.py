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
   discovery's own capped procedure rerun inside each fold's training years (reading 42);
4. the champion: lowest pooled nested-CV log loss of the four (logistic or LightGBM, without or
   with flags) on the folds all four are scored on; the other three run in shadow.

It writes the pre-commit (``precommit-<sha12>.json``: the settings, the code commit, the feature
and history hashes, the discovery stage-2 hash, and the choices per series; its content depends
only on these, so a rerun on the same inputs gives the same hash) and the CV report beside it,
and logs every start and result in ``precommit_ledger.jsonl``. Nothing here reads 2022 on: the
walk-forward (step 4) and discovery's stage 3 each run once per pre-commit, in their own PRs.

Folds: a validation year V is scored by a model fitted on the years up to V-1 (model "b") and
calibrated on V-1 with the predictions of the same settings fitted up to V-2 (model "a"), so the
calibrator only sees out-of-sample predictions and the model scoring V still learns from V-1.
The last session before each scored block is purged from its training rows (1-day purge); the
expanding window has no training day after a scored day, so the 5-day embargo cuts nothing.
Validation years are 2018-2021 (2017 has no year before it to fit a model "a" on); the flag
variant needs a discovery year and a confirm year inside model "a"'s years, so it is scored on
2019-2021, and the champion is chosen on those three.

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
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from lab import outlook as ol
from lab import outlook_discovery as disc
from lab.outlook_live import P_RANGE, YESTERDAY_STEP, logistic_fit

MODEL_VERSION = "outlook-model 1"
VERSION_DIR = "v1"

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
TAIL_HI, TAIL_LO = 0.65, 0.35
TAIL_MIN_DAYS = 20
TAIL_TOLERANCE = 0.10
TIE = 0.0005  # log loss within this of the best counts as a tie
SEED = 2021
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


def model_columns(columns: dict[str, tuple[str, str]], snapshot: str) -> list[str]:
    """The columns a model of ``snapshot`` reads, in the manifest's order: its families, chosen by
    the column's snapshot tag (an evening model never reads a pre-open column), never a ``label_``
    column, never the confirmed or shifted earnings variants."""
    fams = MODEL_FAMILIES[snapshot]
    ok_snap = ("close",) if snapshot == "close" else ("close", "preopen")
    return [
        n for n, (f, s) in columns.items()
        if f in fams and s in ok_snap and not n.startswith("label_") and n not in disc.LEFT_OUT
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


def build_series(data: disc.Data, index: str, label: str, snapshot: str, variant: str = "") -> Series:
    """One model's rows: sessions from 2016 with a label; pre-open models only in the years with
    pre-market coverage (reading 4)."""
    frame = data.frames[index]
    yrs = frame.years
    y = frame.labels[label]
    ok = (np.arange(len(yrs)) >= frame.history_rows) & (yrs >= FIRST_YEAR) & np.isfinite(y)
    if snapshot == "preopen":
        ok &= np.isin(yrs, sorted(disc.coverage_years(frame)))
    rows = np.flatnonzero(ok)
    cols = model_columns(data.columns, snapshot)
    raw = {k: np.asarray(frame.X[k], float)[rows] if k in frame.X else np.full(len(rows), np.nan)
           for k in ("own_ret_1", "vol_vix", "vol_vix_chg_1", "pre_move")}
    return Series(f"{index}-{label}-{snapshot}", index, label, snapshot, rows, frame.days[rows], yrs[rows],
                  (y[rows] > 0).astype(float), cols, matrix(frame, rows, cols, variant), raw)


# ---------------------------------------------------------------------------
# Folds


@dataclass(frozen=True)
class Fold:
    validate: int
    calibrate: int
    fit_a: tuple[int, ...]  # model "a": predicts the calibration year
    fit_b: tuple[int, ...]  # model "b": scores the validation year

    def as_dict(self) -> dict[str, Any]:
        return {"validate": self.validate, "calibrate": self.calibrate, "fit_a": list(self.fit_a), "fit_b": list(self.fit_b)}


def folds(years: set[int] | list[int], cv_years: tuple[int, ...] = CV_YEARS) -> list[Fold]:
    have = sorted({int(y) for y in years if y <= LAST_CV_YEAR})
    out = []
    for v in cv_years:
        a = tuple(y for y in have if y <= v - 2)
        if v in have and v - 1 in have and a:
            out.append(Fold(v, v - 1, a, tuple(y for y in have if y <= v - 1)))
    return out


def flag_folds(fs: list[Fold], eligible_discover: Callable[[int], bool]) -> list[Fold]:
    """Folds where both nested flag searches have a discovery year (2016 on, before the confirm
    year) inside the fit's years: confirm V-2 for model "a", V-1 for model "b"."""
    return [f for f in fs if f.validate - 2 >= FIRST_FLAG_CONFIRM and eligible_discover(f.validate - 2)]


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
    return Linear(keep, med, flagged, mean, sd, est.coef_[0].copy(), float(est.intercept_[0]))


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


def fit_calibrator(method: str, p: np.ndarray, y: np.ndarray) -> dict[str, Any]:
    """A calibrator fitted on the calibration year's out-of-sample probabilities (stored plainly)."""
    x = logit(p)
    yb = [bool(v) for v in y]
    if method == "platt_shrink":
        return {"method": method, **logistic_fit([[v] for v in x], yb)}
    if method == "spline":
        knots = np.quantile(x, SPLINE_KNOTS)
        if np.all(np.diff(knots) > 1e-9):
            return {"method": method, "knots": knots.tolist(), **logistic_fit(rcs_basis(x, knots).tolist(), yb)}
        return {"method": method, "knots": None, **logistic_fit([[v] for v in x], yb)}
    from sklearn.isotonic import IsotonicRegression

    iso = IsotonicRegression(y_min=0.0, y_max=1.0, out_of_bounds="clip").fit(np.asarray(p, float), np.asarray(y, float))
    return {"method": method, "x": iso.X_thresholds_.tolist(), "y": iso.y_thresholds_.tolist()}


def apply_calibrator(c: dict[str, Any], p: np.ndarray, k: float = 1.0) -> np.ndarray:
    x = logit(p)
    if c["method"] == "platt_shrink":
        q = _lp(c, x[:, None])
        return clip(0.5 + k * (q - 0.5))
    if c["method"] == "spline":
        return clip(_lp(c, rcs_basis(x, np.asarray(c["knots"])) if c["knots"] is not None else x[:, None]))
    return clip(np.interp(np.asarray(p, float), c["x"], c["y"]))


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


def tails(p: np.ndarray, y: np.ndarray) -> dict[str, Any]:
    """The >= 65% and <= 35% days: a tail counts with at least 20 days and then passes when its up
    rate is within 10 points of its mean probability (section 8's tail rule, on CV days)."""
    out = {}
    for name, sel in (("high", p >= TAIL_HI), ("low", p <= TAIL_LO)):
        n = int(sel.sum())
        mp = float(p[sel].mean()) if n else None
        rate = float(y[sel].mean()) if n else None
        gap = (rate - mp) if n else None
        out[name] = {"days": n, "mean_p": _r(mp), "up_rate": _r(rate), "gap": _r(gap), "counted": n >= TAIL_MIN_DAYS,
                     "ok": (n < TAIL_MIN_DAYS) or abs(gap) <= TAIL_TOLERANCE}
    return out


def buckets(p: np.ndarray, y: np.ndarray) -> list[dict[str, Any]]:
    out = []
    for lo in np.round(np.arange(0.0, 1.0, 0.1), 1):
        sel = (p >= lo) & (p < lo + 0.1) if lo < 0.9 else p >= lo
        n = int(sel.sum())
        if n:
            out.append({"from": float(lo), "days": n, "mean_p": _r(float(p[sel].mean())), "up_rate": _r(float(y[sel].mean()))})
    return out


def tier_of(p: np.ndarray) -> np.ndarray:
    """Section 10a's tiers from the probability alone (no established setup exists before stage 3)."""
    return np.where((p >= TAIL_HI) | (p <= TAIL_LO), "strong", np.where((p >= 0.55) | (p <= 0.45), "lean", "no_edge"))


def tiers(p: np.ndarray, y: np.ndarray) -> dict[str, Any]:
    t = tier_of(p)
    out = {}
    for name in ("strong", "lean", "no_edge"):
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
    return {k: clip(v) for k, v in out.items()}


# ---------------------------------------------------------------------------
# Cross-validation


@dataclass
class FoldPred:
    fold: Fold
    cal_p: np.ndarray
    cal_y: np.ndarray
    val_p: np.ndarray
    val_y: np.ndarray
    val_rows: np.ndarray  # positions in the series


def _with_flags(s: Series, flag_X: np.ndarray | None) -> np.ndarray:
    return s.X if flag_X is None else np.c_[s.X, flag_X]


def fold_predictions(s: Series, fs: list[Fold], kind: str, h: Any,
                     flags: Callable[[int], np.ndarray | None] | None = None) -> list[FoldPred]:
    """Raw (uncalibrated) probabilities per fold. ``flags(confirm_year)`` gives the flag columns
    chosen by the nested search confirmed in that year (model "a": V-2, model "b": V-1)."""
    out = []
    for f in fs:
        Xa = _with_flags(s, flags(f.validate - 2) if flags else None)
        Xb = _with_flags(s, flags(f.validate - 1) if flags else None)
        ra, rb = train_rows(s, f.fit_a), train_rows(s, f.fit_b)
        rc, rv = np.flatnonzero(s.years == f.calibrate), np.flatnonzero(s.years == f.validate)
        ma = fit_model(kind, Xa[ra], s.y[ra], h)
        mb = fit_model(kind, Xb[rb], s.y[rb], h)
        out.append(FoldPred(f, ma.p(Xa[rc]), s.y[rc], mb.p(Xb[rv]), s.y[rv], rv))
    return out


def calibrated(preds: list[FoldPred], method: str, k: float = 1.0) -> tuple[np.ndarray, np.ndarray]:
    ps, ys = [], []
    for fp in preds:
        c = fit_calibrator(method, fp.cal_p, fp.cal_y)
        ps.append(apply_calibrator(c, fp.val_p, k))
        ys.append(fp.val_y)
    return (np.concatenate(ps), np.concatenate(ys)) if ps else (np.zeros(0), np.zeros(0))


def pick(values: list[float], tie: float = TIE) -> int:
    """The first (simplest) entry within ``tie`` of the lowest value."""
    v = np.asarray(values, float)
    best = np.nanmin(v)
    return int(np.flatnonzero(v <= best + tie)[0])


def choose_shrink(preds: list[FoldPred]) -> tuple[float, list[float]]:
    """k for Platt + shrink: the lowest pooled CV log loss over the grid; a tie goes to the larger k
    (less shrink), so a shrink is never what flattens the tails without a gain."""
    lls = [log_loss(*calibrated(preds, "platt_shrink", k)) for k in SHRINK_GRID]
    v = np.asarray(lls)
    best = v.min()
    i = int(np.flatnonzero(v <= best + 1e-9)[-1])
    return SHRINK_GRID[i], [round(x, 6) for x in lls]


def choose_calibration(results: dict[str, dict[str, Any]]) -> tuple[str, str]:
    """Condition 3 of the owner's go: methods whose counted tails (>= 20 days at >= 65% or <= 35%)
    are all within 10 points come first; among them the lowest pooled CV log loss wins, a tie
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
    why = "tails within 10 points" if ok else "no method kept its counted tails within 10 points: log loss alone"
    return choice, why


def grid_for(kind: str) -> tuple[Any, ...]:
    return C_GRID if kind == "logistic" else LGBM_GRID


def candidate(s: Series, fs: list[Fold], kind: str, h: Any, method: str, k: float, flags=None) -> dict[str, Any]:
    preds = fold_predictions(s, fs, kind, h, flags)
    p, y = calibrated(preds, method, k)
    return {"p": p, "y": y, "rows": np.concatenate([fp.val_rows for fp in preds]) if preds else np.zeros(0, int),
            "by_fold": {fp.fold.validate: score(calibrated([fp], method, k)[0], fp.val_y, full=False) for fp in preds}}


def cv_series(s: Series, fs: list[Fold], ffs: list[Fold], flags: Callable[[int], np.ndarray | None] | None,
              variants: dict[str, Series] | None = None) -> dict[str, Any]:
    """Everything chosen for one series, with the numbers behind each choice."""
    out: dict[str, Any] = {"key": s.key, "rows": len(s.y), "columns": s.columns,
                           "folds": [f.as_dict() for f in fs], "flag_folds": [f.validate for f in ffs],
                           "years": sorted({int(v) for v in s.years if v <= LAST_CV_YEAR})}
    if not fs:
        out["skipped"] = "no fold: too few years with labels (pre-open: with pre-market coverage)"
        return out
    types: dict[str, Any] = {}
    for kind in MODEL_TYPES:
        grid = grid_for(kind)
        grid_ll = [log_loss(*calibrated(fold_predictions(s, fs, kind, h), "platt_shrink")) for h in grid]
        h = grid[pick(grid_ll)]
        preds = fold_predictions(s, fs, kind, h)
        k, k_ll = choose_shrink(preds)
        res = {}
        for m in CALIBRATIONS:
            p, y = calibrated(preds, m, k if m == "platt_shrink" else 1.0)
            res[m] = score(p, y)
        method, why = choose_calibration(res)
        types[kind] = {"setting": h, "grid": [{"setting": g, "log_loss": _r(v, 6)} for g, v in zip(grid, grid_ll)],
                       "shrink_k": k, "shrink_grid_log_loss": k_ll, "calibration": method, "calibration_rule": why,
                       "calibrations": res}
        if variants and s.snapshot == "preopen":
            types[kind]["earnings_variants"] = {
                (v or "all rows"): score(*calibrated(fold_predictions(vs, fs, kind, h), method, k if method == "platt_shrink" else 1.0), full=False)
                for v, vs in variants.items()
            }
    out["types"] = types
    # Baselines on the same validation rows.
    bl: dict[str, list[np.ndarray]] = {}
    for f in fs:
        rv = np.flatnonzero(s.years == f.validate)
        for name, p in baselines(s, train_rows(s, f.fit_b), rv).items():
            bl.setdefault(name, []).append(p)
    yv = np.concatenate([s.y[s.years == f.validate] for f in fs])
    out["baselines"] = {name: score(np.concatenate(ps), yv, full=False) for name, ps in bl.items()}
    # The four candidates on the folds all four are scored on (reading 42), then the champion.
    cands = [(kind, False) for kind in MODEL_TYPES] + [(kind, True) for kind in MODEL_TYPES]
    common = ffs if (ffs and flags is not None) else fs
    out["champion_folds"] = [f.validate for f in common]
    scored = {}
    for kind, with_flags in cands:
        if with_flags and not (ffs and flags is not None):
            continue
        t = types[kind]
        k = t["shrink_k"] if t["calibration"] == "platt_shrink" else 1.0
        c = candidate(s, common, kind, t["setting"], t["calibration"], k, flags if with_flags else None)
        name = f"{kind}{'+flags' if with_flags else ''}"
        scored[name] = {"score": score(c["p"], c["y"]), "by_fold": c["by_fold"]}
    out["candidates"] = scored
    bl_common: dict[str, list[np.ndarray]] = {}
    for f in common:
        rv = np.flatnonzero(s.years == f.validate)
        for name, p in baselines(s, train_rows(s, f.fit_b), rv).items():
            bl_common.setdefault(name, []).append(p)
    yc = np.concatenate([s.y[s.years == f.validate] for f in common])
    out["baselines_champion_folds"] = {name: score(np.concatenate(ps), yc, full=False) for name, ps in bl_common.items()}
    names = list(scored)
    i = pick([scored[n]["score"]["log_loss"] for n in names])
    out["champion"] = names[i]
    out["shadow"] = [n for n in names if n != names[i]]
    out["champion_rule"] = ("lowest pooled CV log loss on the champion folds; within 0.0005 the order "
                            "logistic, lightgbm, logistic+flags, lightgbm+flags decides (no flags first, then logistic)")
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
        "fold": "validation year V: model 'b' fitted on the years to V-1 scores V; Platt/spline/isotonic fitted on V-1 "
                "with the probabilities of model 'a' (same settings) fitted on the years to V-2",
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
        "calibration_rule": f"counted tails (>= {TAIL_MIN_DAYS} days at >= {TAIL_HI} or <= {TAIL_LO}) within {TAIL_TOLERANCE} first; "
                            f"then lowest pooled CV log loss; ties ({TIE}) to the smaller largest tail gap, then Platt + shrink, spline, isotonic; "
                            "shrink k by lowest log loss, ties to the larger k",
        "flags": {"cap": disc.FLAG_CAP, "procedure": "discovery stages 1-2 and the cap rerun with the fit's last year as the confirm year "
                  "and the years before it as discovery years; model 'a' uses confirm V-2, model 'b' V-1", "first_confirm_year": FIRST_FLAG_CONFIRM,
                  "discovery_version": disc.DISCOVERY_VERSION},
        "champion_rule": "lowest pooled log loss of logistic, lightgbm, logistic+flags, lightgbm+flags on the folds all are scored on; "
                         f"within {TIE} that order decides; the others run in shadow",
        "probability_range": P_RANGE, "tiers": {"strong": [TAIL_LO, TAIL_HI], "lean": [0.45, 0.55]},
        "freeze": FREEZE, "sealed_from": str(disc.SEALED_FROM), "holdout_from": str(disc.HOLDOUT_FROM),
    }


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
        eligible = disc.coverage_years(frame) if snapshot == "preopen" else set(range(FIRST_YEAR, LAST_CV_YEAR + 1))
        fs = folds(set(s.years.tolist()))
        ffs = flag_folds(fs, lambda c, e=eligible: any(y in e for y in range(FIRST_YEAR, c)))

        def flags(confirm_year: int, key=key, frame=frame, s=s) -> np.ndarray | None:
            return flag_matrix(frame, s.rows, flags_for(confirm_year).get(key, []))

        variants = ({v: build_series(sealed, index, label, snapshot, v) for v in EARNINGS_VARIANTS
                     if all(f"{c}{v}" in frame.X for c in ("earn_weight", "earn_pre_move") if c in s.columns)}
                    if snapshot == "preopen" else None)
        r = cv_series(s, fs, ffs, flags if ffs else None, variants)
        r["flags_by_confirm_year"] = {y: flags_for(y).get(key, []) for y in sorted({f.validate - 2 for f in ffs} | {f.validate - 1 for f in ffs})}
        report[key] = r  # no timing in it: the report's hash depends on the inputs alone
        emit(event="series", key=key, champion=r.get("champion"), seconds=round(time.time() - t0, 1))
        if "skipped" in r:
            series_out[key] = {"skipped": r["skipped"], "years": r["years"]}
            continue
        series_out[key] = {
            "columns": r["columns"], "years": r["years"], "folds": r["folds"], "flag_folds": r["flag_folds"],
            "champion_folds": r["champion_folds"],
            "types": {kind: {"setting": t["setting"], "calibration": t["calibration"],
                             "shrink_k": t["shrink_k"] if t["calibration"] == "platt_shrink" else None}
                      for kind, t in r["types"].items()},
            "champion": r["champion"], "shadow": r["shadow"],
            "cv_log_loss": {n: c["score"]["log_loss"] for n, c in r["candidates"].items()},
            "baseline_log_loss": {n: b["log_loss"] for n, b in r["baselines_champion_folds"].items()},
            # Walk-forward 2022: model "b" takes the flags confirmed in 2021, which are discovery's own
            # stage-3 rules (first 10 of 20); named here so step 4 reads them, not a new search.
            "walk_forward_2022_flags": [x["conditions"] for x in stage2["result"]["targets"].get(key, {}).get("stage3_rules", [])[: disc.FLAG_CAP]],
        }
    report_sha = hashlib.sha256(canonical(report)).hexdigest()
    pc = {
        "model_version": MODEL_VERSION, "code_commit": code[0], "code_clean": code[1],
        "inputs": data.inputs, "discovery_version": disc.DISCOVERY_VERSION, "discovery_stage2_sha256": stage2["stage2_sha256"],
        "settings": settings(), "series": series_out, "cv_report_sha256": report_sha, "disclosure": DISCLOSURE,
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
            + f"; logistic C {t['logistic']['setting']} {t['logistic']['calibration']}"
            + f", lightgbm {t['lightgbm']['calibration']}"
        )
    return lines


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_model")
    p.add_argument("stage", choices=("precommit",))
    p.add_argument("--home", required=True)
    p.add_argument("--beam", type=int, default=disc.BEAM)
    a = p.parse_args(argv)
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
