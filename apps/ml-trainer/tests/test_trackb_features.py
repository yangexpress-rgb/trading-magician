"""Track B S2 (N631): brief v0.2 §8 fixtures A/B/C and §9 check 4 (no lookahead)."""

import numpy as np
import pytest
from trackb import features as F

DAY = "2026-12-02"  # winter: 09:30 ET = 14:30 UTC
OPEN = F.session_open_ns(DAY)
S = F.NS


def at(sec: float) -> int:
    return OPEN + round(sec * S)


def quotes(rows):
    t, bp, bs, ap, as_ = zip(*rows)
    return F.make_quotes(t, bp, bs, ap, as_)


def trades(rows, conds=None):
    t, p, s = zip(*rows)
    n = len(t)
    return F.make_trades(
        t, p, s, conds or [[" "]] * n, ["B"] * n, ["rth"] * n, [False] * n
    )


NO_TRADES = trades([(at(3000), 100.0, 1)])


def test_fixture_a_ofi():
    q = quotes(
        [
            (at(-5), 100.00, 500, 100.05, 400),  # state 0, carried in
            (at(0), 100.00, 800, 100.05, 400),  # +300 (stamped on the boundary)
            (at(10), 100.00, 800, 100.04, 600),  # -600
            (at(20), 100.01, 300, 100.04, 600),  # +300
            (at(30), 100.00, 450, 100.04, 600),  # -300
            (at(40), 100.00, 450, 100.04, 250),  # +350
            (at(58), 100.00, 450, 100.06, 500),  # +250
        ]
    )
    e = F.ofi_events(q)
    assert list(e[1:]) == [300, -600, 300, -300, 350, 250]
    r = F.day_features(DAY, NO_TRADES, q)
    assert r.minutes["ofi"][0] == 300
    # The event times are chosen so the minute's time-weighted displayed size is
    # exactly the fixture's stated 1,000 shares: 1200·10 + 1400·10 + 900·10 +
    # 1050·10 + 700·18 + 950·2 = 60,000 share-seconds over 60 s.
    assert r.minutes["displayed_size"][0] == pytest.approx(1000)
    assert r.minutes["ofi_depth"][0] == pytest.approx(0.30)


def test_fixture_b_signing():
    q = quotes(
        [
            (at(-1), 100.00, 100, 100.05, 100),
            (at(30), 100.03, 100, 100.08, 100),  # same instant as trade 6
        ]
    )
    tr = trades(
        [
            (at(1), 100.05, 200),
            (at(2), 100.00, 150),
            (at(3), 100.03, 100),
            (at(4), 100.01, 50),
            (at(5), 100.025, 80),
            (at(30), 100.04, 120),
        ]
    )
    r = F.day_features(DAY, tr, q)
    assert list(r.signs) == [1, -1, 1, -1, 1, 1]
    assert list(r.how) == ["quote", "quote", "quote", "quote", "tick", "quote"]
    assert r.diag["at_mid"] == 1 and r.diag["simultaneous_quote"] == 1
    assert r.minutes["signed_imbalance"][0] == 300
    assert r.minutes["total_volume"][0] == 700
    assert r.minutes["imbalance_ratio"][0] == pytest.approx(0.4286, abs=5e-5)
    # Had the simultaneous quote been used (mid 100.055), trade 6 would be a sale.


def test_fixture_c_label_gross_and_net():
    q = quotes(
        [
            (at(-1), 100.02, 100, 100.06, 100),  # last NBBO at minute 0's end
            (at(15 * 60 + 30), 100.10, 100, 100.14, 100),  # inside minute 15
        ]
    )
    r = F.day_features(DAY, NO_TRADES, q)
    gross = r.minutes["fwd_15"][0]
    assert gross == pytest.approx(100.12 / 100.04 - 1)
    assert round(gross * 100, 3) == 0.080
    net = F.net_return(
        1, gross, r.minutes["spread_end_bps"][0], r.minutes["spread_end_bps"][15]
    )
    assert net * 1e4 == pytest.approx(2.0, abs=0.01)


def test_labels_null_past_the_close():
    q = quotes([(at(-1), 100.0, 100, 100.02, 100)])
    r = F.day_features(DAY, NO_TRADES, q)
    for h in F.HORIZONS:
        fwd = r.minutes[f"fwd_{h}"]
        assert np.isnan(fwd[F.MINUTES - h :]).all()
        assert not np.isnan(fwd[: F.MINUTES - h]).any()
        assert r.diag["nulls"][f"fwd_{h}"] == h


