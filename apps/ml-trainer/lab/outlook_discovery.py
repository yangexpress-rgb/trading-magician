"""Index outlook Phase 2 step 2: automated setup discovery (spec section 6c, readings 19, 20, 24, 39-43).

The machine proposes setups itself: rules of one to three conditions, each a threshold on one
section 5 column at a quantile cut point frozen from the discovery years, joined by AND, plus
(pre-open only) an optional fourth condition from the pre-market family. Three stages, never
reused:

1. Discover on 2016-2020 (member-free rules of the close-to-close series also on 1990-2015,
   from ``history.parquet``): at least 60 days and an up rate of 60% or more (40% or less).
2. Confirm on 2021: the up rate stays above the higher of 55% and the series' 2021 base up rate
   (below the lower of 45% and that rate; reading 43) with at least 15 days; a rule with fewer
   than 15 days is "unconfirmed" and goes no further (reading 42 withdrew reading 20's skip).
   Then near-duplicates (more than 70% of fired days shared, Jaccard over 2016-2021) keep
   only the simplest, and per series the 20 with the highest 2021 z go to stage 3 (reading 42).
3. Validate on 2022-2024: Wilson 90% interval clear of 55% and the base up rate of those days
   (45% and the base rate for down rules), holds in 2 of the years with at least 5 firing days,
   Benjamini-Hochberg q = 0.10 within each of three families (evening; pre-open open-to-close;
   pre-open close-to-close, whose rules are tested against the pre-market baseline on their own
   firing days; reading 40).

Separation of the years is built into how the data is read: ``discover`` (stages 1-2) seals the
labels of 2022 and later before anything else touches them, and ``validate`` (stage 3) refuses
to run without a pre-commit file that names the stage-2 result's hash, and runs once per
pre-commit (every start is logged; a run that crashed before writing a score may start again
on the same hash). ``tests/test_lab_outlook_discovery.py`` checks both.

Expected false finds come from rerunning the whole search on labels shuffled in month blocks
(reading 19), one month order per run for both indexes and all labels, except the pre-open
close-to-close family, whose labels are drawn from the pre-market baseline (reading 40); a second
null moves months only within their own calendar year, so every year keeps its base rate (reading
43):
``discover`` reruns stages 1-2 on 2016-2021 labels, ``validate`` reruns all three stages. The
report shows the distribution per family.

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

DISCOVERY_VERSION = "outlook-discovery 3"
VERSION_DIR = "v3"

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
BASELINE_EXCESS = 0.05  # pre-open close-to-close: up rate at least 5 points above (below) the baseline on the rule's days
MIN_YEAR_DAYS = 5  # a validation year with fewer firing days is "too few days": neither held nor failed
# Reading 42 (owner's review of the first discover run): a rule with fewer than 15 firing days in
# 2021 is "unconfirmed" (no stage 3, no model flag); stage 3 takes per series the 20 confirmed
# rules ranked by the 2021 one-sided z of the excess, and a model variant at most 10 flags.
STAGE3_CAP = 20
FLAG_CAP = 10
SESSIONS_PER_YEAR = 252  # the expected-false-finds simulation reads no calendar or label of 2022 on
FALSE_FIND_SIMS = 2000
NEEDED_DAYS = (60, 80, 120)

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
#: Benjamini-Hochberg families (owner's review of PR 712): the pre-open close-to-close rules
#: largely restate the pre-market move, and pooled with the rest their many true rejections
#: loosen the bar for every other series. Each family is corrected, reported and nulled alone.
BH_FAMILIES = ("evening", "preopen_oc", "preopen_cc")
#: The pre-market baseline a pre-open close-to-close rule must beat: a logistic regression of
#: the up day on the pre-market move alone, fitted on 2016-2021 (the Phase 1 "premarket" baseline).
BASELINE_FEATURE = "pre_move"
WITHIN_YEAR_NOTE = (
    "second null (reading 43): calendar months permuted within their own year, one order per run for both indexes and all "
    "labels, so every year keeps its base up rate; the pre-open close-to-close family draws its labels from the baseline in "
    "both nulls (not applicable: its within-year run repeats that draw)"
)


def bh_family(label: str, snapshot: str) -> str:
    return "evening" if snapshot == "close" else f"preopen_{label}"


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


def conditions_for(frame: Frame, columns: dict[str, tuple[str, str]], label: str, eligible: set[int],
                   years: tuple[int, int] = DISCOVER_YEARS, families: tuple[str, ...] | None = None,
                   left_out: tuple[str, ...] | None = None, pre_by_snapshot: bool = False) -> list[Condition]:
    """Every condition the search may use for one series, cut points frozen from its discovery
    years (rows with a value; for the close-to-close series the history counts for member-free
    columns). Pre-open columns take their cuts from the years with pre-market coverage only.
    ``years``: the discovery years (2016-2020; a cross-validation fold's own inside the model's
    nested flag search, reading 42). ``families``, ``left_out`` and ``pre_by_snapshot`` default to
    this version's (discovery 4 passes its own; with ``pre_by_snapshot`` a column tagged pre-open,
    such as SKEW of the prior close, is a pre-open condition too)."""
    fams = CLOSE_FAMILIES + PREOPEN_FAMILIES if families is None else families
    out_ = LEFT_OUT if left_out is None else left_out
    first = HISTORY_FIRST_YEAR if label == "cc" else years[0]
    yrs = frame.years
    rows = (yrs >= first) & (yrs <= years[1])
    out: list[Condition] = []
    for name, (family, snapshot) in columns.items():
        if family not in fams or name in out_:
            continue
        pre = family in PREOPEN_FAMILIES or (pre_by_snapshot and snapshot == "preopen")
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
    s: np.ndarray | None = None  # with a baseline: its up probabilities summed over each rule's days


def _z(k: np.ndarray, n: np.ndarray, p0: float) -> np.ndarray:
    with np.errstate(all="ignore"):
        return np.where(n > 0, (k - n * p0) / np.sqrt(np.maximum(n, 1) * p0 * (1 - p0)), 0.0)


def _strong(n: np.ndarray, k: np.ndarray, s: np.ndarray | None = None) -> np.ndarray:
    """Stage 1's bar: an up rate of 60% or more (40% or less) with 60 days; against a baseline
    (``s``, its probabilities summed over the rule's days), an up rate at least 5 points above
    (below) the baseline's mean on those same days (reading 41)."""
    with np.errstate(all="ignore"):
        r = np.where(n > 0, k / np.maximum(n, 1), 0.5)
        if s is not None:
            x = np.where(n > 0, (k - s) / np.maximum(n, 1), 0.0)
            return (n >= MIN_DISCOVER_DAYS) & ((x >= BASELINE_EXCESS) | (x <= -BASELINE_EXCESS))
    return (n >= MIN_DISCOVER_DAYS) & ((r >= DISCOVER_UP) | (r <= DISCOVER_DOWN))


def _zq(k: np.ndarray, n: np.ndarray, s: np.ndarray | None, p0: float) -> np.ndarray:
    """|z| of a rule's up days against the flat base rate, or against the baseline's sum."""
    if s is None:
        return np.abs(_z(k, n, p0))
    with np.errstate(all="ignore"):
        return np.where(n > 0, np.abs(k - s) / np.sqrt(np.maximum(n, 1) * 0.25), 0.0)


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
    q: np.ndarray | None = None,
    need: np.ndarray | None = None,
) -> Found:
    """Stage 1 over the window ``win`` (rows with a label): all single conditions, all pairs of
    conditions on different columns, the ``beam`` strongest pairs (by |z| against the window's base
    rate, with 60 days) extended by a third condition, and for the pre-open search the strongest
    triples (its own and ``bases``, the evening search's) extended by a fourth from the pre-market
    family. ``need_pre``: a rule needs at least one pre-open condition. ``allow``: the conditions
    this snapshot may use (the evening search leaves the pre-open columns out). ``q``: a baseline's
    up probability per row (the pre-open close-to-close family): the bar and the beam then read
    each rule's excess over the baseline on its own days. ``need`` (discovery 4): a rule needs at
    least one of these conditions; pairs without one are neither kept nor extended. Rules come
    back in the caller's condition ids."""
    sub = np.flatnonzero(allow) if allow is not None else np.arange(len(M))
    local = np.full(len(M), -1, np.int64)
    local[sub] = np.arange(len(sub))
    M, feat, pre, premarket = M[sub], feat[sub], pre[sub], premarket[sub]
    need = need[sub] if need is not None else None
    if bases is not None and len(bases):
        b = local[bases]
        bases = b[(b >= 0).all(1)]
    K = len(M)
    w = win & np.isfinite(y)
    # Up days: the label's return above zero (a tie is down, reading 24).
    yw = (y[w] > 0).astype(np.float32)
    A = M[:, w].astype(np.float32)
    p0 = float(yw.mean()) if len(yw) else 0.5
    qw = q[w].astype(np.float32) if q is not None else None
    tried = {"one": 0, "two": 0, "three": 0, "four": 0}
    rules_out: list[np.ndarray] = []
    n_out: list[np.ndarray] = []
    k_out: list[np.ndarray] = []
    s_out: list[np.ndarray] = []

    def keep(r: np.ndarray, n: np.ndarray, k: np.ndarray, sq: np.ndarray | None) -> None:
        s = _strong(n, k, sq)
        if s.any():
            pad = np.full((int(s.sum()), 4), -1, np.int64)
            pad[:, : r.shape[1]] = r[s]
            rules_out.append(pad)
            n_out.append(n[s])
            k_out.append(k[s])
            s_out.append(sq[s] if sq is not None else np.zeros(int(s.sum())))

    # One condition.
    n1, k1 = A.sum(1), A @ yw
    s1 = A @ qw if qw is not None else None
    one = np.flatnonzero(pre) if need_pre else np.arange(K)
    if need is not None:
        one = one[need[one]]
    tried["one"] = len(one)
    keep(one[:, None], n1[one], k1[one], s1[one] if s1 is not None else None)
    # Two.
    N2, K2 = A @ A.T, (A * yw) @ A.T
    S2 = (A * qw) @ A.T if qw is not None else None
    i, j = np.triu_indices(K, 1)
    ok = feat[i] != feat[j]
    if need_pre:
        ok &= pre[i] | pre[j]
    if need is not None:
        ok &= need[i] | need[j]
    i, j = i[ok], j[ok]
    n2, k2 = N2[i, j], K2[i, j]
    s2 = S2[i, j] if S2 is not None else None
    tried["two"] = len(i)
    keep(np.c_[i, j], n2, k2, s2)
    # Three: the strongest pairs, one more condition on another column.
    z2 = np.where(n2 >= MIN_DISCOVER_DAYS, _zq(k2, n2, s2, p0), -1.0)
    top = np.argsort(-z2, kind="stable")[: min(beam, int((z2 >= 0).sum()))]
    trip = np.zeros((0, 3), np.int64)
    n3 = k3 = np.zeros(0)
    s3 = np.zeros(0) if qw is not None else None
    if len(top):
        bi, bj = i[top], j[top]
        P = A[bi] * A[bj]
        N3, K3 = P @ A.T, (P * yw) @ A.T
        r, c = np.nonzero((feat[None, :] != feat[bi][:, None]) & (feat[None, :] != feat[bj][:, None]))
        trip = np.sort(np.c_[bi[r], bj[r], c], axis=1)
        n3, k3 = N3[r, c], K3[r, c]
        if qw is not None:
            s3 = ((P * qw) @ A.T)[r, c]
        if need_pre:
            sel = pre[trip].any(1)
            trip, n3, k3 = trip[sel], n3[sel], k3[sel]
            s3 = s3[sel] if s3 is not None else None
        _, first = np.unique(_encode(trip, K), return_index=True)
        trip, n3, k3 = trip[first], n3[first], k3[first]
        s3 = s3[first] if s3 is not None else None
    tried["three"] = len(trip)
    keep(trip, n3, k3, s3)
    z3 = np.where(n3 >= MIN_DISCOVER_DAYS, _zq(k3, n3, s3, p0), -1.0)
    top3 = trip[np.argsort(-z3, kind="stable")[: min(beam, int((z3 >= 0).sum()))]]
    # Four (pre-open): the strongest triples, a fourth condition from the pre-market family.
    if need_pre and premarket.any():
        base = top3 if bases is None or not len(bases) else np.unique(np.r_[top3, bases], axis=0)
        P = A[base[:, 0]] * A[base[:, 1]] * A[base[:, 2]]
        nb, kb = P.sum(1), P @ yw
        zb = np.where(nb >= MIN_DISCOVER_DAYS, _zq(kb, nb, P @ qw if qw is not None else None, p0), -1.0)
        base = base[np.argsort(-zb, kind="stable")[: min(beam, int((zb >= 0).sum()))]]
        if len(base):
            P = A[base[:, 0]] * A[base[:, 1]] * A[base[:, 2]]
            pm = np.flatnonzero(premarket)
            N4, K4 = P @ A[pm].T, (P * yw) @ A[pm].T
            fb = feat[base]
            r, c = np.nonzero((feat[pm][None, :] != fb[:, :1]) & (feat[pm][None, :] != fb[:, 1:2]) & (feat[pm][None, :] != fb[:, 2:3]))
            quad = np.sort(np.c_[base[r], pm[c]], axis=1)
            n4, k4 = N4[r, c], K4[r, c]
            s4 = ((P * qw) @ A[pm].T)[r, c] if qw is not None else None
            _, first = np.unique(_encode(quad, K), return_index=True)
            quad, n4, k4 = quad[first], n4[first], k4[first]
            s4 = s4[first] if s4 is not None else None
            tried["four"] = len(quad)
            keep(quad, n4, k4, s4)
    if rules_out:
        rules = np.concatenate(rules_out)
        n_all, k_all, s_all = np.concatenate(n_out), np.concatenate(k_out), np.concatenate(s_out)
    else:
        rules, n_all, k_all, s_all = np.zeros((0, 4), np.int64), np.zeros(0), np.zeros(0), np.zeros(0)
    rules = np.where(rules >= 0, sub[np.maximum(rules, 0)], -1)
    return Found(rules, n_all.astype(int), np.rint(k_all).astype(int), tried, sub[top3] if len(top3) else top3,
                 s_all.astype(float) if qw is not None else None)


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


