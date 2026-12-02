# ADR 0136: Fonts and text sizes chosen per person

- **Status:** accepted
- **Date:** 2026-11-30
- **Design refs:** N455; migration 0131. Builds on ADR 0057 (content and interface roles) and ADR
  0135 (colour theme). Asked for by Yong on 2026-11-30: fonts and sizes were fixed in the code; he
  wanted to see which text uses which font and size, and to change them.

## Context

All text used the system sans (`--font-sans`) or `--font-mono`, at Tailwind's rem steps
(`text-xs` 12 px … `text-3xl` 30 px on a 16 px root, 17 px on screens 1680 px or wider). The
content role (`text-content`, `text-prose`, typed input text) only changed weight and colour.

## Decision

- **Five roles**, each with a font and a size: Interface (everything not in another role; its size
  is the root font size, so it scales the whole app, spacing included), Titles and headings (`h1`–`h3`,
  `.section-title`), Content and values (`text-content`, `text-content-strong`, typed input text),
  Reading text (`text-prose`) and Codes and IDs (`font-mono`, `code`, `kbd`, `samp`).
- **Fonts** are system-installed only (O101 still holds: no webfonts): System, Helvetica, Avenir,
  Verdana, Rounded, Serif (New York), Georgia, Monospace. **Sizes** are 85 to 150% of the role's
  normal size.
- **Mechanism.** `--tm-font-<role>` and `--tm-size-<role>` variables. Inside a role's elements the
  Tailwind size steps (`--text-xs` … `--text-3xl`) are redefined as the normal rem value times the
  role's size, so `text-sm` on a cell becomes the chosen share of 14 px; text with no size step of
  its own is scaled from what it inherits, once (a role inside the same role is not scaled again).
  The root layout writes only the changed variables as an inline style on `<html>` (the CSP allows
  inline styles), so pages open in them without a flash.
- **Stored** as `profile.text_style` jsonb, checked by `textStyleSchema`; unknown values are dropped
  when read.
- **Settings.** Appearance lists each role with what it is used for, how it normally looks, a sample
  in the chosen font and size, and the size the sample really measures. Changes apply at once to the
  page, the desktop app's tab bar and open tabs, then save; Back to normal clears them.

## Consequences

- New text should use the roles (`text-content`, `text-prose`, headings, `font-mono`) and Tailwind
  size steps, not fixed pixel sizes, so people's choices reach it.
- A role's size multiplies the Interface size, since all sizes are in rem.
- A font missing on a computer falls back to the next in its stack.

## Amendment: Sidebar kind (N489, 2026-12-02)

A sixth kind, **Sidebar**, sets the sidebar's font and size (`.sidebar-text` on the app shell's `<aside>`).
With no font of its own it uses the Interface font, so the Interface font is marked "(normal)" in its
select. Its size multiplies the Interface size, and the sidebar column's width (232 px) is scaled by it
too so links don't overflow.
