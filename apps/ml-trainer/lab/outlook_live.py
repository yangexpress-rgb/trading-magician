"""Daily index outlook: the live run (docs/ml/ml_index_outlook_spec_v1.md sections 4, 7, 9, 10b).

    python -m lab.outlook_live snapshot --home H --day D --prior P --snapshot close|preopen --out FILE [--versions DIR]
    python -m lab.outlook_live outcome  --home H --day D --prior P --out FILE

``snapshot`` works out one snapshot for the session ``D`` from what the store holds through the
close of ``P``, the session before it (``preopen`` also reads D's pre-market summaries). ``outcome``
works out what the finished session ``D`` did. Both only compute and write one JSON file: the
companion keeps the daily record, sends the numbers and learns the server's arrival time, which
is the time that decides whether a snapshot counts (readings 12, 24, 26).

Until a model passes there are only the baselines of section 7, fitted once a month on every
day through the prior month-end and kept under a version name (section 10b, reading 28).

Exit code 3 means "not ready yet" (a close or the member bars have not arrived); the file then
says why, and the companion tries again or records the snapshot as missed.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
from collections.abc import Callable
from dataclasses import asdict
from pathlib import Path
from typing import TYPE_CHECKING, Any
from zoneinfo import ZoneInfo

import numpy as np

from lab import outlook as ol

if TYPE_CHECKING:
    from lab import outlook_inputs as oi

NOT_READY = 3
#: Probabilities are kept off 0 and 1 so a log loss is always finite.
P_RANGE = (0.01, 0.99)
#: Yesterday's sign moves the base rate by this much (spec section 7).
YESTERDAY_STEP = 0.02
#: A fit needs at least this many days.
MIN_FIT_DAYS = 250
#: A snapshot needs a prior close for at least this share of the index's members...
MIN_MEMBERS_PRICED = 0.95
#: ...and a share count, hence a weight, for at least this share. Kept apart (reading 31): a close
#: still to arrive is worth waiting for, a member without a count is a gap in the tables.
MIN_MEMBERS_WEIGHTED = 0.9
#: An outcome waits for every current member's bar for the session (owner, 2026-12-21: the
#: 16:31 run of Dec 21 read the store two minutes before AAPL, AVGO, DTE and JCI came in). From
#: the late time on (the companion passes ``late``, 90 minutes after the close) it is recorded
#: with members still missing only while they hold under this share of the index's weight,
#: measured at the prior close's weights; otherwise nothing is recorded until the official pass.
LATE_LEFT_OUT_WEIGHT = 0.005
#: Named in each outcome's detail, so outcomes recorded under this rule are told apart in the
#: record without a CODE_VERSION bump (which would refit the month's baselines; reading 57).
OUTCOME_RULE = "every-member 1"


class NotReady(Exception):
    """Something the snapshot needs has not arrived yet."""


def clip(p: float) -> float:
    return float(min(P_RANGE[1], max(P_RANGE[0], p)))


def month_end_before(day: dt.date) -> dt.date:
    """The last calendar day of the month before ``day``'s: what a month's version is fitted through."""
    return day.replace(day=1) - dt.timedelta(days=1)


def version_name(day: dt.date, suffix: str = "") -> str:
    """One version a month and code version, e.g. ``baselines-2026-12-c3``; ``suffix`` names other
    inputs than the stored ones (reading 68)."""
    return f"baselines-{day:%Y-%m}-c{ol.CODE_VERSION.rsplit(' ', 1)[-1]}{suffix}"


# ---------------------------------------------------------------------------
# Baselines (spec section 7)


def logistic_fit(X: list[list[float]], y: list[bool], ridge: float = 1e-6, steps: int = 50) -> dict[str, Any]:
    """A plain logistic regression on standardised inputs (Newton steps; no library needed)."""
    x = np.asarray(X, float).reshape(len(y), -1)
    t = np.asarray(y, float)
    mean = x.mean(0)
    sd = x.std(0)
    sd[sd == 0] = 1.0
    z = np.column_stack([np.ones(len(t)), (x - mean) / sd])
    b = np.zeros(z.shape[1])
    for _ in range(steps):
        p = 1 / (1 + np.exp(-(z @ b)))
        step = np.linalg.solve((z * (p * (1 - p))[:, None]).T @ z + ridge * np.eye(len(b)), z.T @ (p - t) + ridge * b)
        b -= step
        if float(np.abs(step).max()) < 1e-10:
            break
    return {"mean": mean.tolist(), "sd": sd.tolist(), "coef": b.tolist(), "days": len(t)}


def logistic_p(model: dict[str, Any], x: list[float]) -> float:
    z = model["coef"][0] + sum(c * (v - m) / s for c, v, m, s in zip(model["coef"][1:], x, model["mean"], model["sd"]))
    return clip(1 / (1 + math.exp(-z)))


def fit_baselines(days: list[ol.OutlookDay]) -> dict[str, Any]:
    """The section 7 baselines of one index from its labelled history."""
    if len(days) < MIN_FIT_DAYS:
        raise NotReady(f"Only {len(days)} days of history to fit the baselines on")
    labelled = [d for d in days if d.labelled]
    with_vix = [d for d in days if np.isfinite(d.prior.vix) and np.isfinite(d.prior.vix_change)]

    def share(values: list[bool]) -> float:
        return round(float(np.mean(values)), 6)

    return {
        "first_day": str(days[0].day),
        "last_day": str(days[-1].day),
        "days": {"cc": len(days), "oc": len(labelled), "co": len(labelled)},
        "base": {
            "cc": share([d.official > 0 for d in days]),
            "oc": share([d.members.session > 0 for d in labelled]),
            "co": share([d.members.overnight > 0 for d in labelled]),
        },
        # VIX level and its one-day change at the prior close, for every series: the overnight
        # series' best simple baseline in the pre-commit is this one (Phase 2 step 6, reading 48).
        "vix": {
            "cc": logistic_fit([[d.prior.vix, d.prior.vix_change] for d in with_vix], [d.official > 0 for d in with_vix]),
            "oc": logistic_fit(
                [[d.prior.vix, d.prior.vix_change] for d in with_vix if d.labelled],
                [d.members.session > 0 for d in with_vix if d.labelled],
            ),
            "co": logistic_fit(
                [[d.prior.vix, d.prior.vix_change] for d in with_vix if d.labelled],
                [d.members.overnight > 0 for d in with_vix if d.labelled],
            ),
        },
        # The implied pre-market move alone: the bar the pre-open close-to-close series must beat.
        "premarket": logistic_fit([[d.members.pre] for d in days], [d.official > 0 for d in days]),
    }


def predictions(fit: dict[str, Any], snapshot: str, prior: ol.PriorClose, pre: float | None,
                fallbacks: list[dict[str, str]] | None = None) -> list[dict[str, Any]]:
    """Every baseline's probability of an up outcome, per label, for one index. A baseline
    whose input is missing is left out and named in ``fallbacks`` with the reason, so the card
    falls back to the next one (owner's review of PR 727)."""
    out: list[dict[str, Any]] = []
    fallbacks = fallbacks if fallbacks is not None else []

    def add(label: str, source: str, p: float) -> None:
        out.append({"label": label, "source": source, "pUp": round(clip(p), 4)})

    def held(label: str, source: str, inputs: dict[str, float | None]) -> bool:
        gone = [k for k, v in inputs.items() if v is None or not math.isfinite(v)]
        if gone:
            fallbacks.append({"label": label, "source": source, "reason": f"{', '.join(gone)} missing at the freeze"})
        return not gone

    # The overnight series is predicted in the close snapshot only (reading 24).
    for label in ("cc", "oc", "co") if snapshot == "close" else ("cc", "oc"):
        base = fit["base"][label]
        add(label, "base", base)
        if held(label, "yesterday", {"prior return": prior.r1}):
            sign = 1 if prior.r1 > 0 else -1 if prior.r1 < 0 else 0
            add(label, "yesterday", base + YESTERDAY_STEP * sign)
        if label in fit["vix"] and held(label, "vix", {"VIX": prior.vix, "VIX change": prior.vix_change}):
            add(label, "vix", logistic_p(fit["vix"][label], [prior.vix, prior.vix_change]))
        if label == "cc" and snapshot == "preopen" and pre is not None and held(label, "premarket", {"pre-market move": pre}):
            add(label, "premarket", logistic_p(fit["premarket"], [pre]))
    return out


def load_or_fit(directory: Path, name: str, fit: Callable[[], dict[str, Any]]) -> tuple[dict[str, Any], bool]:
    """A month's version: fitted the first time it is needed, then read back unchanged."""
    path = directory / f"{name}.json"
    if path.exists():
        return json.loads(path.read_text()), False
    version = fit()
    directory.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(version, indent=1))
    return version, True


