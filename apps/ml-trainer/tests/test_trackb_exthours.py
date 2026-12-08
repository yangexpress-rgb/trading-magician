"""Extended-hours entry study (N655): variants, metrics, §6 judgement and recompute."""

import json

import pytest

np = pytest.importorskip("numpy")
pa = pytest.importorskip("pyarrow")
import pyarrow.parquet as pq

from trackb import exthours as X

T, NXT, PREV = "2026-06-03", "2026-06-04", "2026-06-02"  # summer: ET = UTC-4


def ns(day, h, m, s=0.0):
    return X.at(day, h, m) + int(s * X.NS)


def quotes(rows):
    t, bp, bs, ap, as_ = zip(*rows)
    return X.Quotes(t, bp, bs, ap, as_)


def trades(rows):
    t, p, s, c = zip(*rows)
    return X.Trades(t, p, s, c)


def day_t():
    q = quotes(
        [
            (ns(T, 16, 29, 59), 99.0, 100, 101.0, 100),
            (ns(T, 16, 30, 0.5), 0.0, 0, 100.10, 100),  # one-sided: skipped
            (ns(T, 16, 30, 1), 100.00, 300, 100.02, 500),
            (ns(T, 17, 5), 100.04, 100, 100.06, 100),
        ]
    )
    tr = trades(
        [(ns(T, 16, 31), 100.01, 10, [" "]), (ns(T, 16, 50), 100.05, 10, ["T"])]
    )
    return {"q": q, "tr": tr}


def day_n():
    q = quotes(
        [
            (ns(NXT, 9, 0, 2), 100.50, 100, 100.54, 100),
            (ns(NXT, 9, 30, 0.1), 100.70, 100, 100.72, 100),
            (ns(NXT, 9, 50), 100.80, 100, 100.82, 100),
            # D: nothing within 10 minutes of 10:00 -> no quote
            (ns(NXT, 10, 11), 100.90, 100, 100.92, 100),
        ]
    )
    tr = trades(
        [
            (ns(NXT, 9, 5), 100.60, 50, [" ", "T"]),
            (ns(NXT, 9, 30, 0.0005), 100.69, 280, [" ", "T"]),
            (ns(NXT, 9, 30, 0.75), 100.70, 100_000, ["O", "Q"]),
            (ns(NXT, 9, 31), 100.70, 100, [" "]),
            (ns(NXT, 10, 20), 100.95, 100, [" "]),
        ]
    )
    return {"q": q, "tr": tr}


PAIR = {"T": T, "prev": PREV, "next": NXT, "stratum": "calm", "source": "stored"}
BARS = {PREV: {"c": 99.0}, T: {"c": 100.0}, NXT: {"o": 100.70}}


def by(rows, v, side):
    return next(r for r in rows if r["variant"] == v and r["side"] == side)


def test_variants_prices_and_signs():
    rows = X.day_rows(PAIR, "SPY", day_t(), day_n(), BARS, 18.0)
    assert len(rows) == 8
    b = by(rows, "B", "buy")
    # the one-sided 16:30:00.5 row is skipped; the 16:30:01 quote is used
    assert b["ask"] == 100.02 and b["bid"] == 100.00
    assert b["spread_bps"] == pytest.approx(0.02 / 100.01 * 1e4)
    a_trade = 100.69  # first print at/after 09:30, not the opening cross
    assert b["a_trade"] == a_trade and b["official_open"] == 100.70
    assert b["adv_open_bps"] == pytest.approx((a_trade - 100.02) / a_trade * 1e4)
    s = by(rows, "B", "sell")
    assert s["adv_open_bps"] == pytest.approx(-(a_trade - 100.00) / a_trade * 1e4)
    # signal-like: return of T = 100/99 - 1 >= 1%
    assert b["signal_like"] is True
    assert by(rows, "D", "buy")["status"] == "no_quote"
    assert by(rows, "C", "buy")["ask"] == 100.54


def test_mid_fill_touch_rule_and_markout():
    rows = X.day_rows(PAIR, "SPY", day_t(), day_n(), BARS, 18.0)
    b = by(rows, "B", "buy")  # mid 100.01; print 100.01 at 16:31 is at mid -> filled
    assert b["mid_filled"] is True and b["fill_t"] == ns(T, 16, 31)
    # mid at fill 100.01; 30 min later (17:01) still 100.01 -> 0 bps
    assert b["markout_bps"] == pytest.approx(0.0)
    s = by(rows, "B", "sell")  # sell at mid 100.01: 100.01 >= mid -> filled
    assert s["mid_filled"] is True
    c = by(rows, "C", "buy")  # mid 100.52, print 100.60 > mid -> no fill for a buy
    assert c["mid_filled"] is False


