"""Index outlook: the overnight number released before the close (spec reading 62, ADR 0222).

    python -m lab.outlook_preclose fit  --home H [--out DIR]
    python -m lab.outlook_preclose live --home H --day D --prior P --out FILE

Each outlook row is released once, before the period it describes (owner, 2026-12-23). The
overnight move into session ``D`` starts at the close of ``P``, the session before it, so its
number is made at 15:50 New York on ``P`` (12:50 on a half day). Neither ``P``'s close nor its VIX
close exists then: the newest official VIX close is the one of the session before ``P``.

``fit`` runs once. Per index it compares two candidates for "the 09:35 level is above the prior
close" on the stored feature table: the base rate, and a logistic regression on the VIX close of
the session before ``P`` and its one-day change. The choice is the lower pooled log loss over the
2018-2021 expanding folds, the folds of the pre-commit; within ``TIE`` of each other the base rate
is taken. The interval of the difference is reported and does not decide. Both candidates are then
fitted on 2016-2024 and written to one file, named by its own hash. The choice reads no label
from 2022 on and nothing reads one from 2025-01-02 on.

``live`` reads that file and the publishers' VIX closes, and nothing else: no quote, no price of
the running session, no member lake. A missing VIX close leaves the base rate, with the reason.
It computes and writes one JSON file; the companion records and sends it, and the server's
arrival time decides whether it counts.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import math
import os
from pathlib import Path
from typing import TYPE_CHECKING, Any

import numpy as np

from lab import outlook as ol
from lab.outlook_live import NOT_READY, NotReady, clean, clip, logistic_fit, logistic_p

if TYPE_CHECKING:
    from lab import outlook_discovery as disc
    from lab import outlook_inputs as oi

CODE_VERSION = "index-outlook-preclose 1"
LABEL = "co"
CANDIDATES = ("base", "vix")
FIRST_YEAR = 2016
#: The last year either candidate is fitted on; the holdout from 2025-01-02 is never read.
LAST_FIT_YEAR = 2024
#: Log loss within this of each other: the base rate is taken (the pre-commit's tie, ``outlook_model.TIE``).
TIE = 0.0005
MIN_FIT_DAYS = 250
#: The two inputs, for the session predicted: the VIX close two sessions before it and its change.
VIX_PREV = ("vix_prev", "vix_prev_chg_1")
FEATURE_VERSION_DIR = "v1"


def preclose_dir(home: Path) -> Path:
    return ol.outlook_dir(home) / "preclose"


# ---------------------------------------------------------------------------
# The fit, once


def previous_vix(frame: disc.Frame) -> np.ndarray:
    """Per row, the VIX close of the session before the prior one and its one-day change: the
    table's ``vol_vix`` and ``vol_vix_chg_1`` of the row before, when that row is the session
    before; empty otherwise."""
    from lab import outlook_features as of

    cols = np.column_stack([np.asarray(frame.X[k], float) for k in ("vol_vix", "vol_vix_chg_1")])
    out = np.full(cols.shape, np.nan)
    days = [d.astype(object) for d in frame.days.astype("datetime64[D]")]
    for i in range(1, len(days)):
        if of.next_session(days[i - 1]) == days[i]:
            out[i] = cols[i - 1]
    return out


def fit_vix(X: np.ndarray, y: np.ndarray) -> dict[str, Any]:
    ok = np.isfinite(X).all(1)
    if ok.sum() < MIN_FIT_DAYS:
        raise ValueError(f"Only {int(ok.sum())} days with the VIX two sessions before to fit on")
    return logistic_fit(X[ok].tolist(), [bool(v) for v in y[ok]])


def vix_p(model: dict[str, Any], X: np.ndarray, base: float) -> np.ndarray:
    """The logistic's probabilities; a day without its input gets the base rate, as live."""
    return np.array([logistic_p(model, row.tolist()) if np.isfinite(row).all() else clip(base) for row in X])