# ---------------------------------------------------------------------------
# What is known at a snapshot


def with_rebuilt(official: dict[dt.date, float], dates: list[dt.date], rebuilt: np.ndarray, through: dt.date) -> tuple[dict[dt.date, float], list[dt.date]]:
    """Official closes, with the days after the newest one filled from the member rebuild
    (the publisher has not posted them yet; reading 11). Returns the filled days too."""
    out = dict(official)
    newest = max(official)
    filled: list[dt.date] = []
    for t in range(1, len(dates)):
        d = dates[t]
        if newest < d <= through and dates[t - 1] in out:
            out[d] = out[dates[t - 1]] * (1 + float(rebuilt[t]))
            filled.append(d)
    return out, filled


def clean(value: Any) -> Any:
    """JSON without NaN: unknown numbers are null."""
    if isinstance(value, dict):
        return {k: clean(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [clean(v) for v in value]
    if isinstance(value, (dt.date, dt.datetime)):
        return str(value)
    if isinstance(value, (float, np.floating)):
        return float(value) if math.isfinite(float(value)) else None
    if isinstance(value, np.integer):
        return int(value)
    if isinstance(value, np.bool_):
        return bool(value)
    return value


def source_weights(lake: ol.Lake, w: np.ndarray, t: int) -> dict[str, float]:
    """Index weight on day t by where each member's share count comes from (percent)."""
    src = lake.SRC[:, t - 1]
    return {name: round(100 * float(w[src == code, t].sum()), 2) for name, code in ol.SOURCE_NAMES}


def member_gate(lake: ol.Lake, index: str, w: np.ndarray, t: int, close_col: int, day: dt.date) -> dict[str, Any]:
    """Whether enough of the index's members on day ``t`` have a close in column ``close_col``
    and a weight; raises NotReady otherwise. Returns the counts and names the members without a
    close (``members_unpriced``) and those with a close but without a weight (``members_unweighted``)."""
    member = lake.member[index][:, t]
    priced = np.isfinite(lake.R[:, close_col])
    members = int(member.sum())
    closed = int((member & priced).sum())
    weighted = int((w[:, t] > 0).sum())
    unpriced = sorted(lake.symbol_on(int(k), t) for k in np.flatnonzero(member & ~priced))
    if members == 0 or closed < MIN_MEMBERS_PRICED * members:
        raise NotReady(f"{index.upper()}: only {closed} of {members} members have a close for {day} (without one: {', '.join(unpriced[:12])})")
    unweighted = sorted(lake.symbol_on(int(k), t) for k in np.flatnonzero(member & ~(w[:, t] > 0) & priced))
    if weighted < MIN_MEMBERS_WEIGHTED * members:
        raise NotReady(f"{index.upper()}: only {weighted} of {members} members have a share count (without one: {', '.join(unweighted[:12])})")
    return {
        "members": members,
        "members_priced": closed,
        "members_weighted": weighted,
        "members_unpriced": unpriced,
        "members_unweighted": unweighted,
    }


def session_grid(dates: list[dt.date], through: dt.date) -> list[dt.date]:
    """NYSE sessions from the lake's first day through ``through``, and every day of the members'
    bars: the feature table's grid from 2016 (``outlook_features.index_grid``)."""
    from lab import outlook_features as of

    days = {d for d in dates if d <= through}
    d = dates[0]
    while d <= through:
        if of.is_session(d):
            days.add(d)
        d += dt.timedelta(days=1)
    return sorted(days)


def feature_path_days(lake: ol.Lake, w: np.ndarray, days: list[ol.OutlookDay], pm: dict[dt.date, Any]) -> list[ol.OutlookDay]:
    """The days the monthly baselines are fitted on, with the pre-market move read the way the
    feature table reads ``pre_move`` (owner's review of PR 726: the prior column and the day's
    with its prices hidden, splits read as live), so the baseline's input is the table's."""
    from dataclasses import replace

    from lab import outlook_features as of

    at = {d: t for t, d in enumerate(lake.dates)}
    out = []
    for d in days:
        md = of.premarket_day(lake, w, at[d.day], pm[d.day])
        out.append(replace(d, members=replace(d.members, pre=md.pre, pre_top10=md.pre_top10, coverage=md.coverage)))
    return out


def index_context(
    lake: ol.Lake,
    index: str,
    series: dict[str, dict[dt.date, float]],
    events: set[dt.date],
    prior: dt.date,
    quoted: dict[str, set[dt.date]] | None = None,
    late: bool = False,
) -> dict[str, Any]:
    """One index as of the close of ``prior``, for the session in the lake's last column.
    ``quoted`` names the days whose close is the app's quote, not yet the publisher's row.
    With ``late`` a VIX close of ``prior`` that has not arrived is left out, not waited for."""
    dates = lake.dates
    T = len(dates)
    # The feature table's weights (owner's review of PR 726): from the prior close only, and a
    # member has none before its first filed share count (the lake comes through
    # ``outlook_features.filed_counts_only``).
    w = ol.weights(lake, index, prior_only=True)
    gate = member_gate(lake, index, w, T - 1, T - 2, prior)
    rebuilt = (w * ol.member_returns(lake.C, lake.R)).sum(0)
    official, filled = with_rebuilt(series[ol.OFFICIAL[index]], dates, rebuilt, prior)
    breadth = dict(zip(dates, ol.breadth(lake, index).tolist()))
    # Gap-aware, on the sessions, as the feature table's setup columns read it.
    grid = session_grid(dates, prior)
    table = ol.prior_close_table(official, series["vix"], series.get("baa10y", {}), breadth, through=prior, grid=grid)
    unchecked = None
    if prior in table:
        prior_close = table[prior]
    elif prior in official and (late or prior in series["vix"]):
        # A session in the 5-day look-back has no official or VIX close (owner's review of PR 727),
        # or the prior session's own VIX close is late (reading 64):
        # the snapshot still goes out; what needs that session is left out, as in the table.
        prior_close, gaps = ol.partial_prior_close(official, series["vix"], grid, prior)
        unchecked = f"not checked: {', '.join(str(d) for d in gaps) or 'too little history'} missing"
    else:
        raise NotReady(f"{index.upper()}: no close and VIX close for {prior}")
    top = np.argsort(-w[:, -1])[:10]
    quoted = quoted or {}
    close_source = "rebuilt" if prior in filled else "quote" if prior in quoted.get(ol.OFFICIAL[index], ()) else "official"
    return {
        "w": w,
        "official": official,
        "prior": prior_close,
        # Why the named setups were not checked, when the look-back spans a missing session.
        "setups_unchecked": unchecked,
        # Every day's row, wanted only when a version is fitted: built when asked for.
        "history": lambda pm: feature_path_days(
            lake, w, ol.outlook_days(lake, index, official, series["vix"], series.get("baa10y", {}), pm, events, w=w, grid=grid), pm
        ),
        "rebuilt_close": prior in filled,
        "detail": {
            **gate,
            "close_source": close_source,
            "vix_source": "missing" if prior not in series["vix"] else "quote" if prior in quoted.get("vix", ()) else "official",
            "rebuilt_days": [str(d) for d in filled],
            "rebuilt_return": float(rebuilt[T - 2]),
            "weight_by_share_source": source_weights(lake, w, T - 1),
            "weights_estimated": ol.estimated_weights(lake, w, T - 1),
            "top10": [[lake.symbol_on(int(k), T - 1), round(float(w[k, -1]), 6)] for k in top],
        },
    }


def missing_inputs(prior_close: ol.PriorClose, series: dict[str, dict[dt.date, float]], dates: list[dt.date]) -> list[dict[str, str]]:
    """Inputs not held at the freeze, each with the reason (owner, 2026-12-18): stored as
    missing, never filled from an older value. The credit condition reads BAA10Y dated the
    session before the prior close (reading 5)."""
    out = []
    if not math.isfinite(prior_close.credit) and len(dates) >= 3:
        as_of = dates[-3]
        held = max((d for d in series.get("baa10y", {}) if d <= as_of), default=None)
        out.append({"input": "baa10y", "reason": f"BAA10Y dated {as_of} not held at the freeze (newest held: {held or 'none'})"})
    return out


def index_live(lake: ol.Lake, w: np.ndarray, summaries: dict[str, tuple[int, float | None, float | None]]) -> ol.MemberDay:
    """The session's pre-market at the cut-off, read the way the feature table reads it."""
    from lab import outlook_features as of

    return of.premarket_day(lake, w, len(lake.dates) - 1, summaries)


def setups_fired(prior_close: ol.PriorClose, unchecked: str | None, event_day: bool,
                 live: ol.MemberDay | None) -> dict[str, bool | None]:
    """The named setups for the snapshot; every one None (not checked) when the prior close's
    look-back spans a missing session, as the feature table leaves its setup columns empty."""
    from dataclasses import replace

    # Unchecked: the names only, read off a stand-in (a partial prior close has no down days).
    pc = replace(prior_close, down_days=0) if unchecked else prior_close
    fired = (
        ol.preopen_setups(pc, event_day, live.pre, live.pre_top10, live.coverage)
        if live is not None
        else ol.evening_setups(pc, event_day)
    )
    return {k: None for k in fired} if unchecked else fired


def baseline_inputs(
    lake: ol.Lake,
    series: dict[str, dict[dt.date, float]],
    summaries: dict[str, tuple[int, float | None, float | None]],
    events: set[dt.date],
    day: dt.date,
    prior: dt.date,
    kind: str,
) -> dict[str, dict[str, float]]:
    """Per index, what the snapshot's baselines and named setups read, under the feature table's
    column names (parity, owner's review of PR 726): the prior return, VIX and its change, the
    pre-market move (pre-open) and every named setup's flag."""
    out = {}
    for index in ol.INDEXES:
        c = index_context(lake, index, series, events, prior)
        pc: ol.PriorClose = c["prior"]
        row = {"own_ret_1": pc.r1, "vol_vix": pc.vix, "vol_vix_chg_1": pc.vix_change}
        if kind == "preopen":
            live = index_live(lake, c["w"], summaries)
            row |= {"pre_move": live.pre, "pre_move_top10": live.pre_top10, "pre_coverage": live.coverage}
        else:
            live = None
        fired = setups_fired(pc, c["setups_unchecked"], day in events, live)
        out[index] = row | {f"setup_{k}": float("nan") if v is None else float(v) for k, v in fired.items()}
    return out


def snapshot(
    lake: ol.Lake,
    series: dict[str, dict[dt.date, float]],
    premarket: dict[dt.date, dict[str, tuple[int, float | None, float | None]]],
    events: set[dt.date],
    day: dt.date,
    prior: dt.date,
    kind: str,
    versions: Path,
    now: dt.datetime,
    quoted: dict[str, set[dt.date]] | None = None,
    all_premarket: Callable[[], dict[dt.date, dict[str, tuple[int, float | None, float | None]]]] | None = None,
    late: bool = False,
    suffix: str = "",
) -> dict[str, Any]:
    """One snapshot for the session ``day``: what is sent, the version behind it and the
    full feature vector, so the day can be replayed (section 10b). ``premarket`` need hold the
    session's own day only when ``all_premarket`` can fetch every day for a fit. ``late``: the
    wait for the prior VIX close is over (reading 64); without it, the snapshot goes out with
    the numbers that do not read it, and what was left out is named."""
    dates = lake.dates
    if dates[-1] != day or len(dates) < 3:
        raise ValueError(f"The lake's last column must be {day}")
    if dates[-2] != prior:
        raise NotReady(f"The members' daily bars for {prior} are not in the store yet (newest {dates[-2]})")
    if prior not in series["vix"] and not late:
        raise NotReady(f"The VIX close for {prior} has not arrived")
    summaries = premarket.get(day, {})
    if kind == "preopen" and not summaries:
        raise NotReady(f"No pre-market summaries for {day} yet")
    context = {index: index_context(lake, index, series, events, prior, quoted, late) for index in ol.INDEXES}
    through = month_end_before(day)
    name = version_name(day, suffix)

    def fit() -> dict[str, Any]:
        # The first run of a month (or of a code version): every day's row, then the fit.
        pm = all_premarket() if all_premarket else premarket
        return {
            "version": name,
            "code_version": ol.CODE_VERSION,
            "fit_through": str(through),
            "fitted_at": now.isoformat(),
            "indexes": {i: fit_baselines([d for d in c["history"](pm) if d.day <= through]) for i, c in context.items()},
        }

    version, fitted = load_or_fit(versions, name, fit)
    # Cboe's VXN file, else FRED's copy of it; never an older day's VXN in place of the prior's.
    vxn = series.get("vxn", {}) if prior in series.get("vxn", {}) else series.get("vxn_fred", {})
    ranges = {
        index: ol.expected_range(
            index, prior, series["vix"], vxn, context["spx"]["official"], context["ndx"]["official"]
        )
        for index in context
    }
    event_day = day in events
    indexes, features = [], {}
    for index, c in context.items():
        prior_close: ol.PriorClose = c["prior"]
        live = index_live(lake, c["w"], summaries) if kind == "preopen" else None
        if live is not None and live.coverage <= 0:
            raise NotReady(f"{index.upper()}: no member had a pre-market trade by the cut-off")
        fired = setups_fired(prior_close, c["setups_unchecked"], event_day, live)
        fallbacks: list[dict[str, str]] = []
        indexes.append(
            {
                "index": index,
                "predictions": predictions(version["indexes"][index], kind, prior_close, live.pre if live else None, fallbacks),
                "setups": [{"key": k, "name": ol.SETUP_NAMES[k]} for k, on in fired.items() if on],
                "vix": round(prior_close.vix, 2),
                "impliedMove": round(live.pre, 6) if live else None,
                "coverage": round(min(1.0, live.coverage), 4) if live else None,
                "rebuiltClose": bool(c["rebuilt_close"]),
                "setupsNotChecked": c["setups_unchecked"],
                "fallbacks": fallbacks,
                "weightsEstimated": c["detail"]["weights_estimated"],
                "expectedRange": ranges[index],
            }
        )
        features[index] = {
            "prior_close": asdict(prior_close),
            "event_day": event_day,
            "setups_checked": fired,
            "setups_unchecked": c["setups_unchecked"],
            "baseline_fallbacks": fallbacks,
            "missing_inputs": [
                *([] if prior in series["vix"] else [{"input": "vix", "reason": f"The VIX close for {prior} had not arrived"}]),
                *(
                    [{"input": "prior-close look-back", "reason": f"named setups {c['setups_unchecked']}"}]
                    if c["setups_unchecked"]
                    else missing_inputs(prior_close, series, dates)
                ),
            ],
            **c["detail"],
            **(
                {
                    "implied_move": live.pre,
                    "implied_move_top10": live.pre_top10,
                    "coverage": live.coverage,
                    "prices_left_out": live.left_out,
                    "split_assumed": live.split_assumed,
                }
                if live
                else {}
            ),
        }
    spx = context["spx"]["prior"]
    return clean(
        {
            "ready": True,
            "push": {
                "day": str(day),
                "snapshot": kind,
                "frozenAt": now.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z",
                "version": name,
                "codeVersion": ol.CODE_VERSION,
                "indexes": indexes,
            },
            "version": version,
            "version_fitted_now": fitted,
            "features": features,
            "context": {
                "prior": str(prior),
                "event_day": event_day,
                "vix": spx.vix,
                "vix_change": spx.vix_change,
                "implied_move": {i["index"]: i["impliedMove"] for i in indexes},
                "coverage": {i["index"]: i["coverage"] for i in indexes},
                "pre_market_members": len(summaries),
            },
        }
    )


# ---------------------------------------------------------------------------
# The pre-commit's models beside the baselines (Phase 2 step 6, reading 48)

#: Seconds the model's step may take; past them the snapshot goes out with the baselines alone,
#: the model withheld and the reason recorded (the 09:30 open does not wait).
MODEL_BUDGET = {"close": 300, "preopen": 240}


class ModelWithheld(Exception):
    """The model's numbers are left out of this snapshot, for the reason given."""


def live_model_file(home: Path, folder: Path | None = None) -> tuple[Path | None, str | None]:
    """The one live model file (``ml-outlook live-model`` writes it), or why there is none to use."""
    from lab import outlook_live_model as lm

    files = sorted((folder or lm.live_dir(home)).glob("live-*.json"))
    if not files:
        return None, "no live model file yet (ml-outlook live-model has not run)"
    if len(files) > 1:
        return None, f"{len(files)} live model files ({', '.join(f.name for f in files)}): one pre-commit at a time"
    return files[0], None


def earnings_refresh_reason(conn: Any, day: dt.date) -> str | None:
    """None when the members' releases were refreshed at or after 09:05 on ``day`` (the pre-open
    models read every release out by then), else why the pre-open model is withheld."""
    from lab import outlook_features as of

    try:
        row = conn.execute(
            "select max(started_at) from lab.earnings_refresh where finished_at is not null and failed is null"
        ).fetchone()
    except Exception:  # noqa: BLE001 - the table comes with the companion's first refresh
        return "the members' earnings releases have never been refreshed on this computer"
    latest = row[0] if row else None
    cut = dt.datetime.combine(day, of.PREMARKET_CUTOFF, tzinfo=ZoneInfo("America/New_York"))
    if latest is None or latest < cut:
        seen = latest.astimezone(ZoneInfo("America/New_York")).strftime("%Y-%m-%d %H:%M") if latest else "never"
        return f"the members' earnings releases were last refreshed {seen} New York time, before 09:05 on {day}"
    return None


def rule_record(conn: Any, day: dt.date, kind: str) -> dict[tuple[str, str, int], dict[str, int]]:
    """The live count of each candidate rule before ``day``: the days its snapshot showed it
    firing and how many of those went up (the official outcome once it is in, else the rebuilt)."""
    outcomes: dict[tuple[dt.date, str], tuple[bool, dict[str, float | None]]] = {}
    for d, index, rebuilt, cc, co, oc in conn.execute(
        "select day, index_id, rebuilt_close, cc, co, oc from lab.outlook_outcome where day < %s", (day,)
    ).fetchall():
        held = outcomes.get((d, index))
        if held is None or (held[0] and not rebuilt):
            outcomes[(d, index)] = (rebuilt, {"cc": cc, "co": co, "oc": oc})
    out: dict[tuple[str, str, int], dict[str, int]] = {}
    for d, push in conn.execute(
        "select day, push from lab.outlook_snapshot where snapshot = %s and day < %s order by day", (kind, day)
    ).fetchall():
        for ix in (push if isinstance(push, dict) else json.loads(push)).get("indexes", []):
            for r in ix.get("rules", []):
                got = outcomes.get((d, ix["index"]))
                ret = got[1].get(r["label"]) if got else None
                if ret is None:
                    continue
                rec = out.setdefault((ix["index"], r["label"], int(r["rule"])), {"days": 0, "upDays": 0})
                rec["days"] += 1
                rec["upDays"] += int(ret > 0)
    return out


def with_model(
    result: dict[str, Any],
    doc: dict[str, Any] | None,
    numbers: dict[str, Any] | None,
    withheld: str | None,
    record: dict[tuple[str, str, int], dict[str, int]],
    meta: dict[str, Any],
) -> dict[str, Any]:
    """The snapshot with the model beside the baselines (owner, 2026-12-19): per series the
    headline is the pre-commit's best simple baseline, the model's number is added as source
    ``model`` with its status (no series passed step 4), and an established discovery rule is
    named only on a day it fires, with its 2022-2024 record and its live count. The model's
    input rows and every candidate's numbers go to the record (``features.model``)."""
    kind = result["push"]["snapshot"]
    for ix in result["push"]["indexes"]:
        index = ix["index"]
        series = {k: s for k, s in (doc or {}).get("series", {}).items() if s["index"] == index and s["snapshot"] == kind}
        # Every series names its best baseline, held today or not: when it was left out at the
        # freeze (its input missing), the card then leads with the base rate, not with another
        # baseline (owner's review of PR 731).
        headline = [{"label": s["label"], "source": s["best_baseline"]} for s in series.values()]
        if headline:
            ix["headline"] = headline
        if not series:
            continue
        rules = []
        for key, s in series.items():
            n = (numbers or {}).get(key)
            if n is not None and n.get("p") is not None:
                ix["predictions"].append({"label": s["label"], "source": "model", "pUp": round(clip(n["p"]), 4)})
                for r in n["rules_fired"]:
                    tp = r["test_period"]
                    rules.append({
                        "label": s["label"], "rule": r["rule"], "direction": r["direction"], "name": r["label"],
                        "testPeriod": {"days": tp["days"], "upDays": tp["up_days"],
                                       "expectedUpDays": round(float(tp["expected_up_days"]), 2)},
                        "live": record.get((index, s["label"], int(r["rule"])), {"days": 0, "upDays": 0}),
                    })
        labels = []
        for key, s in series.items():
            n = (numbers or {}).get(key) or {}
            entry = {"label": s["label"], "noModel": s["no_model"], "passed": s["passed"]}
            if n.get("withheld"):
                entry["withheld"] = n["withheld"]
            if n.get("missing"):
                # Inputs missing at the freeze, and whether each was ever missing in the fit rows.
                entry["missing"] = [{"column": x["column"], "neverMissing": x["never_missing_in_fit"]} for x in n["missing"]][:40]
            labels.append(entry)
        ix["model"] = {
            "status": "passed" if all(s["passed"] for s in series.values()) else "not_passed",
            "labels": labels,
            "withheld": withheld,
            # The data the model was fitted on ends here (owner's review of PR 726).
            "fitThrough": doc["fit_through"],
        }
        if rules:
            ix["rules"] = rules
    result["features"]["model"] = {**meta, "withheld": withheld, "series": numbers}
    return result


def reconcile_stage(conn: Any, home: Path, events_by_kind: Path | None, day: dt.date, prior: dt.date, kind: str) -> dict[str, Any]:
    """The next-day reconciliation of one frozen snapshot: ``result`` is null, with the reason,
    when there is nothing to reconcile; NotReady until the publishers' closes of the prior
    session are in (the row is then rebuilt the way the stored table is, without quotes)."""
    import hashlib

    from lab import outlook_features as of
    from lab import outlook_inputs as oi
    from lab import outlook_live_model as lm
    from lab import outlook_source as src

    got = conn.execute("select features, context from lab.outlook_snapshot where day = %s and snapshot = %s", (day, kind)).fetchone()
    frozen, context = (x if isinstance(x, dict) else json.loads(x) for x in got) if got else (None, {})
    model = (frozen or {}).get("model") or {}
    if not model.get("series"):
        return {"ready": True, "result": None, "reason": "no model numbers were frozen in this snapshot"}
    published = ol.load_series(conn, ("spx", "ndx", "vix"))
    missing = [n.upper() for n in ("spx", "ndx", "vix") if prior not in published.get(n, {})]
    if missing:
        raise NotReady(f"the publishers' {' and '.join(missing)} close for {prior} is not in yet")
    # The inputs the snapshot was made with, whatever is in force since (reading 68).
    v = oi.named(home, model.get("inputs"))
    path = v.model_dir / model["file"]
    body = path.read_bytes() if path.exists() else b""
    if hashlib.sha256(body).hexdigest() != model.get("sha256"):
        return {"ready": True, "result": None, "reason": f"{model['file']} is no longer the file the snapshot used"}
    # So are its daily bars: the source the snapshot's record names (reading 69).
    with src.reading(src.again(conn, context.get("bars"), str(prior))):
        inp = oi.load_inputs(conn, v, of.load_events(events_by_kind), prior, next_day=day)
    result = lm.reconcile(json.loads(body), frozen, of.build(inp, only=day), day)
    return {"ready": True, "result": clean(result), "reason": None}


def model_numbers(conn: Any, home: Path, events_by_kind: Path | None, day: dt.date, prior: dt.date,
                  kind: str, v: oi.InputSet | None = None) -> tuple[dict[str, Any] | None, dict[str, Any] | None, str | None, dict[str, Any]]:
    """The live model file and its numbers for this snapshot, or why they are withheld. Never
    raises: the baselines go out whatever happens here."""
    import hashlib
    import signal
    import time

    path, reason = live_model_file(home, v.model_dir if v else None)
    if path is None:
        return None, None, reason, {}
    try:
        if v:
            v.check(path.name)
    except NotReady as e:
        return None, None, str(e), {}
    body = path.read_bytes()
    doc = json.loads(body)
    meta: dict[str, Any] = {"file": path.name, "sha256": hashlib.sha256(body).hexdigest(),
                            "precommit_sha256": doc.get("precommit_sha256"), **(v.meta if v else {})}
    if kind == "preopen":
        reason = earnings_refresh_reason(conn, day)
        if reason:
            return doc, None, reason, meta
    t0 = time.time()

    def too_long(*_: Any) -> None:
        raise ModelWithheld(f"the model's step took over {MODEL_BUDGET[kind]} s")

    old = signal.signal(signal.SIGALRM, too_long)
    signal.alarm(MODEL_BUDGET[kind])
    try:
        from lab import outlook_features as of
        from lab import outlook_live_model as lm

        ever = lm.fit_missing_cached(home, doc, meta["sha256"], v=v)
        built = lm.live_row(lm.live_inputs(conn, of.load_events(events_by_kind), day, prior, v), day)
        numbers = lm.live_numbers(doc, built, day, kind, ever)
        return doc, numbers, None, {**meta, "seconds": round(time.time() - t0, 1)}
    except ModelWithheld as e:
        return doc, None, str(e), meta
    except Exception as e:  # noqa: BLE001 - recorded, and the baselines still go out
        return doc, None, f"the model's step failed: {type(e).__name__}: {e}"[:300], meta
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, old)


def left_out_weight(lake: ol.Lake, index: str, t: int) -> tuple[list[str], float]:
    """The index's current members without a bar on day ``t``, and their share of the index's
    weight at the prior close (by weight, not by count: owner, 2026-12-21)."""
    member = lake.member[index][:, t]
    missing = member & ~np.isfinite(lake.R[:, t])
    names = sorted(lake.symbol_on(int(k), t) for k in np.flatnonzero(missing))
    w = ol.weights(lake, index, prior_only=True)
    return names, float(w[missing, t].sum())


def outcome(
    lake: ol.Lake,
    series: dict[str, dict[dt.date, float]],
    premarket: dict[dt.date, dict[str, tuple[int, float | None, float | None]]],
    day: dt.date,
    prior: dt.date,
    late: bool = False,
) -> dict[str, Any]:
    """What the finished session ``day`` did, per index: derived returns only.

    It waits until every current member has the session's bar. With ``late`` (from 90 minutes
    after the close) members still missing are left out when they hold under
    ``LATE_LEFT_OUT_WEIGHT`` of the index's weight; more than that is left to the official
    close's pass, which then gives the official close to close and no overnight or session
    return. Either way the outcome names what was left out."""
    dates = lake.dates
    if dates[-1] != day:
        raise NotReady(f"The members' daily bars for {day} are not in the store yet (newest {dates[-1]})")
    if len(dates) < 3 or dates[-2] != prior:
        raise NotReady(f"The members' daily bars for {prior} are missing")
    summaries = premarket.get(day, {})
    if not summaries:
        raise NotReady(f"No 09:35 prices for {day} yet")
    outcomes, detail = [], {}
    t = len(dates) - 1
    for index in ol.INDEXES:
        w = ol.weights(lake, index)
        gate = member_gate(lake, index, w, t, t, day)
        official = series[ol.OFFICIAL[index]]
        have = day in official and prior in official
        missing, share = left_out_weight(lake, index, t)
        left_out = None
        if missing:
            said = f"{index.upper()}: {len(missing)} member(s) without a bar for {day} ({', '.join(missing[:12])}; {share:.2%} of weight)"
            if not late:
                raise NotReady(f"{said}: waiting for every member's bar")
            if share >= LATE_LEFT_OUT_WEIGHT and not have:
                raise NotReady(f"{said}: {LATE_LEFT_OUT_WEIGHT:.1%} or more of the weight, left to the official close's pass")
            left_out = {"members": len(missing), "weight": round(share, 6)}
        heavy = left_out is not None and share >= LATE_LEFT_OUT_WEIGHT
        md = ol.member_day(lake, w, t, summaries)
        cc = official[day] / official[prior] - 1 if have else md.close
        labelled = md.weight_0935 >= ol.LABEL_WEIGHT and not heavy
        outcomes.append(
            {
                "index": index,
                "cc": round(float(cc), 8),
                "co": round(md.overnight, 8) if labelled else None,
                "oc": round(md.session, 8) if labelled else None,
                "rebuiltClose": not have,
                **({"leftOut": left_out} if left_out else {}),
            }
        )
        detail[index] = {
            **gate,
            "rebuilt_cc": md.close,
            "official_cc": official[day] / official[prior] - 1 if have else None,
            "weight_0935": md.weight_0935,
            "prices_left_out": md.left_out,
            "left_out": {**left_out, "names": missing} if left_out else None,
            "outcome_rule": OUTCOME_RULE,
        }
    return clean({"ready": True, "push": {"day": str(day), "outcomes": outcomes, "codeVersion": ol.CODE_VERSION}, "detail": detail})


# ---------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_live")
    p.add_argument("stage", choices=("snapshot", "outcome", "reconcile"))
    p.add_argument("--home", required=True)
    p.add_argument("--day", required=True, help="The session predicted (snapshot) or scored (outcome)")
    p.add_argument("--prior", required=True, help="The session before it")
    p.add_argument("--snapshot", choices=("close", "preopen"))
    p.add_argument("--events", help="JSON list of FOMC/CPI/NFP days")
    p.add_argument("--events-by-kind", help="JSON {FOMC|CPI|NFP: [days]}: the model's calendar columns")
    p.add_argument("--out", required=True, help="Where the result is written")
    p.add_argument("--versions", help="Where versions are kept (a trial run passes a scratch folder)")
    p.add_argument("--late", action="store_true", help="Outcome: past the late time, light missing members may be left out. Snapshot: a late VIX close is left out")
    a = p.parse_args(argv)
    if a.stage in ("snapshot", "reconcile") and not a.snapshot:
        p.error(f"{a.stage} needs --snapshot close|preopen")
    import psycopg

    from lab import outlook_source as src

    day, prior = dt.date.fromisoformat(a.day), dt.date.fromisoformat(a.prior)
    if a.stage in ("snapshot", "reconcile") and live_model_file(Path(a.home))[0] is not None:
        from lab.model import (
            lightgbm,  # its first load may restart the process on the Mac
        )

        lightgbm()
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    try:
        with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
            names = ("spx", "ndx", "vix", "baa10y", "vxn", "vxn_fred")
            # The session's own summaries; every day's are read only when a version is fitted.
            premarket = ol.load_premarket(conn, only=a.day)
            if a.stage == "reconcile":
                result = reconcile_stage(conn, Path(a.home), Path(a.events_by_kind) if a.events_by_kind else None, day, prior, a.snapshot)
            elif a.stage == "outcome":
                # Scored on the publishers' closes alone: a quote's close does not count here (reading 29).
                # The session's own bars, which the market store has only after its night update (reading 69).
                with src.reading(src.LAB):
                    scored = ol.load_lake(conn, a.day)
                result = outcome(scored, ol.load_series(conn, names), premarket, day, prior, late=a.late)
            else:
                series = ol.load_series(conn, names, quotes=True)
                quoted = ol.load_quote_days(conn, names)
                # Nothing after the prior close is read, except the session's own pre-market summaries.
                from lab import outlook_features as of
                from lab import outlook_inputs as oi

                # The stored inputs, or the corrected version taken into use (reading 68).
                v = oi.in_force(Path(a.home))
                # The market store or lab.bar, one for the whole run (reading 69).
                daily = src.choose(conn, a.prior)
                with src.reading(daily):
                    lake, fix = oi.load_lake(conn, v, a.prior, day)

                def every_day() -> dict[dt.date, dict[str, tuple[int, float | None, float | None]]]:
                    held = ol.load_premarket(conn, a.day)
                    return {d: fix.premarket_of(d, rows) for d, rows in held.items()} if fix else held

                # The scheduled FOMC, CPI and NFP days as the feature table reads them, when given;
                # an unscheduled move was not known at the prior close.
                events = (
                    set().union(*of.load_events(Path(a.events_by_kind)).values())
                    if a.events_by_kind
                    else ol.load_event_days(Path(a.events) if a.events else None)
                )
                versions = Path(a.versions) if a.versions else v.versions_dir
                result = snapshot(
                    lake, series, premarket, events, day, prior, a.snapshot, versions, dt.datetime.now(dt.timezone.utc), quoted,
                    all_premarket=every_day, late=a.late, suffix=v.suffix,
                )
                kinds = Path(a.events_by_kind) if a.events_by_kind else None
                with src.reading(daily):
                    doc, numbers, withheld, meta = model_numbers(conn, Path(a.home), kinds, day, prior, a.snapshot, v)
                result = with_model(result, doc, numbers, withheld, rule_record(conn, day, a.snapshot) if doc else {}, meta)
                if daily.meta:
                    result["bars"] = daily.meta
    except NotReady as wait:
        out.write_text(json.dumps({"ready": False, "reason": str(wait)}))
        print(f"Not ready: {wait}")
        return NOT_READY
    out.write_text(json.dumps(result, indent=1))
    ol.emit(stage=a.stage, day=a.day, out=str(out))
    return 0


if __name__ == "__main__":
    # Started with -m this file is "__main__"; the modules it calls import it as lab.outlook_live. Two
    # copies have two NotReady classes, and one raised there would stop the run instead of giving its reason.
    from lab.outlook_live import main as run

    raise SystemExit(run())