def test_missing_next_day_is_counted():
    rows = X.day_rows({**PAIR, "source": None}, "SPY", day_t(), None, BARS, 18.0)
    assert {by(rows, v, "buy")["status"] for v in "ACD"} == {"no_data"}
    assert by(rows, "B", "buy")["status"] == "ok"


def test_judgement_follows_the_rule():
    rows = []
    for i in range(10):
        for v, adv, spread, fill in (
            ("A", 0, 1, True),
            ("B", 15, 3, True),
            ("C", 4, 1, False),
            ("D", 1, 1, True),
        ):
            for side in X.SIDES:
                rows.append(
                    {
                        "symbol": "SPY",
                        "T": f"d{i}",
                        "variant": v,
                        "side": side,
                        "signal_like": True,
                        "split": "in",
                        "status": "ok",
                        "spread_bps": spread,
                        "adv_open_bps": adv + i * 0.1,
                        "adv_vwap_bps": 0.0,
                        "mid_filled": fill,
                        "markout_bps": 0.0,
                        "size_covers": True,
                    }
                )
    j = X.judge(X.summarise(rows))["SPY"]["buy"]
    assert j["variants"]["B"]["net_edge_bps"] == pytest.approx(15.45 - 2)
    assert j["variants"]["B"]["earns_further_work"] is True
    assert j["variants"]["C"]["earns_further_work"] is False  # fill rate 0
    assert j["any_earns_further_work"] is True
    assert j["all_within_5bps"] is False


def test_run_verify_and_sanity_stop(tmp_path):
    home = tmp_path / "trackb"
    data = home / "data" / "SPY"
    data.mkdir(parents=True)

    def write(day, d):
        q, tr = d["q"], d["tr"]
        pq.write_table(
            pa.table(
                {
                    "t": pa.array(q.t, pa.int64()).cast(pa.timestamp("ns", tz="UTC")),
                    "bp": q.bp,
                    "bs": q.bs,
                    "ap": q.ap,
                    "as": q.as_,
                }
            ),
            data / f"{day}.quotes.parquet",
        )
        pq.write_table(
            pa.table(
                {
                    "t": pa.array(tr.t, pa.int64()).cast(pa.timestamp("ns", tz="UTC")),
                    "p": tr.p,
                    "s": tr.s,
                    "c": pa.array(tr.c, pa.list_(pa.string())),
                }
            ),
            data / f"{day}.trades.parquet",
        )

    write(T, day_t())
    write(NXT, day_n())
    ex = home / "exthours"
    ex.mkdir()
    (ex / "pairs-SPY.json").write_text(json.dumps({"pairs": [PAIR]}))
    (ex / "bars-SPY.json").write_text(
        json.dumps([{"t": f"{d}T04:00:00Z", **b} for d, b in BARS.items()])
    )
    (home / "plan.json").write_text(json.dumps({"byDate": {T: {"vix": 18.0}}}))
    assert X.run(str(home), "SPY", log=lambda *_: None) == 0
    assert X.verify(str(home), "SPY", log=lambda *_: None) == 0
    summary = json.loads(
        (home / "exthours" / "results" / "SPY" / "summary.json").read_text()
    )
    assert summary["tie_out"]["days"] == 1
    assert summary["tie_out"]["cross_equals_bar_open"] == 1
    # tamper with the table -> verify fails
    t = pq.read_table(
        home / "exthours" / "results" / "SPY" / "days.parquet"
    ).to_pylist()
    t[0]["spread_bps"] = 99.0
    pq.write_table(
        X.to_table(t), home / "exthours" / "results" / "SPY" / "days.parquet"
    )
    assert X.verify(str(home), "SPY", log=lambda *_: None) == 1


def test_register_payload_shape():
    p = X.register_payload()
    assert len(p["bar"]["scopes"]) == 12
    assert {c["actual"] for c in p["bar"]["conditions"]} == {
        "net_edge_bps",
        "mid_fill_rate",
    }