def confirm(M: np.ndarray, rules: np.ndarray, n1: np.ndarray, k1: np.ndarray, y: np.ndarray, rows: np.ndarray,
            s1: np.ndarray | None = None, q: np.ndarray | None = None) -> dict[str, np.ndarray]:
    """2021 counts per rule; who passes or skips the check (reading 20). With a baseline (``s1``
    the discovery years' sum of its probabilities over each rule's days, ``q`` per row) the
    direction is the side of the baseline the rule was found on, and 2021 must show an excess on
    the same side (reading 41)."""
    cols = np.flatnonzero(rows & np.isfinite(y))
    F = rule_rows(M, rules, cols)
    n2 = F.sum(1)
    k2 = (F & (y[cols] > 0)).sum(1)
    checked = n2 >= MIN_CONFIRM_DAYS
    with np.errstate(all="ignore"):
        r2 = np.where(n2 > 0, k2 / np.maximum(n2, 1), np.nan)
    if s1 is None:
        up = k1 / np.maximum(n1, 1) >= DISCOVER_UP
        # The bar moves with the year (reading 43): 2021 was a strong up year, so an up rule must
        # beat the higher of 55% and the series' own 2021 base up rate, a down rule the lower of
        # 45% and that rate (in a shuffled run, the shuffled labels' rate).
        yc = y[cols] > 0
        base2 = float(yc.mean()) if len(cols) else 0.5
        bar = np.where(up, max(CONFIRM_UP, base2), min(CONFIRM_DOWN, base2))
        passed = np.where(checked, np.where(up, r2 > bar, r2 < bar), True)
        return {"n": n2, "k": k2, "up": up, "checked": checked, "passed": passed, "bar": bar, "base": base2}
    up = k1 - s1 > 0
    s2 = F.astype(float) @ q[cols]
    v2 = F.astype(float) @ (q[cols] * (1 - q[cols]))
    with np.errstate(all="ignore"):
        x2 = np.where(n2 > 0, (k2 - s2) / np.maximum(n2, 1), np.nan)
    passed = np.where(checked, np.where(up, x2 > 0, x2 < 0), True)
    base2 = float((y[cols] > 0).mean()) if len(cols) else 0.5
    return {"n": n2, "k": k2, "up": up, "checked": checked, "passed": passed, "s": s2, "v": v2, "base": base2}


