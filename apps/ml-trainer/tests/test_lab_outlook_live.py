"""The index outlook's live run (docs/ml/ml_index_outlook_spec_v1.md sections 4, 7, 9; reading 28)."""

from __future__ import annotations

import datetime as dt
import json

import numpy as np
import pytest

from lab import outlook as o
from lab import outlook_live as live
from lab.outlook_features import is_session
from tests.test_lab_outlook import grid, lake_of, prior


def world(days_n: int = 330, seed: int = 5):
    """Twelve members over ``days_n`` weekdays; the last day is a session still to trade."""
    rng = np.random.default_rng(seed)
    # NYSE sessions only (the members' bars have none on a holiday; the live prior-close table
    # reads the session grid, so a weekday holiday in the lake would read as a gap).
    days = np.array([d for d in grid("2025-01-06", days_n + 40) if is_session(d.astype(object))][:days_n], dtype="datetime64[D]")
    dates = [d.astype(object) for d in days]
    N, T = 12, len(days)
    R = 50 * np.cumprod(1 + rng.normal(0.0003, 0.01, (N, T)), 1)
    full = lake_of(days, R, shares=np.tile(rng.uniform(1e8, 5e8, (N, 1)), (1, T)))
    w = o.weights(full, "spx")
    level = 2000 * np.cumprod(1 + (w * o.member_returns(full.C, full.R)).sum(0))
    official = dict(zip(dates, level.tolist()))
    vix = dict(zip(dates, (18 + rng.normal(0, 1, T)).tolist()))
    pm = {d: {f"S{k}": (3, R[k, t - 1] * 1.004, R[k, t - 1] * 1.002) for k in range(N)} for t, d in enumerate(dates) if t}
    open_day = R.copy()
    open_day[:, -1] = np.nan
    lake = lake_of(days, open_day, shares=full.SH)
    return lake, full, dates, official, vix, pm


def series_of(official, vix, without=()):
    px = {d: v for d, v in official.items() if d not in without}
    return {"spx": px, "ndx": dict(px), "vix": {d: v for d, v in vix.items() if d not in without}, "baa10y": {}}


def test_a_logistic_fit_finds_the_slope_and_keeps_probabilities_off_the_ends():
    rng = np.random.default_rng(1)
    x = rng.normal(0, 1, 4000)
    y = rng.uniform(size=4000) < 1 / (1 + np.exp(-(0.2 + 1.5 * x)))
    model = live.logistic_fit([[v] for v in x], y.tolist())
    assert abs(model["coef"][0] - 0.2) < 0.15 and abs(model["coef"][1] - 1.5) < 0.2
    assert live.logistic_p(model, [0.0]) > 0.5 > live.logistic_p(model, [-1.0])
    assert live.logistic_p(model, [50.0]) == 0.99 and live.logistic_p(model, [-50.0]) == 0.01


def test_a_months_version_is_fitted_through_the_prior_month_end_and_named_by_month_and_code():
    assert live.month_end_before(dt.date(2026, 12, 21)) == dt.date(2026, 11, 30)
    assert live.month_end_before(dt.date(2027, 1, 4)) == dt.date(2026, 12, 31)
    assert live.version_name(dt.date(2026, 12, 21)) == f"baselines-2026-12-c{o.CODE_VERSION.split()[-1]}"


def test_predictions_give_each_series_its_own_baselines():
    fit = {
        "base": {"cc": 0.54, "oc": 0.52, "co": 0.57},
        "vix": {k: {"mean": [18.0, 0.0], "sd": [5.0, 0.07], "coef": [0.1, 0.0, 0.0], "days": 500} for k in ("cc", "oc")},
        "premarket": {"mean": [0.0], "sd": [0.005], "coef": [0.1, 1.0], "days": 500},
    }
    close = live.predictions(fit, "close", prior(r1=-0.01), None)
    by = {(p["label"], p["source"]): p["pUp"] for p in close}
    # Evening: three labels; the overnight series has the base rate and yesterday's sign only.
    assert set(by) == {(l, s) for l in ("cc", "oc") for s in ("base", "yesterday", "vix")} | {("co", "base"), ("co", "yesterday")}
    assert by["cc", "base"] == 0.54 and by["cc", "yesterday"] == 0.52 and by["co", "yesterday"] == 0.55
    pre = {(p["label"], p["source"]): p["pUp"] for p in live.predictions(fit, "preopen", prior(r1=0.01), 0.005)}
    # Pre-open: no overnight number; the implied pre-market baseline for close to close only.
    assert ("co", "base") not in pre and ("oc", "premarket") not in pre
    assert pre["cc", "yesterday"] == 0.56 and pre["cc", "premarket"] > 0.7
    assert live.predictions(fit, "close", prior(r1=0.0), None)[1]["pUp"] == 0.54
    # A version from this code fits VIX alone for the overnight series too (its best baseline, reading 48).
    fit["vix"]["co"] = fit["vix"]["cc"]
    assert ("co", "vix") in {(p["label"], p["source"]) for p in live.predictions(fit, "close", prior(r1=-0.01), None)}


def test_a_close_the_publisher_has_not_posted_is_filled_from_the_members():
    days = [dt.date(2026, 12, d) for d in (15, 16, 17, 18)]
    official = {days[0]: 100.0, days[1]: 101.0}
    filled, which = live.with_rebuilt(official, days, np.array([0, 0.01, 0.02, -0.01]), days[2])
    assert which == [days[2]] and np.isclose(filled[days[2]], 101.0 * 1.02) and days[3] not in filled
    # Days the publisher has posted are never replaced.
    assert live.with_rebuilt(official, days, np.array([0, 0.5, 0.5, 0.5]), days[1]) == (official, [])


