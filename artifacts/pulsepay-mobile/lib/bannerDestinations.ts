export const BANNER_DESTINATION_ROUTES: Readonly<Record<string, string>> = {
  home: '/(tabs)',
  money: '/(tabs)/money',
  fin: '/(tabs)/fin',
  more: '/(tabs)/more',

  transfer: '/(tabs)/transfer',
  send_bank: '/send-external',
  send_pulsepay: '/send-internal',
  add_money: '/add-money',
  qr: '/qr',
  qr_scan: '/qr/scan',
  qr_request: '/qr/request',
  transactions: '/transactions',

  bills: '/(tabs)/bills',
  airtime: '/airtime',
  data: '/data-plans',
  bills_electricity: '/electricity',
  bills_cable: '/cable',
  bills_broadband: '/broadband',
  subscriptions: '/subscriptions',

  cards: '/(tabs)/cards',
  card_create: '/create-card',

  vault: '/vault',
  vault_create: '/vault-create',

  profile: '/profile',
  account: '/account',
  settings: '/settings',
  security: '/security',
  kyc: '/kyc',
  limit_upgrade: '/limit-upgrade',
  referrals: '/referrals',
  notifications: '/notifications',

  support: '/support',
  support_new: '/support/create',
  support_tickets: '/support/tickets',
  support_chat: '/support/chat',
};

export function resolveBannerDestination(id: string | null | undefined): string | null {
  if (!id) return null;
  return BANNER_DESTINATION_ROUTES[id] ?? null;
}

export function knownBannerDestinationIds(): string[] {
  return Object.keys(BANNER_DESTINATION_ROUTES);
}
