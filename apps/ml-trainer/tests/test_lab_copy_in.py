"""The store's daily bars laid out for the companion (N896, ADR 0227), on two throwaway databases."""

from __future__ import annotations

import psycopg
import pytest

from lab import bars as lb
from lab.bars import adjust as ad
from lab.bars.copy_in import lay_out

from tests.test_lab_bars import AS_OF, U_AAA, U_OLD, U_SPY, U_TLT_LAB, dbs, needs_db  # noqa: F401

COPY_DDL = """
create table lab.bar_copy_in (instrument_id uuid, day date, open float8, high float8, low float8, close float8, volume float8,
  close_raw float8, volume_raw float8, primary key (instrument_id, day));
alter table lab.bar_state add column if not exists last_day date;
"""
GONE = "00000000-0000-4000-8000-0000000000ff"


@needs_db
def test_the_newest_finished_night_is_laid_out_once(dbs) -> None:  # noqa: F811
    lab_url, store_url = dbs
    with psycopg.connect(lab_url, autocommit=True) as lab, psycopg.connect(store_url, autocommit=True) as sc:
        lab.execute(COPY_DDL)
        lab.execute("delete from lab.bar_state")
        for i in (U_AAA, U_OLD, U_SPY, U_TLT_LAB, GONE):
            lab.execute("insert into lab.bar_state (instrument_id, bar_size, status, last_day) values (%s, '1d', 'ok', '2025-01-03')", (i,))
        store = lb.MarketStoreSource(sc, ad.Rounding(), AS_OF)
        # A backfill, or a back test's own fetch, is no night update.
        assert lay_out(lab, sc, store, 0) == {"nothing": "the store has no finished night update"}
        sc.execute("insert into store.store_version (kind, status, data_through) values ('update', 'done', '2024-12-31')")
        version = sc.execute("select max(version) from store.store_version").fetchone()[0]
        told = lay_out(lab, sc, store, 0)
        assert (told["version"], told["data_through"], told["instruments"], told["missing"]) == (version, "2024-12-31", 4, [GONE])
        # Row for row what the readers give, up to the night's last day.
        refs = [r for r in lb.lab_refs(lab, [U_AAA, U_OLD, U_SPY, U_TLT_LAB])]
        want = {(b.instrument_id, b.day): (b.open, b.close, b.volume, b.close_raw) for b in store._daily(refs, lb.LAB_FROM, "2024-12-31")[0]}
        got = {(i, d): (o, c, v, r) for i, d, o, c, v, r in lab.execute(
            "select instrument_id::text, day::text, open, close, volume, close_raw from lab.bar_copy_in").fetchall()}
        assert got == want and told["rows"] == len(want)
        assert lay_out(lab, sc, store, version) == {"nothing": f"the store's newest update is still {version}"}
        # A night still writing is waited for; one cut off hours ago is not.
        sc.execute("insert into store.store_version (kind) values ('update')")
        assert "still running" in lay_out(lab, sc, store, 0)["nothing"]
        sc.execute("update store.store_version set started_at = now() - interval '7 hours' where status = 'running'")
        assert lay_out(lab, sc, store, 0)["version"] == version


@needs_db
def test_a_company_only_the_corrected_list_names_comes_from_the_store(dbs) -> None:  # noqa: F811
    lab_url, store_url = dbs
    with psycopg.connect(lab_url, autocommit=True) as lab, psycopg.connect(store_url, autocommit=True) as sc:
        lab.execute(COPY_DDL)
        lab.execute("delete from lab.bar_state")
        lab.execute("insert into lab.bar_state (instrument_id, bar_size, status, last_day) values (%s, '1d', 'ok', '2025-01-03')", (U_SPY,))
        # AAA leaves the held list, so only the corrected one names it.
        assert lab.execute("delete from lab.membership where instrument_id = %s returning 1", (U_AAA,)).fetchall()
        lab.execute("create schema companion")
        lab.execute("create table companion.membership_corrected (group_id text, symbol text, instrument_id uuid, from_date date, to_date date)")
        lab.execute("insert into companion.membership_corrected values ('sp500', 'AAA.2020', %s, '2016-01-04', '2024-06-03')", (U_AAA,))
        lab.execute("create table lab.pattern_membership (like companion.membership_corrected)")
        sc.execute("insert into store.store_version (kind, status, data_through) values ('update', 'done', '2024-12-31')")
        store = lb.MarketStoreSource(sc, ad.Rounding(), AS_OF)
        assert lay_out(lab, sc, store, 0)["instruments"] == 1
        lab.execute("insert into lab.pattern_membership select * from companion.membership_corrected")
        # A period over before the Lab's first day asks for nothing.
        lab.execute("insert into lab.pattern_membership values ('sp500', 'GONE', %s, '2001-01-02', '2015-12-31')", (GONE,))
        told = lay_out(lab, sc, store, 0)
        assert (told["instruments"], told["missing"]) == (2, [])
        assert lab.execute("select count(*) from lab.bar_copy_in where instrument_id = %s", (U_AAA,)).fetchone()[0] > 0
        ref = lb.lab_refs(lab, [U_AAA])[0]
        assert (ref.symbol, ref.member_from, ref.local) == ("AAA.2020", "2016-01-04", False)


def test_the_last_line_is_all_the_companion_reads() -> None:
    from lab.bars import copy_in

    with pytest.raises(SystemExit):
        copy_in.main(["--after", "x"])
