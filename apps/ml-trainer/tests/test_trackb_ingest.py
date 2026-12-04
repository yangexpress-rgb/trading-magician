"""Track B S1 converter (N559): the final tape, the flags and the exact tie-out."""

import json
import os

import pytest

pa = pytest.importorskip("pyarrow")
import pyarrow.parquet as pq

from trackb import ingest_day

DAY = "2026-12-02"  # winter: the session is 14:30–21:00 UTC


def _write(raw, name, rows):
    with open(os.path.join(raw, name), "w") as f:
        f.writelines(json.dumps(r) + "\n" for r in rows)


def _trade(t, s, c=(" ",), u=None, p=100.0):
    row = {"t": t, "x": "P", "p": p, "s": s, "c": list(c), "i": 1, "z": "B"}
    if u:
        row["u"] = u
    return row


def _run(tmp_path, trades, bar):
    raw = tmp_path / "raw"
    out = tmp_path / "out"
    raw.mkdir()
    _write(raw, "trades-0.ndjson", trades[:2])
    _write(raw, "trades-1.ndjson", trades[2:])
    _write(
        raw,
        "quotes-0.ndjson",
        [
            {
                "t": "2026-12-02T14:29:59.5Z",
                "ax": "P",
                "ap": 100.01,
                "as": 40,
                "bx": "T",
                "bp": 100.0,
                "bs": 80,
                "c": ["R"],
                "z": "B",
            },
            {
                "t": "2026-12-02T14:30:00.000000001Z",
                "ax": "P",
                "ap": 100.02,
                "as": 40,
                "bx": "T",
                "bp": 100.01,
                "bs": 120,
                "c": ["R"],
                "z": "B",
            },
        ],
    )
    (raw / "bar.json").write_text(json.dumps([bar]))
    code = ingest_day.main(
        [
            "--symbol",
            "SPY",
            "--day",
            DAY,
            "--stratum",
            "calm",
            "--raw",
            str(raw),
            "--out",
            str(out),
        ]
    )
    manifest = json.loads((out / f"{DAY}.manifest.json").read_text())
    return code, manifest, out


TRADES = [
    _trade("2026-12-02T13:00:00.123456789Z", 10, (" ", "T")),  # pre-market
    _trade("2026-12-02T14:30:00Z", 500, (" ", "O")),  # opening print
    _trade("2026-12-02T15:00:00.5Z", 100),
    _trade("2026-12-02T15:00:01Z", 50, u="canceled"),
    _trade("2026-12-02T15:00:02Z", 70, u="incorrect"),
    _trade("2026-12-02T15:00:03Z", 70, u="corrected"),
    _trade("2026-12-02T21:00:00Z", 900, (" ", "6")),  # closing print
    _trade("2026-12-02T21:00:01Z", 900, (" ", "M")),  # official close report
    _trade("2026-12-02T21:00:02Z", 0, (" ", "9")),
]


def test_exact_tie_under_alpaca_daily_rules(tmp_path):
    # 10 + 500 + 100 + 70 + 900 = 1,580 over 5 trades (M and 9 and the removed two left out).
    code, m, out = _run(
        tmp_path, TRADES, {"t": "2026-12-02T05:00:00Z", "v": 1580, "n": 5}
    )
    assert code == 0, m
    assert m["status"] == "ok"
    assert m["residual"] == {"v": 0, "n": 0}
    assert m["removed"] == {"canceled": 1, "incorrect": 1}
    assert m["corrected"] == 1
    t = pq.read_table(out / f"{DAY}.trades.parquet")
    assert t.num_rows == 7
    assert t.column("session").to_pylist() == [
        "pre",
        "rth",
        "rth",
        "rth",
        "post",
        "post",
        "post",
    ]
    assert t.column("auction").to_pylist() == [
        False,
        True,
        False,
        False,
        True,
        True,
        False,
    ]
    # Nanoseconds kept exactly.
    assert t.column("t").cast(pa.int64())[0].as_py() % 1_000_000_000 == 123456789
    q = pq.read_table(out / f"{DAY}.quotes.parquet")
    assert q.column("session").to_pylist() == ["pre", "rth"]
    assert m["quotes_rth"] == 1


def test_a_one_share_difference_fails_and_is_itemised(tmp_path):
    code, m, _ = _run(
        tmp_path, TRADES, {"t": "2026-12-02T05:00:00Z", "v": 1581, "n": 5}
    )
    assert code == 3
    assert m["status"] == "tie_failed"
    assert m["residual"] == {"v": -1, "n": 0}
    assert m["by_condition"][" |O"] == [1, 500]


def _txse(row):
    return {**row, "x": "F"}


def test_bar_that_left_out_exactly_the_txse_prints_ties_under_the_rule(tmp_path):
    # Two TXSE prints (100 + 70 = 170 shares) the bar did not count.
    trades = [
        *TRADES[:6],
        _txse(_trade("2026-12-02T16:00:00Z", 100)),
        _txse(_trade("2026-12-02T16:00:01Z", 70, (" ", "I"))),
        *TRADES[6:],
    ]
    code, m, _ = _run(
        tmp_path, trades, {"t": "2026-12-02T05:00:00Z", "v": 1580, "n": 5}
    )
    assert code == 0, m
    assert m["status"] == "ok"
    assert m["tie_rule"] == "bar_omits_txse"
    assert m["txse"] == {"v": 170, "n": 2}
    assert m["residual"] == {"v": 170, "n": 2}


def test_a_gap_that_is_not_exactly_txse_still_fails(tmp_path):
    trades = [*TRADES[:6], _txse(_trade("2026-12-02T16:00:00Z", 100)), *TRADES[6:]]
    code, m, _ = _run(
        tmp_path, trades, {"t": "2026-12-02T05:00:00Z", "v": 1579, "n": 5}
    )
    assert code == 3
    assert m["tie_rule"] is None


def test_retie_updates_a_stored_day_under_the_txse_rule(tmp_path):
    from trackb.retie import retie

    trades = [*TRADES[:6], _txse(_trade("2026-12-02T16:00:00Z", 100)), *TRADES[6:]]
    _, m, out = _run(tmp_path, trades, {"t": "2026-12-02T05:00:00Z", "v": 1580, "n": 5})
    # Store it as the old rule would have.
    m.update(status="tie_failed", by_condition={"x": [1, 1]})
    m.pop("tie_rule")
    (out / f"{DAY}.manifest.json").write_text(json.dumps(m))
    rows = retie(str(out))
    assert rows == [
        {
            "day": DAY,
            "status": "ok",
            "rule": "bar_omits_txse",
            "residual": {"v": 100, "n": 1},
            "txse": {"v": 100, "n": 1},
        }
    ]
    stored = json.loads((out / f"{DAY}.manifest.json").read_text())
    assert stored["status"] == "ok" and stored["tie_rule"] == "bar_omits_txse"
    assert retie(str(out)) == []
