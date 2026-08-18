# PulsePay Collect — Design System & Frontend Deployables

**The Enterprise UI/UX design phase.** Run after the Phase 15/16 gate passed, on the owner's
instruction that the visual work follow — not precede — the integration and failure testing.

This is a production design pass, not styling: a token architecture, a primitive library whose
accessibility is enforced by types and tests, and three independently deployed applications.

| | |
|---|---|
| Shared design system | `artifacts/collect-ui` — 28 files, ~3.8k lines, **95 tests** |
| Merchant dashboard | `artifacts/collect-merchant` — 26 files, ~2.9k lines, **41 tests** |
| Payer checkout | `artifacts/collect-checkout` — 12 files, ~1.4k lines, **29 tests** |
| Platform admin | `artifacts/collect-admin` — 6 files, ~617 lines, **13 tests** |
| Frontend tests | **178 passing, 0 failing** |
| Accessibility defects found and fixed | **6** |

---

## 1. How one design language serves three separate deployables

The three apps must never share a bundle or a domain — the consumer repo was burned by exactly
that, an admin console reachable on a customer domain — but three divergent stylesheets is how a
product stops looking like one product.

`collect-ui` resolves that: it is a **source-only workspace package** with no build step, consumed
through `exports`:

```
"."                 → ./src/index.ts        components + tested logic
"./tokens.css"      → design tokens
"./base.css"        → reset + element defaults
"./components.css"  → primitive styles
```

Each app compiles that source into **its own artifact**. One design language, three physically
separate applications. `artifacts/*` is already a pnpm workspace glob, so this needed no change to
`pnpm-workspace.yaml`, and nothing was added to `tsconfig.base.json`.

**The dual-React trap, closed.** A linked workspace package carrying its own React means Vite can
resolve `react` twice — two hook dispatchers, and every design-system component throwing "invalid
hook call". Each app therefore sets `resolve.dedupe: ["react", "react-dom"]`, and this was verified
rather than assumed: both packages resolve to the identical pnpm store path
(`node_modules/.pnpm/react@19.1.0/...`), and `collect-ui` is a symlink, not a copy.

Every dependency comes from the existing pnpm catalog (`clsx`, `lucide-react`, `react`,
`react-dom`), so nothing new entered dependency resolution.

---

## 2. Token architecture — two layers, deliberately

**Primitives** (`--pp-blue-600`, `--pp-space-4`) are raw values, named for what they *are*, and are
never used by a component. **Semantics** (`--pp-surface`, `--pp-text-muted`, `--pp-danger-fg`) are
named for what they *mean*, and are all a component may touch.

That separation is what makes dark mode a remap of ~40 semantic tokens rather than an audit of every
component — and why a theme change cannot silently alter a meaning.

Covered: colour (5 ramps + neutrals), a 1.200 type scale (`--pp-text-2xs` … `--pp-text-3xl`), a
4px spacing scale, radii, five elevations, motion durations and easings, layout dimensions, and a
z-index scale.

### Decisions worth stating

- **`pending` is violet, not amber.** An indeterminate outcome is not a warning. The backend goes to
  considerable lengths to distinguish "we do not yet know" from "this failed"; colouring it amber
  would undo that at the last step.
- **Environment has its own tokens.** `--pp-env-sandbox-*` / `--pp-env-live-*` exist so a merchant
  can never mistake test money for real money.
- **`--pp-danger-solid` is separate from `--pp-danger`.** `--pp-danger` lightens in dark mode so
  borders and icons stay visible; the solid destructive button does not inherit that, because white
  on the lighter red measures 3.76:1. Found by the contrast test (§5).
- **No webfont.** A merchant checking their balance should not wait on a network request or see a
  flash of unstyled text. The system stack is what their OS already has.
- **Theme is three states, not two.** `light`, `dark`, `system` — and `system` writes **no**
  `data-theme` attribute, because the tokens' `prefers-color-scheme` block is gated on the attribute
  being absent. Writing `data-theme="system"` would strand every default user in light mode. A test
  asserts `themeAttribute("system") === null`.

---

## 3. Primitives, and the rules they enforce

`Button` · `Spinner` · `Money` · `Badge`/`StatusBadge`/`EnvironmentBadge` · `Card`/`StatCard` ·
`Skeleton`/`SkeletonTable`/`SkeletonBlock` · `EmptyState`/`ErrorState`/`Notice` · `Table` ·
`Field`/`TextField`/`SelectField` · `Dialog`/`ConfirmDialog` · `Toast` · `ThemeToggle` · `AppShell`.

Several enforce a rule structurally rather than by convention:

