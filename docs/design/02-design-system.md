# PulsePay Design System

Phase 2 of the production UI/UX transformation. This is the reference for every
screen built from here on. Findings referenced below come from
[`01-ui-ux-audit.md`](./01-ui-ux-audit.md).

Source of truth: `artifacts/pulsepay-web/src/index.css` (tokens) and
`tailwind.config.ts` (how tokens are exposed to Tailwind).

---

## 1. Rules

1. Never hard-code a colour. Use a token.
2. Never use an arbitrary font size (`text-[13px]`). Use a typography role.
3. Four radii exist: `sm` `md` `lg` `2xl`, plus `full`.
4. Three elevations exist: `shadow-e1` `shadow-e2` `shadow-e3`.
5. Amounts render through `<Money>`. Statuses render through `<StatusBadge>`.
   Do not re-implement money formatting or status colour logic in a screen.
6. Interactive targets are at least 44x44 (`min-h-tap`, `size="default"`).

`pnpm --filter @workspace/pulsepay-web run design-lint` enforces rules 1-4 and 6.

---

## 2. Colour

### Surfaces — three levels only

| Token | Class | Use |
|---|---|---|
| `--background` | `bg-background` | Page canvas |
| `--card` | `bg-card` | Cards, list rows, inputs |
| `--raised` | `bg-raised` | Menus, toasts, sheets above a card |

### Brand

`--primary` is a deep navy blue with `hover` / `active` / `surface` steps.

The previous purple `--accent` was removed. It was the source of most of the 41
blue-to-purple gradients that made the product read as a generic template.
`accent` is now a tinted brand *surface* (selected rows, active nav), not a
second hue.

### Financial semantics

| Token | Class | Meaning |
|---|---|---|
| `--money-in` | `text-money-in` | Credits into the customer's balance |
| `--money-out` | `text-money-out` | Debits |

**Money out is deliberately neutral, not red.** Spending is a normal, expected
event. Colouring every debit red trains customers to ignore red, and red must
keep meaning "something failed". Red is reserved for destructive actions and
failed states. This matches mature banking practice.

### Status semantics

Each state has its own hue so a customer can tell "money is on its way" from
"money came back" without reading the label. Every one has a `-surface` variant
for tinted pills, defined separately per theme rather than as an alpha blend, so
dark mode stays legible.

| Token | Meaning |
|---|---|
| `success` | Completed |
| `pending` | Sent, awaiting confirmation |
| `processing` | In flight right now |
| `destructive` | Failed / destructive action |
| `refunded` | Money returned after non-delivery |
| `reversed` | Earlier transaction reversed |
| `warning` | Needs attention |
| `info` | Neutral information |
| `disabled` | Unavailable |

---

## 3. Typography

Nine roles. `--font-display` (Outfit) for headings, `--font-body`
(Plus Jakarta Sans) for everything else.

| Role | Size / line | Use |
|---|---|---|
| `text-display` | 32 / 38 | Balance hero |
| `text-title` | 24 / 30 | Page title |
| `text-heading` | 20 / 26 | Section heading |
| `text-subheading` | 16 / 22 | Card title |
| `text-body` | 15 / 22 | Body copy |
| `text-body-strong` | 15 / 22 semibold | Amounts, emphasised values |
| `text-label` | 13 / 18 | Form labels, secondary list text |
| `text-caption` | 12 / 16 | Metadata, timestamps |
| `text-micro` | 11 / 14 | Dense badges — the accessibility floor |
| `text-overline` | 11 / 14 uppercase | Section overlines |

The audit found 273 arbitrary sizes below 11px, including `text-[8px]`. All were
migrated onto `text-micro` (11px) or `text-caption` (12px), raising the smallest
type in the product from 8px to 11px.

Money, account numbers, references and dates use tabular figures
(`data-numeric`) so columns align and values do not shift width as they update.

---

## 4. Spacing, radius, elevation

**Spacing** is 8-point. Named layout steps: `page-x` 16, `card` 20, `page-y` 24,
`section` 32, `stack` 12, `tap` 44.

**Radius** — four values. The audit found 15. Rather than editing ~1,100 call
sites, the *scale* was collapsed so existing markup became consistent
automatically: `xl` now aliases `lg`, and `3xl` aliases `2xl`.

| Class | Value | Use |
|---|---|---|
| `rounded-sm` | 6 | Inline chips |
| `rounded-md` | 10 | Buttons, inputs, badges |
| `rounded-lg` / `rounded-xl` | 14 | Cards, list rows |
| `rounded-2xl` / `rounded-3xl` | 18 | Modals, bottom sheets |

**Elevation** — three values. The audit found 10 shadows including four
hand-rolled coloured glows. Every default Tailwind shadow step is remapped onto
`e1` / `e2` / `e3`, and all four glows were removed.

| Class | Use |
|---|---|
| `shadow-e1` | Resting cards |
| `shadow-e2` | Menus, raised summaries |
| `shadow-e3` | Modals, bottom sheets |

---

## 5. Components

### Design-system components — `@/components/ds`

| Component | Responsibility |
|---|---|
| `<Money>` | Amount formatting, direction colour, hidden-balance state, tabular figures |
| `<StatusBadge>` | Backend status to customer-facing colour, icon and wording |
| `<DataRow>` | Label/value row for receipts, reviews and detail screens |
| `<SectionHeader>` | Section title, description, optional action |
| `<EmptyState>` | Nothing here yet, and how to change that |
| `<ErrorState>` | Load failed, with retry |

`resolveStatus()` maps the status values the backend **actually** emits — read
out of `lib/db/src/schema/schema.ts` and the route handlers, not invented:

