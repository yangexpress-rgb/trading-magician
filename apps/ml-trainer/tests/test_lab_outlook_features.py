"""Index outlook Phase 2 step 1: the feature table (spec section 5) and its no-lookahead test."""

from __future__ import annotations

import datetime as dt

import numpy as np
import pytest

from lab import outlook as ol
from lab import outlook_features as f
from tests.test_lab_outlook import lake_of
from tests.test_lab_outlook_live import world

NY = dt.timezone(dt.timedelta(hours=-5))


def test_the_nyse_calendar_knows_holidays_early_closes_and_opex():
    h2024 = f.nyse_holidays(2024)
    assert {dt.date(2024, 1, 1), dt.date(2024, 1, 15), dt.date(2024, 2, 19), dt.date(2024, 3, 29), dt.date(2024, 5, 27),
            dt.date(2024, 6, 19), dt.date(2024, 7, 4), dt.date(2024, 9, 2), dt.date(2024, 11, 28), dt.date(2024, 12, 25)} == h2024
    # Observed days; a Saturday New Year keeps the Friday before open; special closures.
    assert dt.date(2021, 12, 24) in f.nyse_holidays(2021) and dt.date(2021, 12, 31) not in f.nyse_holidays(2021)
    assert dt.date(2018, 12, 5) in f.nyse_holidays(2018) and dt.date(2025, 1, 9) in f.nyse_holidays(2025)
    assert [d for d in (dt.date(2024, 7, 3), dt.date(2024, 11, 29), dt.date(2024, 12, 24), dt.date(2024, 12, 23)) if f.early_close(d)] == [
        dt.date(2024, 7, 3), dt.date(2024, 11, 29), dt.date(2024, 12, 24)]
    # Good Friday 2022 moved April's expiry to the Thursday.
    assert f.monthly_opex(2022, 4) == dt.date(2022, 4, 14) and f.monthly_opex(2024, 12) == dt.date(2024, 12, 20)
    events = {"FOMC": {dt.date(2024, 12, 18)}, "CPI": {dt.date(2024, 12, 11)}, "NFP": {dt.date(2024, 12, 6)}}
    c = f.calendar_features(dt.date(2024, 12, 19), events)
    assert c["cal_fomc_after"] == 1 and c["cal_fomc"] == 0 and c["cal_dow_3"] == 1 and c["cal_opex_week"] == 1 and c["cal_opex_day"] == 0
    assert f.calendar_features(dt.date(2024, 1, 16), events)["cal_after_holiday"] == 1
    assert f.calendar_features(dt.date(2024, 1, 17), events)["cal_after_holiday"] == 0
    assert f.calendar_features(dt.date(2024, 5, 31), events)["cal_month_last"] == 1
    assert f.calendar_features(dt.date(2024, 6, 4), events)["cal_month_first3"] == 1
    assert f.calendar_features(dt.date(2024, 6, 6), events)["cal_month_first3"] == 0


