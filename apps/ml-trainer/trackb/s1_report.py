"""Track B S1 report (brief v0.2 §3, N559): what the ingestion stored, as Markdown.

Reads plan.json, checkpoint.json, runs.jsonl and the day manifests under the
Track B folder and prints the stage report: the strata and VIX source, the
sampled days with their roles, per-day counts and tie-outs, exclusions and
replacements, days with unusually few quotes, the storage checkpoint and the
fetch's running time. It reads only manifests, never the Parquet files.
"""

from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os
import statistics
import sys

STRATA = ("calm", "normal", "stressed")
BASELINE_ONLY = 10  # the first days by date feed the baselines only (§3.1)
IN_SAMPLE = 0.6  # the rest split 60/40 by date (§3.1)
LOW_QUOTES = 0.5  # flag a day below half its neighbours' median quote count
ESTIMATE_HOURS = 24.0  # the plan's estimate for the SPY fetch


def load(path: str, default=None):
    if not os.path.exists(path):
        return default
    with open(path) as f:
        return json.load(f)


def roles(days: list[str]) -> dict[str, str]:
    """Baseline-only for the first 10 by date, then in-sample, then out-of-sample."""
    days = sorted(days)
    out = {d: "baseline" for d in days[:BASELINE_ONLY]}
    rest = days[BASELINE_ONLY:]
    cut = round(len(rest) * IN_SAMPLE)
    out.update({d: "in-sample" for d in rest[:cut]})
    out.update({d: "out-of-sample" for d in rest[cut:]})
    return out


def low_quote_days(
    manifests: dict[str, dict], k: int = 3
) -> list[tuple[str, int, float]]:
    days = sorted(manifests)
    flagged = []
    for i, d in enumerate(days):
        near = [
            manifests[x]["quotes"]
            for x in days[max(0, i - k) : i] + days[i + 1 : i + 1 + k]
        ]
        if not near:
            continue
        med = statistics.median(near)
        if manifests[d]["quotes"] < LOW_QUOTES * med:
            flagged.append((d, manifests[d]["quotes"], med))
    return flagged


def run_hours(runs: list[dict], symbol: str) -> tuple[float, str | None, str | None]:
    """Wall-clock hours the ingestion ran, summed over its start/end pairs."""
    total, first, last = 0.0, None, None
    for r in runs:
        if r.get("symbol") != symbol or r.get("event") != "end":
            continue
        a = dt.datetime.fromisoformat(r["started"].replace("Z", "+00:00"))
        b = dt.datetime.fromisoformat(r["at"].replace("Z", "+00:00"))
        total += (b - a).total_seconds() / 3600
        first = first or r["started"]
        last = r["at"]
    return total, first, last


def fmt(n) -> str:
    return "—" if n is None else f"{n:,}"


LEAD = "SPY"  # the symbol whose study days the other follows (brief §3.1)


def paired_order(home: str, plan: dict, symbol: str) -> dict[str, list[str]]:
    """The lead follows the plan; the other symbol takes the lead's study days first."""
    lead = load(os.path.join(home, f"selected-{LEAD}.json"))
    if symbol == LEAD or lead is None:
        return plan["order"]
    return {
        s: lead.get(s, []) + [d for d in plan["order"][s] if d not in lead.get(s, [])]
        for s in STRATA
    }


def select(
    plan: dict, manifests: dict, want: int, order: dict | None = None
) -> dict[str, list[str]]:
    """Per stratum, the study's days: ok days in order under the stratum's monthly cap."""
    caps = plan.get("monthCap") or {}
    order = order or plan["order"]
    out = {}
    for s in STRATA:
        months: dict[str, int] = {}
        days = []
        for d in order[s]:
            if len(days) >= want:
                break
            if (manifests.get(d) or {}).get("status") != "ok":
                continue
            m = d[:7]
            if months.get(m, 0) >= caps.get(s, 5):
                continue
            months[m] = months.get(m, 0) + 1
            days.append(d)
        out[s] = days
    return out