| Primitive | What it makes impossible |
|---|---|
| `Button` | An icon-only button **without** `aria-label` is a compile error — the props are a discriminated union. `loading` implies `disabled` + `aria-busy` and keeps the label, so the layout cannot jump and a double-click cannot submit twice. |
| `StatusBadge` | A caller **cannot** pass a tone. It takes the raw domain status and derives tone and label from a tested table, so no page can colour a money state wrongly. |
| `Money` | The only way an amount reaches a screen. Renders `<data value={minor}>` so the machine-readable integer travels with the human string, and applies tabular figures so columns align on the decimal point. |
| `Field` | Owns the `id`. Wires `<label for>`, `aria-describedby` (hint **and** error), `aria-invalid` and `aria-errormessage`. A correctly labelled input is the default, not something each form remembers. `required` is stated in words, not only an asterisk. |
| `Table` | Requires a `caption`. Uses `scope="col"`. Its overflow container is focusable and labelled, so columns scrolled off a narrow screen are keyboard-reachable. |
| `Skeleton*` | Shapes are `aria-hidden` under one `role="status"` region, so a screen reader hears "Loading" once rather than eight placeholder rows — and a skeleton never contains a plausible-looking number. |
| `Dialog` | Built on native `<dialog>` + `showModal()` for platform focus trapping, Escape and inert background, then explicitly restores focus to the opener on close. `ConfirmDialog` names the specific thing, puts the verb on the button, and does **not** autofocus a destructive action. |
| `Toast` | Two live regions — polite for success, assertive for errors — because politeness is per-region. Documented as never for a value the user must copy: a toast disappears and cannot be recovered. |
| `StatCard` | Has **no** `trend`/`change` prop. A trend needs a comparison the API does not return, and computing one from a single value is a fabricated statistic. |

### Things deliberately not built

- **No table sorting.** Sorting one page of results client-side sorts only that page, which silently
  lies about "the largest payment". Ordering belongs to the API.
- **No clickable rows.** Removed during the accessibility pass — see §5.
- **No charts.** Every chart this product could draw today would need data the API does not return.

---

## 4. The three applications

### 4.1 `collect-merchant` — the merchant dashboard (port 3100)

`AppShell` with grouped navigation, off-canvas drawer below 900px, `EnvironmentBadge`, theme toggle
and toasts. Nine screens, each a real read with a designed loading (shaped skeleton), empty and error
state. Money consolidated onto one formatter: `lib/money.ts` now re-exports display from the design
system and keeps only `parseMajorToMinor` for form input — the direction the design system
deliberately does not offer.

Notable: the API-key secret is an inline amber panel with a copy control and a deliberate
acknowledgement — never a toast. Revoking goes through a confirmation naming the key and its last
four characters. A webhook URL rejection lands on the **field**, not in a toast, so it can be read
while being fixed. The discrepancy queue has no "resolve" button, because the API offers none.

### 4.2 `collect-checkout` — the payer experience (port 3200)

Mobile-first: the base rules are the phone layout and one breakpoint widens for desktop.

**Read-only by construction.** `CheckoutClient` exposes exactly one method, `get`; `method: "GET"`
is hard-coded, and a test asserts the prototype has no other method, so a future page cannot casually
add a mutation. `credentials: "omit"` means a merchant's dashboard cookie can never ride along. A
grep confirms zero `post`/`put`/`patch`/`delete` anywhere in the app.

**The amount shown is `transfer.amountToTransfer`, never the order total.** `amountToSend()` is the
only way the app reads that figure, and it returns `null` rather than falling back to `amount` when
there is no transfer — the fallback *is* the underpayment bug. Five payer-facing phases, with
`verifying` deliberately distinct from both paid and failed. Polling backs off and stops when
terminal; an unknown status **fails closed** and never renders as payable.

### 4.3 `collect-admin` — the platform console (port 3300)

**Design-complete and honestly data-blocked.** Verified against the API rather than assumed: the
pipeline's `Actor` union is `business_user | api_key` only, `platform_staff` exists solely as a value
in the audit `actor_type` enum, and every route is either public or scoped to a single merchant. There
is **no** platform-staff authentication, **no** cross-tenant read and **no** currency/capability
mutation endpoint.

So the console ships with all seven surfaces designed, navigable and accessible — and each one
declares, as tested data in `lib/surfaces.ts`, the exact endpoint, actor kind and provider
confirmation it is waiting for. Nothing is simulated. `surfaces.test.ts` enforces the honesty: a
surface claiming to be `available` **must** name an endpoint, a blocked one **must** list its
requirements and **must** name no endpoint, and provider blockers stay attributed upstream
(`FLW-SETTLEMENT-APPROVAL`, `FLW-METHODS`) so nobody thinks building an endpoint resolves a
Flutterwave confirmation.

