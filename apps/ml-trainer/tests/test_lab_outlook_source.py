"""Which daily bars an outlook run reads (reading 69): the market store when its night update is
finished, else lab.bar with the reason; never both, never silently."""

from __future__ import annotations

import datetime as dt
import json
import os
import subprocess
import sys
from pathlib import Path

import psycopg
import pytest

from lab import outlook as ol
from lab import outlook_features as of
from lab import outlook_live as lv
from lab import outlook_source as src
from lab.bars.__main__ import main as bars_main
from tests.test_lab_bars import (
    DAYS,
    SPLIT,
    U_AAA,
    U_TLT_LAB,

    dbs,  # noqa: F401 - the two throwaway databases
    needs_db,
    store_close,
    write_settings,
)

PRIOR = DAYS[-1]
RUNS = """
create table lab.index_series (series text, day date, value float8, source text);
create table lab.premarket (day date, symbol text, pre_bars int, pre_last float8, close_0935 float8);
create table lab.share_count (instrument_id uuid, accession text, period_end date, available_from timestamptz, shares float8, share_check text);
create table lab.outlook_snapshot (day date, snapshot text, features jsonb, context jsonb, push jsonb);
"""


def night(store_url: str, to: str = PRIOR, status: str = "done", **detail: str) -> None:
    with psycopg.connect(store_url, autocommit=True) as c:
        c.execute("insert into store.store_version (kind, status, detail) values ('update', %s, %s)", (status, json.dumps({"to": to} | detail)))


@pytest.fixture()
def run(dbs, tmp_path, monkeypatch):  # noqa: F811
    """The outlook's switch on the store, whose night update is finished; AAA is the member priced."""
    lab_url, store_url = dbs
    write_settings(tmp_path, monkeypatch, store_url, outlook_bar_source="market_store")
    # Whole, password included: a connection's own ``info.dsn`` leaves that out.
    monkeypatch.setenv("DATABASE_URL", lab_url)
    with psycopg.connect(lab_url, autocommit=True) as conn:
        conn.execute(RUNS)
        yield conn, store_url


def closes(rows, day: str) -> dict[str, float]:
    return {r[0]: r[2] for r in rows if str(r[1]) == day}


@needs_db
def test_a_finished_night_is_read_once_for_the_whole_run(run) -> None:
    conn, store_url = run
    night(store_url)
    daily = src.choose(conn, PRIOR)
    assert daily.meta == {"wanted": "market_store", "source": "market_store", "version": 2, "through": PRIOR}
    ids = src.member_ids(conn)
    with src.reading(daily):
        # The store changes, or stops, after that: the run does not see it.
        with psycopg.connect(store_url, autocommit=True) as c:
            c.execute("update store.bar_1d_adj set c = c * 2")
        rows = ol.outlook_bars(conn, ids, ("day", "close"), PRIOR)
        assert closes(rows, "2024-12-20")[U_AAA] == store_close("2024-12-20")
        assert {(s, str(d)): c for s, d, c in of.context_closes(conn)}[("TLT", "2024-12-20")] == store_close("2024-12-20")
        lake = ol.load_lake(conn, PRIOR, next_day=dt.date(2025, 1, 8))
        assert str(lake.dates[-2]) == PRIOR and lake.C[lake.symbol.index("AAA"), 0] == store_close("2024-12-20")
        with pytest.raises(ValueError, match="through 2025-01-07"):
            ol.outlook_bars(conn, ids, ("day", "close"), "2025-01-06")
    assert src.current() is None


