# ADR 0225: Comparisons pass on a tolerance, not an exact match

- **Status:** accepted (owner's decision 2026-12-26, 11:31 New York)
- **Date:** 2026-12-26
- **Design refs:** N884; design doc §16.10. Spec `comparison_tolerance_spec_v1.md` (owner, Drive folder
  "Trading Magician – Claude Code specs"). Settings and gate list: `docs/tolerances.md`.

## Context

Every standing gate (the nightly price check, the wide and end-to-end Alpaca comparisons, the
5-minute study, index-member days, back-test pairs, Pattern Lab and ML feature checks, the
discovery stability check and the outlook trials) asked for an exact match. Rounding ties in
Alpaca's adjusted bars, a dividend counted twice, a share ratio with other digits and floating
point in refits kept gates closed on differences that change no result, and a card went to the
owner for each one.

## Decision

1. The owner decided that no gate asks for an exact match any more. Three classes, with their
   numbers in one settings file, `packages/domain/src/tolerances/tolerances.json`, read by the
   TypeScript code (`@tm/domain` `TOLERANCES`) and by the Python lab (`lab/tolerances.py`):
   - **T1 prices and volumes:** a price is the same within the larger of $0.01 and 0.1%, a volume
     within 1%; a bar on one side only is allowed on at most 2 days a year per stock; a check
     passes when at least 99.99% of bars are the same and no stock has more than 5 bars that are
     not.
   - **T2 back-test pairs:** final equity within 1%, max drawdown within 1 point, at most 2% of
     trades differ (one always allowed); a trade differs by stock, entry day, exit day or shares,
     fills within T1 count as the same. `market-store compare-runs A.json B.json` gives the
     verdict.
   - **T3 models and the outlook:** a probability within 0.5 points and on the same side of 50%;
     a feature within 0.1% (1e-6 near zero); a model score within 0.005; a discovery rerun passes
     when at least 99.9% of trials and labels are equal and the same rules hold up.
2. Within tolerance a gate passes with one log line and no card; the line still says
   "exact: yes/no". Outside it stops as before. A nightly whose count within tolerance is more
   than twice the average of the 7 nights before adds a drift note.
3. Stay exact (section 4): the no-look-ahead tests and sealed dates; positions, orders and cash
   against the broker; hashes that identify a frozen definition or file; the frozen studies keep
   their own rules. The owner's earlier exceptions (41 opens of 2021-10-25, days after index
   membership, the scaled stock) stay.
4. Choices that change what is stored or read stay exact: the 5-minute source recommendation, the
   lab-bars switch's repair list and every correction or repair command. A tolerance decides only
   whether a gate passes.

## Consequences

- No result, strategy, order or stored row changes; only verdicts and log lines do.
- A fingerprint or hash that differs is no longer a stop by itself; the comparison behind it is.
- Where the spec's numbers do not fit (index-member days, discovery on changed data, outlook
  refits, features near zero) the number used and why are in `docs/tolerances.md` and the
  section 6 report.