def _inputs(lake, dates, official, vix, pm, through=None, next_day=None):
    rng = np.random.default_rng(3)
    T = len(dates)
    etf = {s: dict(zip(dates, (100 * np.cumprod(1 + rng.normal(0, 0.005, T))).tolist())) for s in f.CROSS_ASSET}
    series = {
        "spx": official,
        "ndx": {d: v * 1.5 for d, v in official.items()},
        "vix": vix,
        "vix9d": {d: v * 0.95 for d, v in vix.items()},
        "vix3m": {d: v * 1.08 for d, v in vix.items()},
        "vvix": {d: 90.0 + v for d, v in vix.items()},
        "vxn": {d: v * 1.25 for d, v in vix.items()},
        "baa10y": {d: 1.8 + 0.001 * k for k, d in enumerate(dates)},
        "t10y2y": {d: 0.2 - 0.001 * k for k, d in enumerate(dates)},
    }
    sector = {i: (f.SECTORS[int(i) % 3], f.SECTORS[int(i) % 3], f.SECTORS[int(i) % 3]) for i in lake.ids}
    at = lambda d, h, m: dt.datetime(d.year, d.month, d.day, h, m, tzinfo=NY)  # noqa: E731
    earnings = [
        ("0", dates[200], "after_close", at(dates[200], 16, 5), "edgar_8k", "confirmed"),
        ("1", dates[201], "before_open", at(dates[201], 8, 0), "edgar_8k", "confirmed"),
        ("2", dates[201], "before_open", at(dates[201], 9, 20), "edgar_8k", "confirmed"),
        ("3", dates[200], "after_close", None, "foreign", "assumed"),
    ]
    if through is not None:
        series = {k: {d: v for d, v in s.items() if d <= through} for k, s in series.items()}
        # As live at that close: FRED has not posted the value dated the close itself.
        series |= {k: {d: v for d, v in series[k].items() if d < through} for k in ("baa10y", "t10y2y")}
        etf = {k: {d: v for d, v in s.items() if d <= through} for k, s in etf.items()}
        pm = {d: v for d, v in pm.items() if d <= next_day}
    events = {"FOMC": {dates[150]}, "CPI": {dates[120]}, "NFP": {dates[100]}}
    return f.Inputs(lake, series, pm, etf, sector, earnings, events)


def _cut(full_lake, t):
    """The store as it stood at the close before session t: t's prices not yet there."""
    R = full_lake.R[:, : t + 1].copy()
    R[:, -1] = np.nan
    return lake_of(full_lake.days[: t + 1], R, shares=full_lake.SH[:, : t + 1])


def test_no_feature_reads_anything_after_its_snapshot():
    _, full, dates, official, vix, pm = world(330)
    first = dates[1]
    built = f.build(_inputs(full, dates, official, vix, pm), first=first)
    # Every family is there, labelled by snapshot; labels are kept apart.
    fams = {fam for fam, _ in built.families.values()}
    assert set(f.FAMILIES) <= fams | {"earnings"} and "label" in fams
    for t in (60, 201, 250, 328):
        day, prior = dates[t], dates[t - 1]
        cut = f.build(_inputs(_cut(full, t), dates, official, vix, pm, through=prior, next_day=day), first=first, only=day)
        assert f.compare_row(built, cut, day) == [], day


def test_changing_a_sessions_own_data_moves_its_labels_and_none_of_its_features():
    _, full, dates, official, vix, pm = world(330)
    t = 250
    day = dates[t]
    a = f.build(_inputs(full, dates, official, vix, pm), only=day)
    R = full.R.copy()
    R[:, t] *= 1.03
    shocked = {**official, day: official[day] * 1.03}
    pm2 = {**pm, day: {s: (bars, last, (c35 or 0) * 1.02) for s, (bars, last, c35) in pm[day].items()}}
    b = f.build(_inputs(lake_of(full.days, R, shares=full.SH), dates, shocked, vix, pm2), only=day)
    assert f.compare_row(a, b, day) == []
    i = a.days.index(day)
    for label in ("label_cc", "label_co", "label_oc"):
        assert a.columns["spx"][label][i] != b.columns["spx"][label][i], label
    assert np.isclose(b.columns["spx"]["label_cc"][i], (1 + a.columns["spx"]["label_cc"][i]) * 1.03 - 1)


def test_earnings_count_what_was_out_by_0905_three_ways():
    _, full, dates, official, vix, pm = world(330)
    day = dates[201]
    built = f.build(_inputs(full, dates, official, vix, pm), only=day)
    c = built.columns["spx"]
    W = f.ol.weights(full, "spx", prior_only=True)
    t = dates.index(day)
    # Member 0 after the prior close, member 1 at 08:00, member 3 (foreign, assumed) after the
    # prior close; member 2's 09:20 release is not out by 09:05.
    assert np.isclose(c["earn_weight"][0], W[[0, 1, 3], t].sum())
    assert np.isclose(c["earn_weight_confirmed"][0], W[[0, 1], t].sum())
    # Shifted: the unconfirmed foreign row moves to the next session, out of this one.
    assert np.isclose(c["earn_weight_shifted"][0], W[[0, 1], t].sum())
    nxt = f.build(_inputs(full, dates, official, vix, pm), only=dates[202]).columns["spx"]
    assert np.isclose(nxt["earn_weight_shifted"][0], W[[3], 202].sum()) and nxt["earn_weight"][0] == 0
    assert np.isfinite(c["earn_pre_move"][0])


