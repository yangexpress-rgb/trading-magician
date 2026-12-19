"""Index outlook Phase 2 step 2: automated setup discovery (spec section 6c, readings 19, 20, 24, 39).

The machine proposes setups itself: rules of one to three conditions, each a threshold on one
section 5 column at a quantile cut point frozen from the discovery years, joined by AND, plus
(pre-open only) an optional fourth condition from the pre-market family. Three stages, never
reused:

1. Discover on 2016-2020 (member-free rules of the close-to-close series also on 1990-2015,
   from ``history.parquet``): at least 60 days and an up rate of 60% or more (40% or less).
2. Confirm on 2021: the up rate stays above 55% (below 45%) with at least 15 days; a rule with
   fewer than 15 days skips the check and is tagged "not checked in 2021" (reading 20). Then
   near-duplicates (more than 70% of fired days shared, Jaccard over 2016-2021) keep only the
   simplest.
3. Validate on 2022-2024: Wilson 90% interval clear of 55% and the base up rate of those days
   (45% and the base rate for down rules), holds in 2 of 3 years, Benjamini-Hochberg q = 0.10
   over every rule of every series that reached this stage.

Separation of the years is built into how the data is read: ``discover`` (stages 1-2) seals the
labels of 2022 and later before anything else touches them, and ``validate`` (stage 3) refuses
to run without a pre-commit file that names the stage-2 result's hash, and runs once per
pre-commit (every start is logged; a run that crashed before writing a score may start again
on the same hash). ``tests/test_lab_outlook_discovery.py`` checks both.

Expected false finds come from rerunning the whole search on labels shuffled in month blocks
(reading 19): ``discover`` reruns stages 1-2 on 2016-2021 labels, ``validate`` reruns all three
stages. The report shows the distribution.

Series and snapshots: the ten models of Phase 2 (evening: SPX/NDX close-to-close, open-to-close,
overnight; pre-open: SPX/NDX close-to-close, open-to-close). Evening rules use close-snapshot
columns only; a pre-open rule has at least one pre-market or earnings condition. The named
setups (the ``setup_*`` flags) are not search material; they are reported beside the machine's.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

import numpy as np

from lab import outlook as ol

DISCOVERY_VERSION = "outlook-discovery 1"
VERSION_DIR = "v1"

DISCOVER_YEARS = (2016, 2020)
HISTORY_FIRST_YEAR = 1990  # member-free rules of the close-to-close series (reading 19)
CONFIRM_YEAR = 2021
VALIDATE_YEARS = (2022, 2023, 2024)
SEALED_FROM = dt.date(2022, 1, 1)
HOLDOUT_FROM = dt.date(2025, 1, 2)

LOW_Q = (0.1, 0.2, 0.3)
HIGH_Q = (0.7, 0.8, 0.9)
MIN_DISCOVER_DAYS = 60
DISCOVER_UP, DISCOVER_DOWN = 0.60, 0.40
MIN_CONFIRM_DAYS = 15
CONFIRM_UP, CONFIRM_DOWN = 0.55, 0.45
DUPLICATE_JACCARD = 0.70
SETUP_UP, SETUP_DOWN = 0.55, 0.45
BH_Q = 0.10
YEARS_TO_HOLD = 2
WILSON_Z = 1.645
PREMARKET_COVERAGE = 0.5  # median share of weight traded by 09:05 (readings 4 and 19)
BEAM = 300  # the strongest pairs (and triples, for the pre-open 4th condition) extended by one more condition
SHUFFLES = 100

#: The ten models: (index, label, snapshot).
TARGETS: tuple[tuple[str, str, str], ...] = tuple(
    [(i, lab, "close") for i in ("spx", "ndx") for lab in ("cc", "oc", "co")]
    + [(i, lab, "preopen") for i in ("spx", "ndx") for lab in ("cc", "oc")]
)
CLOSE_FAMILIES = ("own", "vol", "members", "cross", "calendar")
PREOPEN_FAMILIES = ("premarket", "earnings")
#: The earnings robustness runs of reading 21 (confirmed-only, shifted) are for the model report,
#: not search material.
LEFT_OUT = ("earn_weight_confirmed", "earn_pre_move_confirmed", "earn_weight_shifted", "earn_pre_move_shifted")


def emit(**kw: Any) -> None:
    ol.emit(**kw)


# ---------------------------------------------------------------------------
# Data


@dataclass
class Frame:
    """One index's rows: the member-free history (1990-2015) then the feature table (2016 on)."""

    days: np.ndarray  # datetime64[D]
    X: dict[str, np.ndarray]
    labels: dict[str, np.ndarray]
    history_rows: int

    @property
    def years(self) -> np.ndarray:
        return self.days.astype("datetime64[Y]").astype(int) + 1970


@dataclass
class Data:
    frames: dict[str, Frame]
    columns: dict[str, tuple[str, str]]  # name -> (family, snapshot)
    inputs: dict[str, Any]  # hashes of the files read


def _table(path: Path) -> dict[str, np.ndarray]:
    import pyarrow.parquet as pq  # noqa: PLC0415

    t = pq.read_table(path)
    return {name: t.column(name).to_numpy(zero_copy_only=False) for name in t.column_names}


