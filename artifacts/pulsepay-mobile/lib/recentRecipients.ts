export interface NoteBearingTransaction {
  note?: string | null;
  createdAt?: string | null;
}

export interface RecentRecipient {
  phone: string;
  network: string | null;
}

const RECOGNISED = /^(?:Airtime top-up|Data bundle)\s*\(([^)]*)\)\s*for\s*(\d{11})\b/i;

function networkFrom(bracket: string): string | null {
  const first = bracket.trim().split(/\s+/)[0];
  return first && /^[A-Za-z0-9]+$/.test(first) ? first.toUpperCase() : null;
}

export const MAX_RECENT_RECIPIENTS = 4;

export function recentRecipients(
  transactions: readonly NoteBearingTransaction[] | undefined,
  options: { exclude?: string | null; limit?: number } = {},
): RecentRecipient[] {
  const limit = options.limit ?? MAX_RECENT_RECIPIENTS;
  const excluded = (options.exclude ?? '').replace(/\D/g, '');

  const seen = new Set<string>();
  const out: RecentRecipient[] = [];

  for (const tx of transactions ?? []) {
    if (out.length >= limit) break;
    const match = RECOGNISED.exec((tx.note ?? '').trim());
    if (!match) continue;

    const phone = match[2]!;
    if (phone === excluded) continue;
    if (seen.has(phone)) continue;

    seen.add(phone);
    out.push({ phone, network: networkFrom(match[1] ?? '') });
  }

  return out;
}

export function formatNgPhone(phone: string): string {
  const d = phone.replace(/\D/g, '');
  if (d.length !== 11) return phone;
  return `${d.slice(0, 4)} ${d.slice(4, 7)} ${d.slice(7)}`;
}