def test_the_evening_snapshot_reads_nothing_after_the_prior_close(tmp_path):
    lake, _, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    now = dt.datetime(2026, 4, 10, 20, 31, 2, 123000, tzinfo=dt.timezone.utc)
    result = live.snapshot(lake, series_of(official, vix, without=(day,)), pm, {day}, day, last, "close", tmp_path, now)
    push = result["push"]
    assert push["day"] == str(day) and push["snapshot"] == "close" and push["frozenAt"] == "2026-04-10T20:31:02.123Z"
    assert push["version"] == live.version_name(day) and push["codeVersion"] == o.CODE_VERSION
    spx = push["indexes"][0]
    assert spx["index"] == "spx" and spx["rebuiltClose"] is False and spx["impliedMove"] is None and spx["coverage"] is None
    assert {p["label"] for p in spx["predictions"]} == {"cc", "oc", "co"} and len(spx["predictions"]) == 9
    assert all(0.01 <= p["pUp"] <= 0.99 for p in spx["predictions"])
    assert np.isclose(spx["vix"], round(vix[last], 2))
    # The version was fitted on days through the prior month-end only, and is kept.
    version = result["version"]
    assert result["version_fitted_now"] and version["fit_through"] == str(live.month_end_before(day))
    assert version["indexes"]["spx"]["last_day"] <= version["fit_through"]
    assert json.loads((tmp_path / f"{push['version']}.json").read_text()) == version
    features = result["features"]["spx"]
    assert features["prior_close"]["day"] == str(last) and features["event_day"] is True
    assert features["members"] == 12 and features["members_priced"] == 12 and features["close_source"] == "official"
    assert len(features["top10"]) == 10 and "implied_move" not in features
    # No BAA10Y held: the credit input is stored as missing with its reason, not filled.
    assert features["missing_inputs"] == [{"input": "baa10y", "reason": f"BAA10Y dated {dates[-3]} not held at the freeze (newest held: none)"}]
    # The same month again: the stored version is read back, not fitted again.
    again = live.snapshot(lake, series_of(official, vix, without=(day,)), pm, set(), day, last, "close", tmp_path, now)
    assert again["version_fitted_now"] is False and again["version"] == version


def test_the_evening_snapshot_marks_a_rebuilt_close_and_waits_for_what_is_missing(tmp_path):
    lake, full, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    now = dt.datetime(2026, 4, 10, 20, 31, tzinfo=dt.timezone.utc)
    # The official close of the prior session has not been posted: the members stand in, marked.
    series = series_of(official, vix, without=(day,))
    del series["spx"][last]
    result = live.snapshot(lake, series, pm, set(), day, last, "close", tmp_path, now)
    spx, ndx = result["push"]["indexes"]
    assert spx["rebuiltClose"] is True and ndx["rebuiltClose"] is False
    f = result["features"]["spx"]
    assert f["close_source"] == "rebuilt" and f["rebuilt_days"] == [str(last)]
    assert np.isclose(f["prior_close"]["r1"], official[last] / official[dates[-3]] - 1)
    # Without the VIX close there is nothing to stand in.
    series = series_of(official, vix, without=(day,))
    del series["vix"][last]
    with pytest.raises(live.NotReady, match="VIX close"):
        live.snapshot(lake, series, pm, set(), day, last, "close", tmp_path, now)
    # The members' bars for the prior session are not in yet.
    with pytest.raises(live.NotReady, match="daily bars"):
        live.snapshot(lake, series_of(official, vix), pm, set(), day, last + dt.timedelta(days=30), "close", tmp_path, now)
    # Too few members have a close.
    thin = lake_of(lake.days, lake.R.copy(), shares=lake.SH)
    thin.R[:3, -2] = np.nan
    with pytest.raises(live.NotReady, match="9 of 12 members"):
        live.snapshot(thin, series_of(official, vix, without=(day,)), pm, set(), day, last, "close", tmp_path, now)


def test_the_evening_snapshot_says_when_a_close_is_the_apps_quote(tmp_path):
    lake, _, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    now = dt.datetime(2026, 4, 10, 20, 33, tzinfo=dt.timezone.utc)
    # SPX and the VIX are held from the quote; NDX already from its publisher (reading 29).
    quoted = {"spx": {last}, "ndx": set(), "vix": {last}, "baa10y": set()}
    result = live.snapshot(lake, series_of(official, vix, without=(day,)), pm, set(), day, last, "close", tmp_path, now, quoted)
    spx, ndx = result["push"]["indexes"]
    # A quote is the exchange's own closing value, not the member rebuild.
    assert spx["rebuiltClose"] is False and ndx["rebuiltClose"] is False
    assert result["features"]["spx"]["close_source"] == "quote" and result["features"]["ndx"]["close_source"] == "official"
    assert result["features"]["spx"]["vix_source"] == "quote" and result["features"]["spx"]["rebuilt_days"] == []