def frames_from(table: dict[str, np.ndarray], history: dict[str, np.ndarray] | None, columns: dict[str, tuple[str, str]]) -> dict[str, Frame]:
    out: dict[str, Frame] = {}
    for index in ol.INDEXES:
        parts = []
        if history is not None:
            parts.append((history, history["index"] == index))
        parts.append((table, table["index"] == index))
        days = np.concatenate([np.asarray(t["day"][m], dtype="datetime64[D]") for t, m in parts])
        X: dict[str, np.ndarray] = {}
        for name, (family, _snap) in columns.items():
            if family == "label":
                continue
            X[name] = np.concatenate([np.asarray(t[name][m], float) if name in t else np.full(int(m.sum()), np.nan) for t, m in parts])
        labels = {}
        for lab in ("cc", "oc", "co"):
            key = f"label_{lab}"
            labels[lab] = np.concatenate([np.asarray(t[key][m], float) if key in t else np.full(int(m.sum()), np.nan) for t, m in parts])
        order = np.argsort(days, kind="stable")
        out[index] = Frame(days[order], {k: v[order] for k, v in X.items()}, {k: v[order] for k, v in labels.items()},
                           int(parts[0][1].sum()) if history is not None else 0)
    return out


def load(feature_dir: Path) -> Data:
    manifest = json.loads((feature_dir / "manifest.json").read_text())
    columns = {c["name"]: (c["family"], c["snapshot"]) for c in manifest["columns"]}
    history = None
    inputs = {"feature_version": manifest["feature_version"], "features_sha256": manifest["data_sha256"]}
    if "history" in manifest:
        history = _table(feature_dir / manifest["history"]["file"])
        inputs["history_sha256"] = manifest["history"]["data_sha256"]
    return Data(frames_from(_table(feature_dir / "features.parquet"), history, columns), columns, inputs)


def seal(data: Data, before: dt.date = SEALED_FROM) -> Data:
    """Labels of ``before`` and later replaced by NaN: what stages 1-2 may see."""
    cut = np.datetime64(before)
    frames = {
        i: Frame(f.days, f.X, {k: np.where(f.days < cut, v, np.nan) for k, v in f.labels.items()}, f.history_rows)
        for i, f in data.frames.items()
    }
    return Data(frames, data.columns, data.inputs)


def coverage_years(frame: Frame) -> set[int]:
    """Years whose median pre-market coverage is at least 50% (readings 4 and 19)."""
    cov = frame.X.get("pre_coverage")
    if cov is None:
        return set()
    yrs = frame.years
    out = set()
    for y in np.unique(yrs):
        v = cov[(yrs == y) & np.isfinite(cov)]
        if len(v) and float(np.median(v)) >= PREMARKET_COVERAGE:
            out.add(int(y))
    return out


# ---------------------------------------------------------------------------
# Conditions


@dataclass(frozen=True)
class Condition:
    feature: str
    op: str  # "le", "ge" or "is" (a flag equal to 1)
    q: float | None  # the quantile the cut was taken at
    cut: float
    preopen: bool
    family: str

    def mask(self, x: np.ndarray) -> np.ndarray:
        with np.errstate(invalid="ignore"):
            if self.op == "le":
                return x <= self.cut
            if self.op == "ge":
                return x >= self.cut
            return x == 1.0

    def as_dict(self) -> dict[str, Any]:
        return {"feature": self.feature, "op": self.op, "q": self.q, "cut": self.cut, "family": self.family}


def conditions_for(frame: Frame, columns: dict[str, tuple[str, str]], label: str, eligible: set[int]) -> list[Condition]:
    """Every condition the search may use for one series, cut points frozen from its discovery
    years (rows with a value; for the close-to-close series the history counts for member-free
    columns). Pre-open columns take their cuts from the years with pre-market coverage only."""
    first = HISTORY_FIRST_YEAR if label == "cc" else DISCOVER_YEARS[0]
    yrs = frame.years
    rows = (yrs >= first) & (yrs <= DISCOVER_YEARS[1])
    out: list[Condition] = []
    for name, (family, snapshot) in columns.items():
        if family not in CLOSE_FAMILIES + PREOPEN_FAMILIES or name in LEFT_OUT:
            continue
        pre = family in PREOPEN_FAMILIES
        sel = rows & (np.isin(yrs, sorted(eligible)) if pre else True)
        x = frame.X[name][sel]
        x = x[np.isfinite(x)]
        if len(x) < MIN_DISCOVER_DAYS:
            continue
        if np.isin(x, (0.0, 1.0)).all():
            if (x == 1).any():
                out.append(Condition(name, "is", None, 1.0, pre, family))
            continue
        lo, hi = np.quantile(x, LOW_Q), np.quantile(x, HIGH_Q)
        for q, c in zip(LOW_Q, lo):
            out.append(Condition(name, "le", q, float(c), pre, family))
        for q, c in zip(HIGH_Q, hi):
            out.append(Condition(name, "ge", q, float(c), pre, family))
    return out


def condition_masks(frame: Frame, conds: list[Condition]) -> tuple[list[Condition], np.ndarray]:
    """Boolean rows per condition (a missing value never fires); identical masks kept once."""
    seen: dict[bytes, int] = {}
    keep, rows = [], []
    for c in conds:
        m = c.mask(frame.X[c.feature])
        key = np.packbits(m).tobytes() + c.feature.encode()
        if key in seen:
            continue
        seen[key] = len(keep)
        keep.append(c)
        rows.append(m)
    return keep, (np.array(rows) if rows else np.zeros((0, len(frame.days)), bool))