def test_the_hash_names_the_data_and_changes_with_it():
    _, full, dates, official, vix, pm = world(260)
    a = f.build(_inputs(full, dates, official, vix, pm), first=dates[230])
    b = f.build(_inputs(full, dates, {**official, dates[240]: official[dates[240]] * 1.01}, vix, pm), first=dates[230])
    assert f.data_hash(a) == f.data_hash(f.build(_inputs(full, dates, official, vix, pm), first=dates[230]))
    assert f.data_hash(a) != f.data_hash(b)


def _with_history(n_before: int = 300):
    """The test world with official closes (and VIX) on ``n_before`` NYSE sessions before the members' first bar."""
    lake, full, dates, official, vix, pm = world(330)
    rng = np.random.default_rng(11)
    before, d = [], dates[0]
    while len(before) < n_before:
        d -= dt.timedelta(days=1)
        if d.weekday() < 5 and f.is_session(d):
            before.append(d)
    before.reverse()
    level = official[dates[0]] * np.cumprod(1 + rng.normal(0.0003, 0.01, n_before))[::-1]
    early = dict(zip(before, (level / level[-1] * official[dates[0]] * 0.99).tolist()))
    vix_early = dict(zip(before, (18 + rng.normal(0, 1, n_before)).tolist()))
    return lake, full, dates, {**early, **official}, {**vix_early, **vix}, pm, before


def test_index_columns_read_the_official_history_before_the_members_first_bar():
    _, full, dates, official, vix, pm, before = _with_history()
    built = f.build(_inputs(full, dates, official, vix, pm), first=dates[1])
    c = built.columns["spx"]
    # Without that history the 200-day and 60-day columns would wait ~200 sessions.
    assert np.isfinite(c["own_sma_dist_200"][0]) and np.isfinite(c["own_ret_60"][0]) and np.isfinite(c["vol_vix_vs_ma20"][0])
    grid = before + dates
    p = np.array([official[d] for d in grid])
    g = grid.index(dates[1])
    assert np.isclose(c["own_sma_dist_200"][0], p[g - 1] / p[g - 200 : g].mean() - 1)
    assert np.isclose(c["label_cc"][0], p[g] / p[g - 1] - 1)
    # Member columns still start with the members' bars.
    assert np.isnan(c["mem_breadth_200"][0])


def test_the_member_free_history_reads_nothing_after_its_prior_close(monkeypatch):
    _, full, dates, official, vix, pm, before = _with_history()
    inp = _inputs(full, dates, official, vix, pm)
    hist = f.build_history(inp, first=before[0], before=dates[1])
    assert hist.days == before[1:] + [dates[0]]
    assert {fam for fam, _ in hist.families.values()} == {"own", "vol", "cross", "calendar", "label"}
    assert "own_gap_prior_open" not in hist.columns["spx"] and "mem_breadth_200" not in hist.columns["spx"]
    # The same function as the table: the table's first row read through the history matches.
    table = f.build(inp, first=dates[1], only=dates[1])
    one = f.build_history(inp, first=dates[1], before=dates[2])
    for name, v in one.columns["ndx"].items():
        assert np.array_equal(v, table.columns["ndx"][name], equal_nan=True), name
    # Cut at a prior close, a history row is unchanged; its label is the next close's.
    for k in (210, 250, 299):
        day, prior = before[k], before[k - 1]
        cut = {kk: {d: v for d, v in s.items() if d <= prior} for kk, s in inp.series.items()}
        cut["spx"][day] = official[day] * 1.05  # the session's own close, unknown at the snapshot
        cut_inp = f.Inputs(full, cut, pm, inp.etf, inp.sector, inp.earnings, inp.events)
        row = f.build_history(cut_inp, first=day, before=dates[1])
        i = hist.days.index(day)
        for name, v in hist.columns["spx"].items():
            if name != "label_cc":
                assert np.array_equal(v[i : i + 1], row.columns["spx"][name][:1], equal_nan=True), (day, name)
        assert not np.isclose(row.columns["spx"]["label_cc"][0], hist.columns["spx"]["label_cc"][i])
    # Before the macro table starts, event days are unknown rather than "no event".
    monkeypatch.setattr(f, "EVENTS_FROM", dates[0])
    early = f.build_history(inp, first=before[0], before=dates[1])
    assert np.isnan(early.columns["spx"]["cal_fomc"][0]) and early.columns["spx"]["cal_fomc"][-1] == 0
    assert np.isfinite(early.columns["spx"]["cal_dow_0"]).all()