def cross_validate(s: Any, X: np.ndarray, X_evening: np.ndarray) -> dict[str, Any]:
    """Both candidates on the pre-commit's folds: each of 2018-2021 predicted from every year
    before it, the last session before the year purged. ``X_evening`` (the prior close's own VIX,
    what the evening run reads) is scored beside them for reference and is never a choice."""
    from lab import outlook_model as om

    p: dict[str, list[np.ndarray]] = {"base": [], "vix": [], "evening_vix": []}
    ys, days = [], []
    for v in om.CV_YEARS:
        fit = om.train_rows(s, tuple(range(FIRST_YEAR, v)))
        rows = np.flatnonzero(s.years == v)
        base = float(s.y[fit].mean())
        p["base"].append(np.full(len(rows), clip(base)))
        p["vix"].append(vix_p(fit_vix(X[fit], s.y[fit]), X[rows], base))
        p["evening_vix"].append(vix_p(fit_vix(X_evening[fit], s.y[fit]), X_evening[rows], base))
        ys.append(s.y[rows])
        days.append(s.days[rows])
    y, d = np.concatenate(ys), np.concatenate(days)
    q = {k: np.concatenate(v) for k, v in p.items()}
    loss = {k: om.log_loss(v, y) for k, v in q.items()}
    chosen = "vix" if loss["vix"] < loss["base"] - TIE else "base"
    return {
        "years": list(om.CV_YEARS),
        "days": len(y),
        "up_share": round(float(y.mean()), 6),
        "log_loss": {k: round(loss[k], 6) for k in CANDIDATES},
        "chosen": chosen,
        # Mean daily log loss of the VIX candidate minus the base rate's (negative: VIX better),
        # with the month-block interval and the Diebold-Mariano t, pooled and by year.
        "vix_minus_base": om.compare(q["vix"], q["base"], y, d),
        "vix_range": [round(float(q["vix"].min()), 4), round(float(q["vix"].max()), 4)],
        "reference_evening_vix": {
            "log_loss": round(loss["evening_vix"], 6),
            "minus_base": om.compare(q["evening_vix"], q["base"], y, d),
        },
    }


def build_fit(data: disc.Data) -> dict[str, Any]:
    """The whole fit file. The choice sees the table with every label from 2022 emptied, the
    final fit the table with every label from 2025 emptied."""
    from lab import outlook_discovery as disc
    from lab import outlook_model as om

    sealed = disc.seal(data, dt.date(LAST_FIT_YEAR + 1, 1, 1))
    choosing = disc.seal(sealed, dt.date(om.LAST_CV_YEAR + 1, 1, 1))
    indexes: dict[str, Any] = {}
    for index in ol.INDEXES:
        prev = previous_vix(sealed.frames[index])
        raw = np.column_stack([np.asarray(sealed.frames[index].X[k], float) for k in ("vol_vix", "vol_vix_chg_1")])
        cv_s = om.build_series(choosing, index, LABEL, "close")
        cv = cross_validate(cv_s, prev[cv_s.rows], raw[cv_s.rows])
        s = om.build_series(sealed, index, LABEL, "close")
        rows = np.flatnonzero((s.years >= FIRST_YEAR) & (s.years <= LAST_FIT_YEAR))
        indexes[index] = {
            "chosen": cv["chosen"],
            "cv": cv,
            "fit": {
                "first_day": str(s.days[rows][0]),
                "last_day": str(s.days[rows][-1]),
                "days": len(rows),
                "base": round(float(s.y[rows].mean()), 6),
                "vix": fit_vix(prev[s.rows[rows]], s.y[rows]),
            },
        }
    return clean(
        {
            "code_version": CODE_VERSION,
            "label": LABEL,
            "inputs": {"vix": list(VIX_PREV)},
            "fit_through": f"{LAST_FIT_YEAR}-12-31",
            "rule": f"lower pooled log loss over {om.CV_YEARS[0]}-{om.CV_YEARS[-1]}; within {TIE} the base rate",
            "features": data.inputs,
            "indexes": indexes,
        }
    )


def write_fit(doc: dict[str, Any], directory: Path) -> Path:
    """The fit under its own hash. Another fit already there is not replaced: one at a time."""
    body = (json.dumps(doc, indent=1, sort_keys=True) + "\n").encode()
    path = directory / f"preclose-{hashlib.sha256(body).hexdigest()[:12]}.json"
    others = [f.name for f in directory.glob("preclose-*.json") if f.name != path.name]
    if others:
        raise SystemExit(f"{directory} already holds {', '.join(sorted(others))}: a new fit is a new decision, move the old file away first")
    directory.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        path.write_bytes(body)
    return path


def summary(doc: dict[str, Any]) -> list[str]:
    out = []
    for index, ix in doc["indexes"].items():
        cv, d = ix["cv"], ix["cv"]["vix_minus_base"]
        out.append(
            f"{index.upper()}: leads with {ix['chosen']}; log loss base {cv['log_loss']['base']}, VIX {cv['log_loss']['vix']} "
            f"on {cv['days']} days of {cv['years'][0]}-{cv['years'][-1]}; VIX minus base {d['mean']} {d['interval']}, DM t {d['dm_t']}; "
            f"evening VIX (reference) {cv['reference_evening_vix']['log_loss']}; base rate {ix['fit']['base']} on {ix['fit']['days']} days"
        )
    return out


# ---------------------------------------------------------------------------
# The live number


