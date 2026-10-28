export interface QuickAction {
  icon: string;
  label: string;
  route: string;
}

export const HOME_COLLAPSED_COUNT = 4;

export const HOME_RECENT_TX_COUNT = 3;

export const QUICK_ACTIONS: QuickAction[] = [
  { icon: 'smartphone', label: 'Airtime', route: '/airtime' },
  { icon: 'wifi', label: 'Data', route: '/data-plans' },
  { icon: 'zap', label: 'Electricity', route: '/electricity' },
  { icon: 'tv', label: 'Cable TV', route: '/cable' },
  { icon: 'repeat', label: 'Transfer', route: '/(tabs)/transfer' },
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

export type ServiceSection = 'Bills' | 'Money' | 'Cards and gifts';

export const SERVICE_SECTIONS: ServiceSection[] = ['Bills', 'Money', 'Cards and gifts'];

export interface ServiceRow {
  icon: string;
  label: string;
  section: ServiceSection;
  route: string;
}

/**
 * The Services tab: every payment and money feature, as a tile grid grouped by section.
 *
 * It is the full catalogue, so Home's quick actions are a shortcut subset of it. Account
 * matters (help, statements, limits, verification, security, preferences) live on the
 * More screen behind the profile photo instead; see app/account.tsx.
 */
export const SERVICE_ROWS: ServiceRow[] = [
  { icon: 'smartphone', label: 'Airtime', section: 'Bills', route: '/airtime' },
  { icon: 'wifi', label: 'Data', section: 'Bills', route: '/data-plans' },
  { icon: 'zap', label: 'Electricity', section: 'Bills', route: '/electricity' },
  { icon: 'tv', label: 'Cable TV', section: 'Bills', route: '/cable' },
  { icon: 'globe', label: 'Broadband', section: 'Bills', route: '/broadband' },
  { icon: 'repeat', label: 'Transfer', section: 'Money', route: '/(tabs)/transfer' },
  { icon: 'plus-circle', label: 'Add Money', section: 'Money', route: '/add-money' },
  { icon: 'target', label: 'Pulse Vault', section: 'Money', route: '/vault' },
  { icon: 'refresh-cw', label: 'Subscriptions', section: 'Money', route: '/subscriptions' },
  { icon: 'credit-card', label: 'Cards', section: 'Cards and gifts', route: '/(tabs)/cards' },
  { icon: 'award', label: 'PulseGifts', section: 'Cards and gifts', route: '/gift-cards' },
  { icon: 'gift', label: 'Referrals', section: 'Cards and gifts', route: '/referrals' },
];

export function filterServices(query: string): ServiceRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return SERVICE_ROWS;
  return SERVICE_ROWS.filter((s) => s.label.toLowerCase().includes(q) || s.section.toLowerCase().includes(q));
}

export function homeActionRoutes(): string[] {
  return QUICK_ACTIONS.map((a) => a.route);
}
