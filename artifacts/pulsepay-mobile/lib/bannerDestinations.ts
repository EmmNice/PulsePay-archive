/**
 * Where a banner's stable destination id actually goes, in THIS build of the app.
 *
 * ## The split, and why it is a split
 *
 * The server owns the CATALOGUE — the ids and the labels an operator picks from
 * (`api-server/src/bannerDestinations.ts`). This file owns the ROUTES those ids resolve to today.
 *
 * That division is the whole design. A banner created in March stores `send_bank`, and if
 * `send-external.tsx` is renamed or moved in a refactor, only this map changes — the banner keeps
 * working and nothing in the database has to be migrated. The alternative, storing `/send-external`
 * in the row, makes every historical banner a hostage to the file tree.
 *
 * `bannerDestinations.test.ts` asserts three things that together make the split safe:
 *   1. every id here exists in the server catalogue, and vice versa — no id can be offered to an
 *      operator without somewhere to send the customer, and none can be dropped silently;
 *   2. every route here corresponds to a real file in `app/` — a typo cannot ship;
 *   3. an unknown id resolves to `null` rather than throwing.
 *
 * ## Guards are not re-implemented, deliberately
 *
 * `resolveBannerDestination` returns a path and nothing else. The caller navigates with the same
 * `router.push` any button in the app uses, so every guard applies exactly as it normally does:
 * `AppLockGate` sits above the navigator, the Cards tab renders `SectionPinGate`, and KYC-gated
 * screens check the tier themselves. A banner is therefore incapable of bypassing a guard, because
 * it does not participate in guarding — it just navigates, and the destination protects itself.
 *
 * That is also why there is no "requires KYC" branch here. Duplicating the rule would create a
 * second, weaker copy of the security model that could disagree with the real one; the screen is the
 * authority on what it needs.
 */

/**
 * Stable destination id → expo-router path.
 *
 * Paths are written exactly as `router.push` takes them. Tab routes use the `/(tabs)/…` group form,
 * which is how the rest of the app navigates between tabs.
 */
export const BANNER_DESTINATION_ROUTES: Readonly<Record<string, string>> = {
  // Main tabs
  home: '/(tabs)',
  money: '/(tabs)/money',
  fin: '/(tabs)/fin',
  more: '/(tabs)/more',

  // Send & receive
  transfer: '/(tabs)/transfer',
  send_bank: '/send-external',
  send_pulsepay: '/send-internal',
  add_money: '/add-money',
  qr: '/qr',
  qr_scan: '/qr/scan',
  qr_request: '/qr/request',
  transactions: '/transactions',

  // Bills & airtime
  bills: '/(tabs)/bills',
  airtime: '/airtime',
  data: '/data-plans',
  bills_electricity: '/electricity',
  bills_cable: '/cable',
  bills_broadband: '/broadband',
  subscriptions: '/subscriptions',

  // Cards — these enter the Cards section, which renders SectionPinGate. The banner does not and
  // must not pre-empt that: it navigates, and the gate asks.
  cards: '/(tabs)/cards',
  card_create: '/create-card',

  // Savings
  vault: '/vault',
  vault_create: '/vault-create',

  // Account
  profile: '/profile',
  account: '/account',
  settings: '/settings',
  security: '/security',
  kyc: '/kyc',
  limit_upgrade: '/limit-upgrade',
  referrals: '/referrals',
  notifications: '/notifications',

  // Help
  support: '/support',
  support_new: '/support/create',
  support_tickets: '/support/tickets',
  support_chat: '/support/chat',
};

/**
 * The route for a destination id, or `null` when the id is not one we know.
 *
 * `null` rather than a throw, and rather than a fallback to Home. A banner referencing a retired
 * destination — an old row, or a client older than the catalogue — must not crash the dashboard, and
 * must not silently send the customer somewhere they were not promised. The caller renders the banner
 * without a tap target instead, which is the honest failure: the artwork and the message are still
 * true, only the link is gone.
 */
export function resolveBannerDestination(id: string | null | undefined): string | null {
  if (!id) return null;
  return BANNER_DESTINATION_ROUTES[id] ?? null;
}

/** Every id this build can navigate to. Used by the parity test. */
export function knownBannerDestinationIds(): string[] {
  return Object.keys(BANNER_DESTINATION_ROUTES);
}