@needs_db
@pytest.mark.parametrize(
    ("state", "reason"),
    [
        ({}, "has finished none yet"),
        # What ``data_through`` of version 1 says is not asked: any fetch writes it.
        ({"to": "2025-01-06"}, "its newest finished one reaches 2025-01-06"),
        ({"status": "failed"}, "has finished none yet"),
        ({"dataset": "option_chains"}, "has finished none yet"),
    ],
)
def test_without_the_prior_sessions_night_update_the_run_reads_lab_bar_and_says_why(run, state, reason) -> None:
    conn, store_url = run
    if state:
        night(store_url, **state)
    daily = src.choose(conn, PRIOR)
    assert daily.source == "lab" and daily.meta["wanted"] == "market_store" and daily.meta["source"] == "lab"
    assert reason in daily.meta["reason"] and PRIOR in daily.meta["reason"]
    with src.reading(daily):
        # lab.bar has no 2025-01-06 dividend yet: its close is not the store's.
        rows = ol.outlook_bars(conn, [U_AAA], ("day", "close"), PRIOR)
        assert closes(rows, "2024-12-20")[U_AAA] != store_close("2024-12-20")
        assert {r[0] for r in of.context_closes(conn)} == {"TLT"}


@needs_db
def test_a_store_being_written_a_missing_bar_and_a_stopped_store_send_the_run_to_lab_bar(run, tmp_path, monkeypatch) -> None:
    conn, store_url = run
    night(store_url)
    night(store_url, status="running", dataset="intraday")
    assert src.choose(conn, PRIOR).source == "market_store"  # minute bars touch no daily one
    night(store_url, status="running", dataset="option-files")
    assert src.choose(conn, PRIOR).source == "market_store"  # `load-option-files` neither
    night(store_url, status="running", dataset="on-demand")
    assert "is being written (version 5, on-demand)" in src.choose(conn, PRIOR).meta["reason"]
    with psycopg.connect(store_url, autocommit=True) as c:
        c.execute("update store.store_version set started_at = now() - interval '13 hours' where version = 5")
        assert src.choose(conn, PRIOR).source == "market_store"  # a run that was killed
        for table in ("bar_1d_adj", "bar_1d_raw"):
            c.execute(f"delete from store.{table} where day = %s and symbol = 'AAA'", (PRIOR,))
    assert f"no bar for {PRIOR} of 1 member(s) the companion has one of: AAA" in src.choose(conn, PRIOR).meta["reason"]
    # A later company's bars under a former member's ticker, which the store ends, are no reason.
    conn.execute("update lab.membership set to_date = '2025-01-06' where symbol = 'AAA'")
    assert src.choose(conn, PRIOR).source == "market_store"
    write_settings(tmp_path, monkeypatch, "postgresql://nobody@127.0.0.1:1/none", outlook_bar_source="market_store")
    assert "could not be read: OperationalError" in src.choose(conn, PRIOR).meta["reason"]
    Path(os.environ["TM_LAB_BARS_SETTINGS"]).write_text("{")
    assert "settings could not be used" in src.choose(conn, PRIOR).meta["reason"]


@needs_db
def test_with_the_switch_on_lab_bar_a_run_is_as_it_always_was(run, tmp_path, monkeypatch) -> None:
    conn, store_url = run
    write_settings(tmp_path, monkeypatch, store_url, bar_source="market_store")
    assert src.choose(conn, PRIOR) is src.LAB and src.LAB.meta is None


@needs_db
def test_a_snapshot_is_reconciled_on_the_source_it_was_made_on(run, tmp_path, monkeypatch) -> None:
    conn, store_url = run
    made = {"wanted": "market_store", "source": "market_store", "version": 2, "through": PRIOR}
    with pytest.raises(lv.NotReady, match="made on the market store's bars, which cannot be read now"):
        src.again(conn, made, PRIOR)
    night(store_url)
    assert src.again(conn, made, PRIOR).source == "market_store"
    assert src.again(conn, {"wanted": "market_store", "source": "lab", "reason": "x"}, PRIOR) is src.LAB
    write_settings(tmp_path, monkeypatch, store_url)  # switched back since
    assert src.again(conn, made, PRIOR).source == "market_store" and src.again(conn, None, PRIOR) is src.LAB


@needs_db
def test_the_outcome_run_reads_lab_bar_whatever_the_switch_says(run, tmp_path, monkeypatch) -> None:
    conn, store_url = run
    night(store_url)
    seen = {}
    monkeypatch.setattr(lv, "outcome", lambda lake, *_a, **_k: seen.update(c=lake.C[lake.symbol.index("AAA"), 0]) or {"ready": True})
    assert lv.main(["outcome", "--home", str(tmp_path), "--day", PRIOR, "--prior", DAYS[-2], "--out", str(tmp_path / "o.json")]) == 0
    assert seen["c"] == 100.125 * 0.5 != store_close(DAYS[0]) and DAYS[0] < SPLIT


