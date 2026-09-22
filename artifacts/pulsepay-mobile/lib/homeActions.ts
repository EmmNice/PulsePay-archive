/**
 * What the Home tab shows, and what the Services tab therefore must not.
 *
 * ## Why these lists live here and not in the screens
 *
 * They were inline arrays in `app/(tabs)/index.tsx` and `app/(tabs)/more.tsx`. That was
 * fine while both simply rendered everything, but the two screens now have a relationship:
 * Home owns the frequent actions, and Services is defined as "the things Home does not
 * already offer". A rule spanning two files, expressed nowhere, is a rule that quietly
 * stops being true the next time somebody adds a row.
 *
 * Keeping them here also makes them testable at all. Every test in this app lives in
 * `lib/__tests__` and imports pure modules, because React Native's Flow-typed source
 * cannot be parsed by the test transform — so anything importing `react-native` or
 * `expo-*` is untestable by construction. Hence `icon` is a plain string here rather than
 * `keyof typeof Feather.glyphMap`; the screens narrow it at the point of render.
 */

export interface QuickAction {
  /** A Feather glyph name. Narrowed to Feather's union where it is rendered. */
  icon: string;
  label: string;
  route: string;
}

/**
 * How many quick actions the Home screen shows before "View more".
 *
 * Four, which is exactly one row of the four-column grid — a half-filled row reads as
 * something having gone wrong, and a number that is not a multiple of the column count
 * would produce one.
 */
export const HOME_COLLAPSED_COUNT = 4;

/**
 * How many recent transactions the Home screen lists.
 *
 * Two. This was ten, which pushed everything else off the screen and duplicated the
 * Transactions screen that the "See all" link goes to. Home answers "did my last payment
 * go through?"; the full history is a different question with its own screen.
 */
export const HOME_RECENT_TX_COUNT = 2;

/**
 * The order is load-bearing now that only the first four are visible by default.
 *
 * Visible (the "quick section"): Airtime, Data, Electricity, Cable TV — the four bill
 * services, as requested. They are what a customer opens the app to pay, and they read
 * as a set: top-ups and utilities together.
 *
 * Behind "View more": Transfer, Cards, Subscriptions. Transfer is not buried —
 * the home screen already carries a full-width "Send Money" button above this grid, so
 * moving money has a more prominent entry point than a tile ever was, and the grid can
 * lead with the services instead.
 *
 * ## Vault is BACK here — but pointing at the hub, not the create form
 *
 * There used to be a `{ label: 'Vault', route: '/vault-create' }` tile, and it was removed because
 * of that route: tapping a thing called "Vault" opened a form for creating a NEW one, so a customer
 * with three vaults had no tile that showed them their vaults. Removing the tile fixed the wrong
 * half of the problem — the destination was wrong, not the shortcut.
 *
 * It is restored on request, as the EIGHTH tile, and it points at `/vault` — the hub that lists
 * what the customer already has and offers creation from inside it. Saving is a thing people come
 * back to, which is exactly what earns a tile.
 *
 * It also stays in `SERVICE_ROWS`, deliberately. That makes it the second documented exception to
 * the no-overlap rule, alongside Subscriptions, and for the same reason: the rule exists to stop
 * Services becoming a copy of Home (it once held five of the same rows), not to forbid a management
 * screen having two doors. `homeActions.test.ts` now asserts the exceptions explicitly rather than
 * asserting the lists are disjoint, so a THIRD overlap still fails the build.
 */
export const QUICK_ACTIONS: QuickAction[] = [
  { icon: 'smartphone', label: 'Airtime', route: '/airtime' },
  { icon: 'wifi', label: 'Data', route: '/data-plans' },
  { icon: 'zap', label: 'Electricity', route: '/electricity' },
  { icon: 'tv', label: 'Cable TV', route: '/cable' },
  { icon: 'repeat', label: 'Transfer', route: '/(tabs)/transfer' },
  { icon: 'credit-card', label: 'Cards', route: '/(tabs)/cards' },
  { icon: 'refresh-cw', label: 'Subscriptions', route: '/subscriptions' },
  /*
   * Eight, so the expanded grid is two FULL rows of four.
   *
   * Seven left a half-empty row, which reads as something having failed to load — the same reason
   * `HOME_COLLAPSED_COUNT` is a multiple of the column count. Vault being the eighth is what makes
   * the expanded grid land evenly.
   */
  { icon: 'target', label: 'Vault', route: '/vault' },
];

