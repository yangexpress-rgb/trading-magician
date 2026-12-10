"""Track B S3 (N699): arms, cooldown, clustered statistics, freeze discipline."""

import json

import numpy as np
import pytest
from trackb import features as F
from trackb import s3

M = F.MINUTES


def blank(**over):
    mins = {k: np.full(M, np.nan) for k in F.FEATURES}
    for k in ("z_imb", "z_ofi", "z_imb_signable", "absret_median"):
        mins[k] = np.full(M, np.nan)
    mins["mid_end"] = np.full(M, 100.0)
    mins["minute_return"] = np.zeros(M)
    mins["spread_end_bps"] = np.full(M, 1.0)
    for h in F.HORIZONS:
        mins[f"fwd_{h}"] = np.zeros(M)
        mins[f"fwd_{h}"][M - h :] = np.nan
    mins.update(over)
    return mins


def test_cooldown_same_direction():
    assert list(s3.cooldown(np.array([10, 20, 39, 40, 41, 75]))) == [10, 40, 75]


def test_arm_a_breakout_long_and_short():
    mid = np.full(M, 100.0)
    mid[20] = 100.5  # new 15-minute high on a rising minute
    mid[100] = 99.0  # new low on a falling minute
    ret = np.zeros(M)
    ret[1:] = mid[1:] / mid[:-1] - 1
    ev = s3.arm_a(blank(mid_end=mid, minute_return=ret))
    assert (20, 1) in ev and (100, -1) in ev
    # Not before 15 prior mids exist.
    mid2 = np.full(M, 100.0)
    mid2[5] = 101
    ret2 = np.zeros(M)
    ret2[1:] = mid2[1:] / mid2[:-1] - 1
    assert (5, 1) not in s3.arm_a(blank(mid_end=mid2, minute_return=ret2))


def test_confirmation_and_arm_b_legs():
    z = np.full(M, 0.0)
    z[50] = 2.1
    zo = np.full(M, 0.0)
    zo[60] = -2.6
    mins = blank(z_imb=z, z_ofi=zo, z_imb_signable=z)
    assert s3.flow_hit(mins, 50, 1, 2.0, ("z_imb", "z_ofi"))
    assert not s3.flow_hit(mins, 50, 1, 2.5, ("z_imb", "z_ofi"))
    assert s3.arm_b(mins, 2.5, ("z_imb", "z_ofi")) == [(60, -1)]
    assert s3.arm_b(mins, 2.0, ("z_imb",)) == [(50, 1)]


def test_arm_e_fades_flow_that_did_not_move_price():
    z = np.zeros(M)
    z[70] = -2.2
    base = np.full(M, 1e-4)
    ret = np.zeros(M)
    ret[70] = 5e-5
    mins = blank(z_imb=z, z_ofi=np.zeros(M), absret_median=base, minute_return=ret)
    assert s3.arm_e(mins, ("z_imb", "z_ofi")) == [(70, 1)]
    ret[70] = 5e-4  # price moved: no absorption
    assert s3.arm_e(mins, ("z_imb", "z_ofi")) == []


def test_outcome_costs_and_null_past_close():
    f15 = np.zeros(M)
    f15[10] = 0.0008
    mins = blank(fwd_15=f15, spread_end_bps=np.full(M, 4.0))
    gross, net = s3.outcome(mins, 10, 1, 15)
    assert gross == pytest.approx(0.0008)
    assert net * 1e4 == pytest.approx(8 - 2 - 2 - 2)
    assert s3.outcome(mins, M - 10, 1, 15) is None


def test_clustered_statistics():
    rng = np.random.default_rng(3)
    g = np.repeat(np.arange(40), 10)
    d = np.tile([1.0, 0.0], 200)
    x = 0.5 * d + rng.normal(0, 1, 400)
    diff, se, t = s3.clustered_diff(x, d, g)
    assert diff == pytest.approx(x[d == 1].mean() - x[d == 0].mean())
    assert 0 < se < 1 and t == pytest.approx(diff / se)
    mu, se_m = s3.clustered_mean(np.array([1.0, 1.0, 3.0, 3.0]), np.array([0, 0, 1, 1]))
    assert mu == 2 and se_m == pytest.approx(np.sqrt(2 * 8) / 4)


