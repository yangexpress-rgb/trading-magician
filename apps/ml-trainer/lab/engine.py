"""Pattern Lab discovery engine (requirements v0.1 §5–§7; P1 plan P1c/P1d; N747, N748).

Pure numpy and scikit-learn over one in-memory dataset: one row per member stock
and search-period session with a known label. Nothing here reads a database.

Per walk-forward fold (test years 2017–2024, each trained only on the years
before it, purged at the boundary):

1. Screen: gradient-boosted trees (HistGradientBoosting) and a regularised
   logistic baseline on the fold's training rows; features ranked by
   permutation importance on the last training year.
2. Search: rules of up to three "feature above / below a training quantile"
   conditions on the fold's top features, by beam search. Every combination
   scored is one trial in the ledger.
3. The fold's top rules are scored on its test year: that is the
   out-of-sample record.

The same pipeline runs again on outcomes shuffled in blocks of dates (the
null-model control). A candidate is a rule (feature, side, quantile) that
folds chose; its verdict needs the deflated Sharpe corrected for the
candidates tested out of sample (effective count among them), the pooled
95th percentile of several shuffled control runs, positive in 75% of at least
3 out-of-sample years, 200 events and the O315 worst case (O322; Yong's
principles of 2026-12-17).
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Callable

import numpy as np
from scipy.stats import kurtosis, norm, skew

TEST_YEARS = list(range(2017, 2025))
PURGE_SESSIONS = 10
FOLD_TOP_FEATURES = 16
LOW_QUANTILES = (0.1, 0.2, 0.3)
HIGH_QUANTILES = (0.7, 0.8, 0.9)
FOLD_TOP_RULES = 5
MIN_TRAIN_EVENTS = 200
# A rule is ranked, kept in the beam and counted in the Sharpe spread only with this many
# training days with events: a Sharpe over a handful of days says nothing (run 1, 2026-12-17).
MIN_TRAIN_DAYS = 60
SCREEN_ROWS = 150_000
VALID_ROWS = 50_000
CONTROL_BLOCK = 20
EFFECTIVE_SAMPLE = 400
EFFECTIVE_ROWS = 20_000
# O322 ("holds up").
MIN_DSR = 0.95
# Steadiness: positive in this share of a candidate's out-of-sample years, with at least
# this many out-of-sample years (Yong 2026-12-17; replaced a fixed 6 of 8).
MIN_POSITIVE_SHARE = 0.75
MIN_OOS_YEARS = 3
MIN_EVENTS = 200
# Out of sample a rule also needs this many days with events, spread over this many separate
# holding periods (Yong 2026-12-17, after dry run 2: few-day rules got an easy ride).
MIN_OOS_DAYS = 60
MIN_EPISODES = 10
CONTROL_PERCENTILE = 95.0
# Shuffled control runs pooled for the control bar, each with the search's own budget
# (Yong 2026-12-17: one shuffle's 95th percentile moved 2.06-3.03 with the seed).
CONTROL_RUNS = 4
EULER_GAMMA = 0.5772156649015329

Progress = Callable[[str, int, int], None]


@dataclass
class Dataset:
    """Rows are (member stock, session) pairs with a known label, in the search period."""

    X: np.ndarray  # (N, F) float32, NaN where a feature has no value
    ret: np.ndarray  # (N,) label return after costs
    win: np.ndarray  # (N,) bool
    day: np.ndarray  # (N,) int index into days
    exit_day: np.ndarray  # (N,) int index into days of the exit fill
    inst: np.ndarray  # (N,) int instrument index
    days: list[str]
    columns: list[str]
    left_index: np.ndarray | None = None  # (N,) bool: the stock later left the index
    unpriced_by_year: dict[int, int] = field(default_factory=dict)  # member-days without prices
    # Columns that are the same for every stock on a day (SPY, QQQ, VIX context). A rule of
    # these alone picks every stock on its days, so its excess is zero by construction.
    market_cols: tuple[int, ...] = ()
    # Sessions a label is held at most: neighbouring days' outcomes overlap by up to this much,
    # so t-scores and the deflated Sharpe allow for it (Newey-West, Bartlett weights).
    horizon: int = 10
    # Bars of the period in a session (N914, N915): 1 on daily bars, 7 on hourly, 78 on 5-minute, 390 on 1-minute. The purge and the
    # control's shuffled blocks are counted in sessions, so they are this many bars long.
    bars_per_day: int = 1
    excess: np.ndarray = field(init=False)
    year: np.ndarray = field(init=False)

    def __post_init__(self) -> None:
        n_days = len(self.days)
        counts = np.bincount(self.day, minlength=n_days)
        sums = np.bincount(self.day, weights=self.ret, minlength=n_days)
        day_mean = np.divide(sums, counts, out=np.zeros(n_days), where=counts > 0)
        # Excess over the day's universe average: a rule must beat holding everything that day.
        self.excess = self.ret - day_mean[self.day]
        day_years = np.array([int(d[:4]) for d in self.days], dtype=np.int32)
        self.year = day_years[self.day]


@dataclass(frozen=True)
class Atom:
    col: int
    side: str  # 'ge' or 'le'
    q: float

    @property
    def key(self) -> str:
        return f"{self.col}:{self.side}:{self.q:.1f}"


@dataclass
class Stats:
    events: int
    days: int  # sessions with events
    mean: float  # mean daily excess over every session of the period (0 with no signal)
    sharpe: float  # per session
    t: float  # allows for overlapping holds
    hit_rate: float
    sessions: int = 0
    episodes: int = 0

    def as_dict(self) -> dict[str, float | int]:
        return {
            "events": self.events,
            "days": self.days,
            "sessions": self.sessions,
            "episodes": self.episodes,
            "mean": self.mean,
            "sharpe": self.sharpe,
            "t": self.t,
            "hitRate": self.hit_rate,
        }


def period_days(ds: Dataset, rows: np.ndarray) -> np.ndarray:
    """The sessions of a period: days with any row in it (bool over ds.days)."""
    return np.bincount(ds.day[rows], minlength=len(ds.days)) > 0


def day_series(ds: Dataset, mask: np.ndarray, excess: np.ndarray, period: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """The rule as one equal-weight basket a day, over every session of the period: the day's
    average excess where it signals, 0 where it doesn't; and which sessions had events."""
    n_days = len(ds.days)
    cnt = np.bincount(ds.day[mask], minlength=n_days)[period]
    tot = np.bincount(ds.day[mask], weights=excess[mask], minlength=n_days)[period]
    has = cnt > 0
    out = np.zeros(len(cnt))
    out[has] = tot[has] / cnt[has]
    return out, has


