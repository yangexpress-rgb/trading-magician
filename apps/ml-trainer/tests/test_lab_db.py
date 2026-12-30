"""Pattern Lab engine against a local store laid out like the ML host's (N747).

Builds schema `lab` and `companion.membership_period` in a throwaway database,
then runs `python -m lab` end to end: members only, features, ranks and market
columns in manifest order, unpriced member-days counted, the ledger kept and
the result written. Needs ML_TEST_DATABASE_URL; skipped without it.
"""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import sys
from pathlib import Path

import numpy as np
import psycopg
import pytest

from lab import db as lab_db

URL = os.environ.get("ML_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="ML_TEST_DATABASE_URL is not set")
ROOT = Path(__file__).resolve().parents[1]

DDL = """
create schema lab;
create schema companion;
create table lab.run (id text primary key, run_no int not null, spec jsonb not null, status text not null);
create table lab.column_manifest (version int, idx int, key text, kind text, family text, params jsonb, app jsonb, label text);
create table lab.feature (instrument_id uuid, bar_size text, version int, day date, v real[]);
create table lab.feature_rank (instrument_id uuid, bar_size text, version int, day date, v real[]);
create table lab.market (bar_size text, version int, day date, v real[]);
create table lab.bar (instrument_id uuid, bar_size text, day date, close double precision);
create table lab.label (run_id text, instrument_id uuid, day date, exit_day date, ret double precision, win boolean, reason text);
create table companion.membership_period (group_id text, instrument_id uuid, symbol text, from_date date, to_date date);
create table lab.former_member (symbol text primary key, instrument_id uuid, status text);
create view lab.membership as
  select p.group_id, p.symbol, coalesce(p.instrument_id, f.instrument_id) as instrument_id, p.from_date, p.to_date
    from companion.membership_period p
    left join lab.former_member f on p.instrument_id is null and f.symbol = p.symbol and f.status = 'verified';
create view lab.pattern_membership as select * from lab.membership;
"""


@pytest.fixture()
def store_url():
    assert URL
    name = f"tm_labtest_{secrets.token_hex(4)}"
    with psycopg.connect(URL, autocommit=True) as owner:
        owner.execute(f"create database {name}")
    head, tail = URL.rsplit("/", 1)
    url = f"{head}/{name}"
    yield url
    with psycopg.connect(URL, autocommit=True) as owner:
        owner.execute(f"drop database {name} with (force)")


def uid(i: int) -> str:
    return f"00000000-0000-4000-8000-{i:012d}"


def test_runs_end_to_end(store_url: str, tmp_path: Path):
    rng = np.random.default_rng(5)
    days = [str(d) for d in np.arange(np.datetime64("2016-01-04"), np.datetime64("2018-12-31")) if np.is_busday(d)]
    spec = {
        "id": "run-1", "runNo": 1, "seed": 3, "trialCap": 600, "maxConditions": 2,
        "objective": {"searchFrom": "2016-01-04", "searchTo": "2018-12-31",
                      "win": {"kind": "triple_barrier", "targetPct": 6, "stopPct": 4, "sessions": 10}},
    }
    with psycopg.connect(store_url, autocommit=True) as c:
        c.execute(DDL)
        c.execute("insert into lab.run values ('run-1', 1, %s, 'running')", (json.dumps(spec),))
        for idx, (key, kind) in enumerate([("a", "own"), ("b", "own"), ("xrank:a", "rank"), ("mkt:SPY:a", "market")]):
            c.execute("insert into lab.column_manifest values (1, %s, %s, %s, 'f', '{}', null, %s)", (idx, key, kind, key))
        # Five priced stocks; stock 4 left the index at 2017-07-01; one unpriced member all along.
        for i in range(5):
            c.execute("insert into companion.membership_period values ('sp500', %s, %s, '2015-01-01', %s)",
                      (uid(i), f"S{i}", "2017-07-01" if i == 4 else None))
        c.execute("insert into companion.membership_period values ('sp500', null, 'GONE', '2015-01-01', null)")
        rows_f, rows_r, rows_l = [], [], []
        for i in range(5):
            for k, d in enumerate(days[:-11]):
                a, b = rng.normal(), rng.normal()
                ret = rng.normal(0, 0.03) + (0.03 if a > 0.8 else 0)
                rows_f.append((uid(i), "1d", 1, d, [a, None if k % 50 == 0 else b]))
                rows_r.append((uid(i), "1d", 1, d, [rng.random()]))
                rows_l.append(("run-1", uid(i), d, days[k + 11], ret, ret > 0.02, "time"))
        c.cursor().executemany("insert into lab.feature values (%s,%s,%s,%s,%s)", rows_f)
        c.cursor().executemany("insert into lab.feature_rank values (%s,%s,%s,%s,%s)", rows_r)
        c.cursor().executemany("insert into lab.label values (%s,%s,%s,%s,%s,%s,%s)", rows_l)
        c.cursor().executemany("insert into lab.market values ('1d', 1, %s, %s)", [(d, [0.5]) for d in days])
        # Bars for every member-day, except stock 3 before 2017 (a listing whose bars start late).
        c.cursor().executemany(
            "insert into lab.bar values (%s, '1d', %s, 1)",
            [(uid(i), d) for i in range(5) for d in days if not (i == 3 and d < "2017-01-01")],
        )

    out = tmp_path / "result.json"
    proc = subprocess.run(
        [sys.executable, "-m", "lab", "--run-id", "run-1", "--out", str(out)],
        cwd=ROOT, env={**os.environ, "DATABASE_URL": store_url}, capture_output=True, text=True, timeout=600,
    )
    assert proc.returncode == 0, proc.stderr
    lines = [json.loads(x) for x in proc.stdout.splitlines() if x.startswith("{")]
    assert {"preparing", "screening", "searching", "control", "validating", "reporting"} <= {x["stage"] for x in lines}
    result = json.loads(out.read_text())
    # Stock 4's rows after it left are not members; 2016 trains only, so folds are 2017 and 2018.
    assert result["folds"] == [2017, 2018]
    assert result["dataset"]["features"] == 4
    member_rows = 4 * (len(days) - 11) + sum(1 for d in days[:-11] if d < "2017-07-01")
    assert result["dataset"]["rows"] == member_rows
    # Unpriced member-days: GONE (no listing) on every label day, and stock 3 before its bars start.
    label_days = days[:-11]
    by_year = result["dataset"]["unpricedByYear"]
    assert by_year["2016"] == 2 * sum(1 for d in label_days if d < "2017-01-01")
    assert by_year["2017"] == sum(1 for d in label_days if d.startswith("2017"))
    assert len(result["fingerprint"]) == 16
    assert result["candidates"] and result["candidates"][0]["atoms"][0]["column"] in {"a", "b", "xrank:a", "mkt:SPY:a"}
    with psycopg.connect(store_url) as c:
        n, ctrl = c.execute("select count(*), count(*) filter (where control) from lab.trial where run_id = 'run-1'").fetchone()
    assert n == result["trials"]["total"] and ctrl == result["trials"]["control"] > 0


    # Repeated as a benchmark (N807): the same inputs and result, its trials in a ledger of their own.
    with psycopg.connect(store_url, autocommit=True) as c:
        repeat = {**spec, "id": "run-2", "runNo": 2, "seed": 99, "benchmarkOf": {"id": "run-1", "runNo": 1}}
        c.execute("insert into lab.run values ('run-2', 2, %s, 'running')", (json.dumps(repeat),))
        labels = c.execute("select count(*) from lab.label").fetchone()
    again = tmp_path / "benchmark.json"
    proc = subprocess.run(
        [sys.executable, "-m", "lab", "--run-id", "run-2", "--out", str(again)],
        cwd=ROOT, env={**os.environ, "DATABASE_URL": store_url}, capture_output=True, text=True, timeout=600,
    )
    assert proc.returncode == 0, proc.stderr
    second = json.loads(again.read_text())
    assert second["runId"] == "run-2" and second["seed"] == 3
    apart = {"runId", "seconds"}
    assert {k: v for k, v in second.items() if k not in apart} == {k: v for k, v in result.items() if k not in apart}
    with psycopg.connect(store_url) as c:
        assert c.execute("select count(*) from lab.label").fetchone() == labels
        assert c.execute("select distinct run_id from lab.trial").fetchall() == [("run-1",)]
        differ = """select count(*) from
            (select trial_no, fold, control, rule, levels, train, test from lab.trial where run_id = 'run-1') a
            full join (select trial_no, fold, control, rule, levels, train, test
                         from lab.benchmark_trial where run_id = 'run-2') b using (trial_no)
            where (a.fold, a.control, a.rule, a.levels, a.train, a.test)
                  is distinct from (b.fold, b.control, b.rule, b.levels, b.train, b.test)"""
        assert c.execute(differ).fetchone() == (0,)
        assert c.execute("select count(*) from lab.benchmark_trial").fetchone() == (n,)


def test_an_unfinished_store_holds_a_lockbox_and_a_run_only_without_ranks(store_url: str, tmp_path: Path):
    """While features or ranks are being worked out again a lockbox ends with the wait code (N842);
    a run reads on (N949) unless no ranks are stored at all."""
    spec = {"id": "run-1", "objective": {"searchFrom": "2016-01-04", "searchTo": "2018-12-31"}}
    go = [sys.executable, "-m", "lab", "--run-id", "run-1", "--out", str(tmp_path / "r.json")]
    env = {**os.environ, "DATABASE_URL": store_url}
    lockbox = ("--lockbox", json.dumps({"from": "2025-01-02", "to": "2025-03-01", "atoms": []}))

    def run(*more: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run([*go, *more], cwd=ROOT, env=env, capture_output=True, text=True)

    def reads_on(r: subprocess.CompletedProcess[str]) -> bool:
        # It read on, and stops only because this store has no labels.
        return r.returncode == 1 and "No labelled member rows" in r.stderr

    with psycopg.connect(store_url, autocommit=True) as c:
        c.execute(DDL)
        c.execute("insert into lab.run values ('run-1', 1, %s, 'running')", (json.dumps(spec),))
        c.execute("create table lab.bar_state (instrument_id uuid, bar_size text, features_stale boolean)")
        c.execute("create table lab.rank_state (bar_size text, version int, members text)")
        c.execute("insert into lab.bar_state values (%s, '1d', true)", (uid(1),))
        c.execute("insert into lab.rank_state values ('1d', 1, 'm')")
        marked = run(*lockbox)
        assert marked.returncode == 75, marked.stderr
        assert "features are being worked out again" in marked.stdout
        unranked = run()
        assert unranked.returncode == 75 and "ranks are being worked out again" in unranked.stdout
        c.execute("insert into lab.feature_rank values (%s, '1d', 1, '2016-01-04', '{1}')", (uid(1),))
        assert reads_on(run())
        c.execute("update lab.bar_state set features_stale = false")
        c.execute("delete from lab.rank_state")
        assert run(*lockbox).returncode == 75
        assert reads_on(run())
        # Corrected last days (N854), in a store whose schema has those marks.
        c.execute("insert into lab.rank_state values ('1d', 1, 'm')")
        c.execute("alter table lab.bar_state add column features_from date")
        c.execute("alter table lab.rank_state add column redo_from date")
        for table, column in (("bar_state", "features_from"), ("rank_state", "redo_from")):
            c.execute(f"update lab.{table} set {column} = '2026-12-22'")
            corrected = run(*lockbox)
            assert corrected.returncode == 75 and "being worked out again" in corrected.stdout
            assert reads_on(run())
            c.execute(f"update lab.{table} set {column} = null")
        assert reads_on(run())


def test_a_run_during_an_update_leaves_out_the_newest_day_and_corrected_days(store_url: str):
    """N949: the newest day goes, and a stock's days from its first real correction; a stock that
    is only re-adjusted is read as it stands."""
    days = ["2016-01-04", "2016-01-05", "2016-01-06", "2016-01-07"]
    with psycopg.connect(store_url, autocommit=True) as c:
        c.execute(DDL)
        c.execute("insert into lab.column_manifest values (1, 0, 'x', 'own', 'f', '{}', '{}', 'x')")
        c.execute(
            "create table lab.bar_state (instrument_id uuid, bar_size text, features_stale boolean,"
            " features_from date, changed_from date)"
        )
        c.execute("create table lab.rank_state (bar_size text, version int, members text, redo_from date)")
        c.execute("insert into lab.rank_state values ('1d', 1, 'm', null)")
        for i in (1, 2):
            c.execute(
                "insert into companion.membership_period values ('sp500', %s, %s, '2000-01-01', null)",
                (uid(i), f"S{i}"),
            )
            for d in days:
                c.execute("insert into lab.feature values (%s, '1d', 1, %s, '{1}')", (uid(i), d))
                c.execute("insert into lab.feature_rank values (%s, '1d', 1, %s, '{1}')", (uid(i), d))
                c.execute(
                    "insert into lab.label values ('r', %s, %s, %s, 0.01, true, 'x')", (uid(i), d, d)
                )
        # Stock 1 only re-adjusted (stale); stock 2 corrected from the 5th.
        c.execute("insert into lab.bar_state values (%s, '1d', true, null, null)", (uid(1),))
        c.execute("insert into lab.bar_state values (%s, '1d', false, '2016-01-05', '2016-01-05')", (uid(2),))
        with lab_db.finished_store(c, during_update=True) as during:
            assert during == lab_db.DuringUpdate(before="2016-01-07", skip=((uid(2), "2016-01-05"),))
            ds = lab_db.load_dataset(c, "r", "2016-01-01", "2016-12-31", during)
        assert ds.days == days[:3]
        assert len(ds.day) == 4  # stock 1 on three days, stock 2 on the 4th only
        with lab_db.finished_store(c, during_update=True) as during:
            full = lab_db.load_dataset(c, "r", "2016-01-01", "2016-12-31")
        assert len(full.day) == 8
        c.execute("update lab.bar_state set features_stale = false, features_from = null, changed_from = null")
        with lab_db.finished_store(c, during_update=True) as during:
            assert during is None


def test_everything_is_read_from_one_view(store_url: str):
    """What the companion commits while a run reads is not seen halfway through (N842)."""
    with psycopg.connect(store_url, autocommit=True) as c, psycopg.connect(store_url, autocommit=True) as other:
        c.execute(DDL)
        c.execute("insert into lab.market values ('1d', 1, '2016-01-04', '{1}')")
        with lab_db.finished_store(c):
            before = c.execute("select v from lab.market").fetchone()
            other.execute("update lab.market set v = '{2}'")
            assert c.execute("select v from lab.market").fetchone() == before
            with pytest.raises(psycopg.errors.ReadOnlySqlTransaction), c.transaction():
                c.execute("delete from lab.market")
        assert c.execute("select v from lab.market").fetchone() == ([2.0],)