def test_the_pre_open_snapshot_adds_the_implied_move_and_its_baseline(tmp_path):
    lake, _, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    now = dt.datetime(2026, 4, 13, 13, 10, tzinfo=dt.timezone.utc)
    series = series_of(official, vix, without=(day,))
    result = live.snapshot(lake, series, pm, set(), day, last, "preopen", tmp_path, now)
    spx = result["push"]["indexes"][0]
    assert np.isclose(spx["impliedMove"], 0.004) and spx["coverage"] == 1.0
    by = {(p["label"], p["source"]) for p in spx["predictions"]}
    assert ("cc", "premarket") in by and not any(l == "co" for l, _ in by) and len(by) == 7
    f = result["features"]["spx"]
    assert np.isclose(f["implied_move"], 0.004) and f["split_assumed"] == [] and f["prices_left_out"] == 0
    assert result["context"]["implied_move"]["spx"] == spx["impliedMove"] and result["context"]["pre_market_members"] == 12
    with pytest.raises(live.NotReady, match="pre-market summaries"):
        live.snapshot(lake, series, {d: v for d, v in pm.items() if d != day}, set(), day, last, "preopen", tmp_path, now)


def test_a_late_vix_close_leaves_out_what_reads_it_and_the_pre_open_snapshot_still_goes_out(tmp_path):
    # Reviewer, 2026-12-24 (reading 64): a late official close must not cost the morning's numbers.
    lake, _, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    now = dt.datetime(2026, 4, 13, 13, 20, tzinfo=dt.timezone.utc)
    whole = live.snapshot(lake, series_of(official, vix, without=(day,)), pm, set(), day, last, "preopen", tmp_path, now)
    series = series_of(official, vix, without=(day,))
    del series["vix"][last]
    # The run waits first ...
    with pytest.raises(live.NotReady, match="VIX close"):
        live.snapshot(lake, series, pm, set(), day, last, "preopen", tmp_path, now)
    # ... then goes out without it.
    result = live.snapshot(lake, series, pm, set(), day, last, "preopen", tmp_path, now, late=True)
    json.dumps(result, allow_nan=False)
    for got, full in zip(result["push"]["indexes"], whole["push"]["indexes"]):
        # Every number that does not read the VIX is the same as with it.
        assert got["predictions"] == [p for p in full["predictions"] if p["source"] != "vix"]
        assert {(p["label"], p["source"]) for p in got["predictions"]} >= {("cc", "base"), ("oc", "base"), ("cc", "premarket")}
        assert got["fallbacks"] == [
            {"label": label, "source": "vix", "reason": "VIX, VIX change missing at the freeze"} for label in ("cc", "oc")
        ]
        assert got["vix"] is None and got["expectedRange"] is None
        assert got["setups"] == [] and got["setupsNotChecked"] == f"not checked: {last} missing"
        assert got["impliedMove"] == full["impliedMove"] and got["rebuiltClose"] is False
    f = result["features"]["spx"]
    assert f["vix_source"] == "missing"
    assert f["missing_inputs"][0] == {"input": "vix", "reason": f"The VIX close for {last} had not arrived"}
    # A series whose benchmark is the VIX one names it, and the card then leads with the base rate.
    doc = {"fit_through": "2024-12-31", "series": {"k": {
        "index": "spx", "label": "oc", "snapshot": "preopen", "best_baseline": "vix", "no_model": False, "passed": False}}}
    ix = live.with_model(result, doc, None, None, {}, {})["push"]["indexes"][0]
    assert ix["headline"] == [{"label": "oc", "source": "vix"}]
    # Both closes late: the member rebuild stands in for the index, nothing for the VIX.
    del series["spx"][last]
    both = live.snapshot(lake, series, pm, set(), day, last, "preopen", tmp_path, now, late=True)["push"]["indexes"][0]
    assert both["rebuiltClose"] is True and {p["source"] for p in both["predictions"]} == {"base", "yesterday", "premarket"}


def test_before_the_late_time_a_missing_prior_vix_close_is_not_ready(tmp_path):
    # Reviewer, 2026-12-24: the wait itself. Two places hold it, so each is tested by its own words;
    # with one of them gone, the other would still stop the run and hide it.
    lake, _, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    now = dt.datetime(2026, 4, 13, 13, 10, tzinfo=dt.timezone.utc)
    series = series_of(official, vix, without=(day,))
    del series["vix"][last]
    for kind in ("preopen", "close"):
        with pytest.raises(live.NotReady, match=f"^The VIX close for {last} has not arrived$"):
            live.snapshot(lake, series, pm, set(), day, last, kind, tmp_path, now)
        with pytest.raises(live.NotReady, match=f"^The VIX close for {last} has not arrived$"):
            live.snapshot(lake, series, pm, set(), day, last, kind, tmp_path, now, late=False)
    with pytest.raises(live.NotReady, match=f"^SPX: no close and VIX close for {last}$"):
        live.index_context(lake, "spx", series, set(), last)
    # Only the prior close is waited for: an older gap does not stop the run.
    older = series_of(official, vix, without=(day,))
    del older["vix"][dates[-4]]
    assert live.snapshot(lake, older, pm, set(), day, last, "preopen", tmp_path, now)["push"]["indexes"]


