export interface QuickAction {
  icon: string;
  label: string;
  route: string;
}

export const HOME_COLLAPSED_COUNT = 4;

export const HOME_RECENT_TX_COUNT = 3;

export const QUICK_ACTIONS: QuickAction[] = [
  { icon: 'repeat', label: 'Transfer', route: '/(tabs)/transfer' },
  { icon: 'smartphone', label: 'Airtime', route: '/airtime' },
  { icon: 'wifi', label: 'Data', route: '/data-plans' },
  { icon: 'zap', label: 'Electricity', route: '/electricity' },
  { icon: 'tv', label: 'Cable TV', route: '/cable' },
  { icon: 'credit-card', label: 'Cards', route: '/(tabs)/cards' },
  { icon: 'refresh-cw', label: 'Subscriptions', route: '/subscriptions' },
  { icon: 'target', label: 'Vault', route: '/vault' },
];

export function visibleQuickActions(expanded: boolean): QuickAction[] {
  return expanded ? QUICK_ACTIONS : QUICK_ACTIONS.slice(0, HOME_COLLAPSED_COUNT);
}

export function hasHiddenQuickActions(): boolean {
  return QUICK_ACTIONS.length > HOME_COLLAPSED_COUNT;
}

export function hiddenQuickActionCount(): number {
  return Math.max(0, QUICK_ACTIONS.length - HOME_COLLAPSED_COUNT);
}

export type ServiceSection = 'Bills' | 'Money' | 'Cards and gifts' | 'Account';

export const SERVICE_SECTIONS: ServiceSection[] = ['Bills', 'Money', 'Cards and gifts', 'Account'];

export interface ServiceRow {
  icon: string;
  label: string;
  section: ServiceSection;
  route: string;
  /** Other words people type for the same thing, so search finds it ("nepa" → Electricity). */
  keywords?: string[];
}

/**
 * The Services tab: every payment and money feature as a tile grid grouped by section, plus the
 * account shortcuts people look for most (help, limits, statements, security). The rest of the
 * account settings are on the More screen behind the profile photo, which the last tile opens.
 *
 * Home's quick actions are a shortcut subset of this list.
 */
export const SERVICE_ROWS: ServiceRow[] = [
  { icon: 'smartphone', label: 'Airtime', section: 'Bills', route: '/airtime', keywords: ['recharge', 'top up', 'mtn', 'airtel', 'glo', '9mobile', 'call credit'] },
  { icon: 'wifi', label: 'Data', section: 'Bills', route: '/data-plans', keywords: ['internet', 'bundle', 'mb', 'gb', 'mobile data'] },
  { icon: 'zap', label: 'Electricity', section: 'Bills', route: '/electricity', keywords: ['light', 'nepa', 'power', 'meter', 'prepaid', 'postpaid', 'disco'] },
  { icon: 'tv', label: 'Cable TV', section: 'Bills', route: '/cable', keywords: ['dstv', 'gotv', 'startimes', 'television', 'decoder'] },
  { icon: 'globe', label: 'Broadband', section: 'Bills', route: '/broadband', keywords: ['internet', 'wifi', 'router', 'home internet'] },
  { icon: 'percent', label: 'Cashback', section: 'Money', route: '/cashback', keywords: ['reward', 'cash back', 'bonus', 'earn', 'points'] },
  { icon: 'pie-chart', label: 'Money Manager', section: 'Money', route: '/money-manager', keywords: ['budget', 'salary', 'bill reminders', 'analytics', 'safe to spend', 'spending', 'insights'] },
  { icon: 'target', label: 'Pulse Vault', section: 'Money', route: '/vault', keywords: ['save', 'savings', 'goal'] },
  { icon: 'refresh-cw', label: 'Subscriptions', section: 'Money', route: '/subscriptions', keywords: ['recurring', 'auto renew', 'renewal'] },
  { icon: 'calendar', label: 'Schedule', section: 'Money', route: '/scheduled-transfers', keywords: ['scheduled transfer', 'standing order', 'repeat payment', 'pay later', 'future'] },
  { icon: 'credit-card', label: 'Cards', section: 'Cards and gifts', route: '/(tabs)/cards', keywords: ['virtual card', 'dollar card', 'usd', 'naira card'] },
  { icon: 'award', label: 'PulseGifts', section: 'Cards and gifts', route: '/gift-cards', keywords: ['gift card', 'voucher'] },
  { icon: 'gift', label: 'Referrals', section: 'Cards and gifts', route: '/referrals', keywords: ['invite', 'refer', 'friends', 'bonus'] },
  { icon: 'headphones', label: 'Help & Support', section: 'Account', route: '/support', keywords: ['help', 'complaint', 'chat', 'dispute', 'feedback', 'contact'] },
  { icon: 'trending-up', label: 'Limit Upgrade', section: 'Account', route: '/limit-upgrade', keywords: ['limit', 'increase', 'raise', 'tier', 'upgrade'] },
  { icon: 'file-text', label: 'Statements', section: 'Account', route: '/transactions', keywords: ['statement', 'history', 'transactions', 'receipt', 'report'] },
  { icon: 'lock', label: 'Security', section: 'Account', route: '/security', keywords: ['pin', 'password', 'biometric', 'face id', 'fingerprint', 'devices'] },
  { icon: 'more-horizontal', label: 'More', section: 'Account', route: '/account', keywords: ['settings', 'profile', 'account', 'verification', 'notifications', 'preferences', 'name', 'date of birth'] },
];