def test_a_rolling_mean_is_empty_only_where_its_window_has_a_gap():
    x = np.arange(30, dtype=float)
    x[10] = np.nan
    m = f._mean(x, 5)
    assert np.isnan(m[10:15]).all() and np.isclose(m[15], x[11:16].mean()) and np.isclose(m[9], x[5:10].mean())
    _, full, dates, official, vix, pm = world(330)
    gap = {d: v for d, v in vix.items() if d != dates[100]}
    c = f.build(_inputs(full, dates, official, gap, pm), first=dates[1]).columns["spx"]
    i = dates.index(dates[101]) - 1  # the row of the session after the missing day reads it
    assert np.isnan(c["vol_vix"][i]) and np.isfinite(c["vol_vix_vs_ma20"][i + 21 :]).all()


def test_a_missing_official_close_leaves_the_columns_that_span_it_empty():
    _, full, dates, official, vix, pm = world(330)
    gone = dates[200]
    holed = {d: v for d, v in official.items() if d != gone}
    a = f.build(_inputs(full, dates, official, vix, pm), first=dates[1]).columns["spx"]
    b = f.build(_inputs(full, dates, holed, vix, pm), first=dates[1]).columns["spx"]
    row = lambda d: dates.index(d) - 1  # noqa: E731 - row of session d (rows start at dates[1])
    after, next2 = dates[201], dates[202]
    # Session 201 reads the close of 200 (missing); session 202 reads 201/200: both empty, never 0 or a 2-day return.
    for name in ("own_ret_1", "own_rsi2", "own_streak", "own_rv5"):
        assert np.isnan(b[name][row(after)]), name
    assert np.isnan(b["own_ret_1"][row(next2)]) and np.isnan(b["label_cc"][row(dates[200])]) and np.isnan(b["label_cc"][row(after)])
    assert np.isclose(b["own_ret_1"][row(dates[203])], a["own_ret_1"][row(dates[203])])
    # The setups' 5-day look-back would span it: flags unknown, then back.
    for d in dates[201:207]:
        assert np.isnan(b["setup_dip_loose"][row(d)]), d
    assert np.isfinite(b["setup_dip_loose"][row(dates[208])])
    # Untouched sessions are unchanged.
    assert np.array_equal(a["own_ret_5"][: row(gone)], b["own_ret_5"][: row(gone)], equal_nan=True)
    # The manifest counts the gap.
    inp = _inputs(full, dates, holed, vix, pm)
    notes = f.describe(inp, f.build(inp, first=dates[1]))
    assert notes["missing_official_sessions"]["spx"][str(gone.year)] == 1


