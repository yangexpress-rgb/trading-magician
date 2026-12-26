"""Index outlook, the overnight number, phase 2 (spec reading 65): the day up to 15:50 and the test's rules."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))

from lab import bars as lb
from lab import outlook as ol
from lab import outlook_discovery as d
from lab import outlook_features as of
from lab import outlook_model as m
from lab import outlook_preclose_model as pm
from lab.bars import marks as mk

N = (pm.CUT - mk.OPEN_MINUTE) // 5
SHA = "d" * 64
ACCEPTED = {"feature_version": "test", "features_sha256": "f" * 64}


# ---------------------------------------------------------------------------
# The day's columns


def flat(*prices: float) -> np.ndarray:
    return np.tile(np.array(prices, float)[:, None], (1, N))


def test_the_days_columns_by_hand() -> None:
    w, base = np.array([0.6, 0.4]), np.array([100.0, 50.0])
    a = flat(101, 50)
    a[0, 30], a[1, 40] = 98, 53  # different members make the low and the high
    a[0, -13], a[0, -1], a[1, -1] = 100, 102, 49
    c = pm.day_columns(w, base, a, pm.CUT)
    level = lambda x, y: 0.6 * x / 100 + 0.4 * y / 50
    assert c["day_move"] == pytest.approx(level(102, 49) - 1)
    assert c["move_0935"] == pytest.approx(level(101, 50) - 1)
    assert c["day_since_0935"] == pytest.approx(level(102, 49) / level(101, 50) - 1)
    assert c["day_last_hour"] == pytest.approx(level(102, 49) / level(100, 50) - 1)  # 14:50 is twelve marks back
    lo, hi = level(98, 50), level(101, 53)  # the index's own path
    assert c["day_range_pos"] == pytest.approx((level(102, 49) - lo) / (hi - lo))
    assert c["breadth_up"] == pytest.approx(0.6) and c["breadth_above_0935"] == pytest.approx(0.6)
    assert c["weight"] == pytest.approx(1.0)


def test_one_set_of_members_a_stale_or_late_one_is_left_out_and_a_quiet_one_keeps_its_price() -> None:
    a = flat(101, 101, 101, 101, 400)
    a[0, 1:-1] = np.nan  # quiet all day, traded in the last five minutes
    a[1, -6:] = np.nan  # last trade before 15:20
    a[2, 0] = np.nan  # no trade in the first five minutes
    a[3, -5:] = np.nan  # last trade between 15:20 and 15:25: still a price
    c = pm.day_columns(np.full(5, 0.2), np.full(5, 100.0), a, pm.CUT)
    assert c["used"] == 2 and c["weight"] == pytest.approx(0.4) and c["day_move"] == pytest.approx(0.01)
    assert c["dropped"].tolist() == [4]  # four times its prior close: another company or a bad print
    b = flat(101, 101)
    b[0, 20] = 900  # one bad mark in the middle: the member's last good price stands in
    assert pm.day_columns(np.full(2, 0.5), np.full(2, 100.0), b, pm.CUT)["day_range_pos"] is not None
    assert np.isnan(pm.day_columns(np.full(2, 0.5), np.full(2, 100.0), b, pm.CUT)["day_range_pos"])  # a flat path has no place in its range


def test_nothing_after_the_cut_is_looked_at_on_a_half_day() -> None:
    a = flat(101, 99)
    a[:, 7] = [102, 99]
    half = pm.day_columns(np.full(2, 0.5), np.full(2, 100.0), a, pm.HALF_DAY_CUT)
    b = a.copy()
    b[:, 40:] = [[500], [np.nan]]  # 12:55 on
    again = pm.day_columns(np.full(2, 0.5), np.full(2, 100.0), b, pm.HALF_DAY_CUT)
    np.testing.assert_equal(half, again)
    stale = a.copy()
    stale[0, 34:40] = np.nan  # traded after 12:50 only: no price at 12:50
    assert pm.day_columns(np.full(2, 0.5), np.full(2, 100.0), stale, pm.HALF_DAY_CUT)["used"] == 1
    assert pm.cut_of(dt.date(2024, 11, 29)) == pm.HALF_DAY_CUT and pm.cut_of(dt.date(2024, 11, 27)) == pm.CUT


def lake(days: list[str], raw: list[list[float]], adjusted: list[list[float]] | None = None) -> ol.Lake:
    R = np.array(raw, float)
    n, t = R.shape
    member = {i: np.ones((n, t), bool) for i in ol.INDEXES}
    return ol.Lake(np.array(days, dtype="datetime64[D]"), [f"id{k}" for k in range(n)], [f"S{k}" for k in range(n)], R, np.array(adjusted or raw, float), R,
                   member, np.arange(n), np.full((n, t), 1e9), np.zeros((n, t), int), [], lambda k, t: f"S{k}")


def test_the_prior_close_is_in_the_days_units_and_todays_close_cancels() -> None:
    # A 2-for-1 split, a dividend too small to be one, and nothing.
    raw = [[100, 51], [100, 100], [100, 103]]
    adj = [[50, 51], [99, 100], [100, 103]]
    base = pm.prior_close(lake(["2020-01-02", "2020-01-03"], raw, adj), 1)
    assert base.tolist() == pytest.approx([50, 100, 100])
    other = pm.prior_close(lake(["2020-01-02", "2020-01-03"], [[100, 60], [100, 80], [100, 90]], [[50, 60], [99, 80], [100, 90]]), 1)
    assert other.tolist() == pytest.approx(base.tolist())


def test_the_calendar_is_of_the_session_the_number_is_made_in() -> None:
    c = pm.calendar(dt.date(2024, 7, 3))  # Wednesday, the day before Independence Day
    assert c["cal_dow_2"] == 1 and c["cal_before_holiday"] == 1 and c["cal_month_first"] == 0
    assert pm.calendar(dt.date(2024, 7, 5))["cal_before_holiday"] == 0  # an ordinary weekend
    assert pm.calendar(dt.date(2024, 7, 1))["cal_month_first"] == 1 and pm.calendar(dt.date(2024, 7, 31))["cal_month_last"] == 1
    assert pm.calendar(dt.date(2024, 7, 19))["cal_opex_day"] == 1
    assert set(c) == set(pm.CAL_COLUMNS)


def test_the_rows_name_what_was_dropped_and_count_the_gaps() -> None:
    lk = lake(["2020-01-02", "2020-01-03", "2020-01-06"], [[100, 100, 100], [100, 100, 100]])

    def price(t: int, rows: np.ndarray) -> np.ndarray:
        a = flat(101, 101)
        if t == 2:
            a[1] = 400
        return a[rows]

    rows = pm.day_rows(lk, price)
    assert [str(r["day"]) for r in rows if r["index"] == "spx"] == ["2020-01-03", "2020-01-06"]  # the first has no prior close
    assert [r["dropped"] for r in rows if r["index"] == "spx"] == [[], ["S1"]]
    g = pm.gaps(rows)
    assert g["spx"][2020]["left_out"] == ["2020-01-06"] and g["spx"][2020]["sessions"] == 2
    assert pm.too_many_gaps(g) == ["spx 2020: 1 of 2 sessions", "ndx 2020: 1 of 2 sessions"]


def test_another_companys_prices_are_named_for_the_reader() -> None:
    lk = lake(["2020-01-02", "2020-01-03", "2020-01-06"], [[100, 100, 100], [100, 100, 100]])
    assert pm.company_check(lk, lambda t, r: flat(101, 80 if t == 2 else 99)[r]) == ["S1: 1 days, 2020-01-06 to 2020-01-06"]


def test_holes_in_the_download_are_named_and_members_only() -> None:
    lk = lake(["2020-01-31", "2020-02-03"], [[1, 1], [1, 1]])
    for v in lk.member.values():
        v[1, 1] = False
    got = pm.not_held(lk, {"id0": [(1, "2020-02-01"), (2, None)], "id1": [(3, None)]}, mk.Marks({}, [(1, "2020-02"), (2, "2020-02"), (3, "2020-02")]))
    assert got == ["S0 2020-02"]


def minute_file(tmp_path: Path, bars: list[tuple[str, str, int, float]]) -> Path:
    path = tmp_path / "minutes.csv"
    path.write_text("ticker,day,minute,close,volume\n" + "".join(f"{t},{day},{at},{c},1\n" for t, day, at, c in bars))
    return path


def test_the_member_file_gives_the_stores_marks_and_nothing_after_the_cut_or_the_seal(tmp_path) -> None:
    got = pm.file_marks(minute_file(tmp_path, [
        ("DD", "2016-01-04", 569, 1), ("DD", "2016-01-04", 574, 62), ("DD", "2016-01-04", 570, 61), ("DD", "2016-01-04", 949, 63),
        ("DD", "2016-01-04", 950, 9), ("DD", "2025-01-02", 600, 9)]))
    assert list(got) == ["DD"] and list(got["DD"]) == ["2016-01-04"]
    a = got["DD"]["2016-01-04"]
    assert a[0] == 62 and a[-1] == 63 and np.isfinite(a).sum() == 2 and len(a) == N


def test_a_member_in_the_file_is_priced_from_it_alone_and_only_in_its_time() -> None:
    lk = lake(["2017-08-29", "2017-08-30", "2017-08-31", "2017-09-01"], [[100] * 4, [100] * 4])
    price = lambda t, r: flat(101, 102)[r]
    marks = {"S0": {"2017-08-29": np.full(N, 50.0), "2017-08-31": np.full(N, 52.0)}, "other": {"2017-08-29": np.full(N, 1.0)}}
    both = pm.with_file(lk, price, marks)
    r = np.array([0, 1])
    assert [both(t, r)[0, 0] for t in (0, 2, 3)] == [50, 52, 101] and np.isnan(both(1, r)[0]).all()  # a day it lacks has no price
    assert all((both(t, r)[1] == 102).all() for t in range(4))
    # A month the file covers is no hole in the store's download.
    holes = mk.Marks({}, [(1, "2017-08"), (1, "2017-09"), (2, "2017-08")])
    parts = {"id0": [(1, None)], "id1": [(2, None)]}
    assert pm.not_held(lk, parts, holes, pm.from_file(lk, marks)) == ["S0 2017-09", "S1 2017-08"]


def test_the_days_run_on_corrected_members_and_say_so(monkeypatch, tmp_path, capsys) -> None:
    lk = lake(["2017-08-29", "2017-08-30", "2017-08-31"], [[100, 100, 100], [100, 100, 100]])

    def load_lake(_conn, _through, correct=None):
        if correct:
            correct(lk.days, lk.O, lk.C, lk.R, lk.member, lk.symbol_on, {k: [(lk.days[0], None, s)] for k, s in enumerate(lk.symbol)})
        return lk

    class Conn:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def execute(self, sql):
            assert sql == "set default_transaction_read_only = on"

    import psycopg

    monkeypatch.setenv("DATABASE_URL", "x")
    monkeypatch.setattr(psycopg, "connect", lambda *a, **k: Conn())
    monkeypatch.setattr(mk, "connect_store", Conn)
    monkeypatch.setattr(ol, "load_lake", load_lake)
    monkeypatch.setattr(lb, "MarketStoreSource", lambda *a: type("S", (), {"version": lambda self: (37, None)})())
    monkeypatch.setattr(lb, "lab_refs", lambda _conn, ids: ids)
    monkeypatch.setattr(mk, "resolve", lambda _s, ids: ({"id1": [(2, None)]}, ["S0"]))
    monkeypatch.setattr(pm, "read_all", lambda ids, *a: mk.Marks({str(d): {2: np.full(N, 101.0)} for d in lk.days}))
    monkeypatch.setattr(ol, "load_premarket", lambda _conn, only: {})
    monkeypatch.setattr(pm.oc, "unpriced_periods", lambda _conn, tickers: [])
    monkeypatch.setattr(pm, "FILED_PRICES", (("S0", "2017-08-30", "2017-08-31", 55.0, 55.0),))
    daily = tmp_path / "daily.csv"
    daily.write_text("ticker,day,adjustment,open,close\n" + "".join(f"S0,{d},{a},50,50\n" for d in lk.days for a in ("raw", "all")))
    minutes = minute_file(tmp_path, [("S0", str(d), at, 55.0) for d in lk.days for at in range(570, 950)])
    data = d.Data({i: d.Frame(lk.days, {}, {"co": np.full(3, 0.055)}, 0) for i in ol.INDEXES}, {}, dict(ACCEPTED))
    a = argparse.Namespace(daily=str(daily), minutes=str(minutes), shares=None, ticker=[], remove=[], files=None, workers=1)
    assert pm.main_days(a, tmp_path, tmp_path, data, ("c0ffee", True)) == 0
    out = capsys.readouterr().out
    sha = out.split("sha256 ")[1].split()[0]
    notes = json.loads(next(tmp_path.glob("days-*.json")).read_text())
    assert notes["sha256"] == sha and notes["store_version"] == 37 and notes["members_not_in_store"] == []
    assert notes["minutes_from_the_file"] == ["S0"] and notes["corrections"]["replaced"]["S0"]["days"] == 3 and set(notes["files"]) == {"daily.csv", "minutes.csv"}
    assert notes["check_filed_prices"] == ["S0 2017-08-30 to 2017-08-31: 2 days, lowest +0.0% and highest +0.0% from the filed ones"]
    # S0 stands at 50 and 55 now, half the other's value: a third of the weight up 10%, two thirds up 1%.
    row = pm.load_days(tmp_path, sha)["spx"][dt.date(2017, 8, 31)]
    assert row["day_move"] == pytest.approx(0.1 / 3 + 0.01 * 2 / 3) and row["weight"] == pytest.approx(1)


def test_the_member_files_belong_to_the_days_stage_and_go_together(capsys) -> None:
    for args, say in ((["days", "--daily", "x"], "go together"), (["days", "--remove", "A:B:C"], "go together"),
                      (["precommit", "--days-sha", SHA, "--daily", "x", "--minutes", "y"], "days stage only")):
        with pytest.raises(SystemExit):
            pm.main([*args, "--home", "h"])
        assert say in capsys.readouterr().err


def test_only_the_accepted_table_is_read_and_only_v1s_columns_of_it(monkeypatch, tmp_path) -> None:
    features = ol.outlook_dir(tmp_path) / "features"
    built = d.Data({i: d.Frame(np.array(["2020-01-02"], "datetime64[D]"), {"own_ret_1": np.ones(1), "own_later": np.ones(1)}, {}, 0) for i in ol.INDEXES},
                   {"own_ret_1": ("own", "close"), "own_later": ("own", "close")}, dict(ACCEPTED))
    monkeypatch.setattr(d, "load", lambda path: built if path == features / "v1-corrected" else None)
    monkeypatch.setattr(pm, "ACCEPTED_TABLE", ACCEPTED)
    (features / "v1").mkdir(parents=True)
    (features / "v1" / "manifest.json").write_text(json.dumps({"columns": [{"name": "own_ret_1", "family": "own", "snapshot": "close"}]}))
    got = pm.load_table(tmp_path)
    assert list(got.columns) == ["own_ret_1"] and list(got.frames["spx"].X) == ["own_ret_1"] and got.inputs == ACCEPTED
    monkeypatch.setattr(pm, "ACCEPTED_TABLE", {**ACCEPTED, "features_sha256": "0" * 64})
    with pytest.raises(SystemExit, match="not the accepted"):
        pm.load_table(tmp_path)


# ---------------------------------------------------------------------------
# The series, the pre-commit and the second look

FAMILY = {"own_ret_1": ("own", "close"), "vol_vix": ("vol", "close"), "vol_vix_chg_1": ("vol", "close"), "mem_breadth_50": ("members", "close"),
          "x_tlt_1": ("cross", "close"), "setup_washout": ("setups", "close"), "cal_fomc": ("calendar", "close"), "pre_move": ("premarket", "preopen"),
          "ah_move": ("afterhours", "close"), "label_co": ("label", "label")}


@pytest.fixture
def small(monkeypatch):
    monkeypatch.setattr(m, "C_GRID", (0.03, 0.3))
    monkeypatch.setattr(m, "LGBM_GRID", ({"n_estimators": 60, "learning_rate": 0.05, "min_child_samples": 50},))
    monkeypatch.setattr(m, "SHRINK_GRID", (0.5, 0.75, 1.0))


def made(edge: float = 0.0, seed: int = 5):
    """Both indexes on real sessions from 2016 to June 2025. ``edge``: how much likelier an up overnight is
    after a strong day up to 15:50."""
    rng = np.random.default_rng(seed)
    days, day = [], dt.date(2016, 1, 5)
    while day <= dt.date(2025, 6, 30):
        if of.is_session(day):
            days.append(day)
        day += dt.timedelta(days=1)
    n = len(days)
    frames, table = {}, {}
    for index in ol.INDEXES:
        X = {c: rng.normal(size=n) for c, (f, _) in FAMILY.items() if f != "label"}
        move = rng.normal(0, 0.01, n)
        up = 0.54 + edge * np.concatenate([[0], np.sign(move[:-1])])
        co = np.where(rng.uniform(size=n) < up, 0.002, -0.002)
        frames[index] = d.Frame(np.array(days, dtype="datetime64[D]"), X, {k: co.copy() for k in ("cc", "oc", "co")}, 0)
        table[index] = {
            x: {**{c: float(rng.normal()) for c in (*pm.DAY_COLUMNS, *pm.BREADTH_COLUMNS)}, "day_move": float(move[i]), **pm.calendar(x),
                "move_0935": 0.0, "weight": 0.99} for i, x in enumerate(days) if x.year < 2025}
    return d.Data(frames, FAMILY, dict(ACCEPTED)), table


def test_a_row_reads_the_session_before_and_nothing_of_its_own_but_the_outcome() -> None:
    data, table = made()
    s = pm.build_series(data, table, "spx")
    f = data.frames["spx"]
    assert not [c for c in s.columns if "pre_move" in c or "ah_" in c or "fomc" in c or "label" in c]
    i = 700
    r = s.rows[i]
    assert s.X[i, s.columns.index("prev_own_ret_1")] == f.X["own_ret_1"][r - 1]
    p = f.days[r - 1].astype(object)
    assert s.X[i, s.columns.index("day_move")] == table["spx"][p]["day_move"]
    assert s.X[i, s.columns.index(f"cal_dow_{p.weekday()}")] == 1
    assert s.days[0] == np.datetime64("2016-01-06")
    # Changing the row's own columns, or the day's own prices, changes nothing the row reads.
    D = f.days[r].astype(object)
    changed = d.Data({k: d.Frame(v.days, {c: np.where(np.arange(len(x)) == r, 99.0, x) for c, x in v.X.items()}, v.labels, 0) for k, v in data.frames.items()},
                     data.columns, data.inputs)
    t2 = {k: {**v, D: {**v[D], "day_move": 99.0}} for k, v in table.items()}
    np.testing.assert_array_equal(pm.build_series(changed, t2, "spx").X[i], s.X[i])
    # A thin session leaves its row out for the model and the baselines alike.
    thin = {k: {**v, p: {**v[p], "weight": 0.94}} for k, v in table.items()}
    assert D not in pm.build_series(data, thin, "spx").days.astype(object)


def test_the_precommit_reads_no_label_from_2022_on_and_says_what_it_fixed(small, tmp_path) -> None:
    data, table = made()
    pc, report = pm.precommit(data, table, SHA, ("c0ffee", True), ACCEPTED)
    cut = np.datetime64("2022-01-01")
    flipped = d.Data({i: d.Frame(f.days, f.X, {k: np.where(f.days >= cut, -v, v) for k, v in f.labels.items()}, 0) for i, f in data.frames.items()},
                     data.columns, data.inputs)
    pc2, report2 = pm.precommit(flipped, table, SHA, ("c0ffee", True), ACCEPTED)
    assert m.canonical(pc) == m.canonical(pc2) and m.canonical(report) == m.canonical(report2)
    e = pc["series"]["spx-co-preclose"]
    assert e["champion_folds"] == [2018, 2019, 2020, 2021] and set(e["baseline_log_loss"]) == set(pm.BASELINES) and max(e["rows"]) == 2021
    assert set(e["new_families"]) == {"day", "breadth", "today"}
    assert not any(e["beats"].values())  # nothing planted, nothing found
    assert pc["inputs"]["days_sha256"] == SHA and "flags" not in pc["settings"]
    assert "families" in pc["settings"]["changed_from_model_3"] and "logistic" not in pc["settings"]["changed_from_model_3"]
    assert all(isinstance(x, str) for x in pm.summary(json.loads(json.dumps(pc, default=m._plain))))


def test_the_precommit_refuses_another_table_and_too_many_gaps(small) -> None:
    data, table = made()
    with pytest.raises(SystemExit, match="accepted"):
        pm.precommit(data, table, SHA, ("c", True))
    days_2019 = [x for x in table["ndx"] if x.year == 2019]
    for x in days_2019[:13]:  # 13 of 252 is just over 5%
        table["ndx"][x]["weight"] = 0.9
    with pytest.raises(SystemExit, match="ndx 2019: 13 of 252"):
        pm.precommit(data, table, SHA, ("c", True), ACCEPTED)


def test_a_planted_edge_is_found_and_the_second_look_runs_once(small, tmp_path) -> None:
    data, table = made(edge=0.16)
    # The planted edge is the day's own move, so the model can match that baseline but not beat it.
    pc, report = pm.precommit(data, table, SHA, ("c0ffee", True), ACCEPTED)
    e = pc["series"]["spx-co-preclose"]
    assert e["beats"]["base"] and e["beats"]["vix_prev"] and e["best_baseline"] == "day_move"
    assert e["day_move_vs_base"]["interval"][1] < 0 and e["new_families"]["day"]["interval"][1] < 0
    path, sha = m.write(tmp_path, pc, report)
    back = json.loads(path.read_text())
    prepared = pm.prepare_second_look(data, table, SHA, back)
    doc, daily, models = pm.second_look(prepared, data, sha)
    r = doc["series"]["spx-co-preclose"]
    champion = r["candidates"][r["champion"]]
    assert champion["section8"]["days"] == sum(x.year in (2022, 2023, 2024) for x in data.frames["spx"].days.astype(object))
    assert set(champion["section8"]["baseline_log_loss"]) == set(pm.BASELINES) and champion["section8"]["brier_skill"] > 0
    assert set(champion["section8"]["dm_t_against"]) == {"base", "vix_prev"} and "dm_vs_vix_prev" in r["checks"]
    assert max(daily["date"]) < np.datetime64("2025-01-01") and min(daily["date"]) >= np.datetime64("2022-01-01")
    # Labels of 2025 on change nothing: they are never read.
    cut = np.datetime64("2025-01-02")
    later = d.Data({i: d.Frame(f.days, f.X, {k: np.where(f.days >= cut, -v, v) for k, v in f.labels.items()}, 0) for i, f in data.frames.items()},
                   data.columns, data.inputs)
    assert m.canonical(pm.second_look(pm.prepare_second_look(later, table, SHA, back), later, sha)[0]) == m.canonical(doc)
    from lab import outlook_model4 as m4

    files = m4.wf_write(tmp_path, sha, doc, daily, models)
    assert files["days"]["rows"] == len(daily["date"])
    assert m.wf_summary(json.loads((tmp_path / files["result"]["file"]).read_text()))
    with pytest.raises(SystemExit, match="already ran"):
        m.wf_ledger_start(tmp_path / "ledger.jsonl", sha, "c", m.wf_outputs(tmp_path, sha))


def test_beating_the_average_clearly_and_the_vix_number_only_slightly_does_not_pass() -> None:
    from lab import outlook_model4 as m4

    days = np.arange(np.datetime64("2022-01-03"), np.datetime64("2025-01-01"))
    days = days[np.is_busday(days)]
    rng = np.random.default_rng(11)
    p = np.clip(0.55 + 0.11 * rng.standard_normal(len(days)), 0.2, 0.85)
    y = (rng.random(len(days)) < p).astype(float)
    base, day_move = np.full(len(days), 0.55), np.clip(p + 0.15 * rng.standard_normal(len(days)), 0.05, 0.95)
    close = np.clip(p + 0.02 * rng.standard_normal(len(days)), 0.05, 0.95)  # a VIX number almost as good as the model
    r = m.section8(p, y, days, {"base": base, "vix_prev": close, "day_move": day_move}, None, pm.SECTION8)
    assert r["dm_t_against"]["base"] == r["dm_t"] >= 2.5 > r["dm_t_against"]["vix_prev"] > 0
    assert r["checks"].pop("dm_vs_vix_prev") is False and all(r["checks"].values()) and not r["passed"]
    # Beating both clearly passes, so the new check is what stopped the one above.
    far = m.section8(p, y, days, {"base": base, "vix_prev": base - 0.01, "day_move": day_move}, None, pm.SECTION8)
    assert far["dm_t_against"]["vix_prev"] >= 2.5 and far["passed"]
    # outlook-models 3 and 4 keep their bar: the same numbers pass there, with nothing new in the result.
    for rules in (None, m4.SECTION8):
        old = m.section8(p, y, days, {"base": base, "vix_prev": close, "day_move": day_move}, None, rules)
        assert old["passed"] and "dm_t_against" not in old and "dm_vs_vix_prev" not in old["checks"]


def test_the_second_look_refuses_changed_rules_inputs_or_numbers(small) -> None:
    data, table = made()
    pc, _ = pm.precommit(data, table, SHA, ("c0ffee", True), ACCEPTED)
    back = json.loads(json.dumps(pc, default=m._plain))
    for change, words in (({"settings": {**back["settings"], "purge_days": 0}}, "settings differs"),
                          ({"inputs": {**back["inputs"], "days_sha256": "e" * 64}}, "inputs differs")):
        with pytest.raises(SystemExit, match=words):
            pm.prepare_second_look(data, table, SHA, {**back, **change})
    s = back["series"]["spx-co-preclose"]
    s["cv_log_loss"][s["champion"]] += 1e-4
    with pytest.raises(SystemExit, match="CV log loss"):
        pm.prepare_second_look(data, table, SHA, back)


def test_the_day_table_is_read_back_by_its_whole_hash_only(tmp_path) -> None:
    lk = lake(["2020-01-02", "2020-01-03"], [[100, 100], [100, 100]])
    rows = pm.day_rows(lk, lambda t, r: flat(101, 99)[r])
    path, sha = pm.write_days(tmp_path, rows, {"gaps": pm.gaps(rows)})
    assert pm.write_days(tmp_path, rows, {})[1] == sha
    got = pm.load_days(tmp_path, sha)["ndx"][dt.date(2020, 1, 3)]
    assert got["breadth_up"] == pytest.approx(0.5) and np.isnan(got["day_range_pos"])
    with pytest.raises(SystemExit, match="no table"):
        pm.load_days(tmp_path, sha[:12])
    path.write_bytes(path.read_bytes() + b"x")
    with pytest.raises(SystemExit, match="not the file it was"):
        pm.load_days(tmp_path, sha)


def test_the_store_is_held_to_the_feature_tables_0935_level_through_2021_only() -> None:
    data, table = made()
    held = dict(zip(data.frames["spx"].days.astype(object), data.frames["spx"].labels["co"]))
    rows = [{"index": i, "day": x, "move_0935": held[x] + (2e-4 if x.year == 2019 else 0)} for i in ol.INDEXES for x in table["spx"]]
    c = pm.outcome_check(data, rows)["spx"]
    assert c[2018]["over_1bp"] == 0 and c[2019]["over_1bp"] == c[2019]["days"] and max(c) == 2021


def test_a_day_off_the_feature_tables_level_names_the_members_behind_it() -> None:
    sessions = ["2021-10-22", "2021-10-25", "2022-01-03"]
    lk = lake(sessions, [[100, 100, 100]] * 4)
    ours = lambda t, r: flat(101, 102, 100, 100)[r]
    rows = pm.day_rows(lk, ours)
    theirs = {"S0": (0, None, 101.0), "S1": (0, None, 98.0), "S2": (0, None, 100.0)}  # another price for S1, none for S3
    label = float(np.mean([0.01, -0.02, 0.0]))
    frame = d.Frame(lk.days[1:], {}, {"co": np.array([label, 5.0])}, 0)  # 2022 is as far off as it can be and never looked at
    why = pm.explain_0935(lk, ours, d.Data({i: frame for i in ol.INDEXES}, {}, {}), rows, lambda day: theirs)
    assert [(w["index"], w["day"]) for w in why] == [("spx", "2021-10-25"), ("ndx", "2021-10-25")]
    w = why[0]
    assert w["difference_bp"] == pytest.approx(1e4 * (0.0075 - label), abs=0.01) and w["rebuilt_bp"] == 0
    assert (w["only_store"], w["only_table"]) == (1, 0)
    assert w["members"][0].startswith("S1 ") and "price +4.08%" in w["members"][0]
    assert any(x.startswith("S3 ") and "only in the minute store" in x for x in w["members"])
    assert sum(float(x.split()[1]) for x in w["members"]) == pytest.approx(w["difference_bp"], abs=0.03)
    same = {f"S{k}": (0, None, p) for k, p in enumerate((101.0, 102.0, 100.0, 100.0))}
    moved = pm.explain_0935(lk, ours, d.Data({i: frame for i in ol.INDEXES}, {}, {}), rows, lambda day: same)[0]
    assert moved["members"] == [] and moved["rebuilt_bp"] == moved["difference_bp"]  # the source has changed since the table


def test_members_only_one_source_prices_are_named_and_are_the_whole_difference(monkeypatch, tmp_path) -> None:
    lk = lake(["2019-01-02", "2019-01-03", "2019-01-04"], [[100, 100, 100], [100, 100, 100], [100, 110, 110], [100, 100, 100]])

    def files(t: int, r: np.ndarray) -> np.ndarray:
        a = flat(101, 101, 108, 99)
        a[:, 40] = [103, 103, 104, 95]  # an index path with a range
        a[2] = np.nan
        if t == 2:
            a[0, -6:] = np.nan
        return a[r]

    def store(t: int, r: np.ndarray) -> np.ndarray:
        a = flat(101, 101, 108, 99)
        a[:, 40] = [103, 103, 104, 95]  # an index path with a range
        a[1] = np.nan
        return a[r]

    got = pm.one_sided(lk, store, files, "2019-01-01", "2019-12-31")
    assert got == {
        "store": ["S2: 2 days, 2019-01-03 to 2019-01-04; from the day's close: median 1.82%, largest 1.82%",
                  "S0: 1 days, 2019-01-04 to 2019-01-04; from the day's close: median 1.00%, largest 1.00%"],
        "files": ["S1: 2 days, 2019-01-03 to 2019-01-04; from the day's close: median 1.00%, largest 1.00%"]}
    monkeypatch.setattr(pm, "file_price", lambda lake_, folder: files)
    c = pm.files_check(lk, store, pm.day_rows(lk, store), tmp_path)
    assert c["breadth_up"]["over_1bp"] == 1 and c["day_move"]["over_1bp"] == 2 and c["members_only_in"] == got
    same = c["over_the_members_both_price"]
    assert all(v["over_1bp"] == 0 and v["days"] == 2 for v in same.values()) and set(same) == {*pm.DAY_COLUMNS, *pm.BREADTH_COLUMNS, "weight"}
    # A price that differs between the sources is not covered by the names: it stays in the last comparison.
    other = lambda t, r: np.where(np.arange(4)[r][:, None] == 3, 90.0, files(t, r))
    monkeypatch.setattr(pm, "file_price", lambda lake_, folder: other)
    assert pm.files_check(lk, store, pm.day_rows(lk, store), tmp_path)["over_the_members_both_price"]["day_move"]["over_1bp"] == 2


def test_a_tickers_prices_are_held_to_what_the_company_filed(monkeypatch) -> None:
    lk = lake(["2016-01-04", "2016-01-05", "2016-06-30"], [[100] * 3, [100] * 3, [100] * 3, [100] * 3])
    monkeypatch.setattr(pm, "FILED_PRICES", (("S0", "2016-01-01", "2016-03-31", 50.0, 60.0), ("S1", "2016-06-30", "2016-06-30", 50.0, 50.0),
                                             ("S2", "2017-01-01", "2017-01-31", 1.0, 2.0)))

    def price(t: int, r: np.ndarray) -> np.ndarray:
        a = flat(50.5, 75, 9, 9)
        a[0, 40] = 60
        return a[r]

    assert pm.filed_check(lk, price) == [
        "S0 2016-01-01 to 2016-03-31: 1 days, lowest +1.0% and highest +0.0% from the filed ones",
        "S1 2016-06-30: last price before the cut +50.0% from the filed close",
        "S2 2017-01-01 to 2017-01-31: no prices"]


def test_the_minute_files_give_the_same_marks(tmp_path, monkeypatch) -> None:
    from lab.vp import events, store

    minute = np.array([560, 570, 574, 575, 700, 949, 950])
    price = np.arange(100.0, 107.0)
    bars = events.Bars(minute, price, price, price, price, price, price)
    monkeypatch.setattr(store, "manifests", lambda folder: [store.Day("2019-01-03", 570, 960, {"S0": 7}, "", Path("x"))])
    monkeypatch.setattr(store, "read_day", lambda day: {"S0": bars})
    lk = lake(["2019-01-02", "2019-01-03"], [[100, 100], [100, 100]])
    a = pm.file_price(lk, tmp_path)(1, np.array([0, 1]))
    assert a[0, 0] == 102 and a[0, 1] == 103 and a[0, 26] == 104 and a[0, 75] == 105 and np.isfinite(a[0]).sum() == 4
    assert np.isnan(a[1]).all()


# ---------------------------------------------------------------------------
# The store's marks

from test_lab_bars import BATCH, INTRADAY_DDL, U_AAA, dbs, needs_db  # noqa: F401


@needs_db
def test_marks_end_at_the_cut_and_at_the_seal(dbs, monkeypatch, tmp_path) -> None:  # noqa: F811
    import psycopg

    _, store_url = dbs
    with psycopg.connect(store_url, autocommit=True) as c:
        with pytest.raises(lb.NotHeldError):
            mk.read_marks(c, "research", [1], "2024-12-30", "2024-12-31")
        c.execute(INTRADAY_DDL)
        sid = c.execute("select instrument_id from store.instrument where symbol = 'AAA'").fetchone()[0]
        tag = "'alpaca', 'sip', now(), %s"
        bars = (("14:29", 1), ("14:30", 2), ("14:34", 3), ("14:35", 4), ("20:49", 5), ("20:50", 6), ("21:30", 7))  # 09:29 to 16:30 New York
        for at, px in bars:
            c.execute(f"insert into store.bar_1m_raw (instrument_id, ts, o, h, l, c, v, vendor, feed, fetched_at, batch_id) values (%s, %s, 1, 1, 1, %s, 1, {tag})",
                      (sid, f"2024-12-31T{at}:00Z", px, BATCH))
        c.execute(f"insert into store.bar_1m_raw (instrument_id, ts, o, h, l, c, v, vendor, feed, fetched_at, batch_id) values (%s, '2024-07-02T13:32Z', 1, 1, 1, 9, 1, {tag})",
                  (sid, BATCH))  # 09:32 in summer time
        c.execute(f"insert into store.intraday_progress values ('bar_1m', %s, '2024-12-01', '2024-12-31', 7, 1, {tag})", (sid, BATCH))
        got = mk.read_marks(c, "research", [sid], "2024-12-02", "2024-12-31")
        a = got.days["2024-12-31"][sid]
        assert len(a) == N and (a[0], a[1], a[75]) == (3, 4, 5) and np.isfinite(a).sum() == 3
        assert got.not_held == []
        with pytest.raises(lb.SealedError):
            mk.read_marks(c, "research", [sid], "2024-12-30", "2025-01-02")
        summer = mk.read_marks(c, "research", [sid], "2024-07-01", "2024-07-31")
        assert summer.days["2024-07-02"][sid][0] == 9 and summer.not_held == [(sid, "2024-07")]
        source = lb.MarketStoreSource(c, lb.Rounding())
        parts, missing = mk.resolve(source, [lb.Ref(U_AAA, "AAA"), lb.Ref("00000000-0000-0000-0000-0000000000ff", "GONE")])
        assert parts == {U_AAA: [(sid, None)]} and missing == ["GONE"]
    # The same through the settings, two months side by side.
    monkeypatch.setenv("TM_LAB_BARS_SETTINGS", str(tmp_path / "none.json"))
    monkeypatch.setenv("TM_MARKET_STORE_DSN", store_url)
    both = pm.read_all([sid], "2024-11-01", "2024-12-31", 2)
    assert both.days["2024-12-31"][sid][75] == 5 and both.not_held == [(sid, "2024-11")]


def test_a_member_is_read_under_the_ticker_of_the_day() -> None:
    parts = [(1, "2017-06-19"), (2, None)]
    assert [mk.on_day(parts, x) for x in ("2017-06-16", "2017-06-19")] == [1, 2]
    assert mk.month_ends("2016-01-04", "2016-03-02") == [("2016-01-04", "2016-01-31"), ("2016-02-01", "2016-02-29"), ("2016-03-01", "2016-03-02")]
