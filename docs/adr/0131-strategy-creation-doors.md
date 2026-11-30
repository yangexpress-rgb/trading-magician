# ADR 0131: New strategy says what each choice is for, and options in the rules form warn

- **Status:** accepted (built 2026-11-30)
- **Date:** 2026-11-30
- **Design refs:** N442, N443; O304 to O306; no migration. Yong's "Strategy creation: say
  which door is for what, and warn on cross-use" v0.1, 2026-11-29 (via Muse's review note).

## Context

New strategy offered four choices with nothing saying what each is for. Options legs can be
built in the rules form ("A blank strategy"), and such strategies run (S00060 and S00066 on
paper), but the rules form treats each leg as its own entry, while an options process manages a
leg set as one position. On 2026-11-29 Yong built a long straddle in the rules form and had to
rebuild it as an options process. Nothing in the app had steered him.

## Decision

- **Descriptors on the dialog's choices (N442).** The four choices keep their order and stay a
  radio list. Each but the copy has a grey line under its name in the dialog's hint style
  (`text-sm text-ink-muted`, like the line under "New strategy"):
  - A blank strategy: "For stock & ETF trading".
  - A blank state machine: "For stock & ETF trading" (O304).
  - An options process: "For options trading". The label no longer says "(Wheel preset)". It
    still opens the process editor on the Wheel preset's two blocks, and the preset keeps its
    name in the editor; the run view's "Wheel sales" title is untouched.
  - A copy of an existing strategy: none, since a copy's type follows its source.

  The descriptor describes its radio (`aria-describedby`) and is not part of its name, so the
  choices are still named exactly as before.

- **The cross-use warning (N443).** A strategy without `definition.process` that has any options
  leg (Entry or Exit, the strategy's own or an entry group's, alone or beside share legs) gets
  one warning, `options_in_rules_form`, from `validateStrategy`. It is an ordinary warning: it
  shows in the Start checks with the others, Start asks for it to be acknowledged like "This
  strategy has not been back tested", and nothing else changes. Saving, starting and running are
  exactly as before; there is no migration and no conversion. The editor shows the same words
  inline, above the Orders list holding the strategy's first options leg, and drops them once no
  leg trades options.
  - Never for an options process: it is options by construction, and its Asset blocks trade the
    underlying's shares by design. Never for a state machine (it can't hold options legs; it is
    validated by its own checks) or a stock-only strategy. A copy warns exactly when its source
    does, because the warning follows the definition.
  - The derived Type tag still marks these strategies Options; the warning complements it.

## Open points, as built (Yong can change any of them)

- **O304.** The state machine keeps its "For stock & ETF trading" line, as the brief proposed:
  it trades shares and ETFs only, and the two blank choices then read alike.
- **O305.** The wording, trimmed to two sentences with the reassurance kept: "This strategy trades
  options, which are usually built as an options process, where the legs are managed together as
  one position. You can keep this strategy as it is: it will still run."
- **O306.** When the editor shows it: as soon as a leg is set to trade options. Ticking "Trade
  options on this instrument" always gives the leg a right (Call by default) and a strike and
  expiry rule, so the leg is recognisably an options leg from that moment; there is no
  half-specified state to wait for.

## Consequences

- Rules-form options strategies acknowledge one more warning at Start. Running ones are not
  affected: acknowledgement is asked only when a run starts.
