export interface QuickAction {
  icon: string;
  label: string;
  route: string;
}

export const HOME_COLLAPSED_COUNT = 4;

export const HOME_RECENT_TX_COUNT = 2;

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

export interface ServiceRow {
  icon: string;
  label: string;
  route: string;
}

export const SERVICE_ROWS: ServiceRow[] = [
  { icon: 'list', label: 'Transactions', route: '/transactions' },
  { icon: 'target', label: 'Pulse Vault', route: '/vault' },
  { icon: 'wifi', label: 'Broadband', route: '/broadband' },
  { icon: 'trending-up', label: 'Request limit upgrade', route: '/limit-upgrade' },
  { icon: 'edit-3', label: 'Name and date of birth', route: '/name-change' },
  { icon: 'award', label: 'PulseGifts', route: '/gift-cards' },
  { icon: 'gift', label: 'Referrals', route: '/referrals' },
  { icon: 'refresh-cw', label: 'Subscriptions', route: '/subscriptions' },
  { icon: 'help-circle', label: 'Help & support', route: '/support' },
];

export function homeActionRoutes(): string[] {
  return QUICK_ACTIONS.map((a) => a.route);
}
