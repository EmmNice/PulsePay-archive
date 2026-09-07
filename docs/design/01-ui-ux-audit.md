# PulsePay Consumer App — UI/UX Audit
## Phase 1 of the Production Experience Transformation

**Status:** Audit only. **No UI code changed.**
**Scope:** `artifacts/pulsepay-web` — 33 pages, 17,839 lines of page code, 70 components.
**Next gate:** Phase 2 (Design System) — awaiting approval.

Per §2 and §3, nothing was modified before auditing. Every claim below is a measurement
taken from the codebase, not an opinion, so the transformation can be judged against
numbers rather than taste.

---

## 1. Headline finding

The product is **not** poorly built. It has a real component foundation — 55 primitives
under `components/ui` — and the backend is genuinely solid.

What makes it read as a prototype is **inconsistency, not ugliness**. The same idea is
expressed a different way on almost every screen, and the eye reads that as "assembled"
rather than "designed". The evidence:

| Design decision | Distinct values in use | Should be |
|---|---|---|
| Corner radius | **15** | 3–4 |
| Type sizes | **18** | 7–9 |
| Shadows | **10** (incl. 4 hand-rolled coloured glows) | 3 |
| Gradients | **41** across 15 files | near zero (§4, §39) |
| Glassmorphism (`backdrop-blur`) | **23** | minimal |
| Emoji in UI | **42** across 15 files | zero (§39) |

Fixing the token layer first — Phase 2 — will lift every screen at once. Redesigning
screens before that would bake the inconsistency in.

---

## 2. Screen inventory

33 pages. Four are monoliths carrying 55% of all page code:

| Page | LOC | Note |
|---|---|---|
| `Admin.tsx` | **5,094** | 29% of all page code in one component; 22 tabs |
| `VirtualCards.tsx` | **1,729** | |
| `Settings.tsx` | **1,347** | §23 explicitly warns against one giant settings page |
| `Transfer.tsx` | **1,150** | the most trust-critical flow in the product |
| `Support.tsx` | 796 | |
| `Home.tsx` | 791 | landing/marketing, not the dashboard |
| `Signup.tsx` | 646 | |
| `Dashboard.tsx` | 520 | the actual authenticated home |

A 1,150-line transfer flow cannot be reasoned about as a state machine, which matters
because §16 makes the review-and-confirm step critical. These need decomposition during
their phases — not as a refactor for its own sake, but because the redesign is otherwise
unreviewable.

**Component foundation (a genuine asset):** 55 `components/ui` primitives already exist.
Phase 2 should *retune tokens* and extend these, not replace them.

---

## 3. Design system: the token layer is thin

`src/index.css` defines **24 CSS custom properties**. They cover the shadcn baseline —
`--background`, `--foreground`, `--primary`, `--card`, `--border`, `--destructive`,
`--success`, `--radius`, two font families.

Measured against what §5 requires, these are **absent**:

| §5 requirement | Present? |
|---|---|
| `warning` | ❌ |
| `informational` | ❌ |
| `pending` | ❌ |
| `disabled` | ❌ |
| **`financial-positive` / `financial-negative`** | ❌ |
| Spacing scale | ❌ (ad-hoc Tailwind values) |
| Typography scale | ❌ (18 sizes, no named roles) |
| Elevation scale | ❌ (10 shadows, no roles) |
| Radius scale | only one `--radius`, bypassed 15 ways |

The most consequential gap is the last money-semantic pair. Right now "money in" versus
"money out" is expressed with whatever green or red a given screen chose. There is no
single definition of what a credit looks like, which is precisely the kind of thing a
bank must never be inconsistent about.

**`pending` deserves particular attention.** The backend now models pending, processing,
refunded and reversed states properly. The UI has no token or pattern for any of them, so
a bill that is genuinely in flight has no visual language available.

---

## 4. Navigation and information architecture

The navigation exposes **12 destinations**:

```
Home · History · Transfer · Cards · Airtime · Data · Electricity
Cable TV · Pulse Vault · Subscriptions · Fund Wallet · Support
```

This is a **feature list, not an information architecture**. Four of the twelve —
Airtime, Data, Electricity, Cable TV — are the same conceptual action (pay a bill) given
four top-level slots, while genuinely distinct concepts (money, security, notifications)
have none.

§6 asks for a manageable count. A defensible target, to be validated in Phase 3:

```
Home · Money · Payments · Cards · More
```

with the four bill types becoming a Payments category — which is how a customer already
thinks about them.

### Screens the prompt requires that do not exist

Confirmed by route inspection (`App.tsx`):

| Required | Route | Status |
|---|---|---|
| Transaction detail (§14) | `/transactions/:id` | ❌ **missing** |
| Money / insights (§12, §20) | `/money` | ❌ **missing** |
| Security Center (§24) | `/security-center` | ❌ **missing** |
| Notifications (§25) | `/notifications` | ❌ **missing** |