def confirm_z(c: dict[str, np.ndarray]) -> np.ndarray:
    """The 2021 one-sided z of each rule's excess in its own direction (reading 42): against the
    stage-2 bar (the higher of 55% and the 2021 base up rate for up rules, the lower of 45% and
    that rate for down rules, reading 43: (k - n p) / sqrt(n p (1 - p))), or, for the
    pre-open close-to-close family, against the baseline ((k - sum q) / sqrt(sum q (1 - q)) over
    the rule's 2021 days). Positive means beyond the bar in the rule's direction."""
    n, k, up = c["n"].astype(float), c["k"].astype(float), c["up"]
    with np.errstate(all="ignore"):
        if "s" in c:
            z = (k - c["s"]) / np.sqrt(np.maximum(c["v"], 1e-12))
        else:
            p = c["bar"] if "bar" in c else np.where(up, CONFIRM_UP, CONFIRM_DOWN)
            z = (k - n * p) / np.sqrt(np.maximum(n, 1) * p * (1 - p))
    return np.where(n > 0, np.where(up, z, -z), -np.inf)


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


def poisson_binomial_p(k: int, q: np.ndarray, up: bool) -> float:
    """P(K >= k) (``up``) or P(K <= k) for K the number of up days among independent days with
    up probabilities ``q``: how likely the baseline alone gives a count as extreme."""
    pmf = np.zeros(len(q) + 1)
    pmf[0] = 1.0
    for a, qi in enumerate(q, start=1):
        pmf[1 : a + 1] = pmf[1 : a + 1] * (1 - qi) + pmf[:a] * qi
        pmf[0] *= 1 - qi
    return float(min(1.0, pmf[k:].sum() if up else pmf[: k + 1].sum()))


def validate_rule(
    fired: np.ndarray, y: np.ndarray, yrs: np.ndarray, base_rows: np.ndarray, up: bool, q: np.ndarray | None = None
) -> dict[str, Any]:
    """Stage 3 numbers of one rule on the validation rows (``fired`` and ``base_rows`` already
    limited to them): days, up rate, Wilson 90%, base rate, years held, one-sided p.

    A year counts only with at least 5 firing days; with fewer it is "too few days", neither
    held nor failed (owner's review of PR 712). With ``q`` (the pre-market baseline's up
    probability per row, pre-open close-to-close only) the p-value tests the rule's up days
    against the sum of the baseline's probabilities over its own firing days, not against a
    flat bar; the Wilson, 55% and years rules stay as they are."""
    lab = np.isfinite(y)
    f = fired & lab & base_rows
    n, k = int(f.sum()), int((f & (y > 0)).sum())
    b = base_rows & lab
    base = float((y[b] > 0).mean()) if b.any() else float("nan")
    lo, hi = wilson(k, n)
    bar = max(SETUP_UP, base) if up else min(SETUP_DOWN, base)
    years = {}
    held = enough = 0
    for yr in VALIDATE_YEARS:
        fy = f & (yrs == yr)
        by = b & (yrs == yr)
        ny, ky = int(fy.sum()), int((fy & (y > 0)).sum())
        basey = float((y[by] > 0).mean()) if by.any() else float("nan")
        # Against the baseline, a year holds when its up rate beats the baseline's mean on that
        # year's own firing days (reading 41); otherwise against the year's base up rate.
        bary = float(q[fy].mean()) if q is not None and ny else basey
        if ny < MIN_YEAR_DAYS:
            status = "too few days"
        else:
            enough += 1
            status = "held" if ((ky / ny > bary) if up else (ky / ny < bary)) else "failed"
        held += status == "held"
        years[str(yr)] = {"days": ny, "up": round(ky / ny, 4) if ny else None, "base": round(basey, 4) if by.any() else None, "status": status}
        if q is not None:
            years[str(yr)]["baseline"] = round(bary, 4) if ny else None
    clear = (lo > bar) if up else (hi < bar)
    out = {
        "days": n, "up_days": k, "up": round(k / n, 4) if n else None, "wilson": [round(lo, 4), round(hi, 4)],
        "base": round(base, 4), "bar": round(bar, 4), "clear": bool(n and clear), "years": years, "years_held": held,
        "years_with_enough_days": enough,
    }
    if q is None:
        out["p"] = binom_p(k, n, bar, up)
    else:
        qf = q[f]
        out["baseline_expected_up_days"] = round(float(qf.sum()), 2)
        out["baseline_up"] = round(float(qf.mean()), 4) if n else None
        out["p"] = poisson_binomial_p(k, qf, up) if n else 1.0
    return out


def wilson_bounds(k: np.ndarray, n: np.ndarray, z: float = WILSON_Z) -> tuple[np.ndarray, np.ndarray]:
    """``wilson`` on arrays (fractions); NaN where n is 0."""
    with np.errstate(all="ignore"):
        nn = np.maximum(n, 1)
        p = k / nn
        c = (p + z * z / 2 / nn) / (1 + z * z / nn)
        h = z * np.sqrt(p * (1 - p) / nn + z * z / 4 / nn / nn) / (1 + z * z / nn)
    return np.where(n > 0, c - h, np.nan), np.where(n > 0, c + h, np.nan)


