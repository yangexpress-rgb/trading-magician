"""Labels whose window crosses a gap of more than 20 sessions in the bars are empty (spec §9)."""

from __future__ import annotations

import json
import math
import os
import secrets
import uuid
from datetime import date, timedelta

import numpy as np
import psycopg
import pytest

from lab import features, label_gaps
from lab.label_gaps import Gap, crosses, missed_sessions

URL = os.environ.get("ML_TEST_DATABASE_URL")


def weekdays(first: str, n: int) -> list[str]:
    out, d = [], date.fromisoformat(first)
    while len(out) < n:
        if d.weekday() < 5:
            out.append(str(d))
        d += timedelta(days=1)
    return out


def test_missed_sessions_counts_strictly_between():
    s = weekdays("2020-01-01", 40)
    assert missed_sessions(s, s[3], s[4]) == 0
    assert missed_sessions(s, s[3], s[24]) == 20
    assert missed_sessions(s, s[3], s[25]) == 21


def test_a_window_crosses_only_from_before_the_gap_to_past_it():
    gap = [Gap("a", "A", "2020-01-10", "2020-06-01", 97)]
    days = ["2020-01-03", "2020-01-10", "2020-01-10", "2020-06-01", "2020-01-10"]
    ends = ["2020-01-10", "2020-06-05", "2020-06-01", "2020-06-08", "2020-06-05"]
    assert crosses(["a", "a", "a", "a", "b"], days, ends, gap).tolist() == [False, True, True, False, False]


def test_label_rows_leave_an_empty_label_out_of_the_median():
    rows = [(f"i{k}", v, v, None, "2020-01-08", "2020-01-15") for k, v in enumerate([0.01, None, 0.02, 0.06])]
    part = features.label_rows("2020-01-01", rows, "sp500", {r[0] for r in rows}, {})
    assert part["y_fwd_ret_5_xs"][0] == pytest.approx(-0.01)  # median of 0.01, 0.02, 0.06
    assert math.isnan(part["y_fwd_ret_5"][1]) and math.isnan(part["y_fwd_ret_5_xs"][1])
    assert math.isnan(part["y_fwd_ret_10"][1])
    # A day with every label is as before.
    rows[1] = ("i1", 0.5, 0.5, None, "2020-01-08", "2020-01-15")
    full = features.label_rows("2020-01-01", rows, "sp500", {r[0] for r in rows}, {})
    assert full["y_fwd_ret_5_xs"][0] == 0.01 - float(np.median([0.01, 0.5, 0.02, 0.06]))


DDL = """
create schema lab;
create table lab.bar (instrument_id uuid, bar_size text, day date);
create table lab.ml_instrument (instrument_id uuid primary key, symbol text, role text);
create table lab.ml_label (version text, instrument_id uuid, day date, y_fwd_ret_5 float8,
  y_fwd_ret_10 float8, y_hit_up3_dn3_10 float8, label_end_5 date, label_end_10 date,
  primary key (version, instrument_id, day));
create table lab.membership (group_id text, symbol text, instrument_id uuid, from_date date, to_date date);
create table lab.label (run_id text, instrument_id uuid, day date, exit_day date, ret float8, win boolean, reason text);
"""