# ---------------------------------------------------------------------------
# The search (stage 1)


@dataclass
class Found:
    rules: np.ndarray  # (R, 4) condition ids, -1 padded
    n: np.ndarray
    k: np.ndarray
    tried: dict[str, int]
    top_triples: np.ndarray  # (<=BEAM, 3) strongest triples by |z| (handed to the pre-open search)


def _z(k: np.ndarray, n: np.ndarray, p0: float) -> np.ndarray:
    with np.errstate(all="ignore"):
        return np.where(n > 0, (k - n * p0) / np.sqrt(np.maximum(n, 1) * p0 * (1 - p0)), 0.0)


def _strong(n: np.ndarray, k: np.ndarray) -> np.ndarray:
    with np.errstate(all="ignore"):
        r = np.where(n > 0, k / np.maximum(n, 1), 0.5)
    return (n >= MIN_DISCOVER_DAYS) & ((r >= DISCOVER_UP) | (r <= DISCOVER_DOWN))


def _encode(rules: np.ndarray, K: int) -> np.ndarray:
    key = np.zeros(len(rules), np.int64)
    for c in range(rules.shape[1]):
        key = key * (K + 1) + (rules[:, c] + 1)
    return key


def search(
    M: np.ndarray,
    feat: np.ndarray,
    pre: np.ndarray,
    premarket: np.ndarray,
    y: np.ndarray,
    win: np.ndarray,
    *,
    need_pre: bool,
    allow: np.ndarray | None = None,
    bases: np.ndarray | None = None,
    beam: int = BEAM,
) -> Found:
    """Stage 1 over the window ``win`` (rows with a label): all single conditions, all pairs of
    conditions on different columns, the ``beam`` strongest pairs (by |z| against the window's base
    rate, with 60 days) extended by a third condition, and for the pre-open search the strongest
    triples (its own and ``bases``, the evening search's) extended by a fourth from the pre-market
    family. ``need_pre``: a rule needs at least one pre-open condition. ``allow``: the conditions
    this snapshot may use (the evening search leaves the pre-open columns out). Rules come back
    in the caller's condition ids."""
    sub = np.flatnonzero(allow) if allow is not None else np.arange(len(M))
    local = np.full(len(M), -1, np.int64)
    local[sub] = np.arange(len(sub))
    M, feat, pre, premarket = M[sub], feat[sub], pre[sub], premarket[sub]
    if bases is not None and len(bases):
        b = local[bases]
        bases = b[(b >= 0).all(1)]
    K = len(M)
    w = win & np.isfinite(y)
    # Up days: the label's return above zero (a tie is down, reading 24).
    yw = (y[w] > 0).astype(np.float32)
    A = M[:, w].astype(np.float32)
    p0 = float(yw.mean()) if len(yw) else 0.5
    tried = {"one": 0, "two": 0, "three": 0, "four": 0}
    rules_out: list[np.ndarray] = []
    n_out: list[np.ndarray] = []
    k_out: list[np.ndarray] = []

    def keep(r: np.ndarray, n: np.ndarray, k: np.ndarray) -> None:
        s = _strong(n, k)
        if s.any():
            pad = np.full((int(s.sum()), 4), -1, np.int64)
            pad[:, : r.shape[1]] = r[s]
            rules_out.append(pad)
            n_out.append(n[s])
            k_out.append(k[s])

    # One condition.
    n1, k1 = A.sum(1), A @ yw
    one = np.flatnonzero(pre) if need_pre else np.arange(K)
    tried["one"] = len(one)
    keep(one[:, None], n1[one], k1[one])
    # Two.
    N2, K2 = A @ A.T, (A * yw) @ A.T
    i, j = np.triu_indices(K, 1)
    ok = feat[i] != feat[j]
    if need_pre:
        ok &= pre[i] | pre[j]
    i, j = i[ok], j[ok]
    n2, k2 = N2[i, j], K2[i, j]
    tried["two"] = len(i)
    keep(np.c_[i, j], n2, k2)
    # Three: the strongest pairs, one more condition on another column.
    z2 = np.where(n2 >= MIN_DISCOVER_DAYS, np.abs(_z(k2, n2, p0)), -1.0)
    top = np.argsort(-z2, kind="stable")[: min(beam, int((z2 >= 0).sum()))]
    trip = np.zeros((0, 3), np.int64)
    n3 = k3 = np.zeros(0)
    if len(top):
        bi, bj = i[top], j[top]
        P = A[bi] * A[bj]
        N3, K3 = P @ A.T, (P * yw) @ A.T
        r, c = np.nonzero((feat[None, :] != feat[bi][:, None]) & (feat[None, :] != feat[bj][:, None]))
        trip = np.sort(np.c_[bi[r], bj[r], c], axis=1)
        n3, k3 = N3[r, c], K3[r, c]
        if need_pre:
            sel = pre[trip].any(1)
            trip, n3, k3 = trip[sel], n3[sel], k3[sel]
        _, first = np.unique(_encode(trip, K), return_index=True)
        trip, n3, k3 = trip[first], n3[first], k3[first]
    tried["three"] = len(trip)
    keep(trip, n3, k3)
    z3 = np.where(n3 >= MIN_DISCOVER_DAYS, np.abs(_z(k3, n3, p0)), -1.0)
    top3 = trip[np.argsort(-z3, kind="stable")[: min(beam, int((z3 >= 0).sum()))]]
    # Four (pre-open): the strongest triples, a fourth condition from the pre-market family.
    if need_pre and premarket.any():
        base = top3 if bases is None or not len(bases) else np.unique(np.r_[top3, bases], axis=0)
        P = A[base[:, 0]] * A[base[:, 1]] * A[base[:, 2]]
        nb, kb = P.sum(1), P @ yw
        zb = np.where(nb >= MIN_DISCOVER_DAYS, np.abs(_z(kb, nb, p0)), -1.0)
        base = base[np.argsort(-zb, kind="stable")[: min(beam, int((zb >= 0).sum()))]]
        if len(base):
            P = A[base[:, 0]] * A[base[:, 1]] * A[base[:, 2]]
            pm = np.flatnonzero(premarket)
            N4, K4 = P @ A[pm].T, (P * yw) @ A[pm].T
            fb = feat[base]
            r, c = np.nonzero((feat[pm][None, :] != fb[:, :1]) & (feat[pm][None, :] != fb[:, 1:2]) & (feat[pm][None, :] != fb[:, 2:3]))
            quad = np.sort(np.c_[base[r], pm[c]], axis=1)
            n4, k4 = N4[r, c], K4[r, c]
            _, first = np.unique(_encode(quad, K), return_index=True)
            quad, n4, k4 = quad[first], n4[first], k4[first]
            tried["four"] = len(quad)
            keep(quad, n4, k4)
    if rules_out:
        rules = np.concatenate(rules_out)
        n_all, k_all = np.concatenate(n_out), np.concatenate(k_out)
    else:
        rules, n_all, k_all = np.zeros((0, 4), np.int64), np.zeros(0), np.zeros(0)
    rules = np.where(rules >= 0, sub[np.maximum(rules, 0)], -1)
    return Found(rules, n_all.astype(int), np.rint(k_all).astype(int), tried, sub[top3] if len(top3) else top3)


