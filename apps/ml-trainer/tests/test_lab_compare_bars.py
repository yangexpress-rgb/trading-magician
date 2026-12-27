"""A discovery run's inputs across a change of bars (N896; docs/tolerances.md, amendment of 2026-12-26)."""

from __future__ import annotations

import datetime as dt
import os
import secrets
import subprocess
import sys

import numpy as np
import psycopg
import pytest

from lab import compare_bars as cb

URL = os.environ.get("ML_TEST_DATABASE_URL")
needs_db = pytest.mark.skipif(not URL, reason="ML_TEST_DATABASE_URL is not set")
A, B, SPY = (f"00000000-0000-4000-8000-00000000000{i}" for i in (1, 2, 9))
DAYS = ["2023-03-01", "2023-03-02", "2023-03-03"]
DDL = """
create schema lab; create schema companion;
create table companion.instrument (id uuid, symbol text);
create table lab.context_symbol (instrument_id uuid, symbol text);
create table lab.membership (group_id text, instrument_id uuid, from_date date, to_date date);
create table lab.column_manifest (version int, idx int, key text, kind text);
create table lab.feature (instrument_id uuid, bar_size text, version int, day date, v real[]);
create table lab.feature_rank (like lab.feature);
create table lab.market (bar_size text, version int, day date, v real[]);
create table lab.label (run_id text, instrument_id uuid, day date, exit_day date, ret float8, win boolean);
create table lab.bar_prior (instrument_id uuid, bar_size text, day date, cause text, before float8[], after float8[]);
"""


def test_a_difference_is_judged_by_t3() -> None:
    a = np.array([1.0, 1.0, 0.0, np.nan, np.nan, 5.0], dtype=np.float32)
    b = np.array([1.0005, 1.01, 5e-7, np.nan, 1.0, 5.0], dtype=np.float32)
    beyond, off = cb.differ(a, b)
    assert beyond.tolist() == [False, True, False, False, True, False]
    assert off.tolist() == [True, True, True, False, True, False]


def test_the_shortfall_may_be_the_stores_corrections_but_nothing_else() -> None:
    assert cb.verdict("values", 1000, 1, {"unexplained": 1, "other": 0}, 0.999)["passed"]
    assert cb.verdict("values", 1000, 9, {"unexplained": 0, "other": 0, "volume": 9}, 0.999) | {"line": ""} == {"passed": True, "met": False, "share": 0.991, "line": ""}
    assert not cb.verdict("values", 1000, 9, {"unexplained": 0, "other": 1}, 0.999)["passed"]
    stopped = cb.verdict("values", 1000, 9, {"unexplained": 2, "other": 0}, 0.999)
    assert not stopped["passed"] and "corrections: 2," in stopped["line"]


def test_a_days_ranks_are_the_companions() -> None:
    x = np.array([[3.0, 1.0], [1.0, np.nan], [3.0, 2.0], [np.nan, np.nan], [2.0, np.nan]], dtype=np.float32)
    got = cb.day_ranks(x, least=3)
    # Lowest 0, highest 1, ties at their mean place; two values are too few to rank.
    assert got[:, 0].tolist()[:3] + [got[4, 0]] == [np.float32(2.5 / 3), 0.0, np.float32(2.5 / 3), np.float32(1 / 3)]
    assert np.isnan(got[3, 0]) and np.isnan(got[:, 1]).all()


def test_trials_are_matched_by_rule_not_by_place() -> None:
    a = [(1, 2020, 0, "x >= q0.9", [1.0], {"n": 5}, {"n": 2}), (2, 2020, 0, "y >= q0.9", [2.0], {"n": 5}, {"n": 2})]
    moved = [(7, 2020, 0, "y >= q0.9", [2.0], {"n": 5}, {"n": 2}), (8, 2020, 0, "x >= q0.9", [1.5], {"n": 5}, {"n": 2})]
    assert cb.trials_same(a, a) == 2 and cb.trials_same(a, moved) == 1


def test_it_runs_as_a_command() -> None:
    run = subprocess.run([sys.executable, "-m", "lab.compare_bars", "--run-id", "r"], capture_output=True, text=True, env={**os.environ, "TM_COMPARE_OLD": "", "TM_COMPARE_NEW": ""})
    assert run.returncode == 2 and "--old and --new are needed" in run.stderr


