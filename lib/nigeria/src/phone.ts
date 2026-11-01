/**
 * Which network a Nigerian mobile number belongs to, from its prefix.
 *
 * This is instant feedback while the customer types, not the final answer. The provider's
 * `getPhoneNetwork` lookup is authoritative because it knows about ported numbers (portability
 * has been live in Nigeria since 2013). An unrecognised prefix returns null rather than a guess,
 * because the selected network is posted and 9PSB uses it in the product key.
 */

/**
 * Network ids as the backend enum names them.
 * Posted to `/api/airtime/topup` and `/api/data/topup` and used in the provider product key, so
 * they are a wire contract. `9mobile` stays the id although the brand is now shown as T2.
 */
export const NETWORK_IDS = ["MTN", "Airtel", "Glo", "9mobile"] as const;
export type NetworkId = (typeof NETWORK_IDS)[number];

/**
 * Prefix → network, four digits in local form.
 * Contested or historical ranges (0704, old CDMA blocks) are left out so they return null.
 */
const PREFIXES: Record<NetworkId, readonly string[]> = {
  MTN: ["0803", "0806", "0810", "0813", "0814", "0816", "0703", "0706", "0903", "0906", "0913", "0916"],
  Glo: ["0805", "0807", "0811", "0815", "0705", "0905", "0915"],
  Airtel: ["0802", "0808", "0812", "0701", "0708", "0901", "0902", "0904", "0907", "0911", "0912"],
  "9mobile": ["0809", "0817", "0818", "0908", "0909"],
};

/** Every prefix this table knows, for tests and for a "supported numbers" hint. */
export const KNOWN_PREFIXES: readonly string[] = Object.values(PREFIXES).flat();

/**
 * Reduce anything a human might type to the four-digit local prefix.
 *
 * Handles the four forms customers actually paste: `08031234567`, `8031234567`,
 * `+2348031234567` and `2348031234567`, plus spaces, dashes and brackets.
 */
export function localPrefix(phone: string | null | undefined): string | null {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (!digits) return null;

  let national = digits;
  if (national.startsWith('234')) national = national.slice(3);
  else if (national.startsWith('0')) national = national.slice(1);

  // A Nigerian mobile national number is 10 digits: 3-digit operator code + 7.
  if (national.length < 4) return null;
  return `0${national.slice(0, 3)}`;
}

/**
 * The network a number belongs to, or null when the prefix is not recognised or the
 * number is too short to tell yet.
 */
export function detectNetwork(phone: string | null | undefined): NetworkId | null {
  const prefix = localPrefix(phone);
  if (!prefix) return null;
  for (const id of NETWORK_IDS) {
    if (PREFIXES[id].includes(prefix)) return id;
  }
  return null;
}

/**
 * Match a network name from any source onto our id.
 * The provider sends its own casing and names, including `ETISALAT` (the old 9mobile) and `T2`.
 */
export function normaliseNetworkName(name: string | null | undefined): NetworkId | null {
  const value = String(name ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, '');
  if (!value) return null;
  if (value.startsWith('MTN')) return 'MTN';
  if (value.startsWith('AIRTEL')) return 'Airtel';
  if (value.startsWith('GLO')) return 'Glo';
  if (value.startsWith('9MOBILE') || value.startsWith('ETISALAT') || value === 'T2' || value === '9') {
    return '9mobile';
  }
  return null;
}

/** The customer-facing name of a network id. 9mobile trades as T2. */
export function networkLabel(id: NetworkId): string {
  return id === '9mobile' ? 'T2' : id;
}

/** Whether a number is long enough to buy anything for. */
export function isCompleteNigerianMsisdn(phone: string | null | undefined): boolean {
  const digits = String(phone ?? '').replace(/\D/g, '');
  const national = digits.startsWith('234')
    ? digits.slice(3)
    : digits.startsWith('0')
      ? digits.slice(1)
      : digits;
  return national.length === 10;
}


/**
 * Broadband providers, kept separate from `NETWORK_IDS`.
 * A Smile or Spectranet purchase uses an account number, not a phone line, so there is no prefix
 * to detect and 9PSB's MSISDN lookup does not know them. The customer always picks one explicitly.
 */
export const BROADBAND_PROVIDER_IDS = ['Smile', 'Spectranet'] as const;
export type BroadbandProviderId = (typeof BROADBAND_PROVIDER_IDS)[number];

/** Match a provider name from any source (a client, a stored key) onto our id. */
export function normaliseBroadbandProvider(
  name: string | null | undefined,
): BroadbandProviderId | null {
  const value = String(name ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, '');
  if (!value) return null;
  if (value.startsWith('SMILE')) return 'Smile';
  if (value.startsWith('SPECTRANET')) return 'Spectranet';
  return null;
}

/** The customer-facing name. Both trade under their own names, so no aliasing is needed. */
export function broadbandProviderLabel(id: BroadbandProviderId): string {
  return id;
}

/**
 * What to call the number the customer has to type, as each provider names it on the bill.
 * Shared so both clients use the same label.
 */
export function broadbandAccountLabel(id: BroadbandProviderId): string {
  return id === 'Smile' ? 'Smile account number' : 'Spectranet customer ID';
}

/**
 * Whether a value is plausibly a broadband account identifier.
 * Length and charset only: Smile numbers vary in length and Spectranet IDs are alphanumeric, and
 * the provider does the real check.
 */
export function isPlausibleBroadbandAccount(value: string | null | undefined): boolean {
  const trimmed = String(value ?? '').trim();
  return trimmed.length >= 4 && trimmed.length <= 32 && /^[A-Za-z0-9./-]+$/.test(trimmed);
}
