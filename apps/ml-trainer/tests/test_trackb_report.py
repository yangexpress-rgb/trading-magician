import json

from trackb.s1_report import report, roles


def test_roles_baseline_then_60_40():
    days = [f"2026-01-{d:02d}" for d in range(1, 31)]
    r = roles(days)
    assert [r[d] for d in days[:10]] == ["baseline"] * 10
    assert sum(v == "in-sample" for v in r.values()) == 12
    assert sum(v == "out-of-sample" for v in r.values()) == 8
    assert r[days[-1]] == "out-of-sample"


def test_report_from_manifests(tmp_path):
    plan = {
        "seed": 1,
        "pool": {
            "from": "2025-11-03",
            "to": "2026-11-30",
            "days": 3,
            "excludedEarlyCloses": [],
            "noVix": [],
        },
        "vixSource": {"url": "u", "sha256": "abc", "file": "/x/VIX.csv"},
        "terciles": {"calmMax": 15.0, "stressedMin": 20.0},
        "picked": {"calm": ["2026-01-05"], "normal": ["2026-01-06"], "stressed": []},
        "order": {
            "calm": ["2026-01-05"],
            "normal": ["2026-01-06", "2026-01-07"],
            "stressed": [],
        },
        "byDate": {
            "2026-01-05": {"vix": 14.0, "stratum": "calm"},
            "2026-01-06": {"vix": 17.0, "stratum": "normal"},
            "2026-01-07": {"vix": 18.0, "stratum": "normal"},
        },
    }
    (tmp_path / "plan.json").write_text(json.dumps(plan))
    (tmp_path / "runs.jsonl").write_text(
        json.dumps(
            {
                "symbol": "SPY",
                "event": "end",
                "started": "2026-12-04T00:00:00Z",
                "at": "2026-12-04T02:30:00Z",
            }
        )
        + "\n"
    )
    data = tmp_path / "data" / "SPY"
    data.mkdir(parents=True)
    ok = {
        "status": "ok",
        "trades_final": 10,
        "removed": {"canceled": 1, "incorrect": 0},
        "quotes": 100,
        "quotes_rth": 90,
        "auction_prints": 2,
        "tape": {"v": 500, "n": 9},
        "bar": {"v": 500, "n": 9},
        "residual": {"v": 0, "n": 0},
        "bytes": {"total": 2_000_000},
        "fetch": {"seconds": 120, "pages": 5},
    }
    (data / "2026-01-05.manifest.json").write_text(
        json.dumps({**ok, "day": "2026-01-05"})
    )
    (data / "2026-01-07.manifest.json").write_text(
        json.dumps({**ok, "day": "2026-01-07"})
    )
    (data / "2026-01-06.manifest.json").write_text(
        json.dumps({"day": "2026-01-06", "status": "error", "error": "pairing failed"})
    )
    text = report(str(tmp_path), "SPY")
    assert "**2 of 2**" in text
    assert "Exact tie-outs (zero residual on shares and trades): 2 of 2" in text
    assert "**2.5 h** wall clock" in text
    assert "| 2026-01-06 | normal | error | pairing failed |" in text
    assert "Replacements drawn from the reserves: 2026-01-07." in text


def test_second_symbol_follows_the_lead_days(tmp_path):
    from trackb.s1_report import paired_order

    plan = {
        "order": {
            "calm": ["a", "b", "c", "d"],
            "normal": ["e", "f"],
            "stressed": [],
        }
    }
    (tmp_path / "selected-SPY.json").write_text(
        json.dumps({"calm": ["c", "a"], "normal": ["f"], "stressed": []})
    )
    assert paired_order(str(tmp_path), plan, "SPY") == plan["order"]
    assert paired_order(str(tmp_path), plan, "QQQ") == {
        "calm": ["c", "a", "b", "d"],
        "normal": ["f", "e"],
        "stressed": [],
    }
