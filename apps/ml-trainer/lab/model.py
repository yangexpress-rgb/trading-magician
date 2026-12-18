"""LightGBM model series on the ml_v1 feature store (ADR 0212, docs/ml/ml_model_spec_v1.md).

    python -m lab.model <stage> --home <companion home> [--series KEY]

Stages, in order (each refuses to run out of turn):

- ``cv``      time-series CV inside 2016-2021 (3 folds by year), grid of §4, early stopping on
              weighted L2, choose by mean validation rank IC; FREEZES the settings
              (``settings.json``). Run once per series family; the -noix series copies them.
- ``walk``    monthly refits from the first month with 3 years of data to 2024-12, each scoring
              every day it serves; writes one run file per refit and the walk-forward predictions.
- ``holdout`` the same refits from 2025-01-02 to the latest day, ONCE (``holdout.json`` marks it;
              a second call refuses). Needs frozen settings and a finished walk.
- ``report``  §5/§6 numbers for the walk-forward, 2022-2024 and the holdout, baselines, importance,
              stability; ``report.md`` + ``report.json`` + ``equity.svg``.
- ``daily``   after the holdout: refit on the first trading day of a new month and score days not
              yet scored (§8 daily operation).
- ``repro``   refits one past month again and compares its predictions with the stored run (§10.2).

Everything stays on the ML host under ``<home>/lab/ml/models/<series>/``: the Parquet store is read
in place and nothing is sent anywhere from here. The companion pushes the run files and the report
(``tm-companion ml-model publish``). Progress goes to stdout as JSON lines.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
import time
import uuid
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable

import numpy as np

VERSION = "ml_v1"
CODE_VERSION = "lab-model 1"
DATA_FROM = "2016-01-04"
HOLDOUT_FROM = "2025-01-02"
WALK_REPORT_FROM = "2019-01-01"
RECENT_FROM = "2022-01-01"
EMBARGO_DAYS = 10
MIN_TRAIN_YEARS = 3
CV_YEARS = (2019, 2020, 2021)
MAX_TREES = 600
EARLY_STOP = 50
SEED = 7
TOP_N = 10
HOLD_DAYS = 5
COST_PER_SIDE = 0.0005
REGIME_FILTER = 0.02
NW_LAGS = 5
IDS = ("date", "instrument_id", "symbol", "universe", "sector")
RUN_NAMESPACE = uuid.UUID("6c1f1d0e-6a5e-4f7e-9b0a-2b9a3e1d0212")


@dataclass(frozen=True)
class Series:
    key: str
    universe: str
    target: str
    label_end: str
    interactions: bool
    settings_from: str | None = None  # a series that copies another's frozen settings
    # v2 (docs/ml/ml_model_spec_v2.md): everything below keeps v1's behaviour by default.
    spec: str = "v1"
    objective: str = "regression"  # regression | lambdarank | binary
    features: str = "v1"  # v1: every column (ix per `interactions`); rank: ranks + ix (§3); all: every column
    events_only: bool = False  # rows limited to v2 event rows (§4)
    hold_days: int = 5
    grid: tuple[dict[str, Any], ...] | None = None  # None = GRID
    fixed: dict[str, Any] | None = None  # None = FIXED
    max_trees: int | None = None  # None = MAX_TREES
    min_trees: int = 0
    cv_metric: str = "ic"  # ic | auc


GRID = [
    {"num_leaves": nl, "min_data_in_leaf": md, "lambda_l2": l2}
    for nl in (15, 31)
    for md in (500, 2000)
    for l2 in (1.0, 10.0)
]
FIXED = {
    "objective": "regression",
    "learning_rate": 0.03,
    "feature_fraction": 0.7,
    "bagging_fraction": 0.7,
    "bagging_freq": 1,
    "max_bin": 255,
    "seed": SEED,
    "deterministic": True,
    "force_row_wise": True,
    "verbose": -1,
}

# v2 (docs/ml/ml_model_spec_v2.md §3, §4): grids, fixed settings and the four pre-registered series.
V2_RANK_GRID = tuple(
    {"num_leaves": nl, "min_data_in_leaf": md, "learning_rate": lr, "lambda_l2": l2}
    for nl in (7, 15)
    for md in (1000, 3000)
    for lr in (0.02, 0.05)
    for l2 in (1.0, 10.0)
)
V2_RANK_FIXED = {
    **FIXED,
    "objective": "lambdarank",
    "label_gain": [0, 1, 2, 3, 4],
    "lambdarank_truncation_level": 50,
    "eval_at": [50],
    "feature_fraction": 0.5,
    "bagging_fraction": 0.7,
}
V2_EVENT_GRID = tuple(
    {"num_leaves": nl, "min_data_in_leaf": md, "lambda_l2": l2} for nl in (7, 15) for md in (100, 300) for l2 in (1.0, 10.0)
)
V2_EVENT_FIXED = {**FIXED, "learning_rate": 0.03, "feature_fraction": 0.7, "bagging_fraction": 0.7}
V2_MIN_TREES = 50

SERIES: dict[str, Series] = {
    s.key: s
    for s in (
        Series("ml_v1-lgbm-xs5-sp500", "sp500", "y_fwd_ret_5_xs", "label_end_date_5", True),
        Series(
            "ml_v1-lgbm-xs5-sp500-noix",
            "sp500",
            "y_fwd_ret_5_xs",
            "label_end_date_5",
            False,
            settings_from="ml_v1-lgbm-xs5-sp500",
        ),
        Series(
            "ml_v2-rank-xs5-sp500", "sp500", "y_fwd_ret_5_xs", "label_end_date_5", True, spec="v2",
            objective="lambdarank", features="rank", grid=V2_RANK_GRID, fixed=V2_RANK_FIXED, max_trees=800,
            min_trees=V2_MIN_TREES,
        ),
        Series(
            "ml_v2-rank-xs10-sp500", "sp500", "y_fwd_ret_10_xs", "label_end_date_10", True, spec="v2",
            objective="lambdarank", features="rank", hold_days=10, grid=V2_RANK_GRID, fixed=V2_RANK_FIXED,
            max_trees=800, min_trees=V2_MIN_TREES,
        ),
        Series(
            "ml_v2-event-hit10-sp500", "sp500", "y_hit_up3_dn3_10", "label_end_date_10", True, spec="v2",
            objective="binary", features="all", events_only=True, grid=V2_EVENT_GRID,
            fixed={**V2_EVENT_FIXED, "objective": "binary"}, max_trees=600, min_trees=V2_MIN_TREES, cv_metric="auc",
        ),
        Series(
            "ml_v2-event-fwd5-sp500", "sp500", "y_fwd_ret_5_xs", "label_end_date_5", True, spec="v2",
            features="all", events_only=True, grid=V2_EVENT_GRID, fixed=V2_EVENT_FIXED, max_trees=600,
            min_trees=V2_MIN_TREES,
        ),
    )
}



def emit(**fields: object) -> None:
    print(json.dumps(fields, default=str), flush=True)


def clean(x: object) -> object:
    """JSON without NaN or infinities: those become null."""
    if isinstance(x, float):
        return x if math.isfinite(x) else None
    if isinstance(x, dict):
        return {str(k): clean(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [clean(v) for v in x]
    if hasattr(x, "item"):
        return clean(x.item())
    return x


def write_json(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(clean(data), indent=1, sort_keys=True))
    tmp.replace(path)


def lightgbm():
    """Imports LightGBM. On macOS its wheel needs libomp: try scikit-learn's bundled copy first."""
    try:
        import lightgbm as lgb  # noqa: PLC0415

        return lgb
    except OSError as first:
        import ctypes  # noqa: PLC0415

        import sklearn  # noqa: PLC0415

        for lib in Path(sklearn.__file__).parent.glob(".dylibs/libomp*.dylib"):
            try:
                ctypes.CDLL(str(lib), mode=ctypes.RTLD_GLOBAL)
                import lightgbm as lgb  # noqa: PLC0415

                return lgb
            except OSError:
                continue
        # Loading the copy by path doesn't satisfy lib_lightgbm's @rpath/libomp.dylib
        # (its install name differs), so dyld must be told where to look before the
        # process starts: run this same command again with the fallback path set.
        dylibs = str(Path(sklearn.__file__).parent / ".dylibs")
        if sys.platform == "darwin" and dylibs not in os.environ.get(
            "DYLD_FALLBACK_LIBRARY_PATH", ""
        ):
            env = dict(os.environ)
            env["DYLD_FALLBACK_LIBRARY_PATH"] = ":".join(
                p for p in (dylibs, env.get("DYLD_FALLBACK_LIBRARY_PATH")) if p
            )
            main = getattr(sys.modules["__main__"], "__spec__", None)
            argv = ["-m", main.name] if main and main.name else [sys.argv[0]]
            os.execve(sys.executable, [sys.executable, *argv, *sys.argv[1:]], env)
        raise RuntimeError(
            "LightGBM could not load OpenMP (libomp). On a Mac: brew install libomp, then run again."
        ) from first


