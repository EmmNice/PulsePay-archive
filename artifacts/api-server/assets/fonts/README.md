# Vendored fonts

## Why these are here rather than resolved from `node_modules`

`statements.ts` renders the Statement of Account with pdfkit. pdfkit's built-in
fonts (Helvetica and friends) use WinAnsiEncoding, which has **no code point for
the naira sign, U+20A6**. Emitting `₦` with them produces a wrong glyph or throws,
depending on the font — which is why the statement previously printed bare numbers
and declared the currency once in the header.

A statement of account is the document a customer hands to a landlord, an employer
or a visa officer. It should say `₦1,600.00`, not `1,600.00`.

Inter carries U+20A6. Two weights are enough for the whole document: regular for
body text and semibold for headings, labels and totals.

The files are **copied into the repository** rather than read out of
`node_modules`. The only Inter in the dependency tree arrives via
`@expo-google-fonts/inter`, which is a **mobile-app** dependency — the API server
has no business reaching into it, and removing it from `pulsepay-mobile` would
silently break statement rendering on the server. Vendoring makes the dependency
explicit and the file's presence a fact about this package.

Loading is fail-soft: if these files are missing or unreadable at runtime,
`statements.ts` falls back to Helvetica and prints `NGN` in place of `₦` rather
than failing to produce a statement at all. See `loadStatementFonts()`.

## Licence

Inter is licensed under the SIL Open Font License, Version 1.1, which permits
redistribution and embedding in documents. The licence requires the copyright
notice and licence be distributed with the font, so `OFL.txt` sits alongside the
`.ttf` files.

- Family: Inter
- Copyright: 2016 The Inter Project Authors (https://github.com/rsms/inter)
- Licence: SIL Open Font License 1.1 — see `OFL.txt`
- Files: `Inter-Regular.ttf` (400), `Inter-SemiBold.ttf` (600)
