# ADR 0150: Text colours, and Appearance of the phone's own

- **Status:** accepted
- **Date:** 2026-12-03
- **Design refs:** N545 to N547; migration 0145. Yong's request of 2026-12-03: add font colour
  choices to Appearance, and Appearance settings for the phone that do not change the desktop.
  Builds on ADR 0135 (themes), ADR 0136 (text roles) and the mobile cockpit's `phone:` query.

## Context

Appearance had a theme and, per text kind, a font and a size. Colours were fixed per theme, and a
colour that reads well on white can vanish on the Dark theme. The phone layout is chosen by a media
query (`PHONE_QUERY`), not by the server, and everything Appearance set applied to both.

## Decision

1. **Colours as light/dark pairs (N545).** Four kinds take a colour: Interface (`--tm-ink`), Titles
   and headings (`--tm-heading`), Content and values (`--tm-content`) and Reading text (new
   `--tm-prose`, which follows Content by default). A choice stores an id; each id has a light
   shade and a dark shade, each tested at 7:1 or better on every background of the themes it is
   used in. The root sets `--tm-pick-<token>-light/-dark`, and each theme block reads its own side
   with its old colour as the fallback, so no theme needs to know about picks and switching theme
   keeps the right shade. Red and green are left out because they carry gain and loss meaning.
2. **Phone settings apart (N546).** `profile.phone_appearance` holds `{ theme?, textStyle }`;
   anything absent follows the computer.
   - Theme: `data-phone-theme` on `<html>`. `phone-themes.css` repeats every theme under the phone
     query for that attribute. It is generated from `styles.css` by
     `packages/ui/scripts/phone-themes.mjs`, and a test fails when it is out of date, so the
     palettes have one source.
   - Text: the root layout writes a `<style id="tm-phone-appearance">` with the phone's variables
     inside the phone query, marked `!important` so they beat the computer's inline variables. A
     phone choice equal to the normal look is still written out (a normal colour as `initial`,
     which empties the pick so the theme's colour shows), because it must replace the computer's.
   - Bottom bar (N547): `bottomBar { size, color, distance }` becomes `--tm-bar-size`,
     `--tm-bar-ink` (a `light-dark()` pair, so the bar's own theme picks the shade) and
     `--tm-bar-bottom` in the same phone style sheet; the bar and the page's bottom padding read
     them, with today's look as the fallback.
   - The `theme-color` meta lists the phone's bar colour first, limited to the phone query; the
     iPhone status bar follows the phone theme.
3. No script runs before paint; the server renders both, and the browser picks by media query, so
   there is no flash and CSP is unchanged (`style-src` already allows inline styles).

## Consequences

- A new colour token that a theme defines must stay inside the theme blocks of `styles.css`; run
  `node packages/ui/scripts/phone-themes.mjs` after changing a theme.
- A tablet or a narrow desktop window that matches the phone query shows the phone settings, the
  same rule as the phone layout itself.