# ---------------------------------------------------------------------------
# Data


@dataclass
class Data:
    """One universe's rows, sorted by date: features, target, label end, ids."""

    days: np.ndarray  # sorted unique trading days, datetime64[D]
    day_ix: np.ndarray  # per row: index into days
    instrument: np.ndarray  # per row: instrument id (str)
    symbol: np.ndarray
    X: np.ndarray  # float32 rows x features
    features: list[str]
    categorical: list[int]
    y: np.ndarray  # target (NaN where none)
    ret5: np.ndarray  # y_fwd_ret_5 (raw, for the portfolio)
    label_end: np.ndarray  # datetime64[D], NaT where none
    files: dict[str, str] = field(default_factory=dict)  # Parquet path -> sha256
    hold: int = 5  # trading days a position is held (the portfolio's return label)
    extra: dict[str, np.ndarray] = field(default_factory=dict)  # columns read but not trained on
    yq: np.ndarray | None = None  # lambdarank: within-day quintile of y (0-4), NaN where y is
    calendar: np.ndarray | None = None  # every trading day of the universe (event series keep fewer days)

    def col(self, name: str) -> np.ndarray:
        if name in self.features:
            return self.X[:, self.features.index(name)]
        return self.extra[name]


def store_dir(home: Path) -> Path:
    return home / "lab" / "ml" / VERSION


def models_dir(home: Path, key: str) -> Path:
    return home / "lab" / "ml" / "models" / key


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def feature_columns(names: Iterable[str], series: Series) -> list[str]:
    out = [n for n in names if n not in IDS]
    if series.features == "rank":
        # v2 §3 and reading 1: cross-sectional ranks, the two 0/1 flags as they are, and the two
        # continuous ix products as within-day ranks (added by load as <name>__rank). No sector.
        ranks = [n for n in out if n.endswith(("__rank", "__srank"))]
        return [*ranks, *IX_FLAGS, *(f"{n}__rank" for n in IX_PRODUCTS)]
    if series.features == "v1" and not series.interactions:
        out = [n for n in out if not n.startswith("ix_")]
    return ["sector", *out]


# Columns kept beside the features for baselines, event rows, regimes and the SPY benchmark.
AUX = (
    "rev_ret_1", "rev_ret_5_1", "rev_rsi_2", "rev_ma_dist_5", "mkt_spy_ma_dist_200", "mkt_spy_ret_1", "mkt_vix",
    "ix_capitulation", "ix_oversold_uptrend",
)
IX_FLAGS = ("ix_capitulation", "ix_oversold_uptrend")
# Labels read beside the target for a secondary IC (v2: hit10 also against the 5-day excess return).
SECONDARY = {"y_hit_up3_dn3_10": ("y_fwd_ret_5_xs",)}
IX_PRODUCTS = ("ix_drop_x_relvol", "ix_drop_x_regime")


def day_pct_rank(day_ix: np.ndarray, x: np.ndarray) -> np.ndarray:
    """Within-day percentile rank in [0, 1] (NaN stays NaN); rows sorted by day."""
    out = np.full(len(x), np.nan)
    bounds = np.flatnonzero(np.r_[True, day_ix[1:] != day_ix[:-1], True])
    for a, b in zip(bounds[:-1], bounds[1:]):
        v = x[a:b]
        ok = np.isfinite(v)
        n = int(ok.sum())
        if n == 0:
            continue
        r = np.full(b - a, np.nan)
        r[ok] = rank(v[ok]) / max(1, n - 1)  # rank() is 0-based
        out[a:b] = r
    return out