/**
 * What the Home search can find: the whole Services catalogue plus the account screens that live
 * on More, so one search box reaches everything in the app.
 */
export const HOME_SEARCH_ROWS: ServiceRow[] = [
  ...SERVICE_ROWS,
  // Not tiles on Services (Transfer is on Home, Add Money on the Send screen), but still searchable.
  { icon: 'repeat', label: 'Transfer', section: 'Money', route: '/(tabs)/transfer', keywords: ['send', 'send money', 'bank', 'pay someone'] },
  { icon: 'plus-circle', label: 'Add Money', section: 'Money', route: '/add-money', keywords: ['fund', 'deposit', 'top up wallet', 'account number'] },
  { icon: 'users', label: 'Send to PulsePay', section: 'Money', route: '/send-internal', keywords: ['pulsepay user', 'tag', 'free transfer'] },
  { icon: 'send', label: 'Bank Transfer', section: 'Money', route: '/send-external', keywords: ['other bank', 'account number', 'nip'] },
  { icon: 'user', label: 'Account Details', section: 'Account', route: '/account-details', keywords: ['profile', 'account number', 'tag', 'phone', 'email', 'address'] },
  { icon: 'shield', label: 'Identity Verification', section: 'Account', route: '/kyc', keywords: ['kyc', 'bvn', 'nin', 'verify', 'tier'] },
  { icon: 'briefcase', label: 'Business Verification', section: 'Account', route: '/business', keywords: ['business', 'cac', 'merchant', 'qr'] },
  { icon: 'bell', label: 'Notifications', section: 'Account', route: '/notifications', keywords: ['alerts', 'inbox', 'messages'] },
  { icon: 'settings', label: 'App Preferences', section: 'Account', route: '/settings', keywords: ['dark mode', 'theme', 'appearance', 'language', 'privacy'] },
];

function norm(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Narrows the catalogue for the search field. Matches the label first, then the section, then the
 * keywords, and keeps catalogue order within each group. An empty query returns everything.
 */
export function filterServices(query: string, rows: ServiceRow[] = SERVICE_ROWS): ServiceRow[] {
  const q = norm(query);
  if (!q) return rows;
  const label = rows.filter((r) => norm(r.label).includes(q));
  const section = rows.filter((r) => !label.includes(r) && norm(r.section).includes(q));
  const keyword = rows.filter(
    (r) => !label.includes(r) && !section.includes(r) && (r.keywords ?? []).some((k) => norm(k).includes(q)),
  );
  return [...label, ...section, ...keyword];
}

export function homeActionRoutes(): string[] {
  return QUICK_ACTIONS.map((a) => a.route);
}