def test_built_without_earnings_the_earnings_columns_are_empty_not_zero(monkeypatch):
    _, full, dates, official, vix, pm = world(330)
    inp = _inputs(full, dates, official, vix, pm)
    none = f.Inputs(inp.lake, inp.series, inp.premarket, inp.etf, inp.sector, None, inp.events)
    c = f.build(none, only=dates[201]).columns["spx"]
    assert np.isnan(c["earn_weight"][0]) and np.isnan(c["earn_weight_confirmed"][0])
    assert f.describe(none, f.build(none, first=dates[1]))["earnings"].startswith("left out")

    # A store without the earnings table stops the build (it used to read as no releases).
    class Store:
        def execute(self, sql, *args):
            class Rows:
                def fetchone(self):
                    return (False,)

                def fetchall(self):
                    return []

            return Rows()

    monkeypatch.setattr(f.ol, "load_lake", lambda *a, **k: full)
    monkeypatch.setattr(f.ol, "load_series", lambda *a, **k: {})
    monkeypatch.setattr(f.ol, "load_premarket", lambda *a, **k: {})
    with pytest.raises(SystemExit, match="earnings_release is missing"):
        f.load_inputs(Store(), {})
    assert f.load_inputs(Store(), {}, earnings=False).earnings is None


def test_the_manifest_reports_label_checks_count_sources_and_earnings(tmp_path):
    _, full, dates, official, vix, pm = world(330)
    inp = _inputs(full, dates, official, vix, pm)
    built = f.build(inp, first=dates[1])
    notes = f.describe(inp, built)
    year = str(dates[100].year)
    assert notes["label_check"]["spx"][0]["prior_weights_close_to_close"]["passes"]
    assert notes["label_check"]["spx"][0]["overnight_times_session"]["passes"]
    assert set(notes["share_count_weight_not_filed_pct"]["spx"][year]) == {"weighted", "stale", "estimate", "backfilled"}
    e = notes["earnings"]
    assert e["rows"] == 4 and e["without_time_by_source_session"] == {"foreign/after_close": 1}
    assert e["by_source_confidence_session"]["edgar_8k/confirmed/before_open"] == 2
    assert 0 < e["member_weight_with_a_release_in_year_pct"]["spx"][year]["any"] <= 100
    assert len(notes["not_cut_by_check"]) == 4
    assert "not checked against the schedules published in advance" in notes["events_note"]
    assert notes["members_before_first_count"] == {"spx": {}, "ndx": {}}
    assert notes["member_days_on_carried_back_estimates"] == {"spx": {}, "ndx": {}}
    m = f.write(built, tmp_path, None, None, notes)
    assert m["inputs"]["label_check"] == notes["label_check"]


def test_events_on_a_closed_day_count_on_the_next_session(tmp_path):
    p = tmp_path / "events.json"
    p.write_text('{"CPI": ["2017-04-14", "2024-12-11"], "FOMC": ["2024-12-18"], "unscheduled": ["2020-03-03"]}')
    ev = f.load_events(p)
    assert ev == {"CPI": {dt.date(2017, 4, 17), dt.date(2024, 12, 11)}, "FOMC": {dt.date(2024, 12, 18)}}


def test_a_member_has_no_weight_before_its_first_filed_count():
    # The Mac's real-data check (2026-12-18): a first count carried back before its filing
    # gave a member weight that a build cut at the prior close cannot see.
    from lab import outlook as ol

    days = np.arange(np.datetime64("2024-03-04"), np.datetime64("2024-03-16"))
    days = days[np.is_busday(days)]
    R = np.array([[100.0] * len(days), [50.0] * len(days)])
    lake = lake_of(days, R)
    lake.SRC[0, :4] = ol.SRC_BACKFILLED
    w_before = ol.weights(lake, "spx", prior_only=True)
    filed = f.filed_counts_only(lake)
    w = ol.weights(filed, "spx", prior_only=True)
    assert w_before[0, 1] > 0 and (w[0, 1:5] == 0).all() and np.allclose(w[1, 1:5], 1.0)
    assert np.allclose(w[:, 5:], w_before[:, 5:])  # from the day after the filing on, nothing changes
    assert np.isfinite(lake.SH).all()  # the loaded lake itself is left as it was