def day_quintile(day_ix: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Within-day quintile (0-4) of y by rank; NaN where y is NaN; rows sorted by day."""
    pr = day_pct_rank(day_ix, y)
    return np.where(np.isfinite(pr), np.minimum(np.floor(pr * 5), 4), np.nan)


def label_columns(series: Series) -> tuple[str, str]:
    """(target column in the labels files, portfolio return column)."""
    base = "y_fwd_ret_10" if series.target == "y_fwd_ret_10_xs" else series.target
    return base, f"y_fwd_ret_{series.hold_days}"


def load(home: Path, series: Series, through: str | None = None) -> Data:
    """Reads the series' universe from the Parquet store (features joined to labels)."""
    import pyarrow.compute as pc  # noqa: PLC0415
    import pyarrow.parquet as pq  # noqa: PLC0415

    root = store_dir(home)
    files: dict[str, str] = {}
    feats, labels = [], []
    target_col, ret_col = label_columns(series)
    for path in sorted(root.glob("year=*/data.parquet")):
        files[str(path.relative_to(root))] = sha256(path)
        t = pq.read_table(path)
        feats.append(t.filter(pc.equal(t["universe"], series.universe)))
    for path in sorted((root / "labels").glob("year=*/data.parquet")):
        files[str(path.relative_to(root))] = sha256(path)
        t = pq.read_table(
            path,
            columns=sorted({"date", "instrument_id", "universe", target_col, ret_col, series.label_end, *SECONDARY.get(series.target, ())}),
        )
        labels.append(t.filter(pc.equal(t["universe"], series.universe)))
    if not feats:
        raise SystemExit(f"No ml_v1 feature files under {root}")
    import pyarrow as pa  # noqa: PLC0415

    f = pa.concat_tables(feats, promote_options="default")
    dates = np.array(f["date"].to_pylist(), dtype="datetime64[D]")
    keep = dates >= np.datetime64(DATA_FROM)
    if through:
        keep &= dates <= np.datetime64(through)
    order = np.argsort(dates, kind="stable")
    order = order[keep[order]]
    row_dates = dates[order]
    _, all_day_ix = np.unique(row_dates, return_inverse=True)
    column = lambda name: f[name].to_numpy(zero_copy_only=False).astype(np.float64)[order]  # noqa: E731
    names = feature_columns(f.column_names, series)
    X = np.empty((len(order), len(names)), dtype=np.float32)
    categorical: list[int] = []
    for j, name in enumerate(names):
        if name == "sector":
            sectors = np.array(f["sector"].to_pylist(), dtype=object)
            codes = sorted({s for s in sectors if s})
            X[:, j] = np.array([codes.index(s) if s else np.nan for s in sectors], dtype=np.float32)[order]
            categorical.append(j)
        elif name.endswith("__rank") and name[: -len("__rank")] in IX_PRODUCTS:
            X[:, j] = day_pct_rank(all_day_ix, column(name[: -len("__rank")]))
        else:
            X[:, j] = column(name)
    extra = {n: column(n) for n in AUX if n in f.column_names}
    instrument = np.array(f["instrument_id"].to_pylist(), dtype=object)[order]
    symbol = np.array(f["symbol"].to_pylist(), dtype=object)[order]
    # Labels by (date, instrument).
    y = np.full(len(order), np.nan)
    ret = np.full(len(order), np.nan)
    end = np.full(len(order), np.datetime64("NaT", "D"), dtype="datetime64[D]")
    if labels:
        lt = pa.concat_tables(labels, promote_options="default")
        ldates = lt["date"].to_pylist()
        lkey = {(d, i): k for k, (d, i) in enumerate(zip(ldates, lt["instrument_id"].to_pylist()))}
        ly = lt[target_col].to_numpy(zero_copy_only=False).astype(float)
        if series.target == "y_fwd_ret_10_xs":
            # v2 §2: y_fwd_ret_10 less that day's universe median, computed here (ml_v1 unchanged).
            ld = np.array(ldates, dtype="datetime64[D]")
            for d in np.unique(ld):
                m = (ld == d) & np.isfinite(ly)
                if m.any():
                    ly[m] = ly[m] - np.median(ly[m])
        lr = lt[ret_col].to_numpy(zero_copy_only=False).astype(float)
        le = np.array(lt[series.label_end].to_pylist(), dtype="datetime64[D]")
        second = {n: lt[n].to_numpy(zero_copy_only=False).astype(float) for n in SECONDARY.get(series.target, ())}
        for n in second:
            extra[n] = np.full(len(order), np.nan)
        for r, (d, i) in enumerate(zip(row_dates.astype(object), instrument)):
            k = lkey.get((d, i))
            if k is not None:
                y[r], ret[r], end[r] = ly[k], lr[k], le[k]
                for n, v in second.items():
                    extra[n][r] = v[k]
    calendar = np.unique(row_dates)
    keep_rows = np.ones(len(order), dtype=bool)
    if series.events_only:
        keep_rows = event_condition({**extra, **{n: X[:, j] for j, n in enumerate(names)}})
    if not keep_rows.all():
        X, y, ret, end, instrument, symbol, row_dates = (
            X[keep_rows], y[keep_rows], ret[keep_rows], end[keep_rows], instrument[keep_rows], symbol[keep_rows], row_dates[keep_rows]
        )
        extra = {k: v[keep_rows] for k, v in extra.items()}
    days, day_ix = np.unique(row_dates, return_inverse=True)
    emit(stage="load", series=series.key, rows=len(y), days=len(days), features=len(names), files=len(files))
    return Data(
        days=days,
        day_ix=day_ix,
        instrument=instrument,
        symbol=symbol,
        X=X,
        features=names,
        categorical=categorical,
        y=y,
        ret5=ret,
        label_end=end,
        files=files,
        hold=series.hold_days,
        extra=extra,
        yq=day_quintile(day_ix, y) if series.objective == "lambdarank" else None,
        calendar=calendar,
    )


def refit_days(days: np.ndarray) -> list[int]:
    """Indexes of the first trading day of each month."""
    months = days.astype("datetime64[M]")
    return [i for i in range(len(days)) if i == 0 or months[i] != months[i - 1]]


def train_mask(data: Data, t: int, start: int = 0) -> np.ndarray:
    """Rows usable for a model that predicts day index t (§3).

    Purge: the row's label must end before day t. Embargo: rows dated within the 10 trading days
    before t are dropped too. Rows without a target are dropped.
    """
    T = data.days[t]
    return (
        (data.day_ix >= start)
        & (data.day_ix < t - EMBARGO_DAYS)
        & ~np.isnat(data.label_end)
        & (data.label_end < T)
        & np.isfinite(data.y)
    )


def first_refit(data: Data) -> int:
    """The first month start whose usable training data spans at least 3 years."""
    start = data.days[0]
    for t in refit_days(data.days):
        last = t - EMBARGO_DAYS - 1
        if last <= 0:
            continue
        span_years = (data.days[last] - start).astype(int) / 365.25
        if span_years >= MIN_TRAIN_YEARS:
            return t
    raise SystemExit("Not three years of data yet")


def day_weights(day_ix: np.ndarray) -> np.ndarray:
    """Equal weight per day, averaging 1 per row (decision 3)."""
    _, inverse, counts = np.unique(day_ix, return_inverse=True, return_counts=True)
    per_day = len(day_ix) / len(counts)
    return (per_day / counts[inverse]).astype(np.float64)


# ---------------------------------------------------------------------------
# Metrics (§5)


def rank(x: np.ndarray) -> np.ndarray:
    """Average ranks (ties share), NaN-free input."""
    order = np.argsort(x, kind="mergesort")
    ranks = np.empty(len(x))
    sx = x[order]
    i = 0
    while i < len(x):
        j = i
        while j + 1 < len(x) and sx[j + 1] == sx[i]:
            j += 1
        ranks[order[i : j + 1]] = (i + j) / 2.0
        i = j + 1
    return ranks


def spearman(a: np.ndarray, b: np.ndarray) -> float:
    ok = np.isfinite(a) & np.isfinite(b)
    if ok.sum() < 10:
        return math.nan
    ra, rb = rank(a[ok]), rank(b[ok])
    if ra.std() == 0 or rb.std() == 0:
        return math.nan
    return float(np.corrcoef(ra, rb)[0, 1])


def decile_spread(score: np.ndarray, y: np.ndarray) -> float:
    ok = np.isfinite(score) & np.isfinite(y)
    n = int(ok.sum())
    if n < 20:
        return math.nan
    s, t = score[ok], y[ok]
    order = np.argsort(s, kind="mergesort")
    k = max(1, n // 10)
    return float(t[order[-k:]].mean() - t[order[:k]].mean())


def newey_west_t(x: np.ndarray, lags: int = NW_LAGS) -> float:
    x = x[np.isfinite(x)]
    n = len(x)
    if n < lags + 2:
        return math.nan
    e = x - x.mean()
    var = (e @ e) / n
    for k in range(1, lags + 1):
        w = 1 - k / (lags + 1)
        var += 2 * w * (e[k:] @ e[:-k]) / n
    if var <= 0:
        return math.nan
    return float(x.mean() / math.sqrt(var / n))


def daily_ic(day_ix: np.ndarray, score: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Per day: (day index, rank IC, decile spread), days in order."""
    days = np.unique(day_ix)
    ics, spreads = np.full(len(days), np.nan), np.full(len(days), np.nan)
    order = np.argsort(day_ix, kind="stable")
    bounds = np.searchsorted(day_ix[order], days, side="left")
    ends = np.append(bounds[1:], len(order))
    for k, (a, b) in enumerate(zip(bounds, ends)):
        idx = order[a:b]
        ics[k] = spearman(score[idx], y[idx])
        spreads[k] = decile_spread(score[idx], y[idx])
    return days, ics, spreads


def ic_summary(ics: np.ndarray, spreads: np.ndarray) -> dict[str, Any]:
    ok = ics[np.isfinite(ics)]
    return {
        "days": int(len(ok)),
        "mean_ic": float(ok.mean()) if len(ok) else None,
        "nw_t": newey_west_t(ok),
        "pct_positive": float((ok > 0).mean()) if len(ok) else None,
        "decile_spread": float(np.nanmean(spreads)) if np.isfinite(spreads).any() else None,
    }


# ---------------------------------------------------------------------------
# Portfolio (§6)


def portfolio(
    data: Data,
    rows: np.ndarray,
    score: np.ndarray,
    *,
    bottom: bool = False,
    regime: bool = False,
    top_n: int = TOP_N,
    cost: float = COST_PER_SIDE,
) -> dict[str, Any]:
    """Daily top-N, entry at the next open, 5-day hold, 1/5 of capital per sleeve (§6).

    A sleeve's return is the mean y_fwd_ret_5 of its names (close[t+5] / open[t+1] − 1) less
    5 bp a side, spread evenly (geometrically) over its 5 days; names without a label are left
    out of the mean. With ``regime``, sleeves enter only when mkt_spy_ma_dist_200 ≥ 0.02.
    """
    rows = rows[np.isfinite(score[rows])]
    by_day: dict[int, np.ndarray] = {}
    order = rows[np.argsort(data.day_ix[rows], kind="stable")]
    days_sorted = data.day_ix[order]
    uniq, starts = np.unique(days_sorted, return_index=True)
    ends = np.append(starts[1:], len(order))
    for d, a, b in zip(uniq, starts, ends):
        by_day[int(d)] = order[a:b]
    regime_col = data.col("mkt_spy_ma_dist_200") if regime else None
    sleeves: dict[int, float] = {}
    picks_prev: set[str] = set()
    turnover: list[float] = []
    for d, idx in by_day.items():
        s = score[idx]
        k = min(top_n, len(idx))
        pick = idx[np.argsort(s, kind="mergesort")[:k]] if bottom else idx[np.argsort(-s, kind="mergesort")[:k]]
        names = {str(x) for x in data.instrument[pick]}
        if picks_prev:
            turnover.append(len(names - picks_prev) / max(1, len(names)))
        picks_prev = names
        if regime_col is not None and not (regime_col[idx[0]] >= REGIME_FILTER):
            continue
        r = data.ret5[pick]
        r = r[np.isfinite(r)]
        if len(r) == 0:
            continue
        sleeves[d] = float((1 + r.mean()) * (1 - cost) / (1 + cost) - 1)
    return equity_stats(data, sleeves, turnover)


def benchmark_sleeves(data: Data, rows: np.ndarray, kind: str) -> dict[int, float]:
    """Equal-weight universe (mean y_fwd_ret_5, no costs) or SPY (close to close, t+1..t+5)."""
    out: dict[int, float] = {}
    if kind == "ew":
        for d in np.unique(data.day_ix[rows]):
            r = data.ret5[rows[data.day_ix[rows] == d]]
            r = r[np.isfinite(r)]
            if len(r):
                out[int(d)] = float(r.mean())
        return out
    spy = data.col("mkt_spy_ret_1")
    first_row = {}
    for r in rows:
        first_row.setdefault(int(data.day_ix[r]), r)
    daily = np.full(len(data.days), np.nan)
    for d, r in first_row.items():
        daily[d] = spy[r]
    for d in sorted(first_row):
        nxt = daily[d + 1 : d + 1 + data.hold]
        if len(nxt) == data.hold and np.isfinite(nxt).all():
            out[d] = float(np.prod(1 + nxt) - 1)
    return out


def sleeve_risk(sleeves: dict[int, float], hold: int = HOLD_DAYS) -> dict[str, Any]:
    """Volatility, Sharpe and drawdown from non-overlapping 5-day returns.

    The daily curve in equity_stats spreads each sleeve's 5-day return evenly over its days, which
    is right for the return but hides the swings inside the 5 days: its volatility and Sharpe came
    out 2-3x too smooth. Here each of the 5 start offsets (sleeves d, d+5, d+10, ...) is a series of
    back-to-back 5-day returns, a day without a sleeve (regime filter, no picks) being cash at 0;
    volatility and Sharpe are annualised with sqrt(252/5) and averaged over the offsets, max
    drawdown is the median over the offsets' compounded curves.
    """
    first, last = min(sleeves), max(sleeves)
    vols, sharpes, dds = [], [], []
    for o in range(hold):
        R = np.array([sleeves.get(d, 0.0) for d in range(first + o, last + 1, hold)])
        if len(R) < 2:
            continue
        sd = R.std(ddof=1)
        vols.append(sd * math.sqrt(252 / hold))
        if sd > 0:
            sharpes.append(R.mean() / sd * math.sqrt(252 / hold))
        eq = np.cumprod(1 + R)
        dds.append(float((1 - eq / np.maximum.accumulate(np.r_[1.0, eq])[1:]).max()))
    return {
        "volatility": float(np.mean(vols)) if vols else None,
        "sharpe": float(np.mean(sharpes)) if sharpes else None,
        "max_drawdown": float(np.median(dds)) if dds else None,
        "risk_from": "non-overlapping 5-day returns, mean over 5 start offsets",
    }


def equity_stats(data: Data, sleeves: dict[int, float], turnover: list[float] | None = None) -> dict[str, Any]:
    """Daily returns of overlapping sleeves: sleeve d earns over days d+1..d+5, 1/5 of capital each."""
    if not sleeves:
        return {"sleeves": 0}
    first = min(sleeves)
    daily = np.zeros(max(sleeves) - first + data.hold)  # index k = day first + 1 + k
    for d, R in sleeves.items():
        g = (1 + R) ** (1 / data.hold) - 1
        daily[d - first : d - first + data.hold] += g / data.hold
    equity = np.cumprod(1 + daily)
    years = len(daily) / 252
    peak = np.maximum.accumulate(equity)
    ix = np.minimum(first + 1 + np.arange(len(daily)), len(data.days) - 1)
    day_years = data.days[ix].astype("datetime64[Y]").astype(int) + 1970
    by_year = {str(int(y)): float(np.prod(1 + daily[day_years == y]) - 1) for y in np.unique(day_years)}
    risk = sleeve_risk(sleeves, data.hold)
    return {
        "sleeves": len(sleeves),
        "annual_return": float(equity[-1] ** (1 / years) - 1) if years > 0 else None,
        **risk,
        # From the smoothed curve above (each 5-day return spread over its days): a floor.
        "max_drawdown_smoothed": float((1 - equity / peak).max()),
        "turnover": float(np.mean(turnover)) if turnover else None,
        "total_return": float(equity[-1] - 1),
        "by_year": by_year,
        "equity": [[str(data.days[ix[i]]), float(v)] for i, v in enumerate(equity) if i % 5 == 0 or i == len(equity) - 1],
    }


# ---------------------------------------------------------------------------
# Settings (§3, §4)


def settings_path(home: Path, key: str) -> Path:
    return models_dir(home, key) / "settings.json"


def frozen_settings(home: Path, series: Series) -> dict[str, Any]:
    src = series.settings_from or series.key
    path = settings_path(home, src)
    if not path.exists():
        raise SystemExit(f"Settings for {src} are not frozen yet: run the cv stage first")
    return json.loads(path.read_text())


METRIC = {"regression": "l2", "binary": "binary_logloss", "lambdarank": "ndcg"}


def lgb_dataset(lgb, data: Data, mask: np.ndarray, objective: str, reference=None):
    """Rows of mask (in day order). lambdarank: within-day quintile labels, one query per day and
    no row weights (v2 reading 2: every query already counts equally); otherwise per-day weights."""
    rows = np.nonzero(mask)[0]
    common = {"categorical_feature": data.categorical or "auto", "free_raw_data": True}
    if reference is not None:
        common["reference"] = reference
    if objective == "lambdarank":
        assert data.yq is not None
        rows = rows[np.isfinite(data.yq[rows])]
        _, counts = np.unique(data.day_ix[rows], return_counts=True)
        return lgb.Dataset(data.X[rows], data.yq[rows].astype(np.int32), group=counts, **common)
    return lgb.Dataset(data.X[rows], data.y[rows], weight=day_weights(data.day_ix[rows]), **common)


def fit(lgb, data: Data, mask: np.ndarray, params: dict[str, Any], trees: int, valid: np.ndarray | None = None):
    objective = params.get("objective", FIXED["objective"])
    train = lgb_dataset(lgb, data, mask, objective)
    kwargs: dict[str, Any] = {}
    if valid is not None:
        vset = lgb_dataset(lgb, data, valid, objective, reference=train)
        kwargs = {
            "valid_sets": [vset],
            "callbacks": [lgb.early_stopping(EARLY_STOP, verbose=False)],
        }
    return lgb.train({**FIXED, **params, "metric": METRIC[objective]}, train, num_boost_round=trees, **kwargs)


def auc(score: np.ndarray, y: np.ndarray) -> float:
    """Area under the ROC curve of a 0/1 label (Mann-Whitney, ties shared)."""
    ok = np.isfinite(score) & np.isfinite(y)
    s, t = score[ok], y[ok] > 0.5
    n1, n0 = int(t.sum()), int((~t).sum())
    if n1 == 0 or n0 == 0:
        return math.nan
    r = rank(s) + 1  # 1-based for Mann-Whitney
    return float((r[t].sum() - n1 * (n1 + 1) / 2) / (n1 * n0))


def stage_cv(home: Path, series: Series) -> dict[str, Any]:
    if series.settings_from:
        raise SystemExit(f"{series.key} uses the settings of {series.settings_from}: run cv for that series")
    path = settings_path(home, series.key)
    if path.exists():
        raise SystemExit("Settings are already frozen; a new idea is a new series (spec §7)")
    lgb = lightgbm()
    data = load(home, series, through=f"{max(CV_YEARS)}-12-31")
    threads = os.cpu_count() or 4
    grid = list(series.grid or GRID)
    fixed = series.fixed or FIXED
    max_trees = series.max_trees or MAX_TREES
    results = []
    started = time.time()
    for gi, point in enumerate(grid):
        folds = []
        for year in CV_YEARS:
            t0 = time.time()
            first = int(np.searchsorted(data.days, np.datetime64(f"{year}-01-01")))
            train = train_mask(data, first)
            valid = (
                (data.days[data.day_ix] >= np.datetime64(f"{year}-01-01"))
                & (data.days[data.day_ix] <= np.datetime64(f"{year}-12-31"))
                & np.isfinite(data.y)
            )
            model = fit(lgb, data, train, {**fixed, **point, "num_threads": threads}, max_trees, valid)
            best = int(model.best_iteration or max_trees)
            pred = model.predict(data.X[valid], num_iteration=best)
            _, ics, spreads = daily_ic(data.day_ix[valid], pred, data.y[valid])
            fold = {"year": year, "best_iteration": best, "seconds": round(time.time() - t0, 1), **ic_summary(ics, spreads)}
            if series.cv_metric == "auc":
                fold["auc"] = auc(pred, data.y[valid])
            folds.append(fold)
            emit(stage="cv", point=gi + 1, of=len(grid), year=year, best=best, ic=fold["mean_ic"], auc=fold.get("auc"), seconds=fold["seconds"])
        metric = "auc" if series.cv_metric == "auc" else "mean_ic"
        vals = [f[metric] for f in folds if f.get(metric) is not None and math.isfinite(f[metric])]
        results.append({**point, "folds": folds, "mean_ic": mean_of([f["mean_ic"] for f in folds]),
                        **({"mean_auc": float(np.mean(vals)) if vals else None} if metric == "auc" else {})})
    pick = "mean_auc" if series.cv_metric == "auc" else "mean_ic"
    chosen = max(results, key=lambda r: -math.inf if r[pick] is None else r[pick])
    cv_trees = int(np.median([f["best_iteration"] for f in chosen["folds"]]))
    trees = max(cv_trees, series.min_trees)
    stop_on = {"regression": "weighted L2", "binary": "weighted log loss", "lambdarank": "NDCG@50"}[fixed["objective"]]
    settings = {
        "series": series.key,
        "params": {**fixed, **{k: v for k, v in chosen.items() if k in point}, "num_threads": threads},
        "trees": trees,
        "cv_trees": cv_trees,
        "min_trees_applied": trees != cv_trees,
        "grid": results,
        "chosen_by": f"mean validation {'AUC' if pick == 'mean_auc' else 'rank IC'} over folds 2019, 2020, 2021 (early stopping on {stop_on})",
        "frozen_at": datetime.now(timezone.utc).isoformat(),
        "files": data.files,
        "code_version": CODE_VERSION,
        "libraries": libraries(lgb),
        "cv_seconds": round(time.time() - started, 1),
    }
    write_json(path, settings)
    emit(stage="cv", done=True, trees=trees, cv_trees=cv_trees, chosen={k: chosen[k] for k in grid[0]}, mean_ic=chosen["mean_ic"], mean_auc=chosen.get("mean_auc"))
    return settings


def mean_of(xs: list[Any]) -> float | None:
    v = [x for x in xs if x is not None and math.isfinite(x)]
    return float(np.mean(v)) if v else None


def libraries(lgb) -> dict[str, str]:
    import pyarrow  # noqa: PLC0415
    import sklearn  # noqa: PLC0415

    return {"lightgbm": lgb.__version__, "numpy": np.__version__, "pyarrow": pyarrow.__version__, "scikit-learn": sklearn.__version__}


# ---------------------------------------------------------------------------
# Refits (§3, §7, §8)


def settings_hash(settings: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps({"p": settings["params"], "t": settings["trees"]}, sort_keys=True).encode()).hexdigest()[:16]


def run_id(series: Series, settings: dict[str, Any], day: str) -> str:
    return str(uuid.uuid5(RUN_NAMESPACE, f"{series.key}|{settings_hash(settings)}|{day}"))


def refit(lgb, data: Data, series: Series, settings: dict[str, Any], t: int, serve_to: int) -> tuple[dict[str, Any], np.ndarray, np.ndarray, Any]:
    """Fits the model for refit day index t and scores days t..serve_to (inclusive)."""
    mask = train_mask(data, t)
    t0 = time.time()
    model = fit(lgb, data, mask, settings["params"], settings["trees"])
    serve = (data.day_ix >= t) & (data.day_ix <= serve_to)
    rows = np.nonzero(serve)[0]
    score = model.predict(data.X[rows])
    used_days = data.days[np.unique(data.day_ix[mask])]
    gain = model.feature_importance(importance_type="gain")
    total = float(gain.sum()) or 1.0
    day = str(data.days[t])
    run = {
        "id": run_id(series, settings, day),
        "modelKey": series.key,
        "predictionDate": day,
        "servesTo": str(data.days[serve_to]),
        "trainingStart": str(used_days[0]),
        "trainingEnd": str(used_days[-1]),
        "maxLabelEnd": str(data.label_end[mask].max()),
        "rowsTrained": int(mask.sum()),
        "crossSections": int(len(used_days)),
        "hyperparams": {**settings["params"], "trees": settings["trees"], "embargo_days": EMBARGO_DAYS, "weights": "per day, mean 1", "settings_hash": settings_hash(settings)},
        # Share of total gain per feature (ADR 0212: no coefficients in a tree model).
        "coefficients": {f: round(float(g) / total, 6) for f, g in zip(data.features, gain) if g > 0},
        "codeVersion": CODE_VERSION,
    }
    emit(stage="refit", day=day, rows=run["rowsTrained"], served=len(rows), seconds=round(time.time() - t0, 1))
    return run, rows, score, model


def save_run(home: Path, series: Series, data: Data, run: dict[str, Any], rows: np.ndarray, score: np.ndarray) -> None:
    preds = [[str(data.instrument[r]), float(s), str(data.days[data.day_ix[r]])] for r, s in zip(rows, score)]
    write_json(models_dir(home, series.key) / "runs" / f"{run['predictionDate']}.json", {"run": run, "predictions": preds})


def stored_scores(home: Path, series: Series, data: Data) -> np.ndarray:
    """Every stored run's scores mapped onto data rows (NaN where none)."""
    key = {(str(d), i): r for r, (d, i) in enumerate(zip(data.days[data.day_ix], data.instrument))}
    out = np.full(len(data.y), np.nan)
    for path in sorted((models_dir(home, series.key) / "runs").glob("*.json")):
        for iid, s, d in json.loads(path.read_text())["predictions"]:
            r = key.get((d, iid))
            if r is not None:
                out[r] = s
    return out


def refit_plan(data: Data, from_ix: int, until_day: str | None) -> list[tuple[int, int]]:
    """(refit day index, last served day index) per month from from_ix, serving until until_day."""
    # from_ix always starts a run (the holdout's first day need not be a month start).
    starts = [from_ix] + [t for t in refit_days(data.days) if t > from_ix]
    last = len(data.days) - 1 if until_day is None else int(np.searchsorted(data.days, np.datetime64(until_day), side="left")) - 1
    out = []
    for k, t in enumerate(starts):
        if t > last:
            break
        end = (starts[k + 1] - 1) if k + 1 < len(starts) else last
        out.append((t, min(end, last)))
    return out


def stage_walk(home: Path, series: Series) -> dict[str, Any]:
    settings = frozen_settings(home, series)
    if (models_dir(home, series.key) / "holdout.json").exists():
        raise SystemExit("The holdout has been scored; the walk-forward is closed")
    lgb = lightgbm()
    data = load(home, series)
    plan = refit_plan(data, first_refit(data), HOLDOUT_FROM)
    started = time.time()
    done = 0
    for t, end in plan:
        path = models_dir(home, series.key) / "runs" / f"{data.days[t]}.json"
        if path.exists():
            continue
        run, rows, score, _ = refit(lgb, data, series, settings, t, end)
        save_run(home, series, data, run, rows, score)
        done += 1
        emit(stage="walk", done=done, total=len(plan), elapsed=round(time.time() - started, 1))
    summary = {"refits": len(plan), "new": done, "seconds": round(time.time() - started, 1), "first": str(data.days[plan[0][0]]), "last": str(data.days[plan[-1][1]])}
    write_json(models_dir(home, series.key) / "walk.json", {**summary, "settings_hash": settings_hash(settings), "finished_at": datetime.now(timezone.utc).isoformat(), "files": data.files})
    return summary


def stage_holdout(home: Path, series: Series) -> dict[str, Any]:
    settings = frozen_settings(home, series)
    marker = models_dir(home, series.key) / "holdout.json"
    if marker.exists():
        raise SystemExit("The holdout was scored already and is scored once (spec §7)")
    if not (models_dir(home, series.key) / "walk.json").exists():
        raise SystemExit("Finish the walk-forward first")
    if series.spec == "v2":
        # v2 §6: the holdout is scored only for a series that passed §5 on 2022-2024.
        report = models_dir(home, series.key) / "report.json"
        passed = report.exists() and json.loads(report.read_text()).get("pass", {}).get("passed") is True
        if not passed:
            raise SystemExit("v2 §6: the holdout is scored only for a series that passed §5 (run report first)")
    lgb = lightgbm()
    data = load(home, series)
    plan = refit_plan(data, int(np.searchsorted(data.days, np.datetime64(HOLDOUT_FROM))), None)
    # Written first: a crash part-way through still counts as the one look (§7).
    write_json(marker, {"started_at": datetime.now(timezone.utc).isoformat(), "settings_hash": settings_hash(settings), "settings_frozen_at": settings["frozen_at"], "files": data.files})
    started = time.time()
    for k, (t, end) in enumerate(plan):
        run, rows, score, _ = refit(lgb, data, series, settings, t, end)
        save_run(home, series, data, run, rows, score)
        emit(stage="holdout", done=k + 1, total=len(plan), elapsed=round(time.time() - started, 1))
    out = {"refits": len(plan), "first": str(data.days[plan[0][0]]), "last": str(data.days[plan[-1][1]]), "seconds": round(time.time() - started, 1)}
    meta = json.loads(marker.read_text())
    write_json(marker, {**meta, **out, "finished_at": datetime.now(timezone.utc).isoformat()})
    return out


def stage_daily(home: Path, series: Series) -> dict[str, Any]:
    """Scores the days after the newest stored run's last day (§8), refitting at month starts."""
    settings = frozen_settings(home, series)
    if not (models_dir(home, series.key) / "holdout.json").exists():
        raise SystemExit("Daily scoring starts after the holdout")
    runs = sorted((models_dir(home, series.key) / "runs").glob("*.json"))
    if not runs:
        raise SystemExit("No runs yet")
    newest = json.loads(runs[-1].read_text())
    served = newest["run"]["servesTo"]
    lgb = lightgbm()
    data = load(home, series)
    after = int(np.searchsorted(data.days, np.datetime64(served), side="right"))
    if after >= len(data.days):
        return {"new_days": 0}
    out = {"new_days": int(len(data.days) - after), "refits": 0}
    # The newest run's month is fitted again (seeded: the same model) and serves its new days
    # under the same run id; each later month start gets its own refit.
    t = int(np.searchsorted(data.days, np.datetime64(newest["run"]["predictionDate"])))
    for t0, end in refit_plan(data, t, None):
        run, rows, score, _ = refit(lgb, data, series, settings, t0, end)
        save_run(home, series, data, run, rows, score)
        out["refits"] += 1
    return out


def stage_repro(home: Path, series: Series, month: str) -> dict[str, Any]:
    settings = frozen_settings(home, series)
    path = models_dir(home, series.key) / "runs"
    match = sorted(path.glob(f"{month}-*.json"))
    if not match:
        raise SystemExit(f"No stored run for {month}")
    stored = json.loads(match[0].read_text())
    lgb = lightgbm()
    data = load(home, series)
    t = int(np.searchsorted(data.days, np.datetime64(stored["run"]["predictionDate"])))
    end = int(np.searchsorted(data.days, np.datetime64(stored["run"]["servesTo"])))
    run, rows, score, _ = refit(lgb, data, series, settings, t, end)
    old = {(i, d): s for i, s, d in stored["predictions"]}
    diffs = [abs(old.get((str(data.instrument[r]), str(data.days[data.day_ix[r]])), math.nan) - s) for r, s in zip(rows, score)]
    diffs = np.array(diffs)
    out = {
        "run": run["id"] == stored["run"]["id"],
        "predictions": int(len(diffs)),
        "stored": len(stored["predictions"]),
        "max_abs_diff": float(np.nanmax(diffs)) if len(diffs) else None,
        "missing": int(np.isnan(diffs).sum()),
        "same_max_label_end": run["maxLabelEnd"] == stored["run"]["maxLabelEnd"],
    }
    emit(stage="repro", **out)
    return out


# ---------------------------------------------------------------------------
# Report (§5, §6, §9)


def evaluate(data: Data, rows: np.ndarray, score: np.ndarray, label: str) -> dict[str, Any]:
    ok = rows[np.isfinite(score[rows]) & np.isfinite(data.y[rows])]
    days, ics, spreads = daily_ic(data.day_ix[ok], score[ok], data.y[ok])
    out: dict[str, Any] = {"label": label, **ic_summary(ics, spreads)}
    years = data.days[days].astype("datetime64[Y]").astype(int) + 1970
    out["by_year"] = {str(int(y)): ic_summary(ics[years == y], spreads[years == y]) for y in np.unique(years)}
    first_row = {}
    for r in ok:
        first_row.setdefault(int(data.day_ix[r]), r)
    ma = np.array([data.col("mkt_spy_ma_dist_200")[first_row[int(d)]] for d in days])
    vix = np.array([data.col("mkt_vix")[first_row[int(d)]] for d in days])
    out["by_regime"] = {
        "spy_above_200": ic_summary(ics[ma >= 0], spreads[ma >= 0]),
        "spy_below_200": ic_summary(ics[ma < 0], spreads[ma < 0]),
        "vix_above_25": ic_summary(ics[vix >= 25], spreads[vix >= 25]),
        "vix_below_25": ic_summary(ics[vix < 25], spreads[vix < 25]),
    }
    return out


def ridge_scores(data: Data, store_url: str | None) -> np.ndarray | None:
    """Baseline 1: the mf-ranker-ridge predictions in the local store, where they overlap."""
    if not store_url:
        return None
    try:
        import psycopg  # noqa: PLC0415

        with psycopg.connect(store_url) as conn:
            rows = conn.execute(
                "select p.instrument_id::text, p.as_of::text, p.score from ml_prediction p "
                "join ml_model_run r on r.id = p.model_run_id join ml_model m on m.id = r.model_id "
                "where m.model_key = 'mf-ranker-ridge' and r.status = 'active'"
            ).fetchall()
    except Exception as e:  # noqa: BLE001
        emit(stage="report", ridge="unavailable", error=str(e)[:200])
        return None
    key = {(str(d), i): r for r, (d, i) in enumerate(zip(data.days[data.day_ix], data.instrument))}
    out = np.full(len(data.y), np.nan)
    for iid, d, s in rows:
        r = key.get((d, iid))
        if r is not None:
            out[r] = s
    # Say why the baseline row is empty when it is: no runs in the store, no dates in the
    # store's range, or dates that match but instrument ids that don't.
    dates = sorted({d for _, d, _ in rows})
    store_days = {str(x) for x in data.days}
    emit(
        stage="report",
        ridge="read",
        predictions=len(rows),
        dates=len(dates),
        first=dates[0] if dates else None,
        last=dates[-1] if dates else None,
        dates_in_store=sum(d in store_days for d in dates),
        matched=int(np.isfinite(out).sum()),
    )
    return out if np.isfinite(out).any() else None


def periods(data: Data, holdout_ok: bool) -> dict[str, np.ndarray]:
    d = data.days[data.day_ix]
    ends_before_holdout = ~np.isnat(data.label_end) & (data.label_end < np.datetime64(HOLDOUT_FROM))
    walk = (d >= np.datetime64(WALK_REPORT_FROM)) & (d < np.datetime64(HOLDOUT_FROM)) & ends_before_holdout
    out = {
        "walk_2019_2024": np.nonzero(walk)[0],
        "walk_2022_2024": np.nonzero(walk & (d >= np.datetime64(RECENT_FROM)))[0],
    }
    if holdout_ok:
        out["holdout"] = np.nonzero(d >= np.datetime64(HOLDOUT_FROM))[0]
    return out


def stability(lgb, data: Data, series: Series, settings: dict[str, Any]) -> dict[str, Any]:
    """Each January model (trained through the year before) scored on its whole year, no refits."""
    out = {}
    for year in range(int(WALK_REPORT_FROM[:4]), int(HOLDOUT_FROM[:4])):
        t = int(np.searchsorted(data.days, np.datetime64(f"{year}-01-01")))
        if t < first_refit(data):
            continue
        mask = train_mask(data, t)
        model = fit(lgb, data, mask, settings["params"], settings["trees"])
        d = data.days[data.day_ix]
        rows = np.nonzero((d >= np.datetime64(f"{year}-01-01")) & (d <= np.datetime64(f"{year}-12-31")) & np.isfinite(data.y) & (data.label_end < np.datetime64(HOLDOUT_FROM)))[0]
        _, ics, spreads = daily_ic(data.day_ix[rows], model.predict(data.X[rows]), data.y[rows])
        out[str(year)] = ic_summary(ics, spreads)
        emit(stage="stability", year=year, ic=out[str(year)]["mean_ic"])
    return out


def importance(lgb, data: Data, series: Series, settings: dict[str, Any], walk_end: int) -> dict[str, Any]:
    """Gain and SHAP mean |value| (LightGBM's pred_contrib) for the last walk-forward refit."""
    t = [s for s in refit_days(data.days) if s <= walk_end][-1]
    mask = train_mask(data, t)
    model = fit(lgb, data, mask, settings["params"], settings["trees"])
    gain = model.feature_importance(importance_type="gain")
    sample = np.nonzero(mask)[0]
    rng = np.random.default_rng(SEED)
    sample = rng.choice(sample, size=min(20000, len(sample)), replace=False)
    contrib = model.predict(data.X[sample], pred_contrib=True)[:, :-1]
    shap = np.abs(contrib).mean(axis=0)
    top = lambda v: [[data.features[i], float(v[i])] for i in np.argsort(-v)[:20]]  # noqa: E731
    return {"refit": str(data.days[t]), "gain_top20": top(gain / max(gain.sum(), 1e-12)), "shap_top20": top(shap)}


def stage_report(home: Path, series: Series, store_url: str | None) -> dict[str, Any]:
    if series.spec == "v2":
        from lab.model_v2 import stage_report_v2  # noqa: PLC0415

        return stage_report_v2(home, series, store_url)
    settings = frozen_settings(home, series)
    holdout = models_dir(home, series.key) / "holdout.json"
    holdout_done = holdout.exists() and "finished_at" in json.loads(holdout.read_text())
    lgb = lightgbm()
    data = load(home, series)
    score = stored_scores(home, series, data)
    sets = periods(data, holdout_done)
    baselines = {
        "rev_ret_5_1 (−, reversal)": -data.col("rev_ret_5_1").astype(float),
        "ix_capitulation (S00429 rule as a flag)": None,
    }
    if "ix_capitulation" in data.features:
        cap = data.col("ix_capitulation").astype(float)
        # Ties among flagged names break by the day's drop (S00429 ranks the biggest fall first).
        baselines["ix_capitulation (S00429 rule as a flag)"] = cap - 1e-6 * np.nan_to_num(data.col("rev_ret_1").astype(float))
    else:
        baselines.pop("ix_capitulation (S00429 rule as a flag)")
    ridge = ridge_scores(data, store_url)
    if ridge is not None:
        baselines["mf-ranker-ridge (where it overlaps)"] = ridge
    report: dict[str, Any] = {
        "series": series.key,
        "settings": {k: settings[k] for k in ("params", "trees", "frozen_at", "chosen_by")},
        "grid": settings["grid"],
        "settings_from": series.settings_from,
        "files": data.files,
        "periods": {},
        "ridge_baseline": "used" if ridge is not None else ("no overlapping predictions in the store" if store_url else "no store given"),
    }
    for name, rows in sets.items():
        block: dict[str, Any] = {"model": evaluate(data, rows, score, series.key), "baselines": {}, "portfolio": {}}
        for bname, b in baselines.items():
            if b is None:
                continue
            block["baselines"][bname] = evaluate(data, rows, b, bname)
        scored = rows[np.isfinite(score[rows])]
        block["portfolio"] = {
            "top10": portfolio(data, scored, score),
            "top10_regime": portfolio(data, scored, score, regime=True),
            "bottom10": portfolio(data, scored, score, bottom=True),
            "spy": equity_stats(data, benchmark_sleeves(data, scored, "spy")),
            "ew_universe": equity_stats(data, benchmark_sleeves(data, scored, "ew")),
        }
        for bname, b in baselines.items():
            if b is not None:
                block["portfolio"][f"top10 by {bname}"] = portfolio(data, rows[np.isfinite(b[rows])], b)
        report["periods"][name] = block
        emit(stage="report", period=name, ic=block["model"]["mean_ic"])
    walk_end = int(np.searchsorted(data.days, np.datetime64(HOLDOUT_FROM))) - 1
    report["importance"] = importance(lgb, data, series, settings, walk_end)
    report["stability"] = stability(lgb, data, series, settings)
    report["verdict"] = verdict(report, holdout_done)
    if holdout_done:
        report["holdout_run"] = json.loads(holdout.read_text())
    out_dir = models_dir(home, series.key)
    write_json(out_dir / "report.json", report)
    (out_dir / "report.md").write_text(markdown(report))
    if "walk_2019_2024" in report["periods"]:
        (out_dir / "equity.svg").write_text(equity_svg(report))
    emit(stage="report", done=True, verdict=report["verdict"])
    return report


def verdict(report: dict[str, Any], holdout_done: bool) -> dict[str, Any]:
    if not holdout_done:
        # Walk-forward only (holdout kept sealed): a series that fails the walk-forward is not
        # promoted and its holdout stays unread for a revised model (Yong, 2026-12-18).
        walk = report["periods"].get("walk_2019_2024")
        if walk is None:
            return {"promoted": False, "why": "holdout not scored yet"}
        wic, wt = walk["model"]["mean_ic"], walk["model"].get("nw_t")
        top = walk["portfolio"]["top10"].get("annual_return")
        ew = walk["portfolio"]["ew_universe"].get("annual_return")
        beats = top is not None and ew is not None and top > ew
        return {
            "promoted": False,
            "why": f"walk-forward only: rank IC {fmt(wic, 4)} (NW t {fmt(wt, 2)}), top-10 after costs {pct(top)} a year "
            + ("beats" if beats else "does not beat")
            + f" the equal-weighted universe {pct(ew)}; holdout kept sealed for a revised model",
        }
    walk = report["periods"]["walk_2019_2024"]
    hold = report["periods"]["holdout"]
    wic, hic = walk["model"]["mean_ic"], hold["model"]["mean_ic"]
    why = []
    if wic is None or hic is None or hic < wic / 2:
        why.append(f"holdout rank IC {fmt(hic, 4)} is below half the walk-forward IC {fmt(wic, 4)}")
    top = hold["portfolio"]["top10"].get("annual_return")
    ew = hold["portfolio"]["ew_universe"].get("annual_return")
    if top is None or ew is None or top <= ew:
        why.append(f"holdout top-10 after costs {pct(top)} a year does not beat the equal-weighted universe {pct(ew)}")
    return {"promoted": not why, "why": "; ".join(why) or "holdout IC at least half the walk-forward IC and top-10 beats the equal-weighted universe after costs"}


def fmt(x: Any, n: int = 3) -> str:
    return "—" if x is None or (isinstance(x, float) and not math.isfinite(x)) else f"{x:.{n}f}"


def pct(x: Any) -> str:
    return "—" if x is None else f"{100 * x:.1f}%"


def markdown(r: dict[str, Any]) -> str:
    lines = [f"# {r['series']} — report", ""]
    v = r["verdict"]
    lines += [f"**Verdict: {'promoted' if v['promoted'] else 'not promoted'}** — {v['why']}.", ""]
    s = r["settings"]
    lines += ["## Settings", "", f"Frozen {s['frozen_at']}; {s['trees']} trees; " + ", ".join(f"{k} {s['params'][k]}" for k in ("num_leaves", "min_data_in_leaf", "lambda_l2", "learning_rate")), ""]
    if r.get("settings_from"):
        lines += [f"Settings copied from {r['settings_from']} (decision 5).", ""]
    lines += ["| num_leaves | min_data_in_leaf | lambda_l2 | 2019 IC | 2020 IC | 2021 IC | mean IC |", "|---|---|---|---|---|---|---|"]
    for g in r["grid"]:
        f = {x["year"]: x["mean_ic"] for x in g["folds"]}
        lines.append(f"| {g['num_leaves']} | {g['min_data_in_leaf']} | {g['lambda_l2']} | {fmt(f.get(2019), 4)} | {fmt(f.get(2020), 4)} | {fmt(f.get(2021), 4)} | {fmt(g['mean_ic'], 4)} |")
    lines += ["", "## Rank IC (§5)", "", "| Period | Scores | Days | Mean IC | NW t | % days > 0 | Decile spread |", "|---|---|---|---|---|---|---|"]
    for name, b in r["periods"].items():
        for lab, e in [(r["series"], b["model"]), *b["baselines"].items()]:
            lines.append(f"| {name} | {lab} | {e['days']} | {fmt(e['mean_ic'], 4)} | {fmt(e['nw_t'], 2)} | {pct(e['pct_positive'])} | {pct(e['decile_spread'])} |")
    if r.get("ridge_baseline", "used") != "used":
        lines += ["", f"mf-ranker-ridge baseline: {r['ridge_baseline']}."]
    lines += ["", "## Portfolio, top 10 daily, 5-day hold, 5 bp a side (§6)", "", "Annual return from the daily curve of overlapping sleeves; volatility, Sharpe and max drawdown from non-overlapping 5-day returns (mean over the 5 start days; drawdown the median).", "", "| Period | Portfolio | Annual | Vol | Sharpe | Max DD | Turnover |", "|---|---|---|---|---|---|---|"]
    for name, b in r["periods"].items():
        for lab, p in b["portfolio"].items():
            lines.append(f"| {name} | {lab} | {pct(p.get('annual_return'))} | {pct(p.get('volatility'))} | {fmt(p.get('sharpe'), 2)} | {pct(p.get('max_drawdown'))} | {pct(p.get('turnover'))} |")
    lines += ["", "## By year (walk-forward)", "", "| Year | Mean IC | NW t | Top 10 | EW universe |", "|---|---|---|---|---|"]
    w = r["periods"].get("walk_2019_2024")
    if w:
        for y, e in w["model"]["by_year"].items():
            lines.append(f"| {y} | {fmt(e['mean_ic'], 4)} | {fmt(e['nw_t'], 2)} | {pct(w['portfolio']['top10'].get('by_year', {}).get(y))} | {pct(w['portfolio']['ew_universe'].get('by_year', {}).get(y))} |")
        lines += ["", "## By regime (walk-forward)", "", "| Regime | Days | Mean IC | NW t |", "|---|---|---|---|"]
        for k, e in w["model"]["by_regime"].items():
            lines.append(f"| {k} | {e['days']} | {fmt(e['mean_ic'], 4)} | {fmt(e['nw_t'], 2)} |")
    lines += ["", "## Stability: January model scored on its whole year", "", "| Year | Mean IC |", "|---|---|"]
    for y, e in r["stability"].items():
        lines.append(f"| {y} | {fmt(e['mean_ic'], 4)} |")
    imp = r["importance"]
    lines += ["", f"## Importance (refit {imp['refit']})", "", "| # | Gain | share | SHAP mean abs |  |", "|---|---|---|---|---|"]
    for i, (g, sh) in enumerate(zip(imp["gain_top20"], imp["shap_top20"]), start=1):
        lines.append(f"| {i} | {g[0]} | {pct(g[1])} | {sh[0]} | {sh[1]:.5f} |")
    lines += ["", "Equity: sleeve returns are spread evenly over their 5 days; SPY is close to close; the equal-weighted universe carries no costs.", ""]
    return "\n".join(lines)


def equity_svg(r: dict[str, Any]) -> str:
    """A plain line chart of the walk-forward (and holdout) equity curves, no plotting library."""
    W, H, P = 900, 360, 40
    series = []
    colours = {"top10": "#1f6feb", "top10_regime": "#8250df", "ew_universe": "#6e7781", "spy": "#d1242f"}
    for period in ("walk_2019_2024", "holdout"):
        b = r["periods"].get(period)
        if not b:
            continue
        for k, c in colours.items():
            eq = b["portfolio"].get(k, {}).get("equity") or []
            if eq:
                series.append((f"{period} {k}", c, eq, period == "holdout"))
    pts = [v for _, _, eq, _ in series for _, v in eq]
    if not pts:
        return "<svg xmlns='http://www.w3.org/2000/svg'/>"
    days = sorted({d for _, _, eq, _ in series for d, _ in eq})
    xi = {d: i for i, d in enumerate(days)}
    lo, hi = min(pts), max(pts)
    def xy(d: str, v: float) -> str:
        x = P + (W - 2 * P) * xi[d] / max(1, len(days) - 1)
        y = H - P - (H - 2 * P) * (v - lo) / max(1e-9, hi - lo)
        return f"{x:.1f},{y:.1f}"
    out = [f"<svg xmlns='http://www.w3.org/2000/svg' width='{W}' height='{H}' font-family='sans-serif' font-size='11'>"]
    out.append(f"<text x='{P}' y='20'>{r['series']}: growth of 1 (walk-forward, then holdout dashed)</text>")
    for k, (name, c, eq, dashed) in enumerate(series):
        dash = " stroke-dasharray='4 3'" if dashed else ""
        out.append(f"<polyline fill='none' stroke='{c}' stroke-width='1.5'{dash} points='{' '.join(xy(d, v) for d, v in eq)}'/>")
        if not dashed:
            out.append(f"<text x='{W - 150}' y='{40 + 14 * k}' fill='{c}'>{name.split(' ', 1)[1]}</text>")
    out.append(f"<text x='{P}' y='{H - 10}'>{days[0]}</text><text x='{W - P - 60}' y='{H - 10}'>{days[-1]}</text>")
    out.append(f"<text x='4' y='{P}'>{hi:.2f}</text><text x='4' y='{H - P}'>{lo:.2f}</text></svg>")
    return "\n".join(out)


# ---------------------------------------------------------------------------
# v2 event rows (docs/ml/ml_model_spec_v2.md §4)

EVENT_TYPES = ("drop", "rsi2", "ma5", "capitulation")


def event_type_masks(col: Callable[[str], np.ndarray]) -> dict[str, np.ndarray]:
    """Per row, which v2 event conditions hold (NaN counts as false)."""
    with np.errstate(invalid="ignore"):
        return {
            "drop": col("rev_ret_1") <= -0.04,
            "rsi2": col("rev_rsi_2") < 10,
            "ma5": col("rev_ma_dist_5") <= -0.03,
            "capitulation": col("ix_capitulation") == 1,
        }


def event_condition(columns: dict[str, np.ndarray]) -> np.ndarray:
    m = event_type_masks(columns.__getitem__)
    return m["drop"] | m["rsi2"] | m["ma5"] | m["capitulation"]


def event_masks(data: Data) -> dict[str, np.ndarray]:
    return event_type_masks(data.col)


def event_rows(data: Data) -> np.ndarray:
    m = event_masks(data)
    return m["drop"] | m["rsi2"] | m["ma5"] | m["capitulation"]


def stage_events(home: Path) -> dict[str, Any]:
    """Event rows per year, by type, before the holdout (the holdout's rows aren't counted)."""
    data = load(home, SERIES["ml_v1-lgbm-xs5-sp500"])
    d = data.days[data.day_ix]
    before = d < np.datetime64(HOLDOUT_FROM)
    masks = event_masks(data)
    any_event = event_rows(data) & before
    years = d.astype("datetime64[Y]").astype(int) + 1970
    out: dict[str, Any] = {"years": {}}
    for y in np.unique(years[before]):
        in_year = any_event & (years == y)
        per_day = np.bincount(data.day_ix[in_year], minlength=len(data.days))
        days_in_year = np.unique(data.day_ix[before & (years == y)])
        row = {
            "member_days": int((before & (years == y)).sum()),
            "event_rows": int(in_year.sum()),
            **{t: int((masks[t] & in_year).sum()) for t in EVENT_TYPES},
            "days": len(days_in_year),
            "days_with_10_plus": int((per_day[days_in_year] >= 10).sum()),
            "median_per_day": float(np.median(per_day[days_in_year])),
        }
        out["years"][str(int(y))] = row
        emit(stage="events", year=int(y), **row)
    return out


# ---------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m lab.model")
    ap.add_argument("stage", choices=["cv", "walk", "holdout", "report", "daily", "repro", "events", "summary"])
    ap.add_argument("--home", required=True, help="the companion's home folder")
    ap.add_argument("--series", default="ml_v1-lgbm-xs5-sp500")
    ap.add_argument("--month", help="repro: YYYY-MM of a stored run")
    ap.add_argument("--store-url", default=os.environ.get("DATABASE_URL"), help="local store, for the ridge baseline")
    a = ap.parse_args(argv)
    if a.series not in SERIES:
        raise SystemExit(f"Unknown series {a.series}; known: {', '.join(SERIES)}")
    home, series = Path(a.home), SERIES[a.series]
    started = time.time()
    stages: dict[str, Callable[[], Any]] = {
        "cv": lambda: stage_cv(home, series),
        "walk": lambda: stage_walk(home, series),
        "holdout": lambda: stage_holdout(home, series),
        "report": lambda: stage_report(home, series, a.store_url),
        "daily": lambda: stage_daily(home, series),
        "repro": lambda: stage_repro(home, series, a.month or ""),
        "events": lambda: stage_events(home),
        "summary": lambda: {"text": __import__("lab.model_v2", fromlist=["summary"]).summary(home)},
    }
    result = stages[a.stage]()
    emit(stage=a.stage, finished=True, seconds=round(time.time() - started, 1), series=series.key,
         summary={k: v for k, v in (result or {}).items() if k not in ("grid", "files", "periods", "importance", "stability")} if isinstance(result, dict) else None)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
