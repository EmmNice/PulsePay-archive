export interface RemoteBillerBrand {
  id: string;
  kind: string;
  label: string;
  hint: string | null;
  logoUrl: string | null;
  logoUrlDark: string | null;
  mark: string | null;
  bg: string | null;
  fg: string | null;
}

export const LOGO_REQUEST_HEADERS: Record<string, string> = {
  Referer: 'https://pulsepay.com.ng',
};

export function indexBrands(brands: RemoteBillerBrand[] | null | undefined): Map<string, RemoteBillerBrand> {
  const map = new Map<string, RemoteBillerBrand>();
  for (const b of brands ?? []) {
    const key = normaliseBillerId(b?.id);
    if (key) map.set(key, b);
  }
  return map;
}

export function normaliseBillerId(id: string | null | undefined): string {
  return String(id ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function logoUrlFor(
  billerId: string,
  index: Map<string, RemoteBillerBrand>,
  theme: 'light' | 'dark' = 'light',
): string | null {
  const brand = index.get(normaliseBillerId(billerId));
  if (!brand) return null;

  const preferred = theme === 'dark' ? brand.logoUrlDark : brand.logoUrl;
  const url = (preferred ?? brand.logoUrl ?? '').trim();
  if (!url) return null;

  if (!url.startsWith('https://')) return null;
  return url;
}

export function labelFor(
  billerId: string,
  index: Map<string, RemoteBillerBrand>,
  fallback: string,
): string {
  const remote = index.get(normaliseBillerId(billerId))?.label?.trim();
  return remote || fallback;
}