def rule_rows(M: np.ndarray, rules: np.ndarray, cols: np.ndarray | None = None) -> np.ndarray:
    """(R, D) rows where each rule fires (optionally only on ``cols``)."""
    S = M if cols is None else M[:, cols]
    out = np.ones((len(rules), S.shape[1]), bool)
    for c in range(rules.shape[1]):
        ids = rules[:, c]
        has = ids >= 0
        out[has] &= S[ids[has]]
    return out


# ---------------------------------------------------------------------------
# Stage 2: the 2021 check and near-duplicates


def confirm(M: np.ndarray, rules: np.ndarray, n1: np.ndarray, k1: np.ndarray, y: np.ndarray, rows: np.ndarray) -> dict[str, np.ndarray]:
    """2021 counts per rule; who passes or skips the check (reading 20)."""
    cols = np.flatnonzero(rows & np.isfinite(y))
    F = rule_rows(M, rules, cols)
    n2 = F.sum(1)
    k2 = (F & (y[cols] > 0)).sum(1)
    up = k1 / np.maximum(n1, 1) >= DISCOVER_UP
    with np.errstate(all="ignore"):
        r2 = np.where(n2 > 0, k2 / np.maximum(n2, 1), np.nan)
    checked = n2 >= MIN_CONFIRM_DAYS
    passed = np.where(checked, np.where(up, r2 > CONFIRM_UP, r2 < CONFIRM_DOWN), True)
    return {"n": n2, "k": k2, "up": up, "checked": checked, "passed": passed}


def collapse(M: np.ndarray, rules: np.ndarray, order_key: np.ndarray, rows: np.ndarray, chunk: int = 2048) -> np.ndarray:
    """Indices of the rules kept once near-duplicates are merged: in order of ``order_key``
    (simplest first), a rule is dropped when more than 70% of its fired days (Jaccard, on
    ``rows``) are shared with a rule already kept."""
    order = np.lexsort(order_key[::-1]) if order_key.ndim > 1 else np.argsort(order_key, kind="stable")
    F = rule_rows(M, rules[order], np.flatnonzero(rows)).astype(np.float32)
    size = F.sum(1)
    kept: list[int] = []
    K = np.zeros((0, F.shape[1]), np.float32)
    Ks = np.zeros(0, np.float32)
    for s in range(0, len(F), chunk):
        B, bs = F[s : s + chunk], size[s : s + chunk]
        alive = np.ones(len(B), bool)
        if len(K):
            inter = B @ K.T
            jac = inter / np.maximum(bs[:, None] + Ks[None, :] - inter, 1)
            alive &= ~(jac > DUPLICATE_JACCARD).any(1)
        idx = np.flatnonzero(alive)
        if len(idx):
            inter = B[idx] @ B[idx].T
            jac = inter / np.maximum(bs[idx][:, None] + bs[idx][None, :] - inter, 1)
            take = np.zeros(len(idx), bool)
            for a in range(len(idx)):
                if not (jac[a, :a][take[:a]] > DUPLICATE_JACCARD).any():
                    take[a] = True
            new = idx[take]
            kept.extend((s + new).tolist())
            K = np.r_[K, B[new]]
            Ks = np.r_[Ks, bs[new]]
    return order[np.array(kept, dtype=int)]


# ---------------------------------------------------------------------------
# Stage 3