def test_freeze_refuses_out_of_sample_days():
    role = {"SPY": {"2026-01-02": "out-of-sample"}}
    with pytest.raises(AssertionError):
        s3.freeze({"SPY": {"2026-01-02": blank()}}, role)


def test_freeze_picks_best_net_then_larger_theta():
    z = np.zeros(M)
    z[40], z[100] = 1.7, 2.7
    f = np.zeros(M)
    f[40], f[100] = -0.001, 0.002
    mins = blank(z_imb=z, z_ofi=np.zeros(M), fwd_15=f)
    rec = s3.freeze({"SPY": {"d": mins}}, {"SPY": {"d": "in-sample"}})
    by = {r["theta"]: r for r in rec["grid"]}
    assert by[1.5]["events"] == 2 and by[2.5]["events"] == 1
    assert rec["theta"] == 2.5  # 2.0 and 2.5 tie on the same one event


def test_verdict_wording():
    hl = {
        "net": (0.0002, 0.0001, 2.5),
        "net_conf": (0.0001, 0),
        "gross": (0.0002, 0.0001, 2.5),
        "gross_conf": (0.0003, 0),
    }
    strata = {"calm": hl, "normal": hl, "stressed": {"net": (-1, 0, 0)}}
    assert s3.verdict(strata, hl)[0] == s3.VERDICT_PASS
    weak = {**hl, "net": (0.0002, 0.0002, 1.0)}
    assert s3.verdict(strata, weak)[0] == s3.VERDICT_GROSS_ONLY
    none = {**weak, "gross": (0.0, 0.0001, 0.0)}
    assert s3.verdict(strata, none)[0] == s3.VERDICT_NO_EDGE


def test_freeze_then_evaluate_end_to_end(tmp_path):
    pa = pytest.importorskip("pyarrow")
    import pyarrow.parquet as pq

    days = [f"2026-0{1 + i // 9}-{10 + i % 9:02d}" for i in range(30)]
    plan = {
        "byDate": {
            d: {"stratum": ("calm", "normal", "stressed")[i % 3]}
            for i, d in enumerate(days)
        }
    }
    (tmp_path / "plan.json").write_text(json.dumps(plan))
    rng = np.random.default_rng(7)
    for sym in ("SPY", "QQQ"):
        (tmp_path / f"selected-{sym}.json").write_text(json.dumps({"calm": days}))
        out = tmp_path / "features" / sym
        out.mkdir(parents=True)
        diag = {}
        for d in days:
            mid = 600 + np.cumsum(rng.normal(0, 0.05, M))
            ret = np.r_[0, mid[1:] / mid[:-1] - 1]
            cols = blank(mid_end=mid, minute_return=ret)
            for h in F.HORIZONS:
                cols[f"fwd_{h}"] = np.r_[mid[h:] / mid[:-h] - 1, np.full(h, np.nan)]
            for k in ("z_imb", "z_ofi", "z_imb_signable"):
                cols[k] = rng.normal(0, 1.2, M)
            cols["absret_median"] = np.full(M, 1e-4)
            pq.write_table(pa.table(cols), out / f"{d}.parquet")
            diag[d] = {"excluded_share": 0.1}
        (out / "diag.json").write_text(json.dumps(diag))
    home = str(tmp_path)
    with pytest.raises(SystemExit):
        s3.main(["evaluate", "--home", home])  # no θ yet
    assert s3.main(["freeze", "--home", home]) == 0
    with pytest.raises(SystemExit):
        s3.main(["freeze", "--home", home])  # frozen once
    assert s3.main(["evaluate", "--home", home]) == 0
    text = (tmp_path / "s3-report.md").read_text()
    assert "Sensitivity (imbalance ratio over signable volume" in text
    assert "EXPLORATORY" in text and "Combined" in text
    assert "13 days" in text
    assert any(
        v in text for v in (s3.VERDICT_PASS, s3.VERDICT_NO_EDGE, s3.VERDICT_GROSS_ONLY)
    )