def expected_false_finds(rules: dict[str, list[tuple[float, bool, float, float]]], sims: int = FALSE_FIND_SIMS,
                         seed: int = CONFIRM_YEAR, baseline_families: tuple[str, ...] = ("preopen_cc",),
                         q: float = BH_Q) -> dict[str, Any]:
    """How many of each family's capped rules stage 3 would establish when none has an edge
    (reading 42), from data through 2021 only: per rule (its 2016-2021 firing rate, direction,
    null up rate (the series' base rate, or the baseline's mean on its days), the series' base
    rate), three validation years of ``SESSIONS_PER_YEAR`` sessions are simulated: firing days
    binomial at the rule's rate, up days binomial at the null rate, each year's base rate binomial
    at the series' base rate. Stage 3 is then applied as written (Wilson 90% against 55% and the
    base rate, the one-sided p against that bar or the baseline, Benjamini-Hochberg over the
    family, 2 held of the years with at least 5 days). Rules are drawn independently: overlap
    between them changes the spread, not the mean."""
    from scipy.stats import binom

    rng = np.random.default_rng(seed)
    out: dict[str, Any] = {}
    for f, rows in rules.items():
        if not rows:
            out[f] = {"tests": 0}
            continue
        rate, up, p0, base = (np.array(v) for v in zip(*rows))
        up = up.astype(bool)
        R, Y = len(rows), len(VALIDATE_YEARS)
        n_y = rng.binomial(SESSIONS_PER_YEAR, np.broadcast_to(rate[None, :, None], (sims, R, Y)))
        k_y = rng.binomial(n_y, np.broadcast_to(p0[None, :, None], (sims, R, Y)))
        base_y = rng.binomial(SESSIONS_PER_YEAR, np.broadcast_to(base[None, :, None], (sims, R, Y))) / SESSIONS_PER_YEAR
        n, k = n_y.sum(2), k_y.sum(2)
        b = base_y.mean(2)
        bar = np.where(up, np.maximum(SETUP_UP, b), np.minimum(SETUP_DOWN, b))
        lo, hi = wilson_bounds(k, n)
        clear = (n > 0) & np.where(up, lo > bar, hi < bar)
        # The p-value: against the bar, or (pre-open close-to-close) against the baseline's mean.
        ref = bar if f not in baseline_families else np.broadcast_to(p0[None, :], (sims, R))
        p = np.where(up, binom.sf(k - 1, n, ref), binom.cdf(k, n, ref))
        p = np.where(n > 0, p, 1.0)
        with np.errstate(all="ignore"):
            ry = k_y / np.maximum(n_y, 1)
        yref = base_y if f not in baseline_families else np.broadcast_to(p0[None, :, None], (sims, R, Y))
        held = ((n_y >= MIN_YEAR_DAYS) & np.where(up[None, :, None], ry > yref, ry < yref)).sum(2)
        rej = np.array([bh(p[i], q) for i in range(sims)])
        est = rej & clear & (held >= YEARS_TO_HOLD)
        out[f] = {
            "tests": R, "sims": sims, "bh_rejections_mean": round(float(rej.sum(1).mean()), 3),
            "established_mean": round(float(est.sum(1).mean()), 3), "any_established_share": round(float((est.sum(1) > 0).mean()), 4),
            "validation_days_mean": round(float(n.mean()), 1),
        }
    return out


def needed_up_rates(tests: dict[str, int], days: tuple[int, ...] = NEEDED_DAYS, baseline_families: tuple[str, ...] = ("preopen_cc",),
                    q: float = BH_Q) -> dict[str, Any]:
    """The up rate an up rule needs over its validation days to pass stage 3 (reading 42; down
    rules mirror it): Wilson 90% lower bound above 55%, and the one-sided p within the
    Benjamini-Hochberg threshold, at its strictest (the family's only rejection, q / m) and its
    loosest (every test rejected, q). The bar is 55% (a base rate above it raises it); the
    pre-open close-to-close family is tested against the baseline, taken here at 50%."""
    from scipy.stats import binom

    out: dict[str, Any] = {}
    for f, m in tests.items():
        ref = 0.5 if f in baseline_families else SETUP_UP
        rows = {}
        for n in days:
            k = np.arange(n + 1)
            lo, _ = wilson_bounds(k.astype(float), np.full(n + 1, float(n)))
            p = binom.sf(k - 1, n, ref)
            w = int(k[lo > SETUP_UP][0])
            alone = int(k[(lo > SETUP_UP) & (p <= q / max(m, 1))][0])
            every = int(k[(lo > SETUP_UP) & (p <= q)][0])
            rows[str(n)] = {"wilson": round(w / n, 4), "bh_only_rejection": round(alone / n, 4), "bh_all_rejected": round(every / n, 4)}
        out[f] = {"tests": m, "days": rows}
    return out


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


def spaces(data: Data, years: tuple[int, int] = DISCOVER_YEARS) -> dict[tuple[str, str], SeriesSpace]:
    out = {}
    for index, frame in data.frames.items():
        eligible = coverage_years(frame)
        for label in ("cc", "oc", "co"):
            conds, M = condition_masks(frame, conditions_for(frame, data.columns, label, eligible, years))
            names = sorted({c.feature for c in conds})
            fid = {n: k for k, n in enumerate(names)}
            out[(index, label)] = SeriesSpace(
                conds, M, np.array([fid[c.feature] for c in conds]), np.array([c.preopen for c in conds]),
                np.array([c.family == "premarket" for c in conds]), eligible,
            )
    return out


def windows(frame: Frame, label: str, snapshot: str, eligible: set[int], years: tuple[int, int] = DISCOVER_YEARS,
            confirm_year: int = CONFIRM_YEAR) -> dict[str, np.ndarray]:
    yrs = frame.years
    first = HISTORY_FIRST_YEAR if label == "cc" else years[0]
    ok = np.isin(yrs, sorted(eligible)) if snapshot == "preopen" else np.ones(len(yrs), bool)
    if snapshot == "preopen" or label != "cc":
        ok &= np.arange(len(yrs)) >= frame.history_rows  # pre-open and member-built labels start 2016
    return {
        "discover": ok & (yrs >= first) & (yrs <= years[1]),
        "confirm": ok & (yrs == confirm_year),
        "validate": ok & np.isin(yrs, VALIDATE_YEARS),
        "through_confirm": ok & (yrs >= first) & (yrs <= confirm_year),
    }


def premarket_baselines(data: Data, years: tuple[int, int] = DISCOVER_YEARS, confirm_year: int = CONFIRM_YEAR) -> dict[str, np.ndarray]:
    """Per index, the pre-market baseline's up probability on every row: a logistic regression
    of the close-to-close up day on the pre-market move alone, fitted on the pre-open rows of
    2016-2021 (labels of 2022 on are never read; inside a model fold, its own discovery and
    confirm years). A row without a pre-market move gets the fitted rows' up share. Fitted once
    on the real labels; the shuffled runs draw from it."""
    from lab.outlook_live import logistic_fit, logistic_p  # noqa: PLC0415

    out = {}
    for index, frame in data.frames.items():
        y = frame.labels["cc"]
        x = frame.X.get(BASELINE_FEATURE, np.full(len(y), np.nan))
        fit = windows(frame, "cc", "preopen", coverage_years(frame), years, confirm_year)["through_confirm"] & np.isfinite(y) & np.isfinite(x)
        if fit.sum() < MIN_DISCOVER_DAYS:
            out[index] = np.full(len(y), np.nan)
            continue
        model = logistic_fit([[v] for v in x[fit]], [bool(v > 0) for v in y[fit]])
        share = float((y[fit] > 0).mean())
        out[index] = np.array([logistic_p(model, [v]) if np.isfinite(v) else share for v in x])
    return out