def wilson(k: int, n: int, z: float = WILSON_Z) -> tuple[float, float]:
    lo, hi = ol.wilson(k, n, z)
    return lo / 100, hi / 100


def binom_p(k: int, n: int, p0: float, up: bool) -> float:
    from scipy.stats import binom  # noqa: PLC0415

    if n == 0:
        return 1.0
    return float(binom.sf(k - 1, n, p0)) if up else float(binom.cdf(k, n, p0))


def bh(p: np.ndarray, q: float = BH_Q) -> np.ndarray:
    """Benjamini-Hochberg: which hypotheses are rejected at false discovery rate q."""
    m = len(p)
    if not m:
        return np.zeros(0, bool)
    order = np.argsort(p, kind="stable")
    ok = p[order] <= q * (np.arange(1, m + 1) / m)
    out = np.zeros(m, bool)
    if ok.any():
        out[order[: int(np.flatnonzero(ok).max()) + 1]] = True
    return out


def validate_rule(fired: np.ndarray, y: np.ndarray, yrs: np.ndarray, base_rows: np.ndarray, up: bool) -> dict[str, Any]:
    """Stage 3 numbers of one rule on the validation rows (``fired`` and ``base_rows`` already
    limited to them): days, up rate, Wilson 90%, base rate, years held, one-sided p."""
    lab = np.isfinite(y)
    f = fired & lab & base_rows
    n, k = int(f.sum()), int((f & (y > 0)).sum())
    b = base_rows & lab
    base = float((y[b] > 0).mean()) if b.any() else float("nan")
    lo, hi = wilson(k, n)
    bar = max(SETUP_UP, base) if up else min(SETUP_DOWN, base)
    years = {}
    held = 0
    for yr in VALIDATE_YEARS:
        fy = f & (yrs == yr)
        by = b & (yrs == yr)
        ny, ky = int(fy.sum()), int((fy & (y > 0)).sum())
        basey = float((y[by] > 0).mean()) if by.any() else float("nan")
        hold = ny > 0 and ((ky / ny > basey) if up else (ky / ny < basey))
        held += hold
        years[str(yr)] = {"days": ny, "up": round(ky / ny, 4) if ny else None, "base": round(basey, 4) if by.any() else None, "holds": bool(hold)}
    clear = (lo > bar) if up else (hi < bar)
    return {
        "days": n, "up_days": k, "up": round(k / n, 4) if n else None, "wilson": [round(lo, 4), round(hi, 4)],
        "base": round(base, 4), "bar": round(bar, 4), "clear": bool(n and clear), "years": years, "years_held": held,
        "p": binom_p(k, n, bar, up),
    }


# ---------------------------------------------------------------------------
# One full run over the ten models


@dataclass
class SeriesSpace:
    conds: list[Condition]
    M: np.ndarray
    feat: np.ndarray
    pre: np.ndarray
    premarket: np.ndarray
    eligible: set[int]


def spaces(data: Data) -> dict[tuple[str, str], SeriesSpace]:
    out = {}
    for index, frame in data.frames.items():
        eligible = coverage_years(frame)
        for label in ("cc", "oc", "co"):
            conds, M = condition_masks(frame, conditions_for(frame, data.columns, label, eligible))
            names = sorted({c.feature for c in conds})
            fid = {n: k for k, n in enumerate(names)}
            out[(index, label)] = SeriesSpace(
                conds, M, np.array([fid[c.feature] for c in conds]), np.array([c.preopen for c in conds]),
                np.array([c.family == "premarket" for c in conds]), eligible,
            )
    return out


def windows(frame: Frame, label: str, snapshot: str, eligible: set[int]) -> dict[str, np.ndarray]:
    yrs = frame.years
    first = HISTORY_FIRST_YEAR if label == "cc" else DISCOVER_YEARS[0]
    ok = np.isin(yrs, sorted(eligible)) if snapshot == "preopen" else np.ones(len(yrs), bool)
    if snapshot == "preopen" or label != "cc":
        ok &= np.arange(len(yrs)) >= frame.history_rows  # pre-open and member-built labels start 2016
    return {
        "discover": ok & (yrs >= first) & (yrs <= DISCOVER_YEARS[1]),
        "confirm": ok & (yrs == CONFIRM_YEAR),
        "validate": ok & np.isin(yrs, VALIDATE_YEARS),
        "through_confirm": ok & (yrs >= first) & (yrs <= CONFIRM_YEAR),
    }