Transaction detail is the most serious. §14 and §15 build receipts and dispute-reporting
on top of it, and there is currently nowhere to put them.

*(Note: `/security` exists but is a 51-line public marketing page, not the §24 Security
Center.)*

---

## 5. The two-AI requirement (§21)

Two chat components exist, but they are **not** the two the prompt describes:

| Component | Endpoint | What it actually is |
|---|---|---|
| `AiChatWidget.tsx` | `/api/ai/chat` | "PulseAssist" — the **General AI** ✅ |
| `ChatWidget.tsx` | `/api/chat/room` | **human** live-chat rooms — support transport, not an AI |

So: General AI exists, human escalation exists, and **Money AI does not exist at all**.
This is a missing feature rather than a duplication to remove. §20's financial
intelligence surface has no implementation, which is consistent with there being no
`/money` route.

---

## 6. State coverage (§27, §28, §29, §33)

Measured across all 33 pages:

| State | Coverage |
|---|---|
| Loading flag (`isLoading`/`isPending`) | 22/33 — **66%** |
| Skeleton matching final UI | 13/33 — **39%** |
| Error handling | 21/33 — **63%** |
| Intentional empty state | 9/33 — **27%** |
| **Any `aria-label`** | **3/33 — 9%** |

Accessibility is the weakest dimension in the product by a wide margin. Three pages carry
any ARIA labelling at all: `Dashboard`, `Login`, `Settings`.

Notable gaps by name: the four bill flows (`Airtime`, `DataTopup`, `Electricity`,
`CableTV`) each have loading and error handling but **no skeleton and no empty state**,
and `KYC` — a multi-step verification flow where the user most needs to know where they
stand — has neither skeleton nor empty state.

---

## 7. Accessibility specifics

**Text below the legible floor.** `text-[10px]` is used **213 times**, plus `text-[9px]`
(12) and `text-[8px]` (5). Roughly 230 occurrences of sub-10px type, which fails contrast
and legibility expectations and cannot survive OS-level text scaling.

**Touch targets below 44px.** `h-10` (40px) used 108 times, `h-8` (32px) 68 times, `h-9`
(36px) 61 times. Interactive controls at these heights fail the §33 minimum. `h-4` (359)
and `h-5` (110) are mostly icons, which is fine.

**Status conveyed by colour alone.** §13 and §33 both require non-colour status
communication. There is no shared status-badge component pairing colour with an icon and
a text label, so this is inconsistent per screen.

---

## 8. §39 "AI-generated design language" audit

The prompt names specific tells. Measured presence:

| Tell (§39) | Found |
|---|---|
| Excessive gradient backgrounds | **41** occurrences, 15 files |
| Unnecessary glowing effects | **4** hand-rolled coloured glows, e.g. `shadow-[0_8px_32px_rgba(59,130,246,0.15)]` |
| Excessive glass effects | **23** `backdrop-blur` |
| Oversized rounded rectangles | `rounded-3xl` ×28, plus `rounded-[2.8rem]`, `rounded-[2.3rem]` |
| Excessive emojis | **42** across 15 files |
| Arbitrary one-off type sizes | `text-[4.2rem]`, `text-[1.9rem]`, `text-[1.65rem]`, `text-[0.8rem]` |

These are the concrete, removable causes of the "AI-generated" feel. They are not a matter
of taste — each is a one-off decision that contradicts a system.

---

## 9. §35 real-data check

**The authenticated product is clean.** No hardcoded balances, no invented transaction
histories, no fabricated card data in any signed-in screen. Financial values come from
backend queries and are formatted, not literal.

Two findings, both on the **public landing page** (`Home.tsx`, route `/`):

- line 307 — `₦248,750` hardcoded inside a device mockup
- line 363 — `₦25,000 ✓` hardcoded in the same illustration

This is marketing imagery rather than user financial data, and a product screenshot in a
hero section is normal practice. But given §35's wording and that these are indistinguishable
from real UI, the recommendation is to mark the mockup explicitly as an illustration.
**Flagging rather than unilaterally changing it — it is a brand decision, not a bug.**

The other `₦` matches are legitimate: real CBN limit figures (`₦20,000` daily) referenced
in copy, and quick-amount preset buttons.

**Backend fabrication was a separate matter and is already resolved** — random virtual
account numbers, placeholder bank names, invented card PAN/CVV and blanket mock card
issuance were all removed in the preceding work, with `fabricatedDataSwitches` now exposed
on `/api/diag/readiness`.

---

## 10. Receipts (§15)

Two independent receipt components exist:

- `PaymentReceipt.tsx` — 261 lines
- `TransactionReceipt.tsx` — 186 lines

