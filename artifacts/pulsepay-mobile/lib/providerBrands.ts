import { DISCOS as SHARED_DISCOS } from '@workspace/nigeria';

export type BillerKind = 'network' | 'cable' | 'disco' | 'broadband';

export interface ProviderBrand {
  id: string;
  label: string;
  kind: BillerKind;
  bg: string;
  fg: string;
  mark: string;
  hint?: string;
}

export const NETWORK_BRANDS: readonly ProviderBrand[] = [
  { id: 'MTN', label: 'MTN', kind: 'network', bg: '#FFCC00', fg: '#111111', mark: 'MTN' },
  { id: 'Airtel', label: 'Airtel', kind: 'network', bg: '#E40000', fg: '#FFFFFF', mark: 'airtel' },
  { id: 'Glo', label: 'Glo', kind: 'network', bg: '#00A651', fg: '#FFFFFF', mark: 'glo' },
  { id: '9mobile', label: 'T2', kind: 'network', bg: '#FF6B00', fg: '#111111', mark: 'T2' },
];

export const CABLE_BRANDS: readonly ProviderBrand[] = [
  { id: 'DSTV', label: 'DStv', kind: 'cable', bg: '#0067B1', fg: '#FFFFFF', mark: 'DStv' },
  { id: 'GOTV', label: 'GOtv', kind: 'cable', bg: '#A6CE39', fg: '#14310A', mark: 'GOtv' },
  { id: 'Startimes', label: 'StarTimes', kind: 'cable', bg: '#E8500E', fg: '#FFFFFF', mark: 'ST' },
];

export const BROADBAND_BRANDS: readonly ProviderBrand[] = [
  { id: 'Smile', label: 'Smile', kind: 'broadband', bg: '#B0D235', fg: '#14310A', mark: 'smile' },
  { id: 'Spectranet', label: 'Spectranet', kind: 'broadband', bg: '#2B328B', fg: '#FFFFFF', mark: 'spec' },
];

const DISCO_TILES: Record<string, { bg: string; fg: string; mark: string }> = {
  IKEJA: { bg: '#C8102E', fg: '#FFFFFF', mark: 'IE' },
  EKO:   { bg: '#0B6E4F', fg: '#FFFFFF', mark: 'EKO' },
  AEDC:  { bg: '#1F4E9C', fg: '#FFFFFF', mark: 'AEDC' },
  PHED:  { bg: '#00707A', fg: '#FFFFFF', mark: 'PHED' },
  KANO:  { bg: '#6B3FA0', fg: '#FFFFFF', mark: 'KEDCO' },
  ENUGU: { bg: '#0E7C3A', fg: '#FFFFFF', mark: 'EEDC' },
  IBEDC: { bg: '#B8860B', fg: '#141414', mark: 'IBEDC' },
  BEDC:  { bg: '#1B5E7E', fg: '#FFFFFF', mark: 'BEDC' },
};

export const DISCO_BRANDS: readonly ProviderBrand[] = SHARED_DISCOS.map((d) => {
  const tile = DISCO_TILES[d.id] ?? {
    bg: '#44506B',
    fg: '#FFFFFF',
    mark: d.id.slice(0, 5),
  };
  return {
    id: d.id,
    label: d.label,
    kind: 'disco' as const,
    hint: d.hint,
    ...tile,
  };
});

export const ALL_BRANDS: readonly ProviderBrand[] = [
  ...NETWORK_BRANDS,
  ...CABLE_BRANDS,
  ...BROADBAND_BRANDS,
  ...DISCO_BRANDS,
];

export function brandFor(id: string | null | undefined): ProviderBrand | null {
  if (!id) return null;
  const key = id.trim().toLowerCase().replace(/[\s_-]+/g, '');
  return ALL_BRANDS.find((b) => b.id.toLowerCase().replace(/[\s_-]+/g, '') === key) ?? null;
}

export function brandsOfKind(kind: BillerKind): readonly ProviderBrand[] {
  return ALL_BRANDS.filter((b) => b.kind === kind);
}

export function fallbackBrand(id: string, kind: BillerKind = 'network'): ProviderBrand {
  const letters = id.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || '?';
  return { id, label: id, kind, bg: '#2A2D34', fg: '#FFFFFF', mark: letters };
}

export function markFontSize(mark: string, tile: number): number {
  const perChar = mark.length <= 1 ? 0.5 : mark.length <= 3 ? 0.34 : mark.length <= 4 ? 0.26 : 0.2;
  return Math.round(tile * perChar);
}