def run(data: Data, labels: dict[tuple[str, str], np.ndarray] | None = None, *, stage3: bool = False,
        space: dict[tuple[str, str], SeriesSpace] | None = None, beam: int = BEAM, detail: bool = True) -> dict[str, Any]:
    """Stages 1-2 (and 3 when ``stage3``) for the ten models. ``labels`` replaces the up/down
    labels per (index, label) series (the shuffled runs)."""
    space = space or spaces(data)
    out: dict[str, Any] = {"targets": {}}
    top: dict[tuple[str, str], np.ndarray] = {}
    reached: list[tuple[str, int, float]] = []  # target, rule position, p
    for index, label, snapshot in TARGETS:
        t0 = time.time()
        frame = data.frames[index]
        sp = space[(index, label)]
        y = labels[(index, label)] if labels is not None else frame.labels[label]
        win = windows(frame, label, snapshot, sp.eligible)
        found = search(sp.M, sp.feat, sp.pre, sp.premarket, y, win["discover"], need_pre=snapshot == "preopen",
                       allow=None if snapshot == "preopen" else ~sp.pre, bases=top.get((index, label)) if snapshot == "preopen" else None, beam=beam)
        if snapshot == "close":
            top[(index, label)] = found.top_triples
        c = confirm(sp.M, found.rules, found.n, found.k, y, win["confirm"])
        s2 = np.flatnonzero(c["passed"])
        size = (found.rules[s2] >= 0).sum(1)
        with np.errstate(all="ignore"):
            strength = -np.abs(found.k[s2] / np.maximum(found.n[s2], 1) - 0.5)
        kept = s2[collapse(sp.M, found.rules[s2], np.vstack([size, strength]), win["through_confirm"])] if len(s2) else s2
        key = f"{index}-{label}-{snapshot}"
        t: dict[str, Any] = {
            "tried": found.tried, "tried_total": int(sum(found.tried.values())),
            "stage1": int(len(found.rules)), "stage2_before_merge": int(len(s2)), "stage2": int(len(kept)),
            "not_checked_2021": int((~c["checked"][kept]).sum()),
        }
        if detail:
            t["survivors"] = [_rule_record(sp, found, c, r) for r in kept]
            fail = np.flatnonzero(~c["passed"])
            z = np.abs(_z(found.k[fail], found.n[fail], 0.5))
            t["near_misses"] = [_rule_record(sp, found, c, r) for r in fail[np.argsort(-z, kind="stable")[:20]]]
        if stage3 and len(kept):
            F = rule_rows(sp.M, found.rules[kept])
            v = win["validate"]
            res = [validate_rule(F[a][v], y[v], frame.years[v], np.ones(int(v.sum()), bool), bool(c["up"][r])) for a, r in enumerate(kept)]
            t["stage3_input"] = len(res)
            if detail:
                for rec, r3 in zip(t["survivors"], res):
                    rec["validate"] = r3
            reached.extend((key, a, r3["p"]) for a, r3 in enumerate(res))
            t["_res"] = res
        t["seconds"] = round(time.time() - t0, 1)
        out["targets"][key] = t
    if stage3:
        rej = bh(np.array([p for _, _, p in reached]))
        established = 0
        for (key, a, _p), ok in zip(reached, rej):
            t = out["targets"][key]
            r3 = t["_res"][a]
            r3["bh"] = bool(ok)
            r3["established"] = bool(ok and r3["clear"] and r3["years_held"] >= YEARS_TO_HOLD)
            established += r3["established"]
        for t in out["targets"].values():
            res = t.pop("_res", [])
            t["established"] = int(sum(r["established"] for r in res))
        out["stage3_tests"] = len(reached)
        out["established"] = int(established)
    out["stage2"] = int(sum(t["stage2"] for t in out["targets"].values()))
    out["tried"] = int(sum(t["tried_total"] for t in out["targets"].values()))
    return out


def _rule_record(sp: SeriesSpace, found: Found, c: dict[str, np.ndarray], r: int) -> dict[str, Any]:
    ids = [int(i) for i in found.rules[r] if i >= 0]
    n, k = int(found.n[r]), int(found.k[r])
    return {
        "conditions": [sp.conds[i].as_dict() for i in ids],
        "direction": "up" if c["up"][r] else "down",
        "discover": {"days": n, "up": round(k / n, 4)},
        "confirm": {"days": int(c["n"][r]), "up": round(int(c["k"][r]) / int(c["n"][r]), 4) if c["n"][r] else None,
                    "checked": bool(c["checked"][r])},
        "tags": [] if c["checked"][r] else ["not checked in 2021"],
    }


# ---------------------------------------------------------------------------
# Shuffled labels (reading 19)


