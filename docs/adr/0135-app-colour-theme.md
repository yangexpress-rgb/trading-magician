# ADR 0135: App colour theme chosen per person

- **Status:** accepted
- **Date:** 2026-11-30
- **Design refs:** N454; migration 0129. Builds on the colour tokens of ADR 0057 (content and
  interface). Asked for by Yong on 2026-11-30: the Mac's dark mode made the app too dark to read,
  and he wanted a theme for this app alone.

## Context

Every colour in the app is a `--tm-*` token in `packages/ui/src/styles.css`, with a light set on
`:root` and a dark set under `@media (prefers-color-scheme: dark)`. The app could only follow the
computer, so someone whose computer is dark for other apps had no way to read this one in light,
or in a softer dark.

## Decision

- **Themes.** `system` (default: follow the computer), `light`, `warm` (cream pages, warm ink),
  `dim` (the dark palette lifted to mid grey, with brighter text and lines) and `dark`. Stored on
  `profile.theme` with a check constraint; per person, so it follows them to any computer.
- **Applied on the server.** The root layout reads the signed-in person's theme and sets
  `data-theme` on `<html>`; `system` sets nothing. Pages open in the theme with no flash and no
  inline script (the CSP stays as it is). Signed-out pages follow the computer. The browser's title
  bar colour (`theme-color`) follows the chosen theme too.
- **CSS.** The dark media query now applies only to `:root:not([data-theme])`; `[data-theme='dark']`
  repeats the dark set; `warm` overrides the light set's surfaces and ink; `dim` is the dark set
  with lifted surfaces, ink, lines and soft tones. Components keep using the same Tailwind names, so
  nothing else changes. Status colours and the content colour keep their contrast in every theme.
- **Settings.** Settings > Profile has an Appearance card with a preview of each theme. Picking one
  switches the page, the desktop app's tab bar and every open tab at once, then saves; a failed save
  switches back and says so.

## Consequences

- A new token must be added to the light set, both copies of the dark set, and to `warm` and `dim`
  where its value should differ.
- Charts and other code that read colours from CSS variables follow the theme; code that asks the
  browser for `prefers-color-scheme` directly would not, so new code should read the tokens instead.