- `transactions.status`: `pending` `completed` `failed` `processing` `refunded`
- transfer OTP gate: `PENDING_OTP`
- bill delivery: `delivered` `unconfigured` `refunded`
- reversals: `transactions.type === "REVERSAL"`
- `virtual_cards.status`: `active` `frozen` `terminated`
- disputes: `OPEN` `INVESTIGATING` `RESOLVED` `REJECTED`

An unrecognised status renders neutrally with the raw value humanised, so a new
backend state degrades gracefully instead of silently rendering as success.

`unconfigured` maps to **Refunded**, because the bills engine refunds when a
biller is not configured. The customer must be told their money is back rather
than being left looking at a bare failure.

### Formatting — `@/lib/format`

The audit found 85+ ad-hoc `toLocaleString` calls using six different option
sets, so the same amount could render three different ways. All money, date,
account-number, PAN and phone formatting now goes through this module.

`<Money>` renders an em dash, never `₦0.00`, when an amount is unavailable.
Showing zero would be a factual claim about the customer's money.

### Retuned primitives — `@/components/ui`

Existing primitives were retuned rather than duplicated.

**`button.tsx`** — depended on `hover-elevate` and `active-elevate-2`, which
were **never defined anywhere in the stylesheet**. No button in the product had
any hover or press feedback. Each variant now declares explicit rest / hover /
active / disabled appearance. Default and icon sizes moved from 36px to 44px.
Disabled state moved off `opacity-50`, which pushed label contrast below 3:1.

**`card.tsx`** — `border-card-border` resolved to an undefined variable, so
cards fell back to the Tailwind preflight grey and did not adapt to dark mode.
`CardTitle` moved from 24px bold to the `subheading` role.

**`input.tsx`** — 36px to 44px; added a real error state driven by
`aria-invalid`; font size held at 16px on small screens because iOS Safari
zooms the viewport for inputs under 16px, which was breaking transfer and OTP
entry on iPhone.

**`badge.tsx`** — removed the undefined `hover-elevate`; added semantic tints.

**`toast.tsx`** — replaced four coloured glows and raw palette colours with
tokens; variant is now signalled by border tint and leading icon.

Also newly defined, having been referenced but missing: `--card-border`,
`--popover-border`, `--primary-border`, `--secondary-border`, `--muted-border`,
`--accent-border`, `--destructive-border`, `--button-outline`, `--badge-outline`,
`--chart-1..5`, and the full `--sidebar-*` set.

---

## 6. Accessibility baseline

- Single visible `:focus-visible` ring on every focusable element.
- `prefers-reduced-motion` honoured globally.
- 11px type floor.
- 44px touch targets on default buttons, icon buttons and inputs.
- `StatusBadge` pairs colour with an icon and a text label, so state is never
  conveyed by colour alone.

---

## 7. Verified results

| Measure | Before | After |
|---|---|---|
| Distinct radii | 15 | 4 + `full` |
| Distinct elevations | 10 | 3 |
| Hand-rolled coloured glows | 4 | 0 |
| Arbitrary type sizes below 11px | 273 | 0 |
| Smallest type in product | 8px | 11px |
| Buttons/inputs below 44px | default 36px | 44px |
| Undefined CSS variables referenced by primitives | 13 | 0 |
| Buttons with hover/press feedback | none | all |
| `glass-card` / `glass-button` / `text-gradient` | defined, unused | removed |

Checks run: `pnpm run typecheck` (10 projects, 0 errors) and the production web
build. Token presence, radius collapse and elevation collapse were each verified
against the compiled CSS bundle rather than assumed.

---

## 8. Burn-down for later phases

Colour migration is deliberately **not** a blind codemod. 1,659 hardcoded
palette classes remain, mostly light/dark pairs such as
`bg-green-100 dark:bg-green-900/30` that the new `-surface` tokens replace.
Rewriting them without visual verification risks white-on-white text, so each
screen is converted during its own phase.

`design-lint.mjs` makes this measurable and prevents regression: it fails CI if
any violation count increases.

```
pnpm --filter @workspace/pulsepay-web run design-lint          # verify
pnpm --filter @workspace/pulsepay-web run design-lint:report   # per-file
```

Baseline at end of Phase 2 (`design-baseline.json`):

| Rule | Count |
|---|---|
| Hardcoded palette colours | 1659 |
| Decorative gradients | 42 |
| Glassmorphism (`backdrop-blur`) | 23 |
| Emoji in UI | 20 |
| Arbitrary radii | 11 |
| Coloured shadows | 7 |
| Arbitrary font sizes | 1 |
| Touch targets below 44px | 0 |

Largest remaining offenders: `Admin.tsx` 600, `Home.tsx` 186 (marketing
landing), `VirtualCards.tsx` 152, `ComplianceTabs.tsx` 86, `Dashboard.tsx` 65,
`Layout.tsx` 58.

Two intentional exemptions, recorded in the linter:

- `VirtualCards.tsx` merchant glyphs (`♫` `✦` `✏`) stand in for brand marks we
  have no licensed assets for.
- `Home.tsx` marketing mockup figures (`₦248,750`, `₦25,000`) are illustrative
  brand collateral, flagged in Phase 1 and left as a brand decision.

---

## 9. Defects fixed in passing

Found while sweeping for design-system violations:

- **Wrong bank name shown to customers.** `Dashboard.tsx` and `FundWallet.tsx`
  displayed "Wema Bank" for the customer's own account in four places. 9PSB is
  the sole issuing bank and the API returns `9PSB` on the account record. A
  customer funding from another app would have been sent to the wrong
  institution.
- **False fee claim.** `Transfer.tsx` told customers "PulsePay transfers are
  instant and free". Pricing is a flat ₦50. Copy now states that any fee is
  shown before confirmation, which the flow already does.
- **Dead code.** `TIER_CONFIG.icon` in `Profile.tsx` was never rendered.