def test_a_publishers_row_on_a_closed_day_is_not_a_session_and_is_listed():
    # Cboe's SPX file held Sunday 2026-12-06, a copy of Friday's close (Mac, 2026-12-18).
    _, full, dates, official, vix, pm = world(330)
    sunday = next(d + dt.timedelta(days=2) for d in dates[200:] if d.weekday() == 4)
    plain = _inputs(full, dates, official, vix, pm)
    odd = _inputs(full, dates, {**official, sunday: official[sunday - dt.timedelta(days=2)]}, vix, pm)
    assert sunday not in f.index_grid(odd) and f.index_grid(odd) == f.index_grid(plain)
    a, b = f.build(plain, first=dates[1]), f.build(odd, first=dates[1])
    assert all(f.compare_row(a, b, d) == [] for d in dates[195:260])
    # The world's weekdays include NYSE holidays; the Sunday is the one row added.
    listed = set(f.describe(odd, b)["official_rows_on_closed_days"]["spx"])
    assert listed - set(f.describe(plain, a)["official_rows_on_closed_days"]["spx"]) == {str(sunday)}


def test_the_history_reads_its_calendar_from_the_index_files_own_sessions():
    # Owner's review of PR 714: the NYSE rules are wrong before 2016. Martin Luther King Day
    # 1995 was a session; 2001-09-11..14 were closed, which no rule knows.
    _, full, dates, official, vix, pm = world(330)
    early: dict[dt.date, float] = {}
    for a, b in ((dt.date(1994, 12, 1), dt.date(1995, 3, 1)), (dt.date(2001, 8, 1), dt.date(2001, 10, 31))):
        d = a
        while d <= b:
            if d.weekday() < 5 and not (dt.date(2001, 9, 11) <= d <= dt.date(2001, 9, 14)) and d not in (dt.date(1994, 12, 26), dt.date(1995, 2, 20)):
                early[d] = 450.0 + len(early) * 0.1
            d += dt.timedelta(days=1)
    saturday = dt.date(1995, 1, 14)
    inp = _inputs(full, dates, {**early, saturday: 470.0, **official}, vix, pm)
    inp.closed_rows = {"spx": [saturday]}  # as ol.load_series leaves it out and notes it
    inp.series["spx"].pop(saturday)
    # 1999-12-31 was a session with a Nasdaq-100 close alone; a Nasdaq-100 row alone on another
    # weekday (1995-02-20 here, as the holidays 1998-07-03 and 2001-01-01) is not a session.
    ndx_only, ndx_row_holiday = dt.date(1999, 12, 31), dt.date(1995, 2, 20)
    for d in (dt.date(1999, 12, 28), dt.date(1999, 12, 29), dt.date(1999, 12, 30), dt.date(2000, 1, 3), dt.date(2000, 1, 4)):
        inp.series["spx"][d] = 1460.0 + d.day * 0.1
    inp.series["ndx"][ndx_only] = 3700.0
    inp.series["ndx"][ndx_row_holiday] = 700.0
    h = f.build_history(inp, first=dt.date(1995, 1, 1))
    c = h.columns["spx"]
    row = {d: i for i, d in enumerate(h.days)}
    def col(name, d):
        return c[name][row[d]]

    assert dt.date(1995, 1, 16) in row and saturday not in row
    assert col("cal_after_holiday", dt.date(1995, 1, 17)) == 0  # the rules would call MLK Day a closure
    assert f.calendar_features(dt.date(1995, 1, 17), {})["cal_after_holiday"] == 1
    assert col("cal_after_holiday", dt.date(2001, 9, 17)) == 1 and col("cal_after_holiday", dt.date(2001, 9, 10)) == 0
    assert col("cal_month_last", dt.date(2001, 9, 28)) == 1 and col("cal_month_first3", dt.date(2001, 10, 3)) == 1
    assert col("cal_opex_day", dt.date(2001, 9, 21)) == 1 and col("cal_opex_week", dt.date(2001, 9, 17)) == 1
    # 1999-12-31 is a session; the S&P 500's label on it and on the next session is missing.
    assert ndx_only in row and col("cal_after_holiday", dt.date(2000, 1, 3)) == 0
    assert np.isnan(col("label_cc", ndx_only)) and np.isnan(col("label_cc", dt.date(2000, 1, 3)))
    # A Nasdaq-100 row alone on another weekday is not a session: the next day follows a closure.
    assert ndx_row_holiday not in row and col("cal_after_holiday", dt.date(1995, 2, 21)) == 1
    m = f.describe(inp, f.build(inp, first=dates[1]))
    assert m["official_rows_on_closed_days"]["spx"][0] == str(saturday)
    one = m["one_index_weekdays_before_2016"]
    assert one["ndx_only_sessions"] == [str(ndx_only)] and one["ndx_only_not_sessions"] == [str(ndx_row_holiday)]


