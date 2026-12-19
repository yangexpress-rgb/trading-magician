"""The index outlook's member rebuild (docs/ml/ml_index_outlook_spec_v1.md, reading 25)."""

from __future__ import annotations

import datetime as dt
import re

import numpy as np

from lab import outlook as o


def grid(start: str, n: int) -> np.ndarray:
    """n weekdays from ``start``."""
    days, d = [], dt.date.fromisoformat(start)
    while len(days) < n:
        if d.weekday() < 5:
            days.append(d)
        d += dt.timedelta(days=1)
    return np.array(days, dtype="datetime64[D]")


def test_split_factor_reads_a_split_and_ignores_a_dividend():
    raw = np.array([400.0, 404.0, 101.0, 100.0, 99.0])
    # A 4:1 split on the third day; an ordinary 1% dividend on the fourth.
    adjusted = np.array([99.0, 99.99, 99.99, 100.0, 99.0])
    assert o.split_factor(adjusted, raw).tolist() == [1, 1, 4, 4, 4]
    # A 30% special dividend is no common split ratio: left alone.
    assert o.split_factor(np.array([70.0, 70.0]), np.array([100.0, 70.0])).tolist() == [1, 1]


def test_share_path_uses_a_count_from_the_day_after_it_was_filed_and_follows_splits():
    days = grid("2020-01-06", 10)
    cum = np.array([1, 1, 1, 1, 1, 1, 4, 4, 4, 4.0])
    D = np.datetime64
    counts = [o.Count(D("2019-12-20"), D("2019-12-13"), 100.0), o.Count(days[2], days[1], 110.0)]
    shares, src, rejected = o.share_path("AAA", counts, days, cum)
    assert shares.tolist() == [100, 100, 100, 110, 110, 110, 440, 440, 440, 440]
    assert set(src.tolist()) == {o.SRC_FILED} and rejected == []
    # Before a company's first filing its first count is carried back, and marked so.
    late, src, _ = o.share_path("AAA", [o.Count(days[4], days[3], 50.0)], days, np.ones(10))
    assert late.tolist() == [50.0] * 10 and src.tolist() == [o.SRC_BACKFILLED] * 5 + [o.SRC_FILED] * 5


def test_counts_filed_on_the_other_side_of_a_split_are_converted_and_wild_ones_rejected():
    days = grid("2020-01-06", 30)
    cum = np.r_[np.ones(15), np.full(15, 4.0)]
    D = np.datetime64
    counts = [o.Count(days[k], days[k], 100.0) for k in (1, 3, 5, 7, 9, 11)]
    # Filed after the split but still in the old units' date: reads 4 times too high.
    counts.append(o.Count(days[13], days[13], 400.0))
    # A typo a thousand times too large.
    counts.append(o.Count(days[20], days[20], 400_000.0))
    kept, rejected = o.clean_counts(counts, days, cum)
    assert [round(v) for _, v in kept] == [100] * 7
    assert [c.shares for c in rejected] == [400_000.0]
    assert D("2020-01-07") == kept[0][0]