@needs_db
def test_the_outlooks_switch_is_its_own_and_takes_an_instrument_accepted_by_name(run, tmp_path, monkeypatch, capsys) -> None:
    conn, store_url = run
    write_settings(tmp_path, monkeypatch, store_url)
    path = Path(os.environ["TM_LAB_BARS_SETTINGS"])
    with psycopg.connect(store_url, autocommit=True) as c:  # the lab's bars are without the last dividend
        c.execute("update store.bar_1d_adj a set o = b.o, h = b.h, l = b.l, c = b.c from store.bar_1d_adj b "
                  "where a.adjustment = 'all' and b.adjustment = 'split' and a.instrument_id = b.instrument_id and a.day = b.day")
        for u in conn.execute("select instrument_id::text from lab.former_member").fetchall():
            for d in DAYS:
                conn.execute("insert into lab.bar select %s, '1d', %s, b, b, b, b, 1, b, 1 from (select %s::float8 as b) x", (u[0], d, store_close(d, "split")))
        assert bars_main(["switch", "store", "--outlook"]) == 0
        said = capsys.readouterr().out
        assert "3 instruments" in said and "The outlook runs read the market store." in said
        assert json.loads(path.read_text()) == {"outlook_bar_source": "market_store"}  # the research readers' stays
        assert bars_main(["switch", "lab", "--outlook"]) == 0 and json.loads(path.read_text())["outlook_bar_source"] == "lab"
        c.execute("update store.bar_1d_adj set c = c * 1.03 where symbol = 'TLT' and adjustment = 'all' and day < '2024-12-26'")
        assert bars_main(["switch", "store", "--outlook"]) == 3
        assert bars_main(["switch", "store", "--outlook", "--accept-days", "TLT:2"]) == 3
        capsys.readouterr()
        assert bars_main(["switch", "store", "--outlook", "--accept-days", "TLT:3"]) == 0
        assert "TLT: 3 days beyond tolerance, 0 only in lab.bar, 0 only in the store (at most 3 accepted)" in capsys.readouterr().out
    assert U_TLT_LAB in src.context_ids(conn)


@needs_db
def test_started_as_the_companion_starts_it_an_unreadable_pointer_gives_the_reason(run, tmp_path) -> None:
    """``python -m lab.outlook_live`` is ``__main__``: the NotReady of the modules it calls is caught too."""
    conn, _ = run
    (tmp_path / "lab" / "ml" / "outlook").mkdir(parents=True)
    (tmp_path / "lab" / "ml" / "outlook" / "inputs.json").write_text("{broken")
    out = tmp_path / "o.json"
    r = subprocess.run(
        [sys.executable, "-m", "lab.outlook_live", "snapshot", "--home", str(tmp_path), "--day", "2025-01-08", "--prior", PRIOR, "--snapshot", "preopen", "--out", str(out)],
        cwd=Path(__file__).parent.parent, capture_output=True, text=True, check=False,
    )
    assert r.returncode == lv.NOT_READY, r.stderr
    said = json.loads(out.read_text())
    assert said["ready"] is False and said["reason"].startswith("inputs.json cannot be read")


def test_two_trials_on_different_sources_are_compared_and_the_sources_named() -> None:
    from lab.outlook_compare import compare

    one = {"ready": True, "p": 0.51}
    two = {"ready": True, "p": 0.512, "bars": {"wanted": "market_store", "source": "market_store", "version": 38, "through": "2026-12-24"}}
    r = compare(one, two)
    assert r["passed"] and not r["exact"] and r["sources"] == ["lab.bar", "market store version 38"]
    back = compare(two, two | {"bars": {"wanted": "market_store", "source": "lab", "reason": "stopped"}})
    assert back["passed"] and back["sources"][1] == "lab.bar, not the store: stopped"