def test_a_split_on_a_day_still_to_close_is_read_from_the_pre_market_price():
    # Halved or doubled at a common ratio: a split.
    assert live and o.live_split(0.5) == 0.5 and o.live_split(0.251) == 0.25 and o.live_split(4.02) == 4
    # An ordinary move, a large one that is no common ratio, and news near 5:4, 4:3 or 3:2 are moves
    # (a member up 23.2% before the open on 2026-12-17 was read as a 5:4 split by the first rule).
    assert o.live_split(0.97) == 1.0 and o.live_split(0.58) == 1.0 and o.live_split(float("nan")) == 1.0
    assert o.live_split(1.232) == 1.0 and o.live_split(1.33) == 1.0 and o.live_split(1.5) == 1.0
    # Two thirds of the prior close is a 3:2 split or a fall of a third: unclear.
    assert np.isnan(o.live_split(0.6666))
    days = grid("2024-03-04", 3)
    R = np.array([[400.0, 400.0, np.nan], [50.0, 50.0, np.nan], [90.0, 90.0, np.nan], [30.0, 30.0, np.nan]])
    lake = lake_of(days, R)
    w = o.weights(lake, "spx", priced_today=False)
    m = o.member_day(lake, w, 2, {"S0": (3, 100.5, None), "S1": (1, 50.5, None), "S2": (2, 110.7, 111.0), "S3": (2, 20.0, 20.1)})
    # A 4:1 split today: the pre-market price is against a prior close of 100, not 400.
    # Up 23% is a move and counts in full; two thirds of the prior close is left out and listed.
    assert m.split_assumed == ["S0 x0.25", "S3 left out (x0.667: split or news)"] and m.left_out == 1
    assert np.isclose(m.pre, w[0, 2] * 0.005 + w[1, 2] * 0.01 + w[2, 2] * 0.23)
    assert np.isclose(m.coverage, 1 - w[3, 2])


def test_members_without_a_close_are_named(monkeypatch):
    # Mac, 2026-12-18: two new NDX members had no close yet at the freeze and were left out
    # without a word; the record now names them, and so does a run stopped for want of closes.
    lake, _, dates, _, _, _ = world()
    R = lake.R.copy()
    R[2, -2] = np.nan  # the last full session; the lake's last column is the one to come
    one = lake_of(lake.days, R)
    w = o.weights(one, "spx", priced_today=False)
    t = len(one.dates) - 1
    with pytest.raises(live.NotReady, match=r"only 11 of 12 members have a close .*\(without one: S2\)"):
        live.member_gate(one, "spx", w, t, t - 1, dates[-2])
    monkeypatch.setattr(live, "MIN_MEMBERS_PRICED", 0.9)
    gate = live.member_gate(one, "spx", w, t, t - 1, dates[-2])
    assert gate["members_priced"] == 11 and gate["members_unpriced"] == ["S2"]


def test_a_member_without_a_share_count_is_named_and_does_not_stop_the_run(tmp_path):
    lake, _, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    now = dt.datetime(2026, 4, 10, 20, 31, tzinfo=dt.timezone.utc)
    series = series_of(official, vix, without=(day,))
    # One of twelve members has no count (a foreign filer): the run goes on and names it.
    shares = lake.SH.copy()
    shares[3] = np.nan
    one = lake_of(lake.days, lake.R.copy(), shares=shares)
    f = live.snapshot(one, series, pm, set(), day, last, "close", tmp_path, now)["features"]["spx"]
    assert f["members"] == 12 and f["members_priced"] == 12 and f["members_weighted"] == 11 and f["members_unweighted"] == ["S3"]
    assert f["members_unpriced"] == []
    # Two of twelve is below the 90% the weights need: a gap in the tables, named as such.
    shares[5] = np.nan
    with pytest.raises(live.NotReady, match="only 10 of 12 members have a share count .*S3, S5"):
        live.snapshot(lake_of(lake.days, lake.R.copy(), shares=shares), series, pm, set(), day, last, "close", tmp_path, now)


def test_a_run_that_fits_nothing_reads_only_the_sessions_own_pre_market(tmp_path):
    lake, _, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    now = dt.datetime(2026, 4, 13, 13, 10, tzinfo=dt.timezone.utc)
    series = series_of(official, vix, without=(day,))
    asked = []

    def every_day():
        asked.append(1)
        return pm

    today = {day: pm[day]}
    first = live.snapshot(lake, series, today, set(), day, last, "preopen", tmp_path, now, all_premarket=every_day)
    assert first["version_fitted_now"] and asked == [1]
    # The version is on file: the history is neither read nor built again.
    again = live.snapshot(lake, series, today, set(), day, last, "preopen", tmp_path, now, all_premarket=every_day)
    assert again["version_fitted_now"] is False and asked == [1] and again["push"]["indexes"] == first["push"]["indexes"]


def test_the_outcome_gives_the_three_returns_and_says_when_the_close_is_rebuilt():
    _, full, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    result = live.outcome(full, series_of(official, vix), pm, day, last)
    spx = result["push"]["outcomes"][0]
    assert result["push"]["day"] == str(day) and result["push"]["codeVersion"] == o.CODE_VERSION
    assert spx["index"] == "spx" and spx["rebuiltClose"] is False
    assert np.isclose(spx["cc"], official[day] / official[last] - 1) and np.isclose(spx["co"], 0.002)
    assert np.isclose((1 + spx["co"]) * (1 + spx["oc"]), 1 + spx["cc"], atol=1e-7)
    # Before the publisher posts the close, the members' return stands in and is marked.
    early = live.outcome(full, series_of(official, vix, without=(day,)), pm, day, last)
    assert early["push"]["outcomes"][0]["rebuiltClose"] is True
    assert np.isclose(early["push"]["outcomes"][0]["cc"], spx["cc"])
    # Too little weight with a 09:35 price: no overnight or session return that day.
    few = {day: {f"S{k}": pm[day][f"S{k}"] for k in range(3)}}
    partial = live.outcome(full, series_of(official, vix), few, day, last)["push"]["outcomes"][0]
    assert partial["co"] is None and partial["oc"] is None and partial["cc"] == spx["cc"]
    with pytest.raises(live.NotReady, match="09:35 prices"):
        live.outcome(full, series_of(official, vix), {}, day, last)