/** The quick actions to render, given whether the customer has expanded the grid. */
export function visibleQuickActions(expanded: boolean): QuickAction[] {
  return expanded ? QUICK_ACTIONS : QUICK_ACTIONS.slice(0, HOME_COLLAPSED_COUNT);
}

/** Whether a "View more" control is worth rendering at all. */
export function hasHiddenQuickActions(): boolean {
  return QUICK_ACTIONS.length > HOME_COLLAPSED_COUNT;
}

/** How many are hidden while collapsed — shown in the control's label. */
export function hiddenQuickActionCount(): number {
  return Math.max(0, QUICK_ACTIONS.length - HOME_COLLAPSED_COUNT);
}

export interface ServiceRow {
  icon: string;
  label: string;
  route: string;
}

/**
 * The Services tab.
 *
 * Airtime, Data, Electricity, Cable TV and Subscriptions used to be here as well. Five of
 * the nine rows were the Home grid again, which made Services read as a second copy of the
 * dashboard rather than a place to find something else — and the two screens are one tap
 * apart, so the repetition bought nothing.
 *
 * What is left is what Home genuinely does not offer: the full transaction history, the
 * assistant, referrals, and support. `Vault` is absent for a different reason — the
 * Services screen renders a live Vault section of its own above this list.
 *
 * The consequence, stated so it is a choice and not an accident: Electricity, Cable TV and
 * Subscriptions are now reachable only from Home's "View more" (and from notification
 * deep links into `(tabs)/bills`). If that proves too deep, the fix is one row here —
 * "Bills & top-ups" pointing at the existing `(tabs)/bills` screen — rather than putting
 * all four tiles back.
 */