def _stages_1_2(sp: SeriesSpace, y: np.ndarray, win: dict[str, np.ndarray], *, need_pre: bool, allow: np.ndarray | None,
                bases: np.ndarray | None, beam: int, q: np.ndarray | None,
                need: np.ndarray | None = None) -> tuple[Found, dict[str, np.ndarray], np.ndarray, np.ndarray]:
    """Stage 1, the 2021 check and the merge of near-duplicates for one series: the rules found,
    the check, the rules that passed it, and those kept after merging (simplest, then strongest).
    A rule with fewer than 15 days in 2021 is unconfirmed and left out before the merge, so it can
    never push out a confirmed rule (reading 42; the 2021 skip of reading 20 is withdrawn)."""
    found = search(sp.M, sp.feat, sp.pre, sp.premarket, y, win["discover"], need_pre=need_pre, allow=allow, bases=bases, beam=beam, q=q,
                   need=need)
    c = confirm(sp.M, found.rules, found.n, found.k, y, win["confirm"], found.s, q)
    s2 = np.flatnonzero(c["passed"] & c["checked"])
    size = (found.rules[s2] >= 0).sum(1)
    with np.errstate(all="ignore"):
        if found.s is None:
            strength = -np.abs(found.k[s2] / np.maximum(found.n[s2], 1) - 0.5)
        else:
            strength = -np.abs((found.k[s2] - found.s[s2]) / np.maximum(found.n[s2], 1))
    kept = s2[collapse(sp.M, found.rules[s2], np.vstack([size, strength]), win["through_confirm"])] if len(s2) else s2
    return found, c, s2, kept


def cap(found: Found, c: dict[str, np.ndarray], kept: np.ndarray, n: int | None = None) -> np.ndarray:
    """The ``n`` confirmed rules that go to stage 3 (reading 42), in rank order: the 2021
    one-sided z of the excess (``confirm_z``), highest first; ties to the rule with fewer
    conditions, then the larger 2016-2020 |z| (against 50%, or the baseline), then the smaller
    condition ids, so the choice is fixed."""
    if not len(kept):
        return kept
    z2 = confirm_z(c)[kept]
    size = (found.rules[kept] >= 0).sum(1)
    z1 = _zq(found.k[kept], found.n[kept], found.s[kept] if found.s is not None else None, 0.5)
    ids = found.rules[kept]
    keys = [ids[:, j] for j in range(ids.shape[1] - 1, -1, -1)] + [-z1, size, -z2]
    return kept[np.lexsort(keys)[: STAGE3_CAP if n is None else n]]


def run(data: Data, labels: dict[tuple[str, str, str], np.ndarray] | None = None, *, stage3: bool = False,
        space: dict[tuple[str, str], SeriesSpace] | None = None, beam: int = BEAM, detail: bool = True,
        baselines: dict[str, np.ndarray] | None = None, years: tuple[int, int] = DISCOVER_YEARS,
        confirm_year: int = CONFIRM_YEAR, extras: bool = True) -> dict[str, Any]:
    """Stages 1-2 (and 3 when ``stage3``) for the ten models. ``labels`` replaces the up/down
    labels per (index, label, snapshot) target (the shuffled runs). Stage 3 corrects each
    Benjamini-Hochberg family apart (``BH_FAMILIES``); the pre-open close-to-close rules are
    tested against the pre-market baseline (``baselines``, fitted on the real labels when not given).
    ``years`` and ``confirm_year`` move the discovery and confirm windows (the model's nested
    flag search inside a cross-validation fold, reading 42; the caller seals every later label).
    ``extras=False`` skips the report's flat-bar comparison and false-find simulation."""
    space = space or spaces(data, years)
    if baselines is None:
        baselines = premarket_baselines(data, years, confirm_year)
    out: dict[str, Any] = {"targets": {}}
    top: dict[tuple[str, str], np.ndarray] = {}
    reached: dict[str, list[tuple[str, int, float]]] = {f: [] for f in BH_FAMILIES}  # family -> (target, rule position, p)
    for index, label, snapshot in TARGETS:
        t0 = time.time()
        frame = data.frames[index]
        sp = space[(index, label)]
        y = labels[(index, label, snapshot)] if labels is not None else frame.labels[label]
        win = windows(frame, label, snapshot, sp.eligible, years, confirm_year)
        bases = top.get((index, label)) if snapshot == "preopen" else None
        if snapshot == "preopen" and labels is not None and labels.get((index, label, "close")) is not y:
            # Drawn labels of their own (the baseline null): the evening triples handed to the
            # pre-open search come from these labels too, as in the real run.
            bases = search(sp.M, sp.feat, sp.pre, sp.premarket, y, win["discover"], need_pre=False, allow=~sp.pre, beam=beam).top_triples
        key = f"{index}-{label}-{snapshot}"
        family = bh_family(label, snapshot)
        # The pre-open close-to-close family is screened against the pre-market baseline (reading 41).
        q_all = baselines[index] if family == "preopen_cc" else None
        found, c, s2, kept = _stages_1_2(sp, y, win, need_pre=snapshot == "preopen",
                                         allow=None if snapshot == "preopen" else ~sp.pre, bases=bases, beam=beam, q=q_all)
        if snapshot == "close":
            top[(index, label)] = found.top_triples
        capped = cap(found, c, kept)
        z2 = confirm_z(c)
        t: dict[str, Any] = {
            "bh_family": family, "tried": found.tried, "tried_total": int(sum(found.tried.values())),
            "stage1": int(len(found.rules)), "unconfirmed": int((~c["checked"]).sum()),
            "stage2_before_merge": len(s2), "stage2": len(kept), "stage3_cap": len(capped),
            "cap_z2021": [round(float(v), 3) for v in z2[capped]],
            "rate": {"through_confirm": int((win["through_confirm"] & np.isfinite(y)).sum()),
                     "base_up": round(float((y[win["through_confirm"] & np.isfinite(y)] > 0).mean()), 4) if (win["through_confirm"] & np.isfinite(y)).any() else None,
                     "base_up_discover": _share_up(y, win["discover"] & (frame.years >= years[0])), "base_up_confirm": _share_up(y, win["confirm"]),
                     "confirm_bar": ("baseline" if q_all is not None else
                                     [round(max(CONFIRM_UP, c["base"]), 4), round(min(CONFIRM_DOWN, c["base"]), 4)])},
        }
        if detail and extras and q_all is not None:
            # What the flat 60%/55% bars would have kept, for the report (before/after).
            f0, _c0, s20, kept0 = _stages_1_2(sp, y, win, need_pre=True, allow=None, bases=bases, beam=beam, q=None)
            t["flat_bars"] = {"stage1": len(f0.rules), "stage2_before_merge": len(s20), "stage2": len(kept0)}
        if detail:
            # Over 2016 on only: a member-free close-to-close rule may read 1990 on in the search, but
            # the capped rules' overlap is reported over the years the model uses (Mac's check of v3).
            t["concentration"] = concentration(sp, found.rules[capped], {**win, "through_confirm": win["through_confirm"] & (frame.years >= years[0])})
            t["survivors"] = [_rule_record(sp, found, c, r) for r in kept]
            t["stage3_rules"] = [{"rank": a + 1, "z2021": round(float(z2[r]), 3), **_rule_record(sp, found, c, r)} for a, r in enumerate(capped)]
            fail = np.flatnonzero(c["checked"] & ~c["passed"])
            z = _zq(found.k[fail], found.n[fail], found.s[fail] if found.s is not None else None, 0.5)
            t["near_misses"] = [_rule_record(sp, found, c, r) for r in fail[np.argsort(-z, kind="stable")[:20]]]
        # For the expected false finds (reading 42): each capped rule's firing rate over 2016-2021,
        # its direction and its null up rate (the base rate, or the baseline's mean on its days).
        tc = win["through_confirm"] & np.isfinite(y)
        Fc = rule_rows(sp.M, found.rules[capped], np.flatnonzero(tc)) if len(capped) else np.zeros((0, 0), bool)
        qc = baselines[index][np.flatnonzero(tc)] if q_all is not None else None
        base_up = t["rate"]["base_up"] if t["rate"]["base_up"] is not None else 0.5
        t["_cap_null"] = [
            (float(Fc[a].mean()), bool(c["up"][r]),
             float(qc[Fc[a]].mean()) if qc is not None and Fc[a].any() else base_up, base_up)
            for a, r in enumerate(capped)
        ]
        if stage3 and len(capped):
            F = rule_rows(sp.M, found.rules[capped])
            v = win["validate"]
            q = baselines[index][v] if family == "preopen_cc" else None
            res = [validate_rule(F[a][v], y[v], frame.years[v], np.ones(int(v.sum()), bool), bool(c["up"][r]), q) for a, r in enumerate(capped)]
            t["stage3_input"] = len(res)
            if detail:
                for rec, r3 in zip(t["stage3_rules"], res):
                    rec["validate"] = r3
            reached[family].extend((key, a, r3["p"]) for a, r3 in enumerate(res))
            t["_res"] = res
        t["seconds"] = round(time.time() - t0, 1)
        out["targets"][key] = t
    if stage3:
        out["families"] = {}
        for family, rows in reached.items():
            rej = bh(np.array([p for _, _, p in rows]))
            established = 0
            for (key, a, _p), ok in zip(rows, rej):
                r3 = out["targets"][key]["_res"][a]
                r3["bh"] = bool(ok)
                r3["established"] = bool(ok and r3["clear"] and r3["years_held"] >= YEARS_TO_HOLD)
                established += r3["established"]
            out["families"][family] = {"tests": len(rows), "bh_rejections": int(rej.sum()), "established": int(established)}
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
            f: _column_counts([rec for t in targets if t["bh_family"] == f for rec in t.get("stage3_rules", [])]) for f in BH_FAMILIES
        }
    if detail and extras:
        cap_null = {f: [x for t in targets if t["bh_family"] == f for x in t["_cap_null"]] for f in BH_FAMILIES}
        out["false_finds"] = expected_false_finds(cap_null)
        out["needed_up_rate"] = needed_up_rates({f: len(v) for f, v in cap_null.items()})
    for t in targets:
        t.pop("_cap_null", None)
    return out