§15 requires **one** PulsePay receipt system with transaction-specific fields. Two
implementations mean transfers and bills can and will drift apart visually. Consolidation
belongs in Phase 6, alongside the transaction detail screen they should both hang off.

---

## 11. Backend dependencies to preserve (§36)

The transformation must not disturb these. Recorded now so each phase can be checked
against the list:

| Surface | Depends on |
|---|---|
| Auth | `/api/auth/*`, session cookie, OTP, device binding |
| Wallet / balance | `/api/wallet`, `/api/transactions` |
| Transfers | `/api/transfers/*`, name enquiry, PIN verify, tiered fee preview `/api/pricing/fee-preview` |
| Bills | `/api/{airtime,data,electricity,cable}` — **now refund-on-unvended**, so the UI must render `refunded` honestly |
| Cards | `/api/cards/*`, the issuer; reveal is now `409` when credentials were never issued |
| KYC | `/api/kyc/*`, BVN/NIN, `/api/kyc/verify-otp` |
| AI | `/api/ai/chat`, `/api/chat/room` |
| Admin | 86 `/api/admin/*` routes |

Two recent backend changes the UI must now reflect, or it will misreport money:

1. **Bills refund when no provider is configured.** `deliverBill` returns `refunded`
   instead of silently succeeding. Any screen that assumed success must show the refund.
2. **Card reveal can legitimately fail** with `409 CARD_DETAILS_UNAVAILABLE`. Previously
   it always returned something, because it fabricated the numbers.

---

## 12. Prioritised transformation plan

Ordered so that foundations land before the screens that depend on them, mapping to the
§37 phases.

| Phase | Work | Why here |
|---|---|---|
| **2** | Design tokens: colour incl. financial-positive/negative/pending/warning/info, 8-point spacing, 8-role type scale, 3-role elevation, 4-value radius. Retune the 55 existing primitives. | Every later phase consumes these. Doing screens first bakes in the inconsistency. |
| **3** | IA + navigation: 12 destinations → ~5. Introduce `/money`, `/transactions/:id`, `/security-center`, `/notifications`. | Screens need somewhere to live before they can be designed. |
| **4** | Auth, registration (progressive, "Step n of 4"), KYC status clarity. | First-run impression; also the weakest state coverage. |
| **5** | Dashboard + balance semantics (available vs pending vs ledger, hide/show). | Highest-traffic screen. |
| **6** | Transactions, **transaction detail**, **one receipt system**. | Detail screen unblocks receipts and dispute reporting. |
| **7** | Transfer (decompose 1,150 lines; make review/confirm unambiguous) + the four bill flows, incl. honest `refunded`/`pending` rendering. | Most trust-critical; depends on tokens + receipts. |
| **8** | Cards; keep card activity separate from wallet transactions (§19); handle the `409` reveal path. | |
| **9** | **Money AI** — does not exist yet; net-new against real backend data. | Depends on `/money` from Phase 3. |
| **10** | General AI + support escalation preserving context. | |
| **11** | Profile, Settings (decompose 1,347 lines), Security Center. | |
| **12** | Notifications, remaining screens. | |
| **13** | Responsive 320/375/390/414/768 + accessibility: eliminate sub-10px type, raise touch targets to 44px, ARIA from 9% → complete, non-colour status. | Cross-cutting; needs the shared components to exist first. |
| **14–15** | Regression across every route and state; production acceptance. | |

### Explicitly out of scope for the consumer transformation

`Admin.tsx` (5,094 lines) is staff-facing. It should be decomposed for maintainability and
inherit the new tokens, but it is not part of the customer trust surface and should not
compete for time with Phases 4–8.

---

## 13. Risks

| Risk | Mitigation |
|---|---|
| Token retune shifts every screen at once | Phase 2 lands tokens + primitives only; visual diff each phase against live |
| Decomposing 1,150-line Transfer could break a working money flow | Behaviour-preserving extraction, no logic edits in the same commit |
| Nav restructure breaks deep links | Keep old routes as redirects |
| `text-[10px]` × 213 removal reflows dense layouts | Handle per-screen in its phase, not as one sweep |
| New screens tempt fabricated data | Real endpoints only; where none exists (Money AI), build the endpoint first |

---

## 14. What is genuinely good and should be preserved

Worth stating, because a transformation should not discard working assets:

- 55 `components/ui` primitives — a real foundation
- `PinVerifyModal` / `PinSetupModal` — proper security interaction patterns
- Dark mode wired through CSS variables
- `Transactions`, `Vault`, `VirtualCards`, `Support`, `Transfer` already have skeleton,
  loading, empty and error states — the best-covered screens in the product
- The backend is trustworthy: exact-kobo money, zero-trust verification, honest refunds

The task is to make the surface as trustworthy as the engine underneath it.

---

**No UI code has been changed.** Awaiting approval to begin Phase 2 (Design System).
