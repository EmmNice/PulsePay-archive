export const HIDE_BALANCE_KEY = '@pulsepay_hide_balance';

export type HideBalancePreference = boolean | null;

export function parseHideBalance(raw: string | null | undefined): boolean {
  return raw === 'true';
}

export function serialiseHideBalance(hidden: boolean): string {
  return hidden ? 'true' : 'false';
}

export function shouldMask(preference: HideBalancePreference): boolean {
  return preference !== false;
}

export const MASKED_BALANCE = '₦ *****';