def test_signing_exclusions_and_tick_fallbacks():
    q = quotes([(at(2), 100.04, 100, 100.02, 100)])  # crossed
    tr = trades(
        [
            (at(1), 100.00, 10),  # no quote, first trade -> unsigned
            (at(3), 100.01, 10),  # crossed -> tick: up from 100.00
            (at(4), 99.00, 10),  # average-price trade -> excluded
            (at(5), 100.01, 10),  # tick: same price, look back past 100.01 run
        ],
        conds=[[" "], [" "], ["B"], [" "]],
    )
    r = F.day_features(DAY, tr, q)
    assert list(r.how) == ["unsigned", "tick", "excluded", "tick"]
    assert list(r.signs) == [0, 1, 0, 1]
    assert r.minutes["total_volume"][0] == 40
    assert r.diag["excluded_share"] == 0.25 and r.diag["unsigned_share"] == 0.25
    # Sensitivity ratio: signed +20 over 30 signable shares, vs +20/40 primary.
    assert r.minutes["imbalance_ratio"][0] == 0.5
    assert r.minutes["excluded_volume"][0] == 10
    assert r.minutes["imbalance_ratio_signable"][0] == pytest.approx(20 / 30)
    # B is "bunched" (current price) on the Nasdaq tape, average-price on CTS.
    assert F.not_current(["B"], "B") and not F.not_current(["B"], "C")
    assert not F.not_current(["I", "F"], "B")  # odd lots and sweeps are signed


# ------------------------------------------------------ §9 check 4: no lookahead


def random_day(seed: int, drift: float = 0.0):
    rng = np.random.default_rng(seed)
    nq, nt = 20_000, 6_000
    qt = np.sort(rng.integers(at(-600), at(390 * 60 + 600), nq))
    mid = 600 + np.cumsum(rng.choice([-0.01, 0, 0.01], nq)) + drift
    half = rng.choice([0.005, 0.01, 0.015], nq)
    bp, ap = np.round(mid - half, 3), np.round(mid + half, 3)
    bs, as_ = rng.integers(40, 4000, nq), rng.integers(40, 4000, nq)
    tt = np.sort(rng.integers(at(-600), at(390 * 60 + 600), nt))
    tp = np.round(600 + np.cumsum(rng.choice([-0.01, 0, 0.01], nt)) + drift, 3)
    ts = rng.integers(1, 500, nt)
    conds = [[" "] if rng.random() > 0.05 else ["4"] for _ in range(nt)]
    open_, close = at(0), at(390 * 60)
    sess = np.where(tt < open_, "pre", np.where(tt < close, "rth", "post"))
    return (qt, bp, bs, ap, as_), (tt, tp, ts, conds, sess)


def build(qraw, traw, keep_q=None, keep_t=None):
    qt, bp, bs, ap, as_ = (x if keep_q is None else np.asarray(x)[keep_q] for x in qraw)
    tt, tp, ts, conds, sess = traw
    if keep_t is not None:
        idx = np.flatnonzero(keep_t)
        tt, tp, ts, sess = tt[idx], tp[idx], ts[idx], sess[idx]
        conds = [conds[i] for i in idx]
    q = F.make_quotes(qt, bp, bs, ap, as_)
    tr = F.make_trades(tt, tp, ts, conds, ["B"] * len(tt), sess, [False] * len(tt))
    return F.day_features(DAY, tr, q)


def same(a, b):
    return np.array_equal(a, b, equal_nan=True)


@pytest.mark.parametrize("cut_minute", [0, 1, 37, 200, 389])
def test_truncation(cut_minute):
    qraw, traw = random_day(1)
    full = build(qraw, traw)
    t_cut = at(cut_minute * 60)  # delete everything at or after this boundary
    cut = build(qraw, traw, keep_q=qraw[0] < t_cut, keep_t=traw[0] < t_cut)
    for k in F.FEATURES:
        if k.startswith("fwd_"):
            h = int(k[4:])
            n = max(cut_minute - h, 0)  # labels whose exit is at or before t_cut
        else:
            n = cut_minute  # minutes that end at or before t_cut
        assert same(full.minutes[k][:n], cut.minutes[k][:n]), k
    # Signs of trades before the cut never depend on later events.
    n_tr = int((traw[0] < t_cut).sum())
    assert np.array_equal(full.signs[:n_tr], cut.signs)