There is deliberately **no login form**: with no platform-staff actor, it would either do nothing or
authenticate a *merchant* user and imply platform-wide access.

Its brand mark is a violet gradient rather than the dashboard's blue, so an operator with both
consoles open can tell which tab they are typing into.

---

## 5. Accessibility — an audit that found six real defects

Not a checklist. Two automated audits were written, and both failed on first run.

### Defect 1 — a keyboard-inaccessible interaction in the design system

`Table` offered `onRowClick`, applied to `<tr>`. A clickable row is reachable by mouse only: it takes
no focus and responds to no key. Bolting `tabIndex`/`role` onto a table row to compensate breaks the
row semantics a screen reader depends on.

It was used by no page. **The prop was removed entirely**, with the rule recorded in the component:
when a row must lead somewhere, put a real link in its first cell — focusable, announced, and
middle-clickable. Shipping a keyboard-inaccessible affordance in a design system guarantees it
spreads.

### Defects 2–6 — contrast, measured rather than eyeballed

`styles/contrast.test.ts` parses `tokens.css`, resolves the semantic layer through the primitive
layer (following `var()` chains), **composites translucent tokens over their real backdrop** before
measuring, computes WCAG 2.1 relative luminance, and asserts 23 real pairings in **both** themes —
4.5:1 for body text, 3:1 for large text and non-text boundaries (1.4.11).

It immediately failed on five pairings I had shipped:

| Pairing | Measured | Needed |
|---|---|---|
| muted text on canvas (light) | 4.45:1 | 4.5:1 |
| muted text on sunken surface (light) | 4.22:1 | 4.5:1 |
| input border on surface (light) | **1.47:1** | 3:1 |
| input border on surface (dark) | **1.60:1** | 3:1 |
| destructive button label (dark) | 3.76:1 | 4.5:1 |

The input borders are the serious one: form controls were genuinely hard to see. Fixed by darkening
`--pp-grey-500` and `--pp-grey-400`, repointing `--pp-border-strong`, and introducing the
`--pp-danger-solid` family. Every fix is now permanently guarded — a future token edit that drops
below threshold fails with the measured ratio.

### Verified clean

`lang` + viewport + `noindex` on every app; zero `<img>` (all icons inline SVG, `aria-hidden`); no
`onClick` on a non-interactive element except the mobile backdrop, which is `aria-hidden` with Escape
and a close button as the real paths; **no positive `tabIndex`**; every raw `<input>` carries an
`aria-label`; no `aria-hidden` on anything focusable; exactly one `<h1>` per page; one
`:focus-visible` treatment for the whole product; `prefers-reduced-motion` collapses durations rather
than removing animations; `prefers-contrast: more` darkens.

---

## 6. Verification

| Check | Result |
|---|---|
| Typechecks | collect-merchant, collect-checkout, collect-admin, collect-api — all pass (`collect-ui` is typechecked through its consumers) |
| Frontend tests | 178 passing, 0 failing |
| Backend suite | unchanged — 986 passing, 17 blocked, 0 failing |
| Independent builds | merchant 76.6 kB gzip JS / 6.9 kB CSS · checkout 66.7 / 6.5 · admin 68.1 / 6.2 |
| Required build var | each app's build **fails** without `COLLECT_API_BASE_URL` — verified by running it |
| No float in money | zero `parseFloat` / `.toFixed()` / `/100` / `*100` in any non-test frontend source |
| One formatter | `Intl.NumberFormat` appears **only** in `collect-ui/src/lib/money.ts` |
| No fabricated data | no mock/sample/dummy/fixture data; the only large literals are poll delays; every `₦` string is a comment or genuine API documentation |
| Checkout read-only | zero mutating HTTP verbs anywhere in the app |
| CSS integrity | every class used resolves to a rule; every `var(--pp-*)` referenced is defined |
| Protected paths | `api-server`, `pulsepay-web`, `pulsepay-mobile`, `lib/`, workspace config — all untouched |

---

## 7. What this phase did not do

- **No visual regression or browser testing.** The suites cover pure logic and token arithmetic; no
  screenshot baseline, and no run in a real browser or on a real device. Layout is verified by
  construction and review, not by rendering.
- **No admin data.** The console is design-complete and blocked — §4.3.
- **No new backend surface.** The dashboard reads only endpoints that already existed; the one
  addition this phase would want (a platform-admin API) is declared, not built.
- **No screen for a route that does not exist.** Refunds, payouts, disputes, team and KYB have no
  API, so they have no UI — consistent with `REQUIREMENTS-AUDIT.md` §5.