export const SERVICE_ROWS: ServiceRow[] = [
  { icon: 'list', label: 'Transactions', route: '/transactions' },
  /*
   * Pulse Vault — ONE row, not the vault list.
   *
   * The Services tab used to render every vault inline, as cards, above these rows. Two problems
   * followed from that and neither was cosmetic:
   *
   *   - the section grew as the customer saved, so it was sliced to `(0, 2)` to keep the screen a
   *     sensible height — and because withdrawn vaults were never retired, those two slots filled
   *     with dead "₦0.00 · Closed" rows and HID the vaults being actively saved into;
   *   - it made Services structurally different from every other service on it. Airtime is a row
   *     you tap; the vault list was a feature embedded in a menu.
   *
   * Now it behaves like Airtime: one row, tap it, do everything inside `/vault`. A list is
   * allowed to be as long as it likes on its own screen, so nothing has to be truncated and no
   * vault can be hidden by another.
   */
  { icon: 'target', label: 'Pulse Vault', route: '/vault' },
  /*
   * `Ask Fin (Money AI)` used to be here. Fin now has its own tab in the bottom bar, so
   * a row here would be the exact duplication this list was trimmed to remove — and by
   * the rule already applied to Airtime, Data, Electricity and Cable TV above, a
   * destination that is one tap away from every screen does not also belong in a menu.
   * The parenthetical "(Money AI)" is gone with it: the product is called Fin.
   */
  /*
   * Broadband — Smile and Spectranet.
   *
   * HERE and not in the Home quick actions above, and that follows the rule this list already
   * states rather than breaking it: a destination one tap away from every screen does not also
   * belong in a menu. Broadband is not on Home, so Services is where it belongs.
   *
   * It is also deliberately NOT folded into the Data quick action. Data starts from a phone number
   * and detects the network from it; a Smile customer has an account number and no detectable
   * network, so that flow cannot express what they want. Keeping them apart is why broadband is
   * reachable at all — the first attempt shipped the vending path with no entry point, because the
   * only way in inferred a network that can never be "Smile".
   */
  { icon: 'wifi', label: 'Broadband', route: '/broadband' },
  /*
   * Request limit upgrade — Premium VIP.
   *
   * In Services rather than on Home deliberately: it is a once-ever application, not something
   * a customer returns to. A Home tile is for things done repeatedly, and this one becomes dead
   * space the moment it is approved.
   *
   * The row is shown to EVERYONE and the eligibility gate lives on the screen, not here. Hiding
   * it from Tier 1 and Tier 2 would mean the customers who most need to know the upgrade exists
   * — and what they must do to qualify — never discover it. The screen tells them.
   */
  { icon: 'trending-up', label: 'Request limit upgrade', route: '/limit-upgrade' },
  /*
   * Correcting the name or date of birth on the account.
   *
   * It used to be a collapsed card two thirds of the way down Personal details, under the identity
   * rows, behind a heading - "Something wrong here?" - that only makes sense once you have already
   * scrolled past the thing that is wrong. Personal details is a screen customers open to check their
   * own phone number, so a request that takes a person three days to review was sitting behind it.
   *
   * It belongs on this list by the same reasoning as the row above. Everything here is something a
   * customer ASKS PulsePay to do and then waits for an answer on: a limit upgrade, a broadband
   * subscription, a support case. A correction to the name on a bank account is exactly that shape.
   * Personal details SHOWS the name and deliberately does not link here — this is the only
   * entry point, so a screen customers open to read their details stays read-only.
   */
  { icon: 'edit-3', label: 'Name and date of birth', route: '/name-change' },
  /*
   * ── Address and postcode is deliberately NOT on this list ────────────────────
   *
   * It was, briefly. The address form had refused to open once onboarding was complete, so the
   * postcode a card needs was unreachable, and a Services row was the obvious way to make it
   * findable.
   *
   * It came straight back off. Everything else here is something a customer does repeatedly or on
   * demand — a transfer, a limit request, a subscription. Filling in a postcode is a ONE-TIME
   * correction, and a permanent menu row for it makes a completed step look like an outstanding
   * chore for the rest of the customer's life.
   *
   * The right place for a one-time fix is where it blocks something: the card screen already shows a
   * tappable notice naming exactly what is missing, and only while it is missing. That is the entry
   * point, and it disappears when the job is done. The form itself stays openable — the bounce fix
   * is what actually mattered — it just is not advertised.
   */
  /*
   * PulseGifts. Under Services because Services is where a customer goes to SPEND on something, as
   * opposed to Money (move it) or Cards (hold it) — and a gift card is a purchase.
   *
   * Services only, never also on the Home grid: `homeActions.test.ts` allows exactly two routes to
   * appear in both lists (Subscriptions and Vault) and asserts those two by name, so a third overlap
   * fails the build. `'award'` rather than `'gift'` because `'gift'` is already Referrals, and two rows
   * with the same glyph in one list is a scanning problem.
   */
  { icon: 'award', label: 'PulseGifts', route: '/gift-cards' },
  { icon: 'gift', label: 'Referrals', route: '/referrals' },
  /*
   * Subscriptions — deliberately in BOTH places, and the only row that is.
   *
   * It is also a Home quick action, which every other row here is forbidden from being. The
   * exception is made on purpose:
   *
   *   - On Home it is a shortcut at index 6, behind "View more", after the four bill tiles and
   *     Transfer and Cards. In practice that is invisible, which is why nobody could find it.
   *   - Here it is what it actually is. Since creation moved to the bill screens, this screen
   *     starts no payment at all — it lists standing instructions and lets a customer pause or
   *     cancel them. That is the same kind of thing as Transactions, Pulse Vault and Request
   *     limit upgrade, which is exactly what this list holds.
   *
   * The duplication the no-overlap rule was written against was five of nine Services rows being
   * Home tiles, which left Services with no reason to exist. One management screen reachable from
   * two places is a different thing — and it is the first place somebody looks when they want a
   * recurring charge to stop, which is not a moment to make them hunt.
   */
  { icon: 'refresh-cw', label: 'Subscriptions', route: '/subscriptions' },
  { icon: 'help-circle', label: 'Help & support', route: '/support' },
];

/**
 * The routes Home offers as tiles, collapsed or expanded.
 *
 * This is what the Services list is checked against — see
 * `lib/__tests__/homeActions.test.ts`. A row appearing in both lists is the duplication
 * that made Services look like a copy of Home — with two named exceptions, Subscriptions and
 * Vault, both of which are management screens rather than payment entry points.
 *
 * `/transactions` is NOT in here even though Home links to it, and that is deliberate: on
 * Home it is a contextual "See all" beside two recent rows, answering "show me the rest of
 * this". In Services it is a destination somebody navigates to in order to search their
 * history. Same screen, two different jobs, so both entry points earn their place.
 */
export function homeActionRoutes(): string[] {
  return QUICK_ACTIONS.map((a) => a.route);
}