def _share_up(y: np.ndarray, rows: np.ndarray) -> float | None:
    m = rows & np.isfinite(y)
    return round(float((y[m] > 0).mean()), 4) if m.any() else None


def _column_counts(records: list[dict[str, Any]], top: int = 5) -> list[dict[str, Any]]:
    """The columns most often used by a set of rules: how many rules use each (a rule counts once)."""
    counts: dict[str, int] = {}
    for rec in records:
        for name in {c["feature"] for c in rec["conditions"]}:
            counts[name] = counts.get(name, 0) + 1
    ranked = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    return [{"feature": k, "rules": v} for k, v in ranked[:top]]


def _overlap(F: np.ndarray) -> float | None:
    """Mean pairwise Jaccard overlap of firing days over the rows of ``F`` (rules x days)."""
    if len(F) < 2:
        return None
    A = F.astype(float)
    inter = A @ A.T
    size = A.sum(1)
    union = size[:, None] + size[None, :] - inter
    with np.errstate(all="ignore"):
        jac = np.where(union > 0, inter / union, 0.0)
    i, j = np.triu_indices(len(F), 1)
    return round(float(jac[i, j].mean()), 4)


def _effective(F: np.ndarray) -> float | None:
    """A rough count of independent bets: the participation ratio (sum of eigenvalues squared over
    the sum of their squares) of the correlation matrix of the rules' firing days."""
    if F.ndim != 2 or F.shape[1] < 2:
        return None
    A = F.astype(float)
    A = A[A.std(1) > 0]
    if len(A) < 2:
        return float(len(A)) if len(A) else None
    ev = np.clip(np.linalg.eigvalsh(np.corrcoef(A)), 0, None)
    return round(float(ev.sum() ** 2 / (ev**2).sum()), 2)


def concentration(sp: SeriesSpace, rules: np.ndarray, win: dict[str, np.ndarray]) -> dict[str, Any]:
    """How many independent bets a series' capped rules are (reading 43): how many share the most
    frequent column, their mean pairwise overlap of firing days (Jaccard) over 2016-2021 and over
    2021 alone, and a participation-ratio count of independent bets over each."""
    out: dict[str, Any] = {"rules": len(rules)}
    counts: dict[str, int] = {}
    for r in rules:
        for name in {sp.conds[i].feature for i in r if i >= 0}:
            counts[name] = counts.get(name, 0) + 1
    if counts:
        top = max(counts.values())
        out["most_frequent"] = {"features": sorted(k for k, v in counts.items() if v == top), "rules": top}
    for name, rows in (("through_confirm", win["through_confirm"]), ("confirm", win["confirm"])):
        F = rule_rows(sp.M, rules, np.flatnonzero(rows)) if len(rules) else np.zeros((0, 0), bool)
        out[f"overlap_{name}"] = _overlap(F)
        out[f"independent_{name}"] = _effective(F)
    return out


def _rule_record(sp: SeriesSpace, found: Found, c: dict[str, np.ndarray], r: int) -> dict[str, Any]:
    ids = [int(i) for i in found.rules[r] if i >= 0]
    n, k = int(found.n[r]), int(found.k[r])
    disc: dict[str, Any] = {"days": n, "up": round(k / n, 4)}
    conf: dict[str, Any] = {"days": int(c["n"][r]), "up": round(int(c["k"][r]) / int(c["n"][r]), 4) if c["n"][r] else None,
                            "checked": bool(c["checked"][r])}
    if found.s is not None:
        disc["baseline"] = round(float(found.s[r]) / n, 4)
        conf["baseline"] = round(float(c["s"][r]) / int(c["n"][r]), 4) if c["n"][r] else None
    return {
        "conditions": [sp.conds[i].as_dict() for i in ids],
        "direction": "up" if c["up"][r] else "down",
        "discover": disc,
        "confirm": conf,
        "tags": ([] if c["checked"][r] else ["unconfirmed"])
        + (["pre-market only"] if all(sp.conds[i].family == "premarket" for i in ids) else []),
    }


# ---------------------------------------------------------------------------
# Shuffled labels (reading 19)


def month_order(data: Data, rng: np.random.Generator, within_year: bool = False) -> dict[np.datetime64, int]:
    """One random order of every calendar month in the data: a shuffled run moves the labels of
    both indexes and all three labels by this same order (owner's review of PR 712: SPX and NDX
    labels are about 0.9 correlated, and independent shuffles understate how false finds cluster).
    ``within_year``: months are permuted only within their own calendar year, so every year keeps
    its own labels and base up rate (reading 43: the across-years order gives 2021, a strong up
    year, the long-run rate, which tilts real-against-shuffled comparisons toward "real")."""
    months = np.unique(np.concatenate([f.days.astype("datetime64[M]") for f in data.frames.values()]))
    if not within_year:
        return dict(zip(months.tolist(), rng.permutation(len(months)).tolist()))
    years = months.astype("datetime64[Y]").astype(int)
    order = np.empty(len(months), np.int64)
    for y in np.unique(years):
        at = np.flatnonzero(years == y)
        order[at] = at[rng.permutation(len(at))]
    return dict(zip(months.tolist(), order.tolist()))


def month_shuffle(days: np.ndarray, y: np.ndarray, order: dict[Any, int]) -> np.ndarray:
    """Labels moved in whole-month blocks: the finite labels, cut into calendar months, are laid
    back on the same rows with the months in the given order (each month's labels stay together
    and in their order, so runs of up and down days within a month are kept)."""
    out = y.copy()
    rows = np.flatnonzero(np.isfinite(y))
    if not len(rows):
        return out
    month = days[rows].astype("datetime64[M]")
    starts = np.r_[0, np.flatnonzero(month[1:] != month[:-1]) + 1, len(rows)]
    blocks = [(order[month[a].tolist()], y[rows[a:b]]) for a, b in zip(starts[:-1], starts[1:])]
    blocks.sort(key=lambda b: b[0])
    out[rows] = np.concatenate([b for _, b in blocks])
    return out