def test_estimates_are_dated_by_their_filing_and_do_not_stretch_with_the_loaded_period():
    short, long = grid("2024-11-12", 3), grid("2024-11-12", 400)
    a, b = o.estimate_path("V", short), o.estimate_path("V", long)
    assert a is not None and b is not None
    # Visa's 10-K was filed 2024-11-13: the old count stands that day, the new one from the next.
    assert a.tolist() == b[:3].tolist() == [1.594e9, 1.594e9, 1.733e9]
    assert b[-1] == 1.65971e9 and o.estimate_path("MSFT", short) is None
    # Step-wise: between two filings a day keeps the earlier count, never a line to the later.
    pts = sorted(o.ESTIMATED_COUNTS["V"])
    first, second = np.datetime64(pts[0][0], "D"), np.datetime64(pts[1][0], "D")
    one = np.timedelta64(1, "D")
    between = np.array([first, first + one, first + (second - first) // 2, second, second + one])
    path = o.estimate_path("V", between).tolist()
    assert path[1:] == [pts[0][1], pts[0][1], pts[0][1], pts[1][1]]
    assert path[0] == pts[0][1]  # before the first filing the first point is carried back ...
    assert np.isnan(o.estimate_path("V", between, carry_back=False)[0])  # ... unless asked not to
    shares, src, _ = o.share_path("GOOGL", [o.Count(short[0], short[0], 5.0)], short, np.ones(3))
    assert src.tolist() == [o.SRC_ESTIMATE] * 3 and shares[1] == 6.23e8


def test_before_a_members_first_filed_count_a_dated_estimate_stands():
    # Broadcom (owner's review of PR 710): Avago's count from the day after its 10-K, the merged
    # count from the day after the 8-K12B/A, then the first filed count from the day after it.
    days = grid("2015-12-14", 70)
    D = np.datetime64
    first = o.Count(D("2016-03-10"), D("2016-03-01"), 3.9044796e8)
    shares, src, _ = o.share_path("AVGO", [first], days, np.ones(len(days)))
    at = {str(d): k for k, d in enumerate(days)}
    assert src[at["2015-12-17"]] == o.SRC_BACKFILLED  # before any filing: left to filed_counts_only
    assert shares[at["2015-12-18"]] == 2.76489575e8 and src[at["2015-12-18"]] == o.SRC_ESTIMATE
    assert shares[at["2016-03-02"]] == 2.76489575e8 and shares[at["2016-03-03"]] == 3.90e8
    assert shares[at["2016-03-10"]] == 3.90e8 and src[at["2016-03-10"]] == o.SRC_ESTIMATE
    assert shares[at["2016-03-11"]] == 3.9044796e8 and src[at["2016-03-11"]] == o.SRC_FILED
    # Without a filed count at all the estimate is not stretched back before its first filing.
    none, src_none, _ = o.share_path("DD", [], grid("2017-07-25", 4), np.ones(4))
    assert np.isnan(none[:3]).all() and none[3] == 2.335972222e9 and src_none[3] == o.SRC_ESTIMATE


def test_every_estimate_point_is_a_filing_date_and_ascending():
    for symbol, points in o.ESTIMATED_COUNTS.items():
        dates = [dt.date.fromisoformat(d) for d, _, _ in points]
        assert dates == sorted(dates) and len(set(dates)) == len(dates), symbol
        assert all(v > 0 for _, v, _ in points), symbol
        # The accession number of the filing beside every point (owner's review of PR 716), or why none.
        for _, _, source in points:
            assert re.search(r"\b\d{10}-\d{2}-\d{6}\b", source) or source.startswith("hand estimate"), (symbol, source)
    hand = {s for s, pts in o.ESTIMATED_COUNTS.items() if any(src.startswith("hand estimate") for *_, src in pts)}
    assert hand == {"FRC", "SBNY"}


def test_two_member_classes_share_the_company_value_evenly():
    R = np.array([[10.0, 10.0, 10.0], [12.0, 12.0, 12.0], [5.0, 5.0, 5.0]])
    SH = np.full((3, 3), 100.0)
    M = np.ones((3, 3), bool)
    M[1, 1] = False  # the second class is a member on the last day only
    cap = o.base_caps(SH, R, M, np.array([0, 0, 2]))
    assert cap[:, 0].tolist() == [0, 0, 0]
    assert cap[:, 1].tolist() == [1000, 0, 500]
    assert cap[:, 2].tolist() == [500, 600, 500]
    # A last day still to trade is weighted from the prior close alone.
    R[:, 2] = np.nan
    assert o.base_caps(SH, R, M, np.array([0, 0, 2]), priced_today=False)[:, 2].tolist() == [500, 600, 500]
    assert o.base_caps(SH, R, M, np.array([0, 0, 2]))[:, 2].tolist() == [0, 0, 0]


def test_ndx_company_step_caps_the_large_companies_and_keeps_rank_order():
    x = np.array([0.26, 0.14, 0.10, 0.05, 0.044, 0.043] + [0.363 / 33] * 33)
    company = np.arange(len(x))
    assert o.ndx_limits_broken(x, company)
    y = o.ndx_company_step(x, company)
    assert abs(y.sum() - 1) < 1e-9
    assert y[0] <= 0.20 + 1e-9 and y[:4].sum() <= 0.40 + 1e-9
    assert (np.diff(y[:6]) <= 1e-12).all()  # nobody overtakes a larger company
    assert not o.ndx_limits_broken(y, company)
    # Two classes are one company at this step.
    two = np.array([0.13, 0.13, 0.10] + [0.64 / 40] * 40)
    comp = np.r_[0, 0, np.arange(1, 42)]
    assert o.ndx_limits_broken(two, comp) and not o.ndx_limits_broken(two, np.arange(43))
    z = o.ndx_company_step(two, comp)
    assert abs(z[0] + z[1] - 0.20) < 1e-9 and abs(z[0] - z[1]) < 1e-12


def test_ndx_security_step_in_december():
    y = np.array([0.16, 0.10, 0.09, 0.08, 0.07, 0.06] + [0.44 / 44] * 44)
    z = o.ndx_security_step(y)
    top = np.argsort(-z)[:5]
    assert abs(z.sum() - 1) < 1e-9 and z.max() <= 0.14 + 1e-9
    assert abs(z[top].sum() - 0.385) < 1e-9
    assert z[5] <= min(0.044, z[top].min()) + 1e-9


def test_ndx_rebalance_days_and_reference_month_ends():
    days = [d.astype(object) for d in grid("2023-01-02", 300)]
    events = o.ndx_events(days)
    by_day = {days[t]: (dec, days[ref]) for t, (dec, ref) in events.items()}
    assert by_day[dt.date(2023, 3, 20)] == (False, dt.date(2023, 2, 28))
    assert by_day[dt.date(2023, 12, 18)] == (True, dt.date(2023, 11, 30))
    assert by_day[dt.date(2023, 7, 24)] == (False, dt.date(2023, 7, 3))
    assert events[1] == (True, 1)


def test_ndx_weights_keep_a_cap_between_rebalances_and_drift_with_price():
    days = [d.astype(object) for d in grid("2023-11-27", 40)]
    N, T = 50, len(days)
    cap = np.tile(np.r_[30.0, np.full(N - 1, 70.0 / (N - 1))][:, None], (1, T))
    cap[:, 0] = 0
    w = o.ndx_weights(cap, np.arange(N), days)
    assert abs(w[:, 5].sum() - 1) < 1e-9
    assert w[0, 5] <= 0.14 + 1e-9  # the first day starts from a December rebalance
    cap[0, 10:] *= 1.5  # the big one rallies: its weight drifts up, uncapped until the next rebalance
    assert o.ndx_weights(cap, np.arange(N), days)[0, 12] > w[0, 12]


def lake_of(days, R, C=None, member=None, shares=100.0, symbols=None):
    N, T = R.shape
    C = R.copy() if C is None else C
    member = {"spx": np.ones((N, T), bool), "ndx": np.ones((N, T), bool)} if member is None else member
    symbols = symbols or [f"S{k}" for k in range(N)]
    SH = np.full((N, T), shares) if np.isscalar(shares) else shares
    return o.Lake(days, [str(k) for k in range(N)], symbols, C.copy(), C, R, member, np.arange(N), SH, np.ones((N, T), int), [], lambda k, t: symbols[k])


def test_member_day_builds_the_overnight_and_session_moves_and_counts_coverage():
    days = grid("2024-03-04", 3)
    R = np.array([[100.0, 100.0, 102.0], [50.0, 50.0, 49.0]])
    lake = lake_of(days, R)
    w = o.weights(lake, "spx")
    assert np.allclose(w[:, 2], [2 / 3, 1 / 3])
    pm = {"S0": (4, 101.0, 101.5), "S1": (0, None, 49.5)}
    m = o.member_day(lake, w, 2, pm)
    assert np.isclose(m.coverage, 2 / 3) and np.isclose(m.pre, 2 / 3 * 0.01)
    assert np.isclose(m.weight_0935, 1.0)
    assert np.isclose(m.overnight, 2 / 3 * 0.015 + 1 / 3 * -0.01)
    assert np.isclose(m.close, 2 / 3 * 0.02 + 1 / 3 * -0.02)
    assert np.isclose((1 + m.overnight) * (1 + m.session), 1 + m.close)
    # A member without a 09:35 price is left out of the level, and the rest is reweighted.
    m2 = o.member_day(lake, w, 2, {"S0": (4, 101.0, 101.5)})
    assert np.isclose(m2.weight_0935, 2 / 3) and np.isclose(m2.overnight, 0.015)
    # A price more than 50% from the prior close is a bad price, not a move.
    m3 = o.member_day(lake, w, 2, {"S0": (4, 30.0, 101.5), "S1": (1, 49.5, 49.5)})
    assert m3.left_out == 1 and np.isclose(m3.pre, 1 / 3 * -0.01)


def test_member_day_puts_the_prior_close_in_todays_units_on_a_split_day():
    days = grid("2024-03-04", 3)
    R = np.array([[400.0, 400.0, 101.0], [50.0, 50.0, 50.0]])
    C = np.array([[100.0, 100.0, 101.0], [50.0, 50.0, 50.0]])
    lake = lake_of(days, R, C)
    w = o.weights(lake, "spx")
    m = o.member_day(lake, w, 2, {"S0": (3, 100.5, 100.8), "S1": (1, 50.0, 50.0)})
    assert np.isclose(m.pre, w[0, 2] * 0.005) and np.isclose(m.close, w[0, 2] * 0.01)
    assert np.allclose(o.member_returns(C, R)[0], [0, 0, 0.01])


def test_breadth_needs_200_bars_for_most_members():
    days = grid("2020-01-01", 260)
    C = np.vstack([np.linspace(100, 200, 260), np.linspace(200, 100, 260), np.full(260, 50.0)])
    C[2, :100] = np.nan
    lake = lake_of(days, C.copy(), C)
    b = o.breadth(lake, "spx")
    assert np.isnan(b[199])  # not yet 200 bars
    assert np.isnan(b[210])  # two of three members have 200 bars: under the 80% line
    C[2, :100] = 50.0
    b = o.breadth(lake_of(days, C.copy(), C), "spx")
    assert np.isclose(b[250], 1 / 3)  # rising one above its average, falling one below, flat one not above


def test_fred_reads_the_observation_dated_the_session_before_the_close():
    start = dt.date(2024, 1, 1)
    baa = {start + dt.timedelta(days=k): 1.5 + 0.01 * k for k in range(40)}
    day = start + dt.timedelta(days=30)
    # Usable at the close of ``day``: the value dated the session before, against 20 observations earlier.
    assert np.isclose(o.credit_change(baa, day - dt.timedelta(days=1)), 0.2)
    assert np.isnan(o.credit_change(baa, start + dt.timedelta(days=5)))
    # Live at the close of day 41 FRED has posted through day 39 (dated 39 is the session before
    # day 40's close, not 41's): the value dated day 40 is missing, not replaced by day 39's.
    assert np.isnan(o.fred_as_of(baa, start + dt.timedelta(days=40))[0])
    # History and live agree: the same dated observation, whatever was posted after it.
    later = baa | {start + dt.timedelta(days=40 + k): 9.9 for k in range(5)}
    assert o.fred_as_of(later, day) == o.fred_as_of(baa, day)


def test_on_a_bond_market_holiday_the_last_published_fred_value_is_in_force():
    # FRED publishes nothing on Columbus Day; 2024-10-14 was an NYSE session.
    days = [d for d in (dt.date(2024, 9, 1) + dt.timedelta(days=k) for k in range(60)) if d.weekday() < 5]
    baa = {d: 1.5 + 0.01 * k for k, d in enumerate(days) if d != dt.date(2024, 10, 14)}
    level, change = o.fred_as_of(baa, dt.date(2024, 10, 14))
    assert level == baa[dt.date(2024, 10, 11)] and np.isfinite(change)
    # An ordinary day without an observation is still empty (not posted yet), never an older value.
    gone = {d: v for d, v in baa.items() if d != dt.date(2024, 10, 16)}
    assert np.isnan(o.fred_as_of(gone, dt.date(2024, 10, 16))[0])
    assert o.bond_holiday(dt.date(2017, 11, 10)) and o.bond_holiday(dt.date(2018, 11, 12)) and o.bond_holiday(dt.date(2021, 12, 31))
    assert not o.bond_holiday(dt.date(2024, 10, 15)) and not o.bond_holiday(dt.date(2024, 11, 28))


def prior(**over):
    base = dict(day=dt.date(2024, 5, 1), r1=-0.004, r5=-0.012, rsi2=30.0, vix=18.0, vix_change=0.05, down_days=3, credit=0.05, breadth=0.6)
    return o.PriorClose(**{**base, **over})


def test_setups_follow_section_6a():
    e = o.evening_setups(prior(), False)
    assert e == {"washout": False, "capitulation": False, "overbought": False, "event_vix20": False, "dip_loose": True, "dip_middle": False, "dip_strict": False}
    assert o.evening_setups(prior(r5=-0.016), False)["dip_middle"]
    assert not o.evening_setups(prior(r5=-0.016, vix_change=0.25), False)["dip_middle"]
    assert o.evening_setups(prior(r5=-0.02, down_days=4), False)["dip_strict"]
    assert not o.evening_setups(prior(r5=-0.02, down_days=4, breadth=0.45), False)["dip_strict"]
    assert not o.evening_setups(prior(breadth=float("nan")), False)["dip_loose"]
    assert o.evening_setups(prior(breadth=float("nan")), False, with_breadth=False)["dip_loose"]
    wash = prior(r5=-0.035, rsi2=8.0, vix=24.0)
    assert o.evening_setups(wash, True)["washout"] and o.evening_setups(wash, True)["event_vix20"]
    p = o.preopen_setups(wash, False, 0.004, 0.006, 0.7)
    assert p["washout_bounce"] and not p["premarket_up"]
    assert not o.preopen_setups(wash, False, 0.002, 0.006, 0.7)["washout_bounce"]
    cap = prior(r1=-0.02, vix_change=0.12)
    assert o.preopen_setups(cap, False, 0.004, 0.0, 0.7)["capitulation_follow"]
    assert not o.preopen_setups(cap, False, 0.004, 0.0, 0.5)["capitulation_follow"]
    assert o.preopen_setups(prior(), False, 0.009, 0.01, 0.9)["premarket_up"]
    assert not o.preopen_setups(prior(), False, 0.009, -0.001, 0.9)["premarket_up"]
    assert o.preopen_setups(prior(), False, -0.009, -0.01, 0.9)["premarket_down"]
    assert o.preopen_setups(prior(r5=0.035, rsi2=96.0), False, -0.001, 0.0, 0.9)["overbought_exhaustion"]


def test_prior_close_table_counts_flat_days_as_down_and_reads_rsi():
    days = [d.astype(object) for d in grid("2024-01-01", 12)]
    px = dict(zip(days, [100, 101, 101, 100, 99, 99.5, 99, 98, 98, 97, 96, 97.0]))
    vix = dict(zip(days, [15.0] * 10 + [18.0, 17.0]))
    table = o.prior_close_table(px, vix, {}, {})
    c = table[days[10]]
    assert c.down_days == 5 and np.isclose(c.r5, 96 / 99.5 - 1) and np.isclose(c.vix_change, 0.2)
    assert c.rsi2 < 5 and np.isnan(c.credit) and np.isnan(c.breadth)
    assert table[days[11]].down_days == 4 and days[5] not in table


def test_wilson_interval():
    lo, hi = o.wilson(31, 42)
    assert round(lo, 1) == 61.5 and round(hi, 1) == 83.3  # the report's SPX washout bounce line


def test_rebuild_check_and_setup_table_run_end_to_end():
    rng = np.random.default_rng(3)
    days = grid("2016-01-04", 320)
    dates = [d.astype(object) for d in days]
    N, T = 12, len(days)
    ret = rng.normal(0.0003, 0.01, (N, T))
    R = 50 * np.cumprod(1 + ret, 1)
    lake = lake_of(days, R, shares=np.tile(rng.uniform(1e8, 5e8, (N, 1)), (1, T)))
    w = o.weights(lake, "spx")
    index_ret = (w * o.member_returns(lake.C, lake.R)).sum(0)
    level = 2000 * np.cumprod(1 + index_ret)
    official = dict(zip(dates, level.tolist()))
    check = o.rebuild_check(lake, {"spx": official, "ndx": official})
    year = check["spx"]["years"][0]
    assert year["year"] == 2016 and year["agreement"] == 100.0 and year["passes"] and year["mean_miss_bp"] == 0
    assert check["spx"]["weight_by_source_last_day"]["filed"] == 100.0
    vix = dict(zip(dates, (18 + rng.normal(0, 1, T)).tolist()))
    pm = {d: {f"S{k}": (3, R[k, t - 1] * 1.001, R[k, t - 1] * 1.002) for k in range(N)} for t, d in enumerate(dates) if t}
    rows = o.outlook_days(lake, "spx", official, vix, {}, pm, set())
    assert len(rows) == T - 7 and all(r.labelled for r in rows)
    assert np.isclose(rows[0].members.pre, 0.001) and np.isclose(rows[0].members.overnight, 0.002)
    table = o.setup_table(rows)
    assert table["days"] == len([r for r in rows if r.day.year <= 2024]) and table["ordinary"]["overnight"]["up"] == 100.0
    assert set(table["evening"]) == {"washout", "capitulation", "overbought", "event_vix20", "dip_loose", "dip_middle", "dip_strict"}


def test_an_old_filed_count_gives_way_to_the_weighted_average_count():
    days = grid("2020-01-06", 700)  # weekdays: about 980 calendar days
    D = np.datetime64
    filed = [o.Count(D("2019-12-20"), D("2019-12-13"), 100.0)]
    # The income statement's count, reported each quarter from mid-2020 to mid-2021.
    weighted = [o.Count(days[k], days[k - 20], 100.0 + k / 10) for k in (120, 185, 250, 315, 380)]
    shares, src, rejected = o.share_path("AAA", filed, days, np.ones(700), weighted)
    assert rejected == []
    age = (days - D("2019-12-20")).astype(int)
    # The filed count stands for 400 days, though newer weighted counts exist.
    last_filed = int(np.flatnonzero(age <= o.COUNT_MAX_AGE_DAYS)[-1])
    assert set(src[: last_filed + 1].tolist()) == {o.SRC_FILED} and shares[last_filed] == 100.0
    # Then the newest weighted count in force takes over, from the day after it was filed.
    assert src[last_filed + 1] == o.SRC_WEIGHTED and shares[last_filed + 1] == 125.0
    assert shares[381] == 138.0 and src[381] == o.SRC_WEIGHTED
    # Once that is over 400 days old too, the more recent of the two is kept and marked stale.
    assert src[-1] == o.SRC_STALE and shares[-1] == 138.0
    # Without the weighted counts the old filed count is all there is: stale, never dropped.
    alone, src_alone, _ = o.share_path("AAA", filed, days, np.ones(700))
    assert alone[-1] == 100.0 and src_alone[-1] == o.SRC_STALE


def test_a_member_with_weighted_counts_only_is_weighted_and_backfilled_before_the_first():
    days = grid("2020-01-06", 60)
    weighted = [o.Count(days[20], days[10], 2600.0), o.Count(days[50], days[40], 2580.0)]
    shares, src, _ = o.share_path("META", [], days, np.ones(60), weighted)
    assert shares[0] == shares[20] == 2600.0 and shares[21] == 2600.0 and shares[51] == 2580.0
    assert src[:21].tolist() == [o.SRC_BACKFILLED] * 21 and set(src[21:].tolist()) == {o.SRC_WEIGHTED}


def test_a_jump_in_the_newest_filed_count_stands_when_the_weighted_count_shows_it_too():
    days = grid("2016-01-04", 300)
    filed = [o.Count(days[k], days[k], 112.0) for k in (5, 60, 110)]
    # A merger: the next cover page gives 2.4 times as many shares, and no later filing follows.
    filed.append(o.Count(days[160], days[158], 270.9))
    _, _, rejected = o.share_path("CHTR", filed, days, np.ones(300))
    assert [c.shares for c in rejected] == [270.9]
    weighted = [o.Count(days[k], days[k - 20], v) for k, v in ((60, 112.0), (110, 112.0), (225, 271.0))]
    shares, src, rejected = o.share_path("CHTR", filed, days, np.ones(300), weighted)
    assert rejected == [] and shares[161] == 270.9 and src[161] == o.SRC_FILED
    # A typo is not confirmed by anything and stays out.
    wild = filed[:3] + [o.Count(days[160], days[158], 270_900.0)]
    _, _, rejected = o.share_path("CHTR", wild, days, np.ones(300), weighted)
    assert [c.shares for c in rejected] == [270_900.0]


def test_build_lake_joins_share_classes_through_their_weighted_counts_too():
    days = grid("2020-01-06", 5)
    R = np.full((3, 5), 10.0)
    member = {"spx": np.ones((3, 5), bool), "ndx": np.zeros((3, 5), bool)}
    f = np.datetime64("2019-12-20")
    counts = {"c": [(f, f, 50.0, "acc-c")]}
    weighted = {"a": [(f, f, 100.0, "acc-1")], "b": [(f, f, 100.0, "acc-1")]}
    lake = o.build_lake(days, ["a", "b", "c"], ["FOXA", "FOX", "CCC"], R, R, R, member, counts, None, weighted)
    assert lake.company[0] == lake.company[1] != lake.company[2]
    assert lake.SRC[0, -1] == o.SRC_WEIGHTED and lake.SRC[2, -1] == o.SRC_FILED
    w = o.weights(lake, "spx")
    # The two classes share one company's value: 100 x 10 split evenly, against 50 x 10.
    assert np.allclose(w[:, -1], [1 / 3, 1 / 3, 1 / 3])


def test_ndx_weights_a_low_float_member_on_three_times_its_float():
    # Reading 31: SPCX enters on 2026-07-07 with a free float of 638.9m shares against billions listed.
    days = grid("2026-07-06", 4)
    N = 61  # enough members that no cap of reading 17 binds
    R = np.full((N, 4), 10.0)
    symbols = ["SPCX"] + [f"S{k}" for k in range(1, N)]
    shares = np.full((N, 4), 1.0e9)
    shares[0] = 5.864e9
    lake = lake_of(days, R, shares=shares, symbols=symbols)
    limit = o.low_float_limits(lake)["SPCX"]
    assert np.isinf(limit[0]) and limit[1] == limit[3] == 3 * 6.389e8
    ndx, spx = o.weights(lake, "ndx"), o.weights(lake, "spx")
    # The S&P 500 has no such rule; NDX counts three times the float.
    assert abs(spx[0, 2] - 5.864 / 65.864) < 1e-9
    assert abs(ndx[0, 2] - 1.9167 / 61.9167) < 1e-9
    # From the December 2026 rebalance its float is above a third and the rule lets go.
    late = o.low_float_limits(lake_of(grid("2026-12-17", 4), R, shares=shares, symbols=symbols))["SPCX"]
    assert late[1] == 3 * 1.4e9 and np.isinf(late[2])  # 2026-12-18, 2026-12-21
    # A member whose listed shares are below three times its float is not touched.
    shares[0] = 1.0e9
    assert abs(o.weights(lake_of(days, R, shares=shares, symbols=symbols), "ndx")[0, 2] - 1 / 61) < 1e-9


def test_foreign_members_without_a_filed_count_use_the_sourced_ones():
    # On 2025-12-31 the count in force is the one filed in 2025 (as of 2024-12-31): a year-end
    # count is read only from the day after its annual report was filed (Mac, 2026-12-19).
    days = grid("2025-12-29", 5)
    for symbol, in_force in (("ARM", 1.056514e9), ("ASML", 3.93284e8), ("CCEP", 4.60947e8), ("FER", 7.21807e8), ("NBIS", 2.35754e8), ("TRI", 4.50473e8)):
        shares, src, _ = o.share_path(symbol, [], days, np.ones(5))
        assert src.tolist() == [o.SRC_ESTIMATE] * 5
        assert shares[2] == in_force, symbol  # 2025-12-31
    shares, _, _ = o.share_path("ASML", [], np.array([np.datetime64("2026-02-25"), np.datetime64("2026-02-26")]), np.ones(2))
    assert shares.tolist() == [3.93284e8, 3.85418e8]  # its 2025 count from the day after the 20-F


def test_a_company_with_an_unlisted_class_is_counted_on_its_listed_class():
    # Reading 31: a count that covers every class (a weighted-average count) is not used for these.
    days = grid("2026-12-17", 4)
    every_class = [o.Count(days[0], days[0], 1.3366e10)]
    for symbol, listed in (("ANT", 7_730_103_996), ("SPCX", 8_246_541_218), ("MDLN", 898_277_583)):
        shares, src, _ = o.share_path(symbol, [], days, np.ones(4), every_class)
        assert src.tolist() == [o.SRC_ESTIMATE] * 4 and shares[-1] == listed
    # Anthropic enters under the low-float rule: three times the shares sold in its offering.
    limit = o.low_float_limits(lake_of(days, np.full((1, 4), 10.0), symbols=["ANT"]))["ANT"]
    assert np.isinf(limit[1]) and limit[2] == 3 * 1.127e9


def test_a_day_with_an_unconfirmed_weight_is_marked_estimated():
    # Reading 35: SPCX and ANT weights rest on estimated floats until fund holdings confirm them.
    days = grid("2026-12-17", 3)
    R = np.full((3, 3), 10.0)
    lake = lake_of(days, R, symbols=["SPCX", "ANT", "MSFT"])
    w = o.weights(lake, "spx")
    assert o.estimated_weights(lake, w, 2) == {"members": ["ANT", "SPCX"], "weight": round(2 / 3, 4)}
    assert o.estimated_weights(lake_of(days, R, symbols=["AAA", "BBB", "MSFT"]), w, 2) is None