def long_run_var(x: np.ndarray, lag: int) -> float:
    """Newey-West variance of the mean's numerator (Bartlett weights): overlapping holds."""
    n = len(x)
    if n < 2:
        return 0.0
    xc = x - x.mean()
    v = float(xc @ xc) / n
    for k in range(1, min(lag, n - 1) + 1):
        v += 2 * (1 - k / (lag + 1)) * float(xc[k:] @ xc[:-k]) / n
    return max(v, 0.0)


def hac_t(x: np.ndarray, lag: int) -> float:
    n = len(x)
    lrv = long_run_var(x, lag)
    return float(x.mean() / math.sqrt(lrv / n)) if n > 1 and lrv > 0 else 0.0


def episodes_of(has: np.ndarray, horizon: int) -> int:
    """Independent holding periods with a signal: the period's sessions cut into blocks of one
    holding period, counting the blocks with any event (a rule on every day of a year has about
    25; one burst of 21 days has 2 or 3)."""
    idx = np.flatnonzero(has)
    return int(len(np.unique(idx // max(horizon, 1))))


def series_stats(series: np.ndarray, has: np.ndarray, events: int, hit_rate: float, lag: int, horizon: int) -> Stats:
    n = len(series)
    if events == 0 or n == 0:
        return Stats(0, 0, 0.0, 0.0, 0.0, 0.0, n, 0)
    mean = float(series.mean())
    sd = float(series.std(ddof=1)) if n > 1 else 0.0
    sharpe = mean / sd if sd > 0 else 0.0
    return Stats(events, int(has.sum()), mean, sharpe, hac_t(series, lag), hit_rate, n, episodes_of(has, horizon))


def stats_of(ds: Dataset, mask: np.ndarray, excess: np.ndarray, win: np.ndarray, period: np.ndarray) -> Stats:
    events = int(mask.sum())
    series, has = day_series(ds, mask, excess, period)
    hit = float(win[mask].mean()) if events else 0.0
    return series_stats(series, has, events, hit, ds.horizon - 1, ds.horizon)


def thresholds(values: np.ndarray, qs: tuple[float, ...]) -> np.ndarray:
    v = values[np.isfinite(values)]
    if len(v) == 0:
        return np.full(len(qs), np.nan)
    return np.quantile(v, qs)


def atom_mask(X: np.ndarray, atom: Atom, level: float) -> np.ndarray:
    col = X[:, atom.col]
    with np.errstate(invalid="ignore"):
        return (col >= level) if atom.side == "ge" else (col <= level)


def fold_rows(ds: Dataset, test_year: int) -> tuple[np.ndarray, np.ndarray]:
    """Training rows (years before, purged) and test rows (the test year)."""
    test = ds.year == test_year
    test_days = np.flatnonzero(np.array([d.startswith(str(test_year)) for d in ds.days]))
    if len(test_days) == 0:
        return np.zeros(len(ds.day), bool), test
    start = int(test_days[0])
    # Purge: no training label is decided within PURGE_SESSIONS of the test year or exits in it.
    train = (ds.year < test_year) & (ds.day < start - PURGE_SESSIONS * ds.bars_per_day) & (ds.exit_day < start)
    return train, test


def screen(ds: Dataset, train: np.ndarray, win: np.ndarray, seed: int) -> dict[str, Any]:
    """Model screen on one fold: feature ranking by permutation importance (E1, E2)."""
    from sklearn.ensemble import HistGradientBoostingClassifier
    from sklearn.impute import SimpleImputer
    from sklearn.inspection import permutation_importance
    from sklearn.linear_model import LogisticRegression
    from sklearn.metrics import roc_auc_score
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler

    rng = np.random.default_rng(seed)
    rows = np.flatnonzero(train)
    years = ds.year[rows]
    last = int(years.max())
    fit_rows = rows[years < last] if (years < last).any() else rows[: int(len(rows) * 0.8)]
    val_rows = rows[years == last] if (years < last).any() else rows[int(len(rows) * 0.8) :]
    if len(fit_rows) > SCREEN_ROWS:
        fit_rows = np.sort(rng.choice(fit_rows, SCREEN_ROWS, replace=False))
    if len(val_rows) > VALID_ROWS:
        val_rows = np.sort(rng.choice(val_rows, VALID_ROWS, replace=False))
    # A feature with no value in the fit rows (a 200- or 252-session look-back in the
    # first test year, fitted on 2016 alone) can't be screened: it gets no importance.
    usable = np.flatnonzero(np.isfinite(ds.X[fit_rows]).any(axis=0))
    importance = np.zeros(ds.X.shape[1])
    Xf, yf = ds.X[np.ix_(fit_rows, usable)], win[fit_rows]
    Xv, yv = ds.X[np.ix_(val_rows, usable)], win[val_rows]
    trees = HistGradientBoostingClassifier(
        max_iter=150, learning_rate=0.1, max_leaf_nodes=31, early_stopping=False, random_state=seed
    ).fit(Xf, yf)
    logistic = make_pipeline(
        SimpleImputer(strategy="median"), StandardScaler(), LogisticRegression(C=0.1, max_iter=300)
    ).fit(Xf, yf)
    two_classes = len(np.unique(yv)) == 2
    auc_trees = float(roc_auc_score(yv, trees.predict_proba(Xv)[:, 1])) if two_classes else float("nan")
    auc_logistic = float(roc_auc_score(yv, logistic.predict_proba(Xv)[:, 1])) if two_classes else float("nan")
    if two_classes:
        imp = permutation_importance(trees, Xv, yv, n_repeats=3, scoring="roc_auc", random_state=seed)
        importance[usable] = imp.importances_mean
    ranked = sorted(usable.tolist(), key=lambda c: (-importance[c], c))
    top = [int(c) for c in ranked[:FOLD_TOP_FEATURES] if importance[c] > 0]
    if not top:  # nothing beat noise: search the first usable features by importance anyway
        top = [int(c) for c in ranked[:FOLD_TOP_FEATURES]]
    return {
        "aucTrees": auc_trees,
        "aucLogistic": auc_logistic,
        "importance": importance,
        "top": top,
        "fitRows": int(len(fit_rows)),
        "validRows": int(len(val_rows)),
    }


@dataclass
class Trial:
    no: int
    fold: int
    control: bool
    atoms: tuple[Atom, ...]
    levels: tuple[float, ...]
    train: Stats
    test: Stats

    def rule_key(self) -> str:
        return "&".join(sorted(a.key for a in self.atoms))


def qualifies(t: Trial, market_cols: frozenset[int]) -> bool:
    """A rule that can be ranked: a stock-level condition and enough training days and events."""
    return (
        any(a.col not in market_cols for a in t.atoms)
        and t.train.events >= MIN_TRAIN_EVENTS
        and t.train.days >= MIN_TRAIN_DAYS
    )


class Ledger:
    """Every combination scored is one trial (E6); a reservoir keeps masks for the effective count."""

    def __init__(self, n_rows: int, seed: int) -> None:
        self.trials: list[Trial] = []
        rng = np.random.default_rng(seed + 1)
        self.sample_rows = np.sort(rng.choice(n_rows, min(EFFECTIVE_ROWS, n_rows), replace=False))
        self.reservoir: list[np.ndarray] = []
        self.rng = rng
        self.seen = 0
        # Every candidate tested out of sample with its verdict; the result shows the best 20.
        self.tested: list[dict[str, Any]] = []

    def add(self, trial: Trial, mask: np.ndarray) -> None:
        self.trials.append(trial)
        if trial.control:
            return
        self.seen += 1
        bits = mask[self.sample_rows]
        if len(self.reservoir) < EFFECTIVE_SAMPLE:
            self.reservoir.append(bits)
        else:
            j = int(self.rng.integers(0, self.seen))
            if j < EFFECTIVE_SAMPLE:
                self.reservoir[j] = bits


def beam_search(
    ds: Dataset,
    excess: np.ndarray,
    win: np.ndarray,
    train: np.ndarray,
    test: np.ndarray,
    features: list[int],
    budget: int,
    max_conditions: int,
    fold: int,
    control: bool,
    ledger: Ledger,
    on_trial: Callable[[], None],
) -> list[Trial]:
    """Beam search over atoms on the fold's features (E3); returns the fold's trials, best first."""
    atoms: list[Atom] = []
    levels: list[float] = []
    for c in features:
        lo = thresholds(ds.X[train, c], LOW_QUANTILES)
        hi = thresholds(ds.X[train, c], HIGH_QUANTILES)
        for q, v in zip(LOW_QUANTILES, lo):
            if np.isfinite(v):
                atoms.append(Atom(c, "le", q))
                levels.append(float(v))
        for q, v in zip(HIGH_QUANTILES, hi):
            if np.isfinite(v):
                atoms.append(Atom(c, "ge", q))
                levels.append(float(v))
    masks = [atom_mask(ds.X, a, lv) for a, lv in zip(atoms, levels)]
    trials: list[Trial] = []
    seen: set[frozenset[int]] = set()

    train_p, test_p = period_days(ds, train), period_days(ds, test)

    def score(idx: tuple[int, ...], mask: np.ndarray) -> Trial | None:
        if len(trials) >= budget:
            return None
        tr = stats_of(ds, mask & train, excess, win, train_p)
        te = stats_of(ds, mask & test, excess, win, test_p)
        trial = Trial(
            len(ledger.trials) + 1, fold, control, tuple(atoms[i] for i in idx), tuple(levels[i] for i in idx), tr, te
        )
        trials.append(trial)
        ledger.add(trial, mask)
        on_trial()
        return trial

    market = frozenset(ds.market_cols)
    a_n = len(atoms)
    remaining = max(0, budget - a_n)
    widths = {2: max(1, int(remaining * 0.6 / max(a_n, 1))), 3: max(1, int(remaining * 0.4 / max(a_n, 1)))}
    beam: list[tuple[tuple[int, ...], np.ndarray, Trial]] = []
    for i in range(a_n):
        t = score((i,), masks[i])
        if t is None:
            break
        seen.add(frozenset((i,)))
        if qualifies(t, market):
            beam.append(((i,), masks[i], t))
    for level in range(2, max_conditions + 1):
        beam.sort(key=lambda b: -b[2].train.t)
        beam = beam[: widths.get(level, 1)]
        nxt: list[tuple[tuple[int, ...], np.ndarray, Trial]] = []
        for idx, mask, _ in beam:
            cols = {atoms[i].col for i in idx}
            for j in range(a_n):
                if atoms[j].col in cols:
                    continue
                key = frozenset((*idx, j))
                if key in seen:
                    continue
                seen.add(key)
                m = mask & masks[j]
                t = score((*idx, j), m)
                if t is None:
                    break
                if qualifies(t, market):
                    nxt.append(((*idx, j), m, t))
        beam = nxt
    ranked = [t for t in trials if qualifies(t, market)]
    ranked.sort(key=lambda t: -t.train.t)
    return ranked


def block_shuffle(ds: Dataset, seed: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Outcomes moved to other dates in blocks of sessions, each stock keeping its own (control)."""
    n_days = len(ds.days)
    rng = np.random.default_rng(seed + 7)
    size = CONTROL_BLOCK * ds.bars_per_day
    blocks = [list(range(s, min(s + size, n_days))) for s in range(0, n_days, size)]
    order = rng.permutation(len(blocks))
    mapped = np.concatenate([np.array(blocks[o]) for o in order])
    # Day d takes the outcome of day target[d]; blocks of unequal length wrap within range.
    target = np.empty(n_days, dtype=np.int64)
    target[: len(mapped)] = mapped[:n_days]
    n_inst = int(ds.inst.max()) + 1
    grid = np.full((n_days, n_inst), -1, dtype=np.int64)
    grid[ds.day, ds.inst] = np.arange(len(ds.day))
    src = grid[target[ds.day], ds.inst]
    ok = src >= 0
    excess = np.where(ok, ds.excess[np.maximum(src, 0)], np.nan)
    win = np.where(ok, ds.win[np.maximum(src, 0)], False)
    return excess, win, ok


def effective_count(ledger: Ledger, raw: int) -> tuple[float, float]:
    """Trials grouped by how alike their signals are (V3): participation ratio of a sample."""
    if len(ledger.reservoir) < 2:
        return float(raw), 1.0
    return participation(np.array(ledger.reservoir, dtype=np.float64), raw)


def participation(M: np.ndarray, raw: int) -> tuple[float, float]:
    """Effective number of independent rows of M (participation ratio of their correlations),
    scaled to raw tries: (effective count, ratio)."""
    k = len(M)
    if k < 2:
        return float(max(raw, 1)), 1.0
    sd = M.std(axis=1)
    M = M[sd > 0]
    if len(M) < 2:
        return 1.0, 1.0 / max(k, 1)
    C = np.corrcoef(M)
    lam = np.clip(np.linalg.eigvalsh(np.nan_to_num(C)), 0, None)
    pr = float(lam.sum() ** 2 / (lam**2).sum()) if (lam**2).sum() > 0 else 1.0
    ratio = pr / len(M)
    return max(1.0, raw * ratio), ratio


def expected_max_sharpe(n_trials: float, var_sharpe: float) -> float:
    """Expected best Sharpe of n_trials unskilled tries (Bailey and López de Prado)."""
    if n_trials <= 1 or var_sharpe <= 0:
        return 0.0
    sd = math.sqrt(var_sharpe)
    return sd * ((1 - EULER_GAMMA) * norm.ppf(1 - 1 / n_trials) + EULER_GAMMA * norm.ppf(1 - 1 / (n_trials * math.e)))


def deflated_sharpe(series: np.ndarray, n_trials: float, var_sharpe: float, lag: int = 0) -> float:
    """Probability the true Sharpe beats the best of n_trials unskilled tries (DSR), on the
    series' effective length once overlapping holds are allowed for."""
    n = len(series)
    if n < 3:
        return 0.0
    sd = series.std(ddof=1)
    if sd <= 0:
        return 0.0
    sr = series.mean() / sd
    lrv = long_run_var(series, lag)
    n = max(2.0, n * float(series.var()) / lrv) if lrv > 0 else n
    sr0 = expected_max_sharpe(n_trials, var_sharpe)
    g3 = float(skew(series))
    g4 = float(kurtosis(series, fisher=False))
    denom = 1 - g3 * sr + (g4 - 1) / 4 * sr * sr
    if denom <= 0:
        return 0.0
    return float(norm.cdf((sr - sr0) * math.sqrt(n - 1) / math.sqrt(denom)))


def smallest_confirmable(series: np.ndarray, n_trials: float, var_sharpe: float, lag: int, control_bar: float) -> dict[str, float] | None:
    """Size and reach (N984): the smallest mean this series could have had and still cleared both
    significance bars, holding its spread, length, skew and tails: a deflated Sharpe of MIN_DSR
    at n_trials, and an out-of-sample t above the control bar. None where neither can be read.
    Returns the mean and the t it means."""
    n = len(series)
    if n < 3:
        return None
    sd = float(series.std(ddof=1))
    lrv = long_run_var(series, lag)
    if sd <= 0 or lrv <= 0:
        return None
    se = math.sqrt(lrv / n)
    n_eff = max(2.0, n * float(series.var()) / lrv)
    sr0 = expected_max_sharpe(n_trials, var_sharpe)
    z = float(norm.ppf(MIN_DSR))
    g3 = float(skew(series))
    k = (float(kurtosis(series, fisher=False)) - 1) / 4
    # (sr - sr0)^2 (n_eff - 1) = z^2 (1 - g3 sr + k sr^2), the larger root above sr0.
    a2 = n_eff - 1
    A, B, C = a2 - z * z * k, -2 * a2 * sr0 + z * z * g3, a2 * sr0 * sr0 - z * z
    roots: list[float] = []
    if abs(A) > 1e-12:
        disc = B * B - 4 * A * C
        if disc >= 0:
            roots = [(-B + sgn * math.sqrt(disc)) / (2 * A) for sgn in (1, -1)]
    elif abs(B) > 1e-12:
        roots = [-C / B]
    above = [r for r in roots if r >= sr0]
    mean_dsr = max(above) * sd if above else math.inf
    mean = max(mean_dsr, control_bar * se, 0.0)
    if not math.isfinite(mean):
        return None
    return {"mean": mean, "t": mean / se}


def with_missing(series: np.ndarray, has: np.ndarray, events: int, missing: float, value: float) -> np.ndarray:
    """The daily series with `missing` events at `value` spread over its signal days (bias bound)."""
    if events <= 0 or missing <= 0 or len(series) == 0:
        return series
    share = missing / (events + missing)
    out = series.copy()
    out[has] = series[has] * (1 - share) + value * share
    return out


#: Sources of a fold's rules besides the search (N898): (ds, excess, win, train, test, source,
#: fold, control, ledger, on_trial) -> the fold's trials, best first, each added to the ledger.
FoldRules = Callable[..., list["Trial"]]
def named_rules(
    ds: Dataset,
    excess: np.ndarray,
    win: np.ndarray,
    train: np.ndarray,
    test: np.ndarray,
    source: dict[str, Any],
    fold: int,
    control: bool,
    ledger: Ledger,
    on_trial: Callable[[], None],
) -> list[Trial]:
    """Rules the person named (N899): the same rules in every fold, each condition's threshold the
    feature's quantile on the fold's training rows. Each rule scored is one trial; all are kept,
    in the order named, so every test year scores every rule."""
    train_p, test_p = period_days(ds, train), period_days(ds, test)
    trials: list[Trial] = []
    for rule in source["rules"]:
        atoms: list[Atom] = []
        levels: list[float] = []
        mask = np.ones(len(ds.day), bool)
        for c in rule:
            if c["column"] not in ds.columns:
                raise ValueError(f"Feature {c['column']} is not in this library")
            a = Atom(ds.columns.index(c["column"]), str(c["side"]), float(c["q"]))
            lv = float(thresholds(ds.X[train, a.col], (a.q,))[0])
            atoms.append(a)
            levels.append(lv)
            mask &= atom_mask(ds.X, a, lv) if np.isfinite(lv) else np.zeros(len(mask), bool)
        tr = stats_of(ds, mask & train, excess, win, train_p)
        te = stats_of(ds, mask & test, excess, win, test_p)
        trial = Trial(len(ledger.trials) + 1, fold, control, tuple(atoms), tuple(levels), tr, te)
        trials.append(trial)
        ledger.add(trial, mask)
        on_trial()
    return trials


@dataclass
class SignCounts:
    """How often a sign came before a win, and a win after the sign (common design v1 §5)."""

    rows: int = 0  # rows looked at
    wins: int = 0  # of them, wins
    signed: int = 0  # rows with the sign
    signed_wins: int = 0  # rows with the sign that were wins
    expected: float = 0.0  # wins the sign's rows would have had at their own day's win rate

    def add(self, ds: Dataset, rows: np.ndarray, mask: np.ndarray, win: np.ndarray) -> None:
        rate = day_win_rate(ds, rows, win)
        self.rows += int(rows.sum())
        self.wins += int(win[rows].sum())
        self.signed += int(mask.sum())
        self.signed_wins += int(win[mask].sum())
        self.expected += float(rate[ds.day[mask]].sum())

    def figures(self) -> dict[str, float | int]:
        others = self.rows - self.wins
        return {
            "rows": self.rows,
            "signed": self.signed,
            # Of the winners, the share that had the sign; of all other rows, the share that had it.
            "winnersWithSign": self.signed_wins / self.wins if self.wins else 0.0,
            "othersWithSign": (self.signed - self.signed_wins) / others if others else 0.0,
            # Of the rows with the sign, the share that won; of all rows, the share that won.
            "winRateWithSign": self.signed_wins / self.signed if self.signed else 0.0,
            "baseRate": self.wins / self.rows if self.rows else 0.0,
            # Wins after the sign against the average stock on the same days (owner, 2026-12-26).
            "timesSameDay": self.signed_wins / self.expected if self.expected > 0 else 0.0,
        }


def day_win_rate(ds: Dataset, rows: np.ndarray, win: np.ndarray) -> np.ndarray:
    """Each session's share of wins among `rows` (0 where the session has none)."""
    n = len(ds.days)
    cnt = np.bincount(ds.day[rows], minlength=n)
    wins = np.bincount(ds.day[rows], weights=win[rows].astype(np.float64), minlength=n)
    return np.divide(wins, cnt, out=np.zeros(n), where=cnt > 0)


PRECURSOR_KEEP = 20
NEAR_COPY = 0.8
NEAR_COPY_ROWS = 20_000


def precursor_rules(
    ds: Dataset,
    excess: np.ndarray,
    win: np.ndarray,
    train: np.ndarray,
    test: np.ndarray,
    source: dict[str, Any],
    fold: int,
    control: bool,
    ledger: Ledger,
    on_trial: Callable[[], None],
) -> list[Trial]:
    """What came before the winners (N901), on the fold's training rows only.

    Every feature at each of the six conditions the search uses is ranked by how many times as
    often a win followed it as for the average stock on the same sessions (wins with the sign ÷
    the wins those rows would have had at their own day's win rate). A condition needs the
    search's minimum events and days. Features that move together (|correlation| above 0.8 on a
    sample of training rows) count as one, the best kept; conditions on market-wide columns alone
    are never kept, since they pick every stock on their days, but may be half of a pair. Then pairs
    of kept conditions (and of a kept condition with a market-wide one), ranked the same way. The
    fold's rules are the kept conditions and pairs, scored on the test year like any others."""
    keep = int(source.get("keep", PRECURSOR_KEEP))
    rows = np.flatnonzero(train)
    if len(rows) == 0:
        return []
    wr = win[rows].astype(bool)
    dr = ds.day[rows]
    rate = day_win_rate(ds, train, win)[dr]
    n_days = len(ds.days)
    market = frozenset(ds.market_cols)

    def figure(m: np.ndarray) -> float | None:
        n = int(m.sum())
        if n < MIN_TRAIN_EVENTS:
            return None
        if np.count_nonzero(np.bincount(dr[m], minlength=n_days)) < MIN_TRAIN_DAYS:
            return None
        exp = float(rate[m].sum())
        return float(wr[m].sum()) / exp if exp > 0 else None

    def _col_mask(a: Atom, lv: float) -> np.ndarray:
        """A condition on the training rows, one column read at a time (the rows are many)."""
        col = ds.X[rows, a.col]
        with np.errstate(invalid="ignore"):
            return (col >= lv) if a.side == "ge" else (col <= lv)

    conds: list[tuple[float, Atom, float]] = []
    for c in range(ds.X.shape[1]):
        col = ds.X[rows, c]
        for qs, side in ((LOW_QUANTILES, "le"), (HIGH_QUANTILES, "ge")):
            for q, lv in zip(qs, thresholds(col, qs)):
                if not np.isfinite(lv):
                    continue
                with np.errstate(invalid="ignore"):
                    m = (col >= lv) if side == "ge" else (col <= lv)
                f = figure(m)
                if f is not None:
                    conds.append((f, Atom(c, side, q), float(lv)))
    conds.sort(key=lambda x: (-x[0], x[1].key))

    # Near copies: correlation on a fixed sample of training rows (missing values at the column mean).
    rng = np.random.default_rng(fold)
    pick = rows[np.sort(rng.choice(len(rows), min(NEAR_COPY_ROWS, len(rows)), replace=False))]
    sample = ds.X[pick].astype(np.float64)
    finite = np.isfinite(sample)
    cnt = finite.sum(axis=0)
    means = np.divide(np.where(finite, sample, 0).sum(axis=0), cnt, out=np.zeros(sample.shape[1]), where=cnt > 0)
    sample = np.where(finite, sample, means[None, :])
    with np.errstate(invalid="ignore", divide="ignore"):
        corr = np.nan_to_num(np.corrcoef(sample, rowvar=False))

    kept: list[tuple[float, Atom, float]] = []
    for item in conds:
        if len(kept) >= keep:
            break
        a = item[1]
        if a.col in market:
            continue
        if any(a.col == k[1].col or abs(corr[a.col, k[1].col]) > NEAR_COPY for k in kept):
            continue
        kept.append(item)
    # Market-wide conditions as the other half of a pair: one per column, the strongest by itself.
    partners: dict[int, tuple[float, Atom, float]] = {}
    for item in conds:
        if item[1].col in market and item[1].col not in partners:
            partners[item[1].col] = item
    pool = kept + list(partners.values())
    masks = [_col_mask(x[1], x[2]) for x in pool]
    pairs: list[tuple[float, tuple[Atom, Atom], tuple[float, float]]] = []
    for i, x in enumerate(kept):
        for j in range(i + 1, len(pool)):
            y = pool[j]
            if y[1].col == x[1].col or abs(corr[x[1].col, y[1].col]) > NEAR_COPY:
                continue
            f = figure(masks[i] & masks[j])
            if f is not None:
                pairs.append((f, (x[1], y[1]), (x[2], y[2])))
    pairs.sort(key=lambda p: (-p[0], "&".join(sorted(a.key for a in p[1]))))

    train_p, test_p = period_days(ds, train), period_days(ds, test)
    trials: list[Trial] = []
    rules = [((k[1],), (k[2],)) for k in kept] + [(p[1], p[2]) for p in pairs[:keep]]
    for atoms, levels in rules:
        mask = np.ones(len(ds.day), bool)
        for a, lv in zip(atoms, levels):
            mask &= atom_mask(ds.X, a, lv)
        tr = stats_of(ds, mask & train, excess, win, train_p)
        te = stats_of(ds, mask & test, excess, win, test_p)
        trial = Trial(len(ledger.trials) + 1, fold, control, tuple(atoms), tuple(levels), tr, te)
        trials.append(trial)
        ledger.add(trial, mask)
        on_trial()
    return trials


SOURCES: dict[str, FoldRules | None] = {
    "search": None,
    "named": named_rules,
    "precursor": precursor_rules,
}
#: Rules a fold keeps for its test year, by source; a source not listed keeps all it made.
FOLD_KEEP = {"search": FOLD_TOP_RULES}


def run_discovery(
    ds: Dataset,
    seed: int,
    trial_cap: int,
    max_conditions: int,
    progress: Progress = lambda stage, done, total: None,
    control_runs: int = CONTROL_RUNS,
    source: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], Ledger]:
    """One discovery run. `source` says where a fold's rules come from (common design v1, N898):
    a search (the default: the screen and beam search, exactly as before) or another source that
    makes the fold's rules; everything after the rules is shared."""
    kind = str((source or {}).get("kind", "search"))
    if kind not in SOURCES:
        raise ValueError(f"Rules from '{kind}' are not available in this engine")
    folds = [y for y in TEST_YEARS if (ds.year == y).any() and (ds.year < y).any()]
    # The search's budget per fold is unchanged (O321); each control run gets the same budget,
    # so its best rules are as selected as the search's.
    per_fold = max(1, trial_cap // (2 * max(len(folds), 1)))
    if kind == "named":
        per_fold = len((source or {}).get("rules", []))
    elif kind == "precursor":
        per_fold = 2 * int((source or {}).get("keep", PRECURSOR_KEEP))
    ledger = Ledger(len(ds.day), seed)
    total = per_fold * len(folds) * (1 + control_runs)
    done = [0]

    def tick(stage: str) -> Callable[[], None]:
        def f() -> None:
            done[0] += 1
            if done[0] % 250 == 0:
                progress(stage, done[0], total)

        return f

    shuffles = [block_shuffle(ds, seed + 1000 * k) for k in range(control_runs)]
    runs: list[dict[str, Any]] = []
    screens: list[dict[str, Any]] = []
    for r in range(1 + control_runs):
        control = r > 0
        excess, win, usable = shuffles[r - 1] if control else (ds.excess, ds.win, np.ones(len(ds.day), bool))
        picks: list[tuple[int, Trial]] = []
        method: list[np.ndarray] = []
        for y in folds:
            train, test = fold_rows(ds, y)
            train &= usable
            test &= usable
            if kind == "search":
                progress("control" if control else "screening", done[0], total)
                sc = screen(ds, train, win, seed + y + 100_000 * r)
                if not control:
                    screens.append({"testYear": y, **{k: v for k, v in sc.items() if k != "importance"}, "_imp": sc["importance"]})
                progress("control" if control else "searching", done[0], total)
                ranked = beam_search(
                    ds, excess, win, train, test, sc["top"], per_fold, max_conditions, y, control, ledger,
                    tick("control" if control else "searching"),
                )
            else:
                progress("control" if control else "searching", done[0], total)
                ranked = SOURCES[kind](
                    ds, excess, win, train, test, source or {}, y, control, ledger,
                    tick("control" if control else "searching"),
                )
            chosen: list[Trial] = []
            keep = FOLD_KEEP.get(kind, len(ranked))
            for t in ranked:
                if len(chosen) >= keep:
                    break
                if any(t.rule_key() == c.rule_key() for c in chosen):
                    continue
                chosen.append(t)
            picks.extend((y, t) for t in chosen)
            if chosen:
                best = chosen[0]
                m = np.ones(len(ds.day), bool)
                for a, lv in zip(best.atoms, best.levels):
                    m &= atom_mask(ds.X, a, lv)
                method.append(day_series(ds, m & test, excess, period_days(ds, test))[0])
        runs.append({"picks": picks, "method": np.concatenate(method) if method else np.zeros(0)})

    progress("validating", done[0], total)
    main_trials = [t for t in ledger.trials if not t.control]
    raw = len(main_trials)
    effective, ratio = effective_count(ledger, raw)
    # The spread of Sharpe across the tries that could have been picked (same bar as the ranking).
    market = frozenset(ds.market_cols)
    sharpes = np.array([t.train.sharpe for t in main_trials if qualifies(t, market)])
    var_sharpe = float(sharpes.var(ddof=1)) if len(sharpes) > 1 else 0.0

    def candidates(picks: list[tuple[int, Trial]], excess: np.ndarray, win: np.ndarray, usable: np.ndarray) -> list[dict[str, Any]]:
        """Every rule a fold chose, scored in every test year with that year's own training
        thresholds. Years from the first fold that chose it on are out of sample: they carry
        the significance figures; all years count for steadiness (O322: 6 of 8)."""
        first: dict[str, int] = {}
        rule: dict[str, Trial] = {}
        chosen_by: dict[str, int] = {}
        for y, t in picks:
            k = t.rule_key()
            first[k] = min(first.get(k, y), y)
            rule.setdefault(k, t)
            chosen_by[k] = chosen_by.get(k, 0) + 1
        out = []
        for key, t in rule.items():
            series_parts, has_parts, years, events, hits = [], [], [], 0, 0.0
            sign = SignCounts()
            # The out-of-sample series on the grid of every session (0 elsewhere): for how alike
            # the candidates are.
            grid = np.zeros(len(ds.days))
            for y in folds:
                train, test = fold_rows(ds, y)
                train &= usable
                test &= usable
                period = period_days(ds, test)
                m = test.copy()
                levels = []
                for a in t.atoms:
                    lv = float(thresholds(ds.X[train, a.col], (a.q,))[0])
                    levels.append(lv)
                    m &= atom_mask(ds.X, a, lv) if np.isfinite(lv) else np.zeros(len(m), bool)
                st = stats_of(ds, m, excess, win, period)
                oos = y >= first[key]
                if oos:
                    sr, hs = day_series(ds, m, excess, period)
                    grid[np.flatnonzero(period)] = sr
                    series_parts.append(sr)
                    has_parts.append(hs)
                    events += st.events
                    hits += st.hit_rate * st.events
                    if kind == "precursor":
                        sign.add(ds, test, m, win)
                years.append({"year": y, **st.as_dict(), "levels": levels, "outOfSample": oos})
            series = np.concatenate(series_parts) if series_parts else np.zeros(0)
            has = np.concatenate(has_parts) if has_parts else np.zeros(0, bool)
            st = series_stats(series, has, events, hits / events if events else 0.0, ds.horizon - 1, ds.horizon)
            out.append(
                {
                    "key": key,
                    # Frozen thresholds: the quantile over the whole search period (never the lockbox).
                    "atoms": [
                        {"col": a.col, "column": ds.columns[a.col], "side": a.side, "q": a.q,
                         "level": float(thresholds(ds.X[:, a.col], (a.q,))[0])}
                        for a in t.atoms
                    ],
                    "foldsChosen": chosen_by[key],
                    "firstChosen": first[key],
                    "years": years,
                    "events": events,
                    "days": st.days,
                    "sessions": st.sessions,
                    "episodes": st.episodes,
                    "mean": st.mean,
                    "sharpe": st.sharpe,
                    "t": st.t,
                    "_series": series,
                    "_has": has,
                    "_grid": grid,
                    # What came before the winners (N901): the sign's figures out of sample.
                    **({"precursor": sign.figures()} if kind == "precursor" else {}),
                }
            )
        out.sort(key=lambda c: -c["t"])
        return out

    real = candidates(runs[0]["picks"], ds.excess, ds.win, np.ones(len(ds.day), bool))
    ctrls = [candidates(runs[r]["picks"], *shuffles[r - 1]) for r in range(1, 1 + control_runs)]
    ctrl = sorted((c for cs in ctrls for c in cs), key=lambda c: -c["t"])
    # Pooled control bar: every shuffle's candidates together.
    ctrl_t = np.array([c["t"] for c in ctrl]) if ctrl else np.zeros(1)
    control_p95 = float(np.percentile(ctrl_t, CONTROL_PERCENTILE))
    # A fall (N980): the control's other tail, for the same rules read the other way, and never
    # easier than the rise's bar mirrored.
    control_p05 = min(float(np.percentile(ctrl_t, 100.0 - CONTROL_PERCENTILE)), -control_p95)
    control_p95_each = [
        float(np.percentile([c["t"] for c in cs], CONTROL_PERCENTILE)) if cs else 0.0 for cs in ctrls
    ]

    # Out-of-sample correction (Yong 2026-12-17): the candidates tested out of sample are the
    # tries, grouped by how alike their out-of-sample series are; the Sharpe spread is theirs.
    # The full training count still ranks rules in sample, and the control prices the search.
    oos_tested = len(real)
    oos_effective, oos_ratio = participation(np.array([c["_grid"] for c in real]), oos_tested) if real else (1.0, 1.0)
    enough = [c["sharpe"] for c in real if c["days"] >= MIN_OOS_DAYS]
    spread = enough if len(enough) > 1 else [c["sharpe"] for c in real]
    oos_var_sharpe = float(np.var(spread, ddof=1)) if len(spread) > 1 else 0.0

    # O315 bias bound: member-days the lake has no prices for, at the priced events' rate.
    priced_by_year = {int(y): int((ds.year == y).sum()) for y in folds}
    worst = float(np.percentile(ds.excess, 1)) if len(ds.excess) else 0.0
    # For a fall the worst case for the missing events is the best 1% of excess moves (N980).
    best = float(np.percentile(ds.excess, 99)) if len(ds.excess) else 0.0
    left = ds.left_index if ds.left_index is not None else np.zeros(len(ds.day), bool)
    departed = float(ds.excess[left].mean()) if left.any() else 0.0

    for c in real:
        missing = sum(
            yr["events"] * ds.unpriced_by_year.get(yr["year"], 0) / max(priced_by_year.get(yr["year"], 1), 1)
            for yr in c["years"]
            if yr["outOfSample"]
        )
        s = c.pop("_series")
        has = c.pop("_has")
        c.pop("_grid")
        lag = ds.horizon - 1
        c["dsrRaw"] = deflated_sharpe(s, oos_tested, oos_var_sharpe, lag)
        c["dsrEffective"] = deflated_sharpe(s, oos_effective, oos_var_sharpe, lag)
        ws = with_missing(s, has, c["events"], missing, worst)
        avg = with_missing(s, has, c["events"], missing, departed)
        c["bias"] = {
            "missingEvents": missing,
            "worstExcess": worst,
            "worstMean": float(ws.mean()) if len(ws) else 0.0,
            "worstDsrEffective": deflated_sharpe(ws, oos_effective, oos_var_sharpe, lag),
            "departedExcess": departed,
            "averageMean": float(avg.mean()) if len(avg) else 0.0,
        }
        # Steadiness on out-of-sample years only (Yong 2026-12-17).
        c["oosYears"] = sum(1 for yr in c["years"] if yr["outOfSample"])
        c["yearsPositive"] = sum(1 for yr in c["years"] if yr["outOfSample"] and yr["events"] > 0 and yr["mean"] > 0)
        c["verdict"] = verdict(c, control_p95)
        # The smallest effect this candidate could have confirmed (N984), on its own spread.
        sm = smallest_confirmable(s, oos_effective, oos_var_sharpe, lag, control_p95)
        if sm is not None:
            c["smallest"] = sm
        # The same rule read as a fall (N980), its own verdict beside the rise's, which is
        # unchanged. The second reading is a second test of each rule, so its deflated Sharpe
        # counts twice the out-of-sample tries.
        wf = with_missing(s, has, c["events"], missing, best)
        fall = {
            "t": -c["t"],
            "dsrEffective": deflated_sharpe(-s, 2 * oos_effective, oos_var_sharpe, lag),
            "yearsNegative": sum(1 for yr in c["years"] if yr["outOfSample"] and yr["events"] > 0 and yr["mean"] < 0),
            "worstMean": float(wf.mean()) if len(wf) else 0.0,
            "worstDsrEffective": deflated_sharpe(-wf, 2 * oos_effective, oos_var_sharpe, lag),
        }
        fall["verdict"] = fall_verdict(c, fall, control_p05)
        c["fall"] = fall
    ledger.tested = real
    for c in ctrl:
        c.pop("_series", None)
        c.pop("_has", None)
        c.pop("_grid", None)

    imp = np.array([s.pop("_imp") for s in screens]) if screens else np.zeros((0, ds.X.shape[1]))
    in_top = np.zeros(ds.X.shape[1], dtype=int)
    for s in screens:
        for col in s["top"]:
            in_top[col] += 1
    features = [
        {
            "col": int(c),
            "column": ds.columns[c],
            "folds": int(in_top[c]),
            "meanImportance": float(imp[:, c].mean()) if len(imp) else 0.0,
            "stable": bool(in_top[c] > len(screens) / 2),
            "oneYear": bool(in_top[c] == 1),
        }
        for c in np.argsort(-in_top, kind="stable")
        if in_top[c] > 0
    ]
    method_series = runs[0]["method"]
    ctrl_method_t = [hac_t(runs[r]["method"], ds.horizon - 1) for r in range(1, 1 + control_runs)]
    result = {
        "folds": folds,
        "trials": {"total": len(ledger.trials), "search": raw, "control": len(ledger.trials) - raw, "effective": effective, "effectiveRatio": ratio, "perFold": per_fold},
        "varSharpe": var_sharpe,
        "outOfSample": {"tested": oos_tested, "effective": oos_effective, "effectiveRatio": oos_ratio, "varSharpe": oos_var_sharpe},
        "screens": [{k: (v if k != "top" else [ds.columns[i] for i in v]) for k, v in s.items()} for s in screens],
        "features": features,
        "candidates": real[:20],
        # Size and reach (N984): the smallest mean a day the candidates tested out of sample
        # could have confirmed (their median, and the best-placed), from the effective tries.
        "reach": reach_of(real, oos_effective, oos_var_sharpe, control_p95),
        "control": {
            "candidates": len(ctrl),
            "p95": control_p95,
            "p05": control_p05,
            "best": ctrl[0]["t"] if ctrl else 0.0,
            "runs": control_runs,
            "p95Each": control_p95_each,
        },
        "method": {
            "days": int(len(method_series)),
            "mean": float(method_series.mean()) if len(method_series) else 0.0,
            "t": hac_t(method_series, ds.horizon - 1),
            # The mean of the control runs' yearly-top-rule t.
            "controlT": float(np.mean(ctrl_method_t)) if ctrl_method_t else 0.0,
        },
        "dataset": {"rows": int(len(ds.day)), "days": len(ds.days), "features": ds.X.shape[1], "unpricedByYear": ds.unpriced_by_year},
    }
    if kind != "search":  # a search's result keeps its exact shape (its digest is compared)
        result["source"] = kind
    return result, ledger


def reach_of(real: list[dict[str, Any]], effective: float, var_sharpe: float, control_p95: float) -> dict[str, Any]:
    """The run's size and reach (N984): from its effective out-of-sample tries and the events its
    candidates had out of sample, the smallest effect it could have confirmed."""
    sm = [c["smallest"] for c in real if "smallest" in c]
    means = sorted(x["mean"] for x in sm)
    return {
        "effectiveTries": effective,
        "controlP95": control_p95,
        "expectedBestSharpe": expected_max_sharpe(effective, var_sharpe),
        "candidates": len(sm),
        "medianMean": float(np.median(means)) if means else None,
        "lowestMean": means[0] if means else None,
        "medianT": float(np.median([x["t"] for x in sm])) if sm else None,
        "medianEvents": float(np.median([c["events"] for c in real])) if real else None,
    }


def fall_verdict(c: dict[str, Any], f: dict[str, Any], control_p05: float) -> dict[str, str]:
    """A rule read as a fall (N980): the rise's bars mirrored. Too few is the rise's own."""
    if c["verdict"]["code"] == "too_few":
        return c["verdict"]
    if f["dsrEffective"] < MIN_DSR:
        return {"code": "not_significant", "text": "As a fall: not significant after correction"}
    if c["t"] >= control_p05:
        return {"code": "control", "text": "As a fall: no worse than the control"}
    need_years = years_needed(c["oosYears"])
    if f["yearsNegative"] < need_years:
        return {
            "code": "unsteady",
            "text": f"As a fall: negative in {f['yearsNegative']} of {c['oosYears']} out-of-sample years; needs {need_years}",
        }
    if f["worstDsrEffective"] < MIN_DSR or f["worstMean"] >= 0:
        return {"code": "bias", "text": "As a fall: not trusted, missing former-member prices"}
    return {"code": "holds_up", "text": "Holds up as a fall"}


def years_needed(oos_years: int) -> int:
    """Positive out-of-sample years a candidate needs: 75% of them, rounded up."""
    return math.ceil(MIN_POSITIVE_SHARE * oos_years - 1e-9)


def verdict(c: dict[str, Any], control_p95: float) -> dict[str, str]:
    """The plain-language verdict and the first bar a candidate misses (O322)."""
    if c["events"] < MIN_EVENTS or c["days"] < MIN_OOS_DAYS or c["episodes"] < MIN_EPISODES:
        return {
            "code": "too_few",
            "text": (
                f"Too few out of sample: {c['events']:,} events on {c['days']:,} days in {c['episodes']:,} "
                f"separate holding periods; needs {MIN_EVENTS}, {MIN_OOS_DAYS} and {MIN_EPISODES}"
            ),
        }
    if c["oosYears"] < MIN_OOS_YEARS:
        return {
            "code": "too_few",
            "text": f"Too few out-of-sample years: {c['oosYears']}; needs {MIN_OOS_YEARS}",
        }
    if c["dsrEffective"] < MIN_DSR:
        return {"code": "not_significant", "text": "Not significant after correction"}
    if c["t"] <= control_p95:
        return {"code": "control", "text": "No better than the control"}
    need_years = years_needed(c["oosYears"])
    if c["yearsPositive"] < need_years:
        return {
            "code": "unsteady",
            "text": f"Positive in {c['yearsPositive']} of {c['oosYears']} out-of-sample years; needs {need_years}",
        }
    if c["bias"]["worstDsrEffective"] < MIN_DSR or c["bias"]["worstMean"] <= 0:
        return {"code": "bias", "text": "Not trusted: missing former-member prices"}
    return {"code": "holds_up", "text": "Holds up"}


def lockbox_figures(ds: Dataset, atoms: list[dict[str, Any]]) -> dict[str, Any]:
    """A frozen candidate on the lockbox rows (V2): its frozen thresholds, nothing refitted."""
    m = np.ones(len(ds.day), bool)
    for a in atoms:
        if a["column"] not in ds.columns:
            raise ValueError(f"column {a['column']} is not in this library")
        m &= atom_mask(ds.X, Atom(ds.columns.index(a["column"]), a["side"], float(a["q"])), float(a["level"]))
    st = stats_of(ds, m, ds.excess, ds.win, period_days(ds, np.ones(len(ds.day), bool)))
    years = []
    for y in sorted({int(v) for v in ds.year}):
        ys = stats_of(ds, m & (ds.year == y), ds.excess, ds.win, period_days(ds, ds.year == y))
        years.append({"year": y, **ys.as_dict()})
    return {"rows": int(len(ds.day)), **st.as_dict(), "years": years}