def drawn(y: np.ndarray, q: np.ndarray, u: np.ndarray) -> np.ndarray:
    """Up/down labels drawn from the baseline's probabilities on the rows that hold a label, with
    the uniform draws ``u`` per row (one draw per day, shared by both indexes, reading 41)."""
    out = np.full(len(y), np.nan)
    ok = np.isfinite(y) & np.isfinite(q)
    out[ok] = np.where(u[ok] < q[ok], 1.0, -1.0)
    return out


def shuffled(data: Data, k: int, seed: int, baselines: dict[str, np.ndarray],
             within_year: bool = False) -> dict[tuple[str, str, str], np.ndarray]:
    """One null run's labels per target. The evening and pre-open open-to-close families move
    whole months, all by one order (across years, or ``within_year``). The pre-open close-to-close
    family's null is parametric: labels drawn from the pre-market baseline, which keeps the
    pre-market signal a month shuffle would destroy (owner's review of PR 712); a draw keeps no
    year's rate either way, so its within-year run is the same draw (reading 43: not applicable)."""
    order = month_order(data, np.random.default_rng([seed, k] + ([1] if within_year else [])), within_year)
    # One uniform draw per calendar day, shared by both indexes: their drawn labels stay as
    # correlated as their baselines (owner's re-review of PR 712).
    all_days = np.unique(np.concatenate([f.days for f in data.frames.values()]))
    u_day = np.random.default_rng([seed, k, 99]).uniform(size=len(all_days))
    out: dict[tuple[str, str, str], np.ndarray] = {}
    for index, frame in sorted(data.frames.items()):
        moved = {label: month_shuffle(frame.days, frame.labels[label], order) for label in ("cc", "oc", "co")}
        u = u_day[np.searchsorted(all_days, frame.days)]
        for _i, label, snapshot in (t for t in TARGETS if t[0] == index):
            if bh_family(label, snapshot) == "preopen_cc":
                out[(index, label, snapshot)] = drawn(frame.labels[label], baselines[index], u)
            else:
                out[(index, label, snapshot)] = moved[label]
    return out


def null_runs(data: Data, n: int, seed: int, *, stage3: bool, space: dict[tuple[str, str], SeriesSpace], beam: int = BEAM,
              baselines: dict[str, np.ndarray] | None = None, within_year: bool = False) -> list[dict[str, Any]]:
    baselines = baselines if baselines is not None else premarket_baselines(data)
    runs = []
    for k in range(n):
        r = run(data, shuffled(data, k, seed, baselines, within_year), stage3=stage3, space=space, beam=beam, detail=False, baselines=baselines)
        runs.append({
            "shuffle": k, "tried": r["tried"], "stage2": r["stage2"], "stage2_by_family": r["stage2_by_family"],
            "by_family": r["by_family"], "cap_z2021_by_family": r["cap_z2021_by_family"],
            **({"stage3_tests": r["stage3_tests"], "established": r["established"], "families": r["families"]} if stage3 else {}),
            "by_target": {t: {"stage1": v["stage1"], "unconfirmed": v["unconfirmed"], "stage2": v["stage2"], "cap_z2021": v["cap_z2021"],
                              **({"established": v["established"]} if stage3 else {})}
                          for t, v in r["targets"].items()},
        })
        # Stage 3's counts are not shown before its files are saved (reading 47).
        emit(stage="discovery-null", within_year=within_year, shuffle=k, **({} if stage3 else {"stage2": r["stage2"]}))
    return runs


def null_by_family(runs: list[dict[str, Any]], stage3: bool) -> dict[str, Any]:
    """The shuffled runs' distribution per Benjamini-Hochberg family."""
    out: dict[str, Any] = {}
    for f in BH_FAMILIES:
        out[f] = {k: distribution(r["by_family"][f][k] for r in runs) for k in ("stage1", "unconfirmed", "stage2", "stage3_cap")}
        z = np.array([r["cap_z2021_by_family"][f] for r in runs], float)
        out[f]["cap_z2021_mean"] = {"min": round(float(np.nanmin(z)), 3), "median": round(float(np.nanmedian(z)), 3),
                                    "max": round(float(np.nanmax(z)), 3)} if np.isfinite(z).any() else {}
        if stage3:
            out[f]["established"] = distribution(r["families"][f]["established"] for r in runs)
    return out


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
        "bh_families": BH_FAMILIES, "min_year_days": MIN_YEAR_DAYS, "preopen_cc_excess": BASELINE_EXCESS,
        "preopen_cc_bar": f"one-sided Poisson-binomial p of the up days against the {BASELINE_FEATURE}-only logistic fitted on 2016-{CONFIRM_YEAR}",
        "null": "evening and preopen_oc: one calendar-month order per run for both indexes and all labels; preopen_cc: labels drawn from the baseline",
        "unconfirmed": f"fewer than {MIN_CONFIRM_DAYS} firing days in {CONFIRM_YEAR}: left out before the merge, no stage 3, no flag",
        "stage3_cap": STAGE3_CAP, "flag_cap": FLAG_CAP,
        "rank": f"{CONFIRM_YEAR} one-sided z of the excess vs the stage-2 bar (55%/45%) or the baseline; ties: fewer conditions, larger 2016-2020 |z|, smaller condition ids",
        "false_finds": {"sessions_per_year": SESSIONS_PER_YEAR, "sims": FALSE_FIND_SIMS, "seed": CONFIRM_YEAR},
        "confirm_bar_rule": f"up: above max({CONFIRM_UP}, the series' {CONFIRM_YEAR} base up rate); down: below min({CONFIRM_DOWN}, that rate); "
                            "the same bar in the pass rule and in the cap's z; in a shuffled run the shuffled labels' rate",
        "null_within_year": WITHIN_YEAR_NOTE,
    }


def stage2_hash(result: dict[str, Any], inputs: dict[str, Any]) -> str:
    """What the pre-commit names: the settings, the input data and every stage-2 survivor."""
    core = {"settings": settings(), "inputs": inputs,
            "survivors": {k: [s["conditions"] for s in v["survivors"]] for k, v in result["targets"].items()},
            "stage3_rules": {k: [s["conditions"] for s in v.get("stage3_rules", [])] for k, v in result["targets"].items()}}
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


def ledger_result(path: Path, precommit_sha: str, result_sha: str, **extra: str) -> None:
    with path.open("a") as fh:
        fh.write(json.dumps({"event": "result", "at": _now(), "precommit_sha256": precommit_sha, "result_sha256": result_sha, **extra}) + "\n")


STAGE3_DAY_COLUMNS = ("series", "rule", "direction", "established", "date", "year", "label_return", "y")


def stage3_days(data: Data, result: dict[str, Any]) -> dict[str, list[Any]]:
    """Every capped rule's firing days in 2022-2024 with the outcome (reading 47): one row per
    series x rule (its place in ``stage3_rules``) x firing day."""
    out: dict[str, list[Any]] = {c: [] for c in STAGE3_DAY_COLUMNS}
    for index, label, snapshot in TARGETS:
        key = f"{index}-{label}-{snapshot}"
        t = result["targets"].get(key)
        if not t:
            continue
        frame = data.frames[index]
        y = np.asarray(frame.labels[label], float)
        win = windows(frame, label, snapshot, coverage_years(frame))["validate"] & np.isfinite(y)
        for a, rec in enumerate(t.get("stage3_rules", [])):
            fired = np.flatnonzero(win & (rule_flags(frame, rec["conditions"]) > 0))
            n = len(fired)
            out["series"] += [key] * n
            out["rule"] += [a] * n
            out["direction"] += [rec.get("direction", "up")] * n
            out["established"] += [bool((rec.get("validate") or {}).get("established"))] * n
            out["date"] += [np.datetime64(d, "D").astype(object) for d in frame.days[fired]]
            out["year"] += [int(v) for v in frame.years[fired]]
            out["label_return"] += [float(v) for v in y[fired]]
            out["y"] += [int(v > 0) for v in y[fired]]
    return out