def month_shuffle(days: np.ndarray, y: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Labels moved in whole-month blocks: the finite labels, cut into calendar months, are laid
    back on the same rows with the months in random order (each month's labels stay together
    and in their order, so runs of up and down days within a month are kept)."""
    out = y.copy()
    rows = np.flatnonzero(np.isfinite(y))
    if not len(rows):
        return out
    month = days[rows].astype("datetime64[M]")
    starts = np.r_[0, np.flatnonzero(month[1:] != month[:-1]) + 1, len(rows)]
    blocks = [y[rows[a:b]] for a, b in zip(starts[:-1], starts[1:])]
    order = rng.permutation(len(blocks))
    out[rows] = np.concatenate([blocks[o] for o in order])
    return out


def shuffled(data: Data, k: int, seed: int) -> dict[tuple[str, str], np.ndarray]:
    out = {}
    for n_i, (index, frame) in enumerate(sorted(data.frames.items())):
        for n_l, label in enumerate(("cc", "oc", "co")):
            rng = np.random.default_rng([seed, k, n_i, n_l])
            out[(index, label)] = month_shuffle(frame.days, frame.labels[label], rng)
    return out


def null_runs(data: Data, n: int, seed: int, *, stage3: bool, space: dict[tuple[str, str], SeriesSpace], beam: int = BEAM) -> list[dict[str, Any]]:
    runs = []
    for k in range(n):
        r = run(data, shuffled(data, k, seed), stage3=stage3, space=space, beam=beam, detail=False)
        runs.append({
            "shuffle": k, "tried": r["tried"], "stage2": r["stage2"],
            **({"stage3_tests": r["stage3_tests"], "established": r["established"]} if stage3 else {}),
            "by_target": {t: {"stage1": v["stage1"], "stage2": v["stage2"], **({"established": v["established"]} if stage3 else {})}
                          for t, v in r["targets"].items()},
        })
        emit(stage="discovery-null", shuffle=k, stage2=r["stage2"], **({"established": r["established"]} if stage3 else {}))
    return runs


def distribution(values: Iterable[int]) -> dict[str, Any]:
    v = np.array(list(values), float)
    if not len(v):
        return {}
    return {"runs": len(v), "mean": round(float(v.mean()), 2), "median": float(np.median(v)), "p90": float(np.quantile(v, 0.9)),
            "max": float(v.max()), "zero_share": round(float((v == 0).mean()), 4), "counts": {str(int(x)): int((v == x).sum()) for x in np.unique(v)}}


# ---------------------------------------------------------------------------
# Named setups beside the machine's (6c report)


def named_setups(data: Data, *, stage3: bool) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for index, label, snapshot in TARGETS:
        frame = data.frames[index]
        win = windows(frame, label, snapshot, coverage_years(frame))
        y = frame.labels[label]
        rows: dict[str, Any] = {}
        for name, (family, snap) in data.columns.items():
            if family != "setups" or (snapshot == "close" and snap != "close"):
                continue
            x = frame.X[name] == 1.0
            rec: dict[str, Any] = {}
            for w in ("discover", "confirm") + (("validate",) if stage3 else ()):
                m = x & win[w] & np.isfinite(y)
                n, k = int(m.sum()), int((m & (y > 0)).sum())
                rec[w] = {"days": n, "up": round(k / n, 4) if n else None}
            rows[name] = rec
        out[f"{index}-{label}-{snapshot}"] = rows
    return out


# ---------------------------------------------------------------------------
# Files, hashes and the run-once rule for stage 3


def canonical(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str).encode()


def settings() -> dict[str, Any]:
    return {
        "version": DISCOVERY_VERSION, "discover_years": DISCOVER_YEARS, "history_first_year": HISTORY_FIRST_YEAR,
        "confirm_year": CONFIRM_YEAR, "validate_years": VALIDATE_YEARS, "quantiles": LOW_Q + HIGH_Q,
        "min_discover_days": MIN_DISCOVER_DAYS, "discover_bar": [DISCOVER_UP, DISCOVER_DOWN],
        "min_confirm_days": MIN_CONFIRM_DAYS, "confirm_bar": [CONFIRM_UP, CONFIRM_DOWN], "duplicate_jaccard": DUPLICATE_JACCARD,
        "setup_bar": [SETUP_UP, SETUP_DOWN], "bh_q": BH_Q, "years_to_hold": YEARS_TO_HOLD, "wilson_z": WILSON_Z,
        "premarket_coverage": PREMARKET_COVERAGE, "beam": BEAM, "left_out": LEFT_OUT,
    }


def stage2_hash(result: dict[str, Any], inputs: dict[str, Any]) -> str:
    """What the pre-commit names: the settings, the input data and every stage-2 survivor."""
    core = {"settings": settings(), "inputs": inputs,
            "survivors": {k: [s["conditions"] for s in v["survivors"]] for k, v in result["targets"].items()}}
    return hashlib.sha256(canonical(core)).hexdigest()


def discovery_dir(home: Path) -> Path:
    return ol.outlook_dir(home) / "discovery" / VERSION_DIR


def _now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


def ledger_start(path: Path, precommit_sha: str, stage2_sha: str) -> int:
    """Log a stage-3 start; refuse if a stage-3 result for this pre-commit was written already.
    Returns how many earlier starts (crashed before a result) there were."""
    rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()] if path.exists() else []
    mine = [r for r in rows if r.get("precommit_sha256") == precommit_sha]
    if any(r["event"] == "result" for r in mine):
        raise SystemExit(f"stage 3 already ran for pre-commit {precommit_sha[:12]}; a change needs a new version, not a re-run")
    if any(r["event"] == "result" for r in rows):
        raise SystemExit("stage 3 already ran under another pre-commit; a new discovery version is needed (spec section 6c)")
    earlier = sum(r["event"] == "start" for r in mine)
    with path.open("a") as fh:
        fh.write(json.dumps({"event": "start", "at": _now(), "precommit_sha256": precommit_sha, "stage2_sha256": stage2_sha, "restart": earlier}) + "\n")
    return earlier


def ledger_result(path: Path, precommit_sha: str, result_sha: str) -> None:
    with path.open("a") as fh:
        fh.write(json.dumps({"event": "result", "at": _now(), "precommit_sha256": precommit_sha, "result_sha256": result_sha}) + "\n")


def discover(data: Data, out_dir: Path, shuffles: int, seed: int, beam: int = BEAM) -> dict[str, Any]:
    sealed = seal(data)
    space = spaces(sealed)
    result = run(sealed, space=space, beam=beam)
    nulls = null_runs(sealed, shuffles, seed, stage3=False, space=space, beam=beam)
    doc = {
        "version": DISCOVERY_VERSION, "stage": "discover", "at": _now(), "inputs": data.inputs, "settings": settings(),
        "seed": seed, "shuffles": shuffles,
        "premarket_years": {i: sorted(coverage_years(f)) for i, f in data.frames.items()},
        "conditions": {f"{i}-{lab}": len(s.conds) for (i, lab), s in space.items()},
        "result": result, "named_setups": named_setups(sealed, stage3=False),
        "null": {"runs": nulls, "stage2": distribution(r["stage2"] for r in nulls)},
    }
    doc["stage2_sha256"] = stage2_hash(result, data.inputs)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "stage2.json").write_text(json.dumps(doc, indent=1, default=str))
    return doc


def validate(data: Data, out_dir: Path, precommit: Path, shuffles: int, seed: int, beam: int = BEAM) -> dict[str, Any]:
    pc_bytes = precommit.read_bytes()
    pc = json.loads(pc_bytes)
    s2 = json.loads((out_dir / "stage2.json").read_text())
    named = pc.get("discovery_stage2_sha256")
    if named != s2["stage2_sha256"]:
        raise SystemExit(f"pre-commit names stage 2 {str(named)[:12]}, the stored stage 2 is {s2['stage2_sha256'][:12]}")
    if s2["inputs"] != data.inputs:
        raise SystemExit("the feature files changed since stage 2; run discovery again as a new version")
    pc_sha = hashlib.sha256(pc_bytes).hexdigest()
    ledger = out_dir / "stage3_ledger.jsonl"
    ledger_start(ledger, pc_sha, s2["stage2_sha256"])
    # Everything up to 2024; the holdout stays sealed.
    data = seal(data, HOLDOUT_FROM)
    space = spaces(data)
    result = run(data, space=space, stage3=True, beam=beam)
    if stage2_hash({"targets": {k: {"survivors": v["survivors"]} for k, v in result["targets"].items()}}, data.inputs) != s2["stage2_sha256"]:
        raise SystemExit("stages 1-2 did not reproduce the committed survivors; nothing was scored")
    nulls = null_runs(data, shuffles, seed, stage3=True, space=space, beam=beam)
    doc = {
        "version": DISCOVERY_VERSION, "stage": "validate", "at": _now(), "inputs": data.inputs, "settings": settings(),
        "precommit_sha256": pc_sha, "stage2_sha256": s2["stage2_sha256"], "seed": seed, "shuffles": shuffles,
        "result": result, "named_setups": named_setups(data, stage3=True),
        "null": {"runs": nulls, "established": distribution(r["established"] for r in nulls),
                 "stage2": distribution(r["stage2"] for r in nulls)},
    }
    body = json.dumps(doc, indent=1, default=str)
    (out_dir / "stage3.json").write_text(body)
    ledger_result(ledger, pc_sha, hashlib.sha256(body.encode()).hexdigest())
    return doc


def rule_flags(frame: Frame, conditions: list[dict[str, Any]]) -> np.ndarray:
    """1.0 on the rows where a stored rule fires, else 0.0 (a missing value never fires): how the
    model reads a stage-2 survivor as a feature (reading 19)."""
    m = np.ones(len(frame.days), bool)
    for c in conditions:
        m &= Condition(c["feature"], c["op"], c.get("q"), float(c["cut"]), False, c.get("family", "")).mask(frame.X[c["feature"]])
    return m.astype(float)


def summary(doc: dict[str, Any]) -> list[str]:
    lines = []
    for key, t in doc["result"]["targets"].items():
        line = f"  {key}: tried {t['tried_total']:,}, stage 1 {t['stage1']:,}, stage 2 {t['stage2_before_merge']:,} -> {t['stage2']:,} after merging"
        if "established" in t:
            line += f", established {t['established']}"
        lines.append(line)
    null = doc["null"]
    if "stage2" in null and null["stage2"]:
        lines.append(f"Shuffled labels ({null['stage2']['runs']} runs): stage 2 survivors mean {null['stage2']['mean']}, 90th percentile {null['stage2']['p90']}; real {doc['result']['stage2']}")
    if "established" in null and null["established"]:
        e = null["established"]
        lines.append(f"Shuffled labels: established mean {e['mean']}, 90th percentile {e['p90']}, none in {100 * e['zero_share']:.0f}% of runs; real {doc['result']['established']}")
    return lines


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_discovery")
    p.add_argument("stage", choices=("discover", "validate"))
    p.add_argument("--home", required=True)
    p.add_argument("--shuffles", type=int, default=SHUFFLES)
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--precommit", help="validate: the pre-commit file naming the stage-2 hash")
    a = p.parse_args(argv)
    import time  # noqa: PLC0415

    home = Path(a.home)
    feature_dir = ol.outlook_dir(home) / "features" / "v1"
    out_dir = discovery_dir(home)
    t0 = time.time()
    data = load(feature_dir)
    if a.stage == "discover":
        doc = discover(data, out_dir, a.shuffles, a.seed)
        print(f"Stages 1-2 on labels through 2021 ({DISCOVERY_VERSION}); stage-2 sha256 {doc['stage2_sha256']}")
    else:
        if not a.precommit:
            raise SystemExit("validate needs --precommit")
        doc = validate(data, out_dir, Path(a.precommit), a.shuffles, a.seed)
        print(f"Stage 3 on 2022-2024 under pre-commit {doc['precommit_sha256'][:12]}")
    print("\n".join(summary(doc)))
    print(f"{time.time() - t0:.0f} s; written to {out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