def test_the_expected_range_is_named_by_its_source_and_ndx_reads_vxn_when_held(tmp_path):
    # Owner, 2026-12-18: NDX showed the SPX range. SPX: VIX/sqrt(252). NDX: VXN/sqrt(252) when the
    # prior day's VXN is held, else VIX scaled by the NDX/SPX 20-day realized-volatility ratio.
    lake, _, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    now = dt.datetime(2026, 4, 10, 20, 31, tzinfo=dt.timezone.utc)
    series = series_of(official, vix, without=(day,))
    # NDX moves twice as much as SPX around the same level.
    base = official[min(official)]
    series["ndx"] = {d: base * (v / base) ** 2 for d, v in series["spx"].items()}
    ranges = lambda r: {i["index"]: i["expectedRange"] for i in r["push"]["indexes"]}  # noqa: E731
    r = ranges(live.snapshot(lake, series, pm, set(), day, last, "close", tmp_path, now))
    root = 252 ** 0.5
    assert r["spx"]["source"] == "vix" and np.isclose(r["spx"]["move"], vix[last] / 100 / root, atol=1e-6)
    assert r["ndx"]["source"] == "vix_scaled" and abs(r["ndx"]["ratio"] - 2.0) < 0.05
    assert np.isclose(r["ndx"]["move"], vix[last] / 100 / root * r["ndx"]["ratio"], atol=1e-5)
    # The day before's VXN is not used for the prior close.
    series["vxn"] = {dates[-3]: 31.0}
    assert ranges(live.snapshot(lake, series, pm, set(), day, last, "close", tmp_path, now))["ndx"]["source"] == "vix_scaled"
    series["vxn"][last] = 23.53
    r = ranges(live.snapshot(lake, series, pm, set(), day, last, "close", tmp_path, now))
    assert r["ndx"] == {"move": round(23.53 / 100 / root, 6), "source": "vxn", "level": 23.53}
    assert r["spx"]["source"] == "vix"


class _SeriesStore:
    """lab.index_series as rows (series, day, value, source)."""

    def __init__(self, rows):
        self.rows = rows

    def execute(self, sql, args):
        names = set(args[0])
        rows = [r for r in self.rows if r[0] in names]

        class Rows:
            def fetchall(self):
                return rows

        return Rows()


def test_a_publishers_row_on_a_closed_day_is_left_out_when_loaded():
    sunday, christmas, mlk_1995 = dt.date(2026, 12, 6), dt.date(2025, 12, 25), dt.date(1995, 1, 16)
    rows = [
        ("spx", dt.date(2026, 12, 4), 6800.0, "cboe"),
        ("spx", sunday, 6800.0, "cboe"),  # Cboe's file, Mac 2026-12-18: a copy of Friday's close
        ("vix", christmas, 15.0, "cboe"),
        ("spx", mlk_1995, 469.38, "cboe"),  # before 1998 the market was open on Martin Luther King Day
        ("spx", dt.date(1995, 1, 14), 465.97, "cboe"),  # a Saturday row before 2016 is still a weekend
        ("baa10y", dt.date(2025, 10, 13), 1.7, "fred"),  # bond series keep their own calendar
        ("spx", dt.date(2026, 12, 7), 6810.0, o.QUOTE_SOURCE),
    ]
    closed: dict[str, list[dt.date]] = {}
    s = o.load_series(_SeriesStore(rows), ("spx", "vix", "baa10y"), quotes=True, closed=closed)
    assert sorted(s["spx"]) == [mlk_1995, dt.date(2026, 12, 4), dt.date(2026, 12, 7)]
    assert s["vix"] == {} and s["baa10y"] == {dt.date(2025, 10, 13): 1.7}
    assert closed == {"spx": [dt.date(1995, 1, 14), sunday], "vix": [christmas]}


def test_the_live_run_does_not_read_a_sunday_row_as_a_flat_session(tmp_path):
    # Owner's review of PR 714: the live prior-close table has no grid, so a Sunday copy of
    # Friday's close would count as a session with no move (a tie, so down) in its look-back.
    lake, _, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    friday = max(d for d in dates[-6:-2] if d.weekday() == 4)
    sunday = friday + dt.timedelta(days=2)

    def store(extra):
        rows = [(n, d, v, "cboe") for n, src in (("spx", official), ("ndx", official), ("vix", vix)) for d, v in src.items() if d != day]
        return _SeriesStore(rows + extra)

    copy = [("spx", sunday, official[friday], "cboe"), ("ndx", sunday, official[friday], "cboe"), ("vix", sunday, vix[friday], "cboe")]
    names = ("spx", "ndx", "vix", "baa10y")
    plain, odd = o.load_series(store([]), names), o.load_series(store(copy), names)
    assert odd == plain
    now = dt.datetime(2026, 4, 10, 20, 33, tzinfo=dt.timezone.utc)
    a = live.snapshot(lake, plain, pm, set(), day, last, "close", tmp_path / "a", now)
    b = live.snapshot(lake, odd, pm, set(), day, last, "close", tmp_path / "b", now)
    assert a["features"] == b["features"]
    # Read as it stood before, the copy would have moved the prior close's look-back.
    raw = {k: dict(v) for k, v in plain.items()}
    for n, d, v, _ in copy:
        raw[n][d] = v
    with_copy = o.prior_close_table(raw["spx"], raw["vix"], {}, {}, through=last)[last]
    assert with_copy != o.prior_close_table(plain["spx"], plain["vix"], {}, {}, through=last)[last]