def stage3_days_bytes(days: dict[str, list[Any]]) -> bytes:
    """Deterministic Parquet bytes of ``stage3_days`` (fixed schema and order, one row group)."""
    import io

    import pyarrow as pa
    import pyarrow.parquet as pq

    schema = pa.schema([("series", pa.string()), ("rule", pa.int16()), ("direction", pa.string()), ("established", pa.bool_()),
                        ("date", pa.date32()), ("year", pa.int16()), ("label_return", pa.float64()), ("y", pa.int8())])
    buf = io.BytesIO()
    table = pa.table({c: days[c] for c in STAGE3_DAY_COLUMNS}, schema=schema)
    pq.write_table(table, buf, compression="zstd", row_group_size=max(len(table), 1), write_statistics=False, store_schema=False)
    return buf.getvalue()


def discover(data: Data, out_dir: Path, shuffles: int, seed: int, beam: int = BEAM) -> dict[str, Any]:
    sealed = seal(data)
    space = spaces(sealed)
    result = run(sealed, space=space, beam=beam)
    nulls = null_runs(sealed, shuffles, seed, stage3=False, space=space, beam=beam)
    nulls_year = null_runs(sealed, shuffles, seed, stage3=False, space=space, beam=beam, within_year=True)
    doc = {
        "version": DISCOVERY_VERSION, "stage": "discover", "at": _now(), "inputs": data.inputs, "settings": settings(),
        "seed": seed, "shuffles": shuffles,
        "premarket_years": {i: sorted(coverage_years(f)) for i, f in data.frames.items()},
        "conditions": {f"{i}-{lab}": len(s.conds) for (i, lab), s in space.items()},
        "result": result, "named_setups": named_setups(sealed, stage3=False),
        "null": {"runs": nulls, "stage2": distribution(r["stage2"] for r in nulls), "by_family": null_by_family(nulls, False)},
        "null_within_year": {"runs": nulls_year, "stage2": distribution(r["stage2"] for r in nulls_year),
                             "by_family": null_by_family(nulls_year, False), "note": WITHIN_YEAR_NOTE},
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
    days_path = out_dir / f"stage3_days-{pc_sha[:12]}.parquet"
    for p in (out_dir / "stage3.json", days_path):
        if p.exists():  # a crash between the files and the result line still counts as a run
            raise SystemExit(f"{p.name} exists already: stage 3 already ran; a change needs a new version, not a re-run")
    ledger_start(ledger, pc_sha, s2["stage2_sha256"])
    # Everything up to 2024; the holdout stays sealed.
    data = seal(data, HOLDOUT_FROM)
    space = spaces(data)
    baselines = premarket_baselines(data)
    result = run(data, space=space, stage3=True, beam=beam, baselines=baselines)
    if stage2_hash({"targets": {k: {"survivors": v["survivors"], "stage3_rules": v["stage3_rules"]} for k, v in result["targets"].items()}},
                   data.inputs) != s2["stage2_sha256"]:
        raise SystemExit("stages 1-2 did not reproduce the committed survivors; nothing was scored")
    nulls = null_runs(data, shuffles, seed, stage3=True, space=space, beam=beam, baselines=baselines)
    nulls_year = null_runs(data, shuffles, seed, stage3=True, space=space, beam=beam, baselines=baselines, within_year=True)
    doc = {
        "version": DISCOVERY_VERSION, "stage": "validate", "at": _now(), "inputs": data.inputs, "settings": settings(),
        "precommit_sha256": pc_sha, "stage2_sha256": s2["stage2_sha256"], "seed": seed, "shuffles": shuffles,
        "result": result, "named_setups": named_setups(data, stage3=True),
        "null": {"runs": nulls, "established": distribution(r["established"] for r in nulls),
                 "stage2": distribution(r["stage2"] for r in nulls), "by_family": null_by_family(nulls, True)},
        "null_within_year": {"runs": nulls_year, "established": distribution(r["established"] for r in nulls_year),
                             "stage2": distribution(r["stage2"] for r in nulls_year), "by_family": null_by_family(nulls_year, True),
                             "note": WITHIN_YEAR_NOTE},
    }
    body = json.dumps(doc, indent=1, default=str)
    days_body = stage3_days_bytes(stage3_days(data, result))
    # Temporary names renamed together, then the result line (reading 47).
    tmp_doc, tmp_days = out_dir / ".tmp-stage3.json", out_dir / f".tmp-{days_path.name}"
    tmp_doc.write_text(body)
    tmp_days.write_bytes(days_body)
    tmp_doc.rename(out_dir / "stage3.json")
    tmp_days.rename(days_path)
    ledger_result(ledger, pc_sha, hashlib.sha256(body.encode()).hexdigest(),
                  days_sha256=hashlib.sha256(days_body).hexdigest(), days_file=days_path.name)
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
        line = (f"  {key}: tried {t['tried_total']:,}, stage 1 {t['stage1']:,} ({t['unconfirmed']:,} unconfirmed), "
                f"stage 2 {t['stage2_before_merge']:,} -> {t['stage2']:,} after merging, stage 3 cap {t['stage3_cap']}")
        if "established" in t:
            line += f", established {t['established']}"
        r = t.get("rate", {})
        if r.get("base_up_discover") is not None:
            line += f"; base up 2016-2020 {r['base_up_discover']:.1%}, {CONFIRM_YEAR} {r['base_up_confirm']:.1%}"
        con = t.get("concentration") or {}
        if con.get("most_frequent"):
            line += (f"; most frequent column {'/'.join(con['most_frequent']['features'])} in {con['most_frequent']['rules']} of {con['rules']}, "
                     f"overlap {con['overlap_through_confirm']}, independent bets about {con['independent_through_confirm']}")
        lines.append(line)
    null = doc["null"]
    for name, nl in (("across years", null), ("within each year", doc.get("null_within_year") or {})):
        if "stage2" in nl and nl["stage2"]:
            lines.append(f"Shuffled labels, months {name} ({nl['stage2']['runs']} runs): stage 2 survivors mean {nl['stage2']['mean']}, "
                         f"90th percentile {nl['stage2']['p90']}; real {doc['result']['stage2']}")
    for f, ff in (doc["result"].get("false_finds") or {}).items():
        if ff.get("tests"):
            lines.append(f"  {f}: {ff['tests']} stage-3 tests; expected false finds under no edge {ff['established_mean']} "
                         f"(BH rejections {ff['bh_rejections_mean']}; at least one in {100 * ff['any_established_share']:.1f}% of simulations)")
    for f, fam in doc["result"].get("families", {}).items():
        e = null.get("by_family", {}).get(f, {}).get("established") or {}
        line = f"  {f}: {fam['tests']} tests, {fam['bh_rejections']} rejected (q = {BH_Q}), established {fam['established']}"
        if e:
            line += f"; null mean {e['mean']}, 90th percentile {e['p90']}, none in {100 * e['zero_share']:.0f}% of runs"
        lines.append(line)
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
