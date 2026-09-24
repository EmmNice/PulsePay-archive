import { brandFor } from './providerBrands';
import type { ReceiptRow } from './receipt';
import { sanitizeProductTitle } from './subscriptionsLogic';
import { displayableMeterToken } from './meterToken';

function networkLabel(raw: string): string {
  const trimmed = raw.trim();
  return brandFor(trimmed)?.label ?? trimmed;
}

const FOR_TAIL = /\bfor\s+(.+?)\s*$/i;

const AIRTIME = /^airtime\s+top[-\s]?up\s*\(([^)]+)\)/i;
const DATA = /^data\s+bundle\s*\(\s*([^)]*)\)/i;
const ELECTRICITY =
  /^electricity\s+bill\s*\(([^)]+)\)\s*for\s+meter:\s*([\w-]+)\s*\.?\s*(?:token:\s*([\w-]+)\s*)?$/i;
const CABLE = /^(.{2,24}?)\s*\(([^)]*)\)\s*for\s+IUC:\s*(.+?)\s*$/i;
const VAULT =
  /^(?:deposit\s+to\s+vault|scheduled\s+vault\s+transfer\s+to|vault\s+withdrawal|vault\s+matured)\s*:?\s*(.+?)\s*$/i;

export function parsedBillFields(
  note: string | null | undefined,
  opts?: { meterToken?: string | null },
): ReceiptRow[] | null {
  const text = String(note ?? '').trim();
  if (!text) return null;
  if (
    !AIRTIME.test(text) &&
    !DATA.test(text) &&
    !ELECTRICITY.test(text) &&
    !CABLE.test(text) &&
    !VAULT.test(text)
  ) {
    return null;
  }
  const rows = receiptFieldsFromNote(text, opts);
  return rows.length > 0 ? rows : null;
}

export function receiptFieldsFromNote(
  note: string | null | undefined,
  opts?: { meterToken?: string | null },
): ReceiptRow[] {
  const text = String(note ?? '').trim();
  const columnToken = displayableMeterToken(opts?.meterToken) ?? '';
  if (!text) {
    return columnToken ? [{ label: 'Token', value: columnToken }] : [];
  }

  const rows: ReceiptRow[] = [];
  const push = (label: string, value: string | undefined | null) => {
    const v = String(value ?? '').trim();
    if (v) rows.push({ label, value: v });
  };

  const airtime = text.match(AIRTIME);
  if (airtime) {
    push('Network', networkLabel(airtime[1]));
    push('Phone number', text.match(FOR_TAIL)?.[1]);
    return rows;
  }

  const data = text.match(DATA);
  if (data) {
    const inner = data[1].trim();
    const gap = inner.search(/\s/);
    if (gap > 0) {
      push('Network', networkLabel(inner.slice(0, gap)));
      push('Data plan', inner.slice(gap + 1));
    } else {
      push('Network', networkLabel(inner));
    }
    push('Phone number', text.match(FOR_TAIL)?.[1]);
    return rows;
  }

  const power = text.match(ELECTRICITY);
  if (power) {
    push('Provider', power[1]);
    push('Meter number', power[2]);
    push('Token', columnToken || displayableMeterToken(power[3]));
    return rows;
  }

  const cable = text.match(CABLE);
  if (cable) {
    push('Provider', cable[1]);
    push('Package', sanitizeProductTitle(cable[2]) || cable[2]);
    push('Smartcard number', cable[3]);
    return rows;
  }

  const vault = text.match(VAULT);
  if (vault) {
    push('Vault', vault[1]);
    return rows;
  }

  return [];
}