# The pre-commit's models beside the baselines (Phase 2 step 6, reading 48)


class FakeConn:
    """Answers the record's queries from lists, by the table named in the SQL."""

    def __init__(self, **tables):
        self.tables = tables

    def execute(self, sql, params=()):
        for name, rows in self.tables.items():
            if f"lab.{name}" in sql:
                if isinstance(rows, Exception):
                    raise rows
                return type("R", (), {"fetchall": lambda _s, r=rows: r, "fetchone": lambda _s, r=rows: r[0] if r else None})()
        raise AssertionError(sql)


def _doc():
    rule = {"rule": 3, "direction": "down", "label": "Candidate rule — being checked live",
            "test_period": {"years": [2022, 2023, 2024], "days": 27, "up_days": 2, "expected_up_days": 8.7712, "p": 0.0018}}
    series = {
        "spx-cc-preopen": {"index": "spx", "label": "cc", "snapshot": "preopen", "best_baseline": "premarket",
                           "passed": False, "no_model": False, "rule": rule},
        "spx-oc-preopen": {"index": "spx", "label": "oc", "snapshot": "preopen", "best_baseline": "base",
                           "passed": False, "no_model": True},
        "ndx-cc-preopen": {"index": "ndx", "label": "cc", "snapshot": "preopen", "best_baseline": "premarket",
                           "passed": False, "no_model": False},
        "spx-co-close": {"index": "spx", "label": "co", "snapshot": "close", "best_baseline": "vix",
                         "passed": False, "no_model": False},
    }
    return {"series": series, "fit_through": "2024-12-31"}, rule


def _result(kind="preopen"):
    preds = [{"label": l, "source": s, "pUp": 0.55} for l in ("cc", "oc") for s in ("base", "yesterday", "vix")]
    preds.append({"label": "cc", "source": "premarket", "pUp": 0.3})
    return {"push": {"snapshot": kind, "indexes": [{"index": "spx", "predictions": list(preds)},
                                                   {"index": "ndx", "predictions": list(preds)}]}, "features": {}}


def test_the_card_leads_with_the_best_baseline_and_shows_the_model_beside_it():
    doc, rule = _doc()
    numbers = {
        "spx-cc-preopen": {"p": 0.2345678, "rules_fired": [rule], "inputs": {"pre_move": -0.002}},
        "spx-oc-preopen": {"p": 0.53, "rules_fired": [], "inputs": {}},
        "ndx-cc-preopen": {"p": 0.41, "rules_fired": [], "inputs": {}},
    }
    record = {("spx", "cc", 3): {"days": 4, "upDays": 1}}
    out = live.with_model(_result(), doc, numbers, None, record, {"file": "live-x.json"})
    spx, ndx = out["push"]["indexes"]
    assert spx["headline"] == [{"label": "cc", "source": "premarket"}, {"label": "oc", "source": "base"}]
    assert {"label": "cc", "source": "model", "pUp": 0.2346} in spx["predictions"]
    assert spx["model"] == {"status": "not_passed", "withheld": None, "fitThrough": "2024-12-31", "labels": [
        {"label": "cc", "noModel": False, "passed": False}, {"label": "oc", "noModel": True, "passed": False}]}
    # The rule only where it fired, with its test-period record and the live count before today.
    assert spx["rules"] == [{"label": "cc", "rule": 3, "direction": "down", "name": "Candidate rule — being checked live",
                             "testPeriod": {"days": 27, "upDays": 2, "expectedUpDays": 8.77}, "live": {"days": 4, "upDays": 1}}]
    assert "rules" not in ndx and ndx["headline"] == [{"label": "cc", "source": "premarket"}]
    # Every candidate's numbers and the input rows go to the record, not to the push.
    assert out["features"]["model"]["series"] == numbers and out["features"]["model"]["file"] == "live-x.json"


def test_a_withheld_model_leaves_the_baselines_and_the_headline():
    doc, _rule = _doc()
    out = live.with_model(_result(), doc, None, "the model's step took over 240 s", {}, {})
    spx = out["push"]["indexes"][0]
    assert all(p["source"] != "model" for p in spx["predictions"]) and "rules" not in spx
    assert spx["headline"][0] == {"label": "cc", "source": "premarket"}
    assert spx["model"]["withheld"] == "the model's step took over 240 s"
    # No live file: the push is unchanged but for nothing at all.
    plain = live.with_model(_result(), None, None, "no live model file yet", {}, {})
    assert all(set(ix) == {"index", "predictions"} for ix in plain["push"]["indexes"])
    # The headline names the series' best baseline even when the snapshot does not carry it.
    evening = live.with_model(_result("close"), doc, None, None, {}, {})
    assert evening["push"]["indexes"][0]["headline"] == [{"label": "co", "source": "vix"}]
    assert "headline" not in evening["push"]["indexes"][1]


def test_a_left_out_headline_baseline_stays_named_so_the_card_falls_back_to_the_base_rate():
    # The pre-market move missing at the freeze: no premarket prediction, premarket in fallbacks.
    doc, _rule = _doc()
    result = _result()
    for ix in result["push"]["indexes"]:
        ix["predictions"] = [p for p in ix["predictions"] if p["source"] != "premarket"]
        ix["fallbacks"] = [{"label": "cc", "source": "premarket", "reason": "pre_move missing at the freeze"}]
    spx, ndx = live.with_model(result, doc, None, None, {}, {})["push"]["indexes"]
    # Same shape as the domain test "a left-out named headline from with_model leads with base".
    assert spx["headline"] == [{"label": "cc", "source": "premarket"}, {"label": "oc", "source": "base"}]
    assert ndx["headline"] == [{"label": "cc", "source": "premarket"}]
    assert not any(p["label"] == "cc" and p["source"] == "premarket" for p in spx["predictions"])