@pytest.mark.parametrize("m", [0, 15, 120, 389])
def test_poisoning(m):
    qraw, traw = random_day(2)
    full = build(qraw, traw)
    end = at((m + 1) * 60)
    qt, bp, bs, ap, as_ = (np.array(x) for x in qraw)
    later_q = qt >= end
    bp[later_q] += 5.0
    ap[later_q] += 7.0
    bs[later_q] = 1
    tt, tp, ts, conds, sess = traw
    later_t = tt >= end
    tp = tp.copy()
    ts = ts.copy()
    tp[later_t] -= 3.0
    ts[later_t] = 9999
    pois = build((qt, bp, bs, ap, as_), (tt, tp, ts, conds, sess))
    for k in F.FEATURES:
        if k.startswith("fwd_"):
            continue  # labels look forward by definition
        assert same(full.minutes[k][: m + 1], pois.minutes[k][: m + 1]), k


def test_baseline_discipline():
    days = {}
    for i in range(14):
        qraw, traw = random_day(10 + i, drift=i * 0.1)
        days[f"2026-01-{i + 2:02d}"] = build(qraw, traw).minutes
    base = F.add_zscores({d: dict(v) for d, v in days.items()})
    order = sorted(days)
    assert all(np.isnan(base[d]["z_imb"]).all() for d in order[:10])
    assert not np.isnan(base[order[10]]["z_imb"]).all()
    # Removing a later day leaves every earlier day's z-features unchanged.
    no_last = F.add_zscores({d: dict(days[d]) for d in order[:-1]})
    for d in order[:-1]:
        for z in F.Z_OF:
            assert same(base[d][z], no_last[d][z])
    # Removing an earlier day changes the later baselines (and drops one day of
    # history, so the 11th day falls back under the 10-day minimum).
    no_first = F.add_zscores({d: dict(days[d]) for d in order[1:]})
    assert np.isnan(no_first[order[10]]["z_imb"]).all()
    assert not same(base[order[12]]["z_imb"], no_first[order[12]]["z_imb"])


def test_s2_run_and_report(tmp_path):
    import json

    pa = pytest.importorskip("pyarrow")  # on the companion; not in the CI image
    import pyarrow.parquet as pq
    from trackb import s2

    days = [f"2026-12-{d:02d}" for d in (1, 2, 3, 4, 7, 8, 9, 10, 11, 14, 15, 16)]
    data = tmp_path / "data" / "SPY"
    data.mkdir(parents=True)
    for i, d in enumerate(days):
        global OPEN
        OPEN = F.session_open_ns(d)
        (qt, bp, bs, ap, as_), (tt, tp, ts, conds, sess) = random_day(50 + i)
        ts_type = pa.timestamp("ns", tz="UTC")
        pq.write_table(
            pa.table(
                {
                    "t": pa.array(tt, pa.int64()).cast(ts_type),
                    "p": tp,
                    "s": ts,
                    "c": conds,
                    "z": ["B"] * len(tt),
                    "session": sess,
                    "auction": [False] * len(tt),
                }
            ),
            data / f"{d}.trades.parquet",
        )
        pq.write_table(
            pa.table(
                {
                    "t": pa.array(qt, pa.int64()).cast(ts_type),
                    "bp": bp,
                    "bs": bs,
                    "ap": ap,
                    "as": as_,
                }
            ),
            data / f"{d}.quotes.parquet",
        )
    OPEN = F.session_open_ns(DAY)
    (tmp_path / "plan.json").write_text(
        json.dumps({"byDate": {d: {"stratum": "calm"} for d in days}})
    )
    (tmp_path / "selected-SPY.json").write_text(json.dumps({"calm": days}))
    assert s2.main(["--home", str(tmp_path), "--symbol", "SPY"]) == 0
    text = (tmp_path / "s2-report-SPY.md").read_text()
    assert "12 study days" in text and "Unsigned share" in text
    assert text.count("(quote)") + text.count("(tick)") + text.count("(excluded)") >= 20
    assert "| z_imb |" in text and "Hand label" in text
    assert len(list((tmp_path / "features" / "SPY").glob("*.parquet"))) == 12
    assert s2.main(["--home", str(tmp_path), "--reuse"]) == 0