def report(home: str, symbol: str) -> str:
    plan = load(os.path.join(home, "plan.json"))
    if plan is None:
        raise SystemExit("No plan.json: run tm-companion trackb-plan first.")
    checkpoint = load(os.path.join(home, "checkpoint.json"))
    runs_path = os.path.join(home, "runs.jsonl")
    runs = []
    if os.path.exists(runs_path):
        with open(runs_path) as f:
            runs = [json.loads(x) for x in f if x.strip()]
    data = os.path.join(home, "data", symbol)
    manifests = {}
    for p in glob.glob(os.path.join(data, "*.manifest.json")):
        m = load(p)
        manifests[m["day"]] = m
    want = (
        checkpoint["perStratum"]
        if checkpoint
        else max(len(v) for v in plan["picked"].values())
    )
    order = paired_order(home, plan, symbol)
    selected = select(plan, manifests, want, order)
    lead = None if symbol == LEAD else load(os.path.join(home, f"selected-{LEAD}.json"))
    with open(os.path.join(home, f"selected-{symbol}.json"), "w") as f:
        json.dump(selected, f, indent=2)
    used = {d for v in selected.values() for d in v}
    ok = {d: m for d, m in manifests.items() if d in used}
    spare = sorted(
        d for d, m in manifests.items() if m.get("status") == "ok" and d not in used
    )
    bad = {d: m for d, m in manifests.items() if m.get("status") != "ok"}
    role = roles(list(ok))
    by_date = plan["byDate"]

    L: list[str] = []
    w = L.append
    w(f"# Track B S1 report: {symbol} ingestion (brief v0.2 §3)\n")
    w(
        f"Made {dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%d %H:%M')}Z from the stored manifests.\n"
    )

    w("## Summary\n")
    tied = len(ok)
    target = sum(len(v) for v in plan["picked"].values())
    if checkpoint and checkpoint.get("cut"):
        target = checkpoint["perStratum"] * len(STRATA)
    w(f"- Days in the study, stored and tied out: **{tied} of {target}**.")
    w(f"- Days that failed and were replaced: {len(bad)}.")
    exact = sum(1 for m in ok.values() if m["residual"] == {"v": 0, "n": 0})
    w(f"- Exact tie-outs (zero residual on shares and trades): {exact} of {tied}.")
    txse = sorted(d for d, m in ok.items() if m.get("tie_rule") == "bar_omits_txse")
    w(
        f"- Tied out under the TXSE rule (the bar left out exactly that day's Texas Stock Exchange "
        f"prints, venue F; Yong 2026-12-04): {len(txse)}"
        + (f" ({', '.join(txse)})." if txse else ".")
    )
    if spare:
        w(
            f"- Stored and tied out but not needed (a stratum was already full): {', '.join(spare)}."
        )
    hours, first, last = run_hours(runs, symbol)
    fetch_s = sum((m.get("fetch") or {}).get("seconds", 0) for m in manifests.values())
    pages = sum((m.get("fetch") or {}).get("pages", 0) for m in manifests.values())
    w(
        f"- Fetch running time: **{hours:.1f} h** wall clock ({first} to {last}), against the "
        f"~{ESTIMATE_HOURS:.0f} h estimate; {fmt(pages)} pages, {fetch_s / 3600:.1f} h of day fetches "
        "summed over days (days run concurrently)."
    )
    total_bytes = sum(m["bytes"]["total"] for m in ok.values())
    w(f"- Stored: {total_bytes / 1e9:.2f} GB of Parquet for {tied} days.\n")

    w("## The sample (§3.1)\n")
    pool = plan["pool"]
    w(
        f"- Pool: {pool['from']} to {pool['to']}, {pool['days']} full trading days; "
        f"{len(pool['excludedEarlyCloses'])} early closes excluded "
        f"({', '.join(pool['excludedEarlyCloses']) or 'none'}); days without a VIX close: "
        f"{', '.join(pool['noVix']) or 'none'}."
    )
    w(
        f"- Strata by VIX close, terciles by rank: calm ≤ {plan['terciles']['calmMax']:.2f}, "
        f"stressed ≥ {plan['terciles']['stressedMin']:.2f}, normal between."
    )
    src = plan["vixSource"]
    w(
        f"- VIX source: {src['url']}, sha256 `{src['sha256']}`, saved as `{os.path.basename(src['file'])}`."
    )
    caps = plan.get("monthCap") or {}
    cap_text = ", ".join(f"{s} {caps.get(s, 5)}" for s in STRATA)
    w(
        f"- Seed {plan['seed']}. Most days a calendar month per stratum: {cap_text} "
        "(5 per the brief; higher only where a stratum was topped up to 48).\n"
    )

    w("| Stratum | Picked | Tied out | Baseline | In-sample | Out-of-sample |")
    w("|---|---|---|---|---|---|")
    for s in STRATA:
        days = [d for d in ok if by_date.get(d, {}).get("stratum") == s]
        c = {
            r: sum(1 for d in days if role[d] == r)
            for r in ("baseline", "in-sample", "out-of-sample")
        }
        w(
            f"| {s} | {len(plan['picked'][s])} | {len(days)} | {c['baseline']} | {c['in-sample']} | {c['out-of-sample']} |"
        )
    w("")
    oos = sorted(d for d in ok if role[d] == "out-of-sample")
    if oos:
        w(f"Out-of-sample runs from {oos[0]} to {oos[-1]}.\n")

    if lead is not None:
        lead_days = {d for v in lead.values() for d in v}
        same = len(used & lead_days)
        w("## Pairing with " + LEAD + " (§3.1)\n")
        w(
            f"{symbol} took {LEAD}'s {len(lead_days)} study days first. "
            f"{same} of {symbol}'s {len(used)} study days are the same days as {LEAD}'s."
        )
        only_lead = sorted(lead_days - used)
        only_this = sorted(used - lead_days)
        if only_lead or only_this:
            w(
                f"Not paired: {LEAD} only {', '.join(only_lead) or 'none'}; "
                f"{symbol} only {', '.join(only_this) or 'none'}."
            )
        w("")

    w("## Exclusions and replacements\n")
    if not bad:
        w("None: every picked day tied out on its first stored attempt.\n")
    else:
        w("| Day | Stratum | Status | Detail |")
        w("|---|---|---|---|")
        for d in sorted(bad):
            m = bad[d]
            detail = (
                m.get("error")
                or "; ".join(m.get("problems") or [])
                or (f"residual {m.get('residual')}" if m.get("residual") else "")
            )
            w(
                f"| {d} | {by_date.get(d, {}).get('stratum', '?')} | {m['status']} | {detail} |"
            )
        base = (
            {d for v in lead.values() for d in v}
            if lead is not None
            else {x for v in plan["picked"].values() for x in v}
        )
        reserves = sorted(d for d in ok if d not in base)
        w(f"\nReplacements drawn from the reserves: {', '.join(reserves) or 'none'}.\n")

    w("## Days with few quotes\n")
    low = low_quote_days(ok)
    if not low:
        w(f"No day has under {LOW_QUOTES:.0%} of its neighbours' median quote count.\n")
    else:
        for d, q, med in low:
            w(f"- {d}: {q:,} quotes against a neighbour median of {med:,.0f}.")
        w("")

    w("## Storage checkpoint (§3.1)\n")
    if checkpoint:
        w(
            f"After the first stratum ({checkpoint['days']} days): {checkpoint['gbPerDay'] * 1000:.0f} MB a day, "
            f"projected {checkpoint['projectedGb']:.1f} GB for 144 days × 2 symbols against the "
            f"{checkpoint['limitGb']} GB limit. "
            + (
                f"**Over the limit: cut to {checkpoint['perStratum']} days a stratum.**"
                if checkpoint["cut"]
                else "Under the limit: the full 48 days a stratum stand."
            )
            + "\n"
        )
    else:
        w("Not reached yet.\n")

    w("## Transfer route\n")
    w(
        "Each page of trades, quotes and the daily bar is fetched in the cloud by the worker with the "
        "admin's Alpaca key (kind `trackb_sip` on the companion's existing data-request channel, "
        "admins only, inside the key's background request budget). The companion writes the pages to a "
        "raw folder, Python turns a finished day into Parquet and ties it out, and the raw folder is "
        "deleted. No new credential, service or key on the Mac.\n"
    )

    w("## Days\n")
    w(
        "| Day | Stratum | VIX | Role | Trades | Removed | Quotes (RTH) | Auction | Tape shares | Bar shares | Tape trades | Bar trades | MB | Fetch min |"
    )
    w("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    for d in sorted(ok):
        m = ok[d]
        pd = by_date.get(d, {})
        rem = sum((m.get("removed") or {}).values())
        f = m.get("fetch") or {}
        w(
            f"| {d} | {pd.get('stratum', '?')} | {pd.get('vix', 0):.2f} | {role[d]} | {fmt(m['trades_final'])} | {rem} | "
            f"{fmt(m['quotes_rth'])} | {m['auction_prints']} | {fmt(m['tape']['v'])} | {fmt(m['bar']['v'])} | "
            f"{fmt(m['tape']['n'])} | {fmt(m['bar']['n'])} | {m['bytes']['total'] / 1e6:.0f} | "
            f"{f.get('seconds', 0) / 60:.1f} |"
        )
    w("")
    return "\n".join(L)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", required=True)
    ap.add_argument("--symbol", required=True)
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    text = report(a.home, a.symbol)
    out = a.out or os.path.join(a.home, f"s1-report-{a.symbol}.md")
    with open(out, "w") as f:
        f.write(text)
    print(text)
    print(f"\nWritten to {out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