def test_missing_inputs_are_listed_and_a_pre_open_model_without_the_pre_market_move_is_withheld():
    doc, _rule = _doc()
    numbers = {
        "spx-cc-preopen": {"p": None, "withheld": "pre_move and pre_coverage missing at the freeze", "rules_fired": [],
                           "missing": [{"column": "pre_move", "never_missing_in_fit": True},
                                       {"column": "vol_vvix", "never_missing_in_fit": False}]},
        "spx-oc-preopen": {"p": 0.53, "withheld": None, "rules_fired": [], "missing": []},
    }
    spx = live.with_model(_result(), doc, numbers, None, {}, {})["push"]["indexes"][0]
    assert ("cc", "model") not in {(p["label"], p["source"]) for p in spx["predictions"]}
    assert ("oc", "model") in {(p["label"], p["source"]) for p in spx["predictions"]}
    cc = spx["model"]["labels"][0]
    assert cc["withheld"] == "pre_move and pre_coverage missing at the freeze"
    assert cc["missing"] == [{"column": "pre_move", "neverMissing": True}, {"column": "vol_vvix", "neverMissing": False}]
    assert "missing" not in spx["model"]["labels"][1] and "withheld" not in spx["model"]["labels"][1]


def test_the_rule_count_takes_the_official_outcome_when_both_exist():
    d1, d2, d3 = dt.date(2026, 12, 21), dt.date(2026, 12, 22), dt.date(2026, 12, 23)
    fired = {"indexes": [{"index": "spx", "predictions": [], "rules": [{"label": "cc", "rule": 3}]}]}
    conn = FakeConn(
        outlook_outcome=[(d1, "spx", True, 0.004, None, None), (d1, "spx", False, -0.001, None, None),
                         (d2, "spx", True, 0.002, None, None)],
        outlook_snapshot=[(d1, fired), (d2, json.dumps(fired)), (d3, fired)],
    )
    assert live.rule_record(conn, dt.date(2026, 12, 24), "preopen") == {("spx", "cc", 3): {"days": 2, "upDays": 1}}


def test_the_pre_open_model_waits_for_an_earnings_refresh_after_0905():
    from zoneinfo import ZoneInfo

    ny = ZoneInfo("America/New_York")
    day = dt.date(2026, 12, 21)
    ok = FakeConn(earnings_refresh=[(dt.datetime(2026, 12, 21, 9, 10, tzinfo=ny),)])
    assert live.earnings_refresh_reason(ok, day) is None
    late = FakeConn(earnings_refresh=[(dt.datetime(2026, 12, 21, 8, 59, tzinfo=ny),)])
    assert "2026-12-21 08:59" in live.earnings_refresh_reason(late, day)
    assert "never" in live.earnings_refresh_reason(FakeConn(earnings_refresh=[(None,)]), day)
    assert "never" in live.earnings_refresh_reason(FakeConn(earnings_refresh=RuntimeError("no table")), day)


def test_one_live_model_file_at_a_time(tmp_path):
    from lab import outlook_live_model as lm

    assert live.live_model_file(tmp_path) == (None, "no live model file yet (ml-outlook live-model has not run)")
    d = lm.live_dir(tmp_path)
    d.mkdir(parents=True)
    (d / "live-aaa.json").write_text("{}")
    assert live.live_model_file(tmp_path) == (d / "live-aaa.json", None)
    (d / "live-bbb.json").write_text("{}")
    assert live.live_model_file(tmp_path)[0] is None


def test_a_missing_vix_close_in_the_look_back_leaves_the_setups_unchecked_and_the_snapshot_goes_out(tmp_path):
    # Owner's probe of PR 727: the VIX removed at t-4 had stopped the snapshots at t-2 and t.
    lake, _, dates, official, vix, pm = world()
    day, last = dates[-1], dates[-2]
    gap = dates[-5]
    now = dt.datetime(2026, 4, 10, 20, 31, tzinfo=dt.timezone.utc)
    series = series_of(official, vix, without=(day,))
    del series["vix"][gap]
    for kind in ("close", "preopen"):
        r = live.snapshot(lake, series, pm, set(), day, last, kind, tmp_path, now)
        spx = r["push"]["indexes"][0]
        assert spx["setups"] == [] and spx["setupsNotChecked"] == f"not checked: {gap} missing"
        f = r["features"]["spx"]
        assert set(f["setups_checked"].values()) == {None}
        # What needs the six sessions is stored as missing, never a stand-in value.
        assert f["prior_close"]["down_days"] is None and f["prior_close"]["r5"] is None
        assert f["missing_inputs"] == [{"input": "prior-close look-back", "reason": f"named setups not checked: {gap} missing"}]
        # The prior return, the VIX and its change need only the last two sessions: held.
        assert f["prior_close"]["r1"] == pytest.approx(official[last] / official[dates[-3]] - 1)
        assert f["prior_close"]["vix_change"] == pytest.approx(vix[last] / vix[dates[-3]] - 1)
        assert {p["source"] for p in spx["predictions"] if p["label"] == "cc"} >= {"base", "yesterday", "vix"}
        assert spx["fallbacks"] == []
    # The VIX of the session before the prior close missing: the VIX baseline falls back, named.
    series = series_of(official, vix, without=(day,))
    del series["vix"][dates[-3]]
    r = live.snapshot(lake, series, pm, set(), day, last, "close", tmp_path, now)
    spx = r["push"]["indexes"][0]
    assert ("cc", "vix") not in {(p["label"], p["source"]) for p in spx["predictions"]}
    assert {"label": "cc", "source": "vix", "reason": "VIX change missing at the freeze"} in spx["fallbacks"]
    # The prior close's own VIX missing still waits: that is the snapshot's own input.
    series = series_of(official, vix, without=(day, last))
    series["spx"][last] = official[last]
    with pytest.raises(live.NotReady):
        live.snapshot(lake, series, pm, set(), day, last, "close", tmp_path, now)