@pytest.mark.skipif(not URL, reason="ML_TEST_DATABASE_URL is not set")
def test_counts_then_empties_the_store_and_the_files(tmp_path):
    """OLD trades 30 sessions, is gone for 60 and comes back as another company; NEAR misses 20
    (kept, not more than 20); S0..S3 trade throughout."""
    import pyarrow.parquet as pq

    sessions = weekdays("2020-01-01", 130)
    ids = {s: str(uuid.uuid4()) for s in ["SPY", "OLD", "NEAR", "S0", "S1", "S2", "S3"]}
    bars = {s: sessions for s in ids}
    bars["OLD"] = sessions[:30] + sessions[90:]
    bars["NEAR"] = sessions[:30] + sessions[50:]
    name = f"tm_mltest_{secrets.token_hex(4)}"
    with psycopg.connect(URL, autocommit=True) as owner:
        owner.execute(f"create database {name}")
    try:
        with psycopg.connect(f"{URL.rsplit('/', 1)[0]}/{name}", autocommit=True) as c:
            c.execute(DDL)
            rng = np.random.default_rng(3)
            stocks = [s for s in ids if s != "SPY"]
            for s, iid in ids.items():
                c.execute("insert into lab.ml_instrument values (%s, %s, 'stock')", (iid, s))
                for d in bars[s]:
                    c.execute("insert into lab.bar values (%s, '1d', %s)", (iid, d))
            for s in stocks:
                b = bars[s]
                out = sessions[30] if s == "OLD" else None
                c.execute("insert into lab.membership values ('sp500', %s, %s, '2020-01-01', %s)", (s, ids[s], out))
                for t in range(len(b) - 10):
                    c.execute(
                        "insert into lab.ml_label values ('ml_v1', %s, %s, %s, %s, %s, %s, %s)",
                        (ids[s], b[t], float(rng.normal()), float(rng.normal()), None if t % 7 == 0 else 1.0, b[t + 5], b[t + 10]),
                    )
                    c.execute("insert into lab.label values ('run-1', %s, %s, %s, 0, true, 'time')", (ids[s], b[t], b[t + 4]))
            symbol = {i: s for s, i in ids.items()}
            periods = features.load_membership(c)
            manifest: dict = {}
            features.build_labels(c, tmp_path, symbol, periods, manifest)
            root = tmp_path / "ml_v1"
            (root / "manifest.json").write_text(json.dumps(manifest))
            path = root / "labels" / "year=2020" / "data.parquet"
            before_bytes = path.read_bytes()
            before = pq.read_table(path, partitioning=None)

            dry = label_gaps.run(c, tmp_path, False)
            assert dry["gaps"] == [{"symbol": "OLD", "last": sessions[29], "first": sessions[90], "missed": 60}]
            # The last five and the last ten days before the gap, all while in the index.
            assert dry["store"]["y_fwd_ret_5"]["crossing"] == dry["store"]["y_fwd_ret_5"]["crossing_on_member_days"] == 5
            assert dry["store"]["y_fwd_ret_10"]["crossing"] == 10
            assert dry["store"]["y_hit_up3_dn3_10"]["crossing"] == 8  # days 20..29 without 21 and 28, empty already
            files = dry["files"]["labels"]
            assert [files[k]["crossing"] for k in label_gaps.FILE_LABELS] == [5, 5, 10, 8]
            assert [(r["run"], r["crossing"], r["crossing_on_member_days"]) for r in dry["study_runs"]] == [("run-1", 4, 4)]
            assert path.read_bytes() == before_bytes and "emptied" not in dry  # only read

            done = label_gaps.run(c, tmp_path, True)
            assert done["emptied"] == {"y_fwd_ret_5": 5, "y_fwd_ret_10": 10, "y_hit_up3_dn3_10": 8}
            after = pq.read_table(path, partitioning=None)
            assert after.schema.equals(before.schema) and after.num_rows == before.num_rows
            # The file equals one built from the emptied store.
            fresh: dict = {}
            features.build_labels(c, tmp_path / "fresh", symbol, periods, fresh)
            assert after.equals(pq.read_table(tmp_path / "fresh" / "ml_v1" / "labels" / "year=2020" / "data.parquet", partitioning=None))
            # Only the concerned days' relative return moved; every other value and day is the same.
            a, b_ = after.to_pylist(), before.to_pylist()
            lost = {str(r["date"]) for r, o in zip(a, b_) if r["y_fwd_ret_5"] is None and o["y_fwd_ret_5"] is not None}
            assert lost == set(sessions[25:30])
            for r, o in zip(a, b_):
                if r["symbol"] != "OLD":
                    assert {k: v for k, v in r.items() if k != "y_fwd_ret_5_xs"} == {k: v for k, v in o.items() if k != "y_fwd_ret_5_xs"}
                if str(r["date"]) not in lost:
                    assert r["y_fwd_ret_5_xs"] == o["y_fwd_ret_5_xs"]
            meta = json.loads((root / "manifest.json").read_text())["labels"]["years"]["2020"]
            assert meta["long_gaps_emptied"][0]["y_fwd_ret_10"] == 10
            assert meta["long_gaps_emptied"][0]["sha256_before"] != meta["sha256"]
            # Study labels stand, and a second time finds nothing to do.
            assert c.execute("select count(*) from lab.label").fetchone()[0] == dry["study_runs"][0]["labels"]
            stamp = path.stat().st_mtime_ns
            again = label_gaps.run(c, tmp_path, True)
            assert set(again["emptied"].values()) == {0} and again["files"]["years"] == {}
            assert path.stat().st_mtime_ns == stamp
    finally:
        with psycopg.connect(URL, autocommit=True) as owner:
            owner.execute(f"drop database {name} with (force)")