def test_the_nasdaq_100_rows_of_two_holidays_before_2016_are_closed_days():
    # Mac, 2026-12-19: the Nasdaq-100 file repeats the prior close on 1998-07-03 and 2001-01-01.
    assert ol.closed_day(dt.date(1998, 7, 3)) and ol.closed_day(dt.date(2001, 1, 1))
    assert not ol.closed_day(dt.date(1999, 12, 31)) and not ol.closed_day(dt.date(1995, 1, 16))


def test_the_manifest_counts_member_days_on_an_estimate_carried_back_before_its_filing(monkeypatch):
    # Owner's review of PR 716: an estimate read before the filing of its first point is look-ahead.
    _, full, dates, official, vix, pm = world(330)
    inp = _inputs(full, dates, official, vix, pm)
    built = f.build(inp, first=dates[1])
    filed = dates[100]
    monkeypatch.setitem(ol.ESTIMATED_COUNTS, "S0", ((str(filed), 3e8, "10-K 0000000000-00-000000"),))
    inp.lake.SRC[0, :] = ol.SRC_ESTIMATE
    # The weights from the second day to the day after the filing use a count of a day not after it.
    assert f.describe(inp, built)["member_days_on_carried_back_estimates"] == {"spx": {"S0": 101}, "ndx": {"S0": 101}}


def test_the_snapshots_baseline_inputs_and_named_setups_are_the_tables():
    """Owner's review of PR 726: the live snapshot's headline baselines read the table's own
    inputs (prior return, VIX, its change, the pre-market move) and its setups are the table's
    setup_* columns, both snapshots, the same weights path and the session grid."""
    from lab import outlook_live as live

    _, full, dates, official, vix, pm = world(330)
    compared = 0
    for t in (60, 201, 250, 328):
        day, prior = dates[t], dates[t - 1]
        inp = _inputs(_cut(full, t), dates, official, vix, pm, through=prior, next_day=day)
        built = f.build(inp, first=dates[1], only=day)
        events = set().union(*inp.events.values())
        for kind in ("close", "preopen"):
            got = live.baseline_inputs(inp.lake, inp.series, inp.premarket.get(day, {}), events, day, prior, kind)
            for index, row in got.items():
                for name, v in row.items():
                    if name not in built.columns[index]:
                        continue
                    a = float(built.columns[index][name][0])
                    assert (np.isnan(a) and np.isnan(v)) or a == pytest.approx(v, rel=1e-12, abs=1e-15), (day, kind, index, name)
                    compared += 1
    assert compared > 50

    # A session without a VIX close inside the 5-day look-back (owner's probe of PR 727): the
    # snapshot still reads, the setups are empty as in the table, the prior return and the VIX
    # columns are the table's.
    gap_vix = {d: v for d, v in vix.items() if d != dates[246]}
    checked = 0
    for t in (248, 250, 253):
        day, prior = dates[t], dates[t - 1]
        inp = _inputs(_cut(full, t), dates, official, gap_vix, pm, through=prior, next_day=day)
        built = f.build(inp, first=dates[1], only=day)
        events = set().union(*inp.events.values())
        for kind in ("close", "preopen"):
            got = live.baseline_inputs(inp.lake, inp.series, inp.premarket.get(day, {}), events, day, prior, kind)
            for index, row in got.items():
                for name, v in row.items():
                    a = float(built.columns[index][name][0])
                    assert (np.isnan(a) and np.isnan(v)) or a == pytest.approx(v, rel=1e-12, abs=1e-15), (day, kind, index, name)
                    checked += name.startswith("setup_") and np.isnan(v)
    assert checked > 0