def read_fit(home: Path, v: oi.InputSet | None = None) -> tuple[dict[str, Any], str]:
    """The one fit file and its hash; without exactly one, or with a changed one, no number.
    ``v``: the inputs in force (reading 68)."""
    from lab import outlook_inputs as oi

    v = v or oi.InputSet(home)
    mine = oi.PRECLOSE_CODE if v.version else CODE_VERSION
    files = sorted(v.preclose_dir.glob("preclose-*.json"))
    if not files:
        raise NotReady("No pre-close fit on this computer yet (ml-outlook preclose-fit has not run)")
    if len(files) > 1:
        raise NotReady(f"{len(files)} pre-close fits ({', '.join(f.name for f in files)}): one at a time")
    body = files[0].read_bytes()
    sha = hashlib.sha256(body).hexdigest()
    if files[0].name != f"preclose-{sha[:12]}.json":
        raise NotReady(f"{files[0].name} is not the file it was: its hash is {sha[:12]}")
    doc = json.loads(body)
    if doc.get("code_version") != mine:
        raise NotReady(f"{files[0].name} was made by {doc.get('code_version')}, not {mine}")
    v.check(files[0].name)
    return doc, sha


def live(doc: dict[str, Any], sha: str, vix: dict[dt.date, float], day: dt.date, prior: dt.date, now: dt.datetime) -> dict[str, Any]:
    """The overnight number for ``day``, made during ``prior``. ``vix`` holds the publishers'
    closes; only the two sessions before ``prior`` are read from it."""
    from lab import outlook_features as of

    newest = of.prev_session(prior)
    before = of.prev_session(newest)
    level, earlier = vix.get(newest), vix.get(before)
    missing = [str(d) for d, v in ((newest, level), (before, earlier)) if v is None or not math.isfinite(v)]
    # The change as the table's ``vol_vix_chg_1`` has it: a ratio less one, not points.
    x = None if missing or level is None or earlier is None else [level, level / earlier - 1]
    code = doc["code_version"]
    version = f"preclose-{code.rsplit(' ', 1)[-1]}-{sha[:12]}"
    indexes, features = [], {}
    for index in ol.INDEXES:
        ix = doc["indexes"][index]
        fit = ix["fit"]
        predictions = [{"label": LABEL, "source": "base", "pUp": round(clip(fit["base"]), 4)}]
        fallbacks = []
        if x is not None:
            predictions.append({"label": LABEL, "source": "vix", "pUp": round(logistic_p(fit["vix"], x), 4)})
        else:
            fallbacks.append({"label": LABEL, "source": "vix", "reason": f"VIX close for {' and '.join(missing)} missing at the freeze"})
        indexes.append(
            {
                "index": index,
                "predictions": predictions,
                "headline": [{"label": LABEL, "source": ix["chosen"]}],
                "setups": [],
                # The prior session's VIX close, pre-market and the rebuilt close: none exists yet.
                "vix": None,
                "impliedMove": None,
                "coverage": None,
                "rebuiltClose": False,
                "fallbacks": fallbacks,
            }
        )
        features[index] = {
            "chosen": ix["chosen"],
            "vix_day": str(newest),
            "vix_prev": level,
            "vix_prev_chg_1": None if x is None else x[1],
            "baseline_fallbacks": fallbacks,
        }
    at = now.astimezone(dt.timezone.utc)
    return clean(
        {
            "ready": True,
            "push": {
                "day": str(day),
                "snapshot": "preclose",
                "frozenAt": at.strftime("%Y-%m-%dT%H:%M:%S.") + f"{at.microsecond // 1000:03d}Z",
                "version": version,
                "codeVersion": code,
                "indexes": indexes,
            },
            "version": {"version": version, "code_version": code, "fit_through": doc["fit_through"], "sha256": sha, "fit": doc},
            "features": features,
            "context": {"prior": str(prior), "vix_day": str(newest), "vix": level},
        }
    )


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_preclose")
    p.add_argument("stage", choices=("fit", "live"))
    p.add_argument("--home", required=True)
    p.add_argument("--day", help="live: the session the overnight move leads into")
    p.add_argument("--prior", help="live: the session under way")
    p.add_argument("--out", help="live: the result file; fit: another folder for the fit (a trial)")
    a = p.parse_args(argv)
    home = Path(a.home)
    if a.stage == "fit":
        from lab import outlook_discovery as disc

        doc = build_fit(disc.load(ol.outlook_dir(home) / "features" / FEATURE_VERSION_DIR))
        path = write_fit(doc, Path(a.out) if a.out else preclose_dir(home))
        for line in summary(doc):
            print(line)
        ol.emit(stage="fit", out=str(path), sha256=hashlib.sha256(path.read_bytes()).hexdigest())
        return 0
    if not (a.day and a.prior and a.out):
        p.error("live needs --day, --prior and --out")
    import psycopg

    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    try:
        from lab import outlook_inputs as oi

        doc, sha = read_fit(home, oi.in_force(home))
        with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
            vix = ol.load_series(conn, ("vix",))["vix"]
        result = live(doc, sha, vix, dt.date.fromisoformat(a.day), dt.date.fromisoformat(a.prior), dt.datetime.now(dt.timezone.utc))
    except NotReady as wait:
        out.write_text(json.dumps({"ready": False, "reason": str(wait)}))
        print(f"Not ready: {wait}")
        return NOT_READY
    out.write_text(json.dumps(result, indent=1))
    ol.emit(stage="live", day=a.day, out=str(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