def wide_world(days_n: int = 40, seed: int = 9):
    """Sixty members over ``days_n`` sessions: S0 and S1 heavy, S2 tiny (owner, 2026-12-21)."""
    rng = np.random.default_rng(seed)
    days = np.array([d for d in grid("2025-01-06", days_n + 20) if is_session(d.astype(object))][:days_n], dtype="datetime64[D]")
    dates = [d.astype(object) for d in days]
    N, T = 60, len(days)
    R = 50 * np.cumprod(1 + rng.normal(0.0003, 0.01, (N, T)), 1)
    scale = np.ones((N, 1))
    scale[0] = scale[1] = 20.0
    scale[2] = 0.001
    shares = np.tile(rng.uniform(1e8, 2e8, (N, 1)) * scale, (1, T))
    full = lake_of(days, R, shares=shares)
    level = 2000 * np.cumprod(1 + (o.weights(full, "spx") * o.member_returns(full.C, full.R)).sum(0))
    official = dict(zip(dates, level.tolist()))
    vix = dict(zip(dates, (18 + rng.normal(0, 1, T)).tolist()))
    pm = {d: {f"S{k}": (3, R[k, t - 1] * 1.004, R[k, t - 1] * 1.002) for k in range(N)} for t, d in enumerate(dates) if t}
    return full, dates, official, vix, pm


def without_bars(full, rows):
    """The same lake with the last session's bar missing for ``rows`` (not yet stored)."""
    R = full.R.copy()
    R[rows, -1] = np.nan
    return lake_of(np.array(full.dates, dtype="datetime64[D]"), R, shares=full.SH)


def test_the_outcome_waits_for_every_members_bar_and_records_once_all_are_in():
    full, dates, official, vix, pm = wide_world()
    day, last = dates[-1], dates[-2]
    early = series_of(official, vix, without=(day,))
    # Two heavy members without the day's bar: nothing is recorded, early or late.
    heavy = without_bars(full, [0, 1])
    with pytest.raises(live.NotReady, match=r"2 member\(s\) without a bar .*S0, S1.*waiting"):
        live.outcome(heavy, early, pm, day, last)
    with pytest.raises(live.NotReady, match="left to the official close's pass"):
        live.outcome(heavy, early, pm, day, last, late=True)
    # Even one tiny member missing is waited for until the late time.
    tiny = without_bars(full, [2])
    with pytest.raises(live.NotReady, match="S2"):
        live.outcome(tiny, early, pm, day, last)
    # Every member in: recorded, nothing left out, as before this change.
    result = live.outcome(full, early, pm, day, last)
    spx = result["push"]["outcomes"][0]
    assert "leftOut" not in spx and result["detail"]["spx"]["left_out"] is None
    assert result["detail"]["spx"]["outcome_rule"] == result["detail"]["ndx"]["outcome_rule"] == "every-member 1"
    assert spx["rebuiltClose"] is True and spx["co"] is not None and spx["oc"] is not None
    assert result == live.outcome(full, early, pm, day, last, late=True)


def test_the_late_outcome_leaves_out_members_under_half_a_percent_of_weight_and_says_so():
    full, dates, official, vix, pm = wide_world()
    day, last = dates[-1], dates[-2]
    early = series_of(official, vix, without=(day,))
    names, share = live.left_out_weight(without_bars(full, [2]), "spx", len(dates) - 1)
    assert names == ["S2"] and 0 < share < live.LATE_LEFT_OUT_WEIGHT
    # Under the limit at the late time: recorded, provisional, the members named in the detail.
    result = live.outcome(without_bars(full, [2]), early, pm, day, last, late=True)
    for out in result["push"]["outcomes"]:
        assert out["leftOut"]["members"] == 1 and 0 < out["leftOut"]["weight"] < 0.005
        assert out["co"] is not None and out["oc"] is not None
    assert result["detail"]["spx"]["left_out"]["names"] == ["S2"]
    # Over the limit: one heavy member, measured by weight, not count.
    names, share = live.left_out_weight(without_bars(full, [0]), "spx", len(dates) - 1)
    assert names == ["S0"] and share > live.LATE_LEFT_OUT_WEIGHT
    with pytest.raises(live.NotReady, match="official close's pass"):
        live.outcome(without_bars(full, [0]), early, pm, day, last, late=True)
    # The official close's pass: the official close to close, no overnight or session return,
    # and what was left out still named.
    official_pass = live.outcome(without_bars(full, [0]), series_of(official, vix), pm, day, last, late=True)
    spx = official_pass["push"]["outcomes"][0]
    assert spx["rebuiltClose"] is False and np.isclose(spx["cc"], official[day] / official[last] - 1)
    assert spx["co"] is None and spx["oc"] is None and spx["leftOut"]["members"] == 1