@needs_db
def test_differences_are_put_down_to_the_bars_they_rest_on() -> None:
    names = [f"tm_cmpbars_{secrets.token_hex(4)}" for _ in range(2)]
    head = URL.rsplit("/", 1)[0]
    with psycopg.connect(URL, autocommit=True) as owner:
        for n in names:
            owner.execute(f"create database {n}")
    try:
        with psycopg.connect(f"{head}/{names[0]}", autocommit=True) as old, psycopg.connect(f"{head}/{names[1]}", autocommit=True) as new:
            for c in (old, new):
                c.execute(DDL)
                c.execute("insert into companion.instrument values (%s, 'SPY')", (SPY,))
                for i in (A, B):
                    c.execute("insert into lab.membership values ('sp500', %s, '2016-01-04', null)", (i,))
                for k, (key, kind) in enumerate([("ret:1", "own"), ("rel_vol", "own"), ("xrank:rel_vol", "rank"), ("m:spy", "market")]):
                    c.execute("insert into lab.column_manifest values (%s, %s, %s, %s)", (cb.LIBRARY_VERSION, k, key, kind))
                for d in DAYS:
                    for i in (A, B):
                        c.execute("insert into lab.feature values (%s, '1d', %s, %s, '{0.5,2}')", (i, cb.LIBRARY_VERSION, d))
                        c.execute("insert into lab.feature_rank values (%s, '1d', %s, %s, '{0.5}')", (i, cb.LIBRARY_VERSION, d))
                        c.execute("insert into lab.label values ('r', %s, %s, '2023-03-10', 0.01, true)", (i, d))
                    c.execute("insert into lab.market values ('1d', %s, %s, '{3}')", (cb.LIBRARY_VERSION, d))
            same = cb.compare_features(old, new, DAYS[0], DAYS[-1])
            assert (same["rows"], same["values"], same["beyond"], same["different"]) == (6, 24, 0, 0)
            assert cb.compare_labels(old, new, "r", "r")["exact"]
            # A's volume of March 1 was corrected: its own value on March 2, and both ranks that day.
            new.execute("insert into lab.bar_prior values (%s, '1d', '2023-03-01', 'volume')", (A,))
            new.execute("update lab.feature set v = '{0.5,3}' where instrument_id = %s and day = '2023-03-02'", (A,))
            new.execute("update lab.feature_rank set v = '{0.7}' where day = '2023-03-02'")
            # B's return moved with nothing replaced, and so did SPY's context on March 3.
            new.execute("update lab.feature set v = '{0.6,2}' where instrument_id = %s and day = '2023-03-03'", (B,))
            new.execute("update lab.market set v = '{4}' where day = '2023-03-03'")
            got = cb.compare_features(old, new, DAYS[0], DAYS[-1])
            assert got["by_cause"] == {"company": 0, "members": 0, "other": 0, "volume": 3, "readjustment": 0, "unexplained": 3}
            assert got["beyond"] == 6 and got["columns"] == {"ret:1": 1, "rel_vol": 1, "xrank:rel_vol": 2, "m:spy": 2}
            # A volume correction does not explain a return.
            new.execute("update lab.feature set v = '{0.7,3}' where instrument_id = %s and day = '2023-03-02'", (A,))
            assert cb.compare_features(old, new, DAYS[0], DAYS[-1])["by_cause"]["unexplained"] == 4
            # Another member list: B out from March 3 on moves A's rank of that day, and every rank is worked out again.
            new.execute("create table lab.pattern_membership (like lab.membership)")
            new.execute("insert into lab.pattern_membership values ('sp500', %s, '2016-01-04', null), ('sp500', %s, '2016-01-04', '2023-03-03')", (A, B))
            new.execute("update lab.feature_rank set v = '{0.9}' where day = '2023-03-03'")
            listed = cb.compare_features(old, new, DAYS[0], DAYS[-1])
            assert (listed["same_list"], listed["only_old"], listed["only_new"], listed["by_cause"]["members"]) == (False, 1, 0, 1)
            # Two members are too few to rank, so every stored rank is another than its day gives.
            assert (listed["ranks_checked"], listed["ranks_wrong"]) == (5, 5)
            new.execute("update lab.feature_rank set v = '{NaN}'")
            assert cb.compare_features(old, new, DAYS[0], DAYS[-1])["ranks_wrong"] == 0
            new.execute("drop table lab.pattern_membership")
            # A label rests on the bars up to its exit.
            new.execute("insert into lab.bar_prior values (%s, '1d', '2023-03-09', 'other')", (B,))
            new.execute("update lab.label set win = false where instrument_id = %s and day = '2023-03-01'", (B,))
            new.execute("update lab.label set ret = 0.5 where day = '2023-03-02'")
            labels = cb.compare_labels(old, new, "r", "r")
            assert (labels["labels"], labels["differ"], labels["returns_beyond"]) == (6, 1, 2)
            assert labels["by_cause"]["other"] == 1 and labels["by_cause"]["unexplained"] == 0
            # A company's corrected history covers its other price changes.
            both = cb.Corrections([(A, dt.date(2023, 3, 1), "other", False, False), (A, dt.date(2020, 3, 1), "company", False, True)])
            day = np.array([dt.date(2023, 3, 1).toordinal()])
            assert cb.CAUSES[both.between(A, day, day)[0]] == "company"
            # An RSI remembers bars from before a year's reach: a corrected company's reach it, another cause's don't.
            late = day + 3000
            assert both.between(A, late - cb.REACH_DAYS, late)[0] == cb.UNEXPLAINED
            assert cb.CAUSES[both.between(A, late - cb.REACH_DAYS, late, company_since=0)[0]] == "company"
            assert cb.Corrections([(A, dt.date(2023, 3, 1), "volume", True, False)]).between(A, day, day)[0] == cb.UNEXPLAINED
            # A bar with a high and a volume corrected: what reads volume rests on the volume, the rest on the price.
            mixed = cb.Corrections([(A, dt.date(2023, 3, 1), "other", True, False)])
            assert [cb.CAUSES[mixed.between(A, day, day, volume=v)[0]] for v in (False, True)] == ["other", "volume"]
            high = cb.Corrections([(A, dt.date(2023, 3, 1), "other", False, False)])
            assert high.between(A, day, day, volume=True)[0] == cb.UNEXPLAINED
            closed = cb.Corrections([(A, dt.date(2023, 3, 1), "other", True, True)])
            assert cb.CAUSES[closed.between(A, day, day, volume=True)[0]] == "other"
    finally:
        with psycopg.connect(URL, autocommit=True) as owner:
            for n in names:
                owner.execute(f"drop database {n} with (force)")
