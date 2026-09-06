/**
 * Which network a Nigerian mobile number belongs to.
 *
 * ## Why this is shared, and why it is only a guess
 *
 * Two clients needed it and neither had it in a usable state. The web pages each
 * carried their own copy of a prefix table — byte-identical duplicates, and both
 * missing MTN's 0810 and 0814, Glo's 0811, and several Airtel ranges. The mobile
 * screens had no detection at all: the network chip simply defaulted to MTN, and the
 * customer had to notice and correct it.
 *
 * That default produced the reported bug. On the Buy Data screen the chip said MTN
 * while the plan list header said "GLO · live prices" for the same number, because the
 * plans came from the provider's own lookup on the typed MSISDN and the chip came from
 * nowhere. The chip is what gets posted, and the server forwards it to 9PSB — so a
 * wrong chip is not cosmetic, it buys airtime on the wrong network's product key.
 *
 * ## The authority order, which matters
 *
 * This table is deliberately NOT the last word:
 *
 *   1. The provider's `getPhoneNetwork` lookup is authoritative. It knows about
 *      ported numbers, and number portability has been live in Nigeria since 2013 —
 *      no prefix table can ever be right about a ported line.
 *   2. This function is for the instant feedback a prefix table can give while the
 *      customer is still typing, before any request has been made.
 *   3. An unrecognised prefix returns null rather than a guess. Silently choosing a
 *      network is how the original bug shipped, and "we don't know yet" is a state
 *      the UI can show honestly.
 */

/**
 * Network ids as the BACKEND enum names them.
 *
 * These strings are posted to `/api/airtime/topup` and `/api/data/topup` and end up in
 * the provider product key, so they are a wire contract, not labels. `9mobile` is the
 * id even though the brand is now displayed as T2.
 */
export const NETWORK_IDS = ["MTN", "Airtel", "Glo", "9mobile"] as const;
export type NetworkId = (typeof NETWORK_IDS)[number];

/**
 * Prefix → network, four digits in local form.
 *
 * Only well-established allocations are listed. Contested or historical ranges (0704,
 * the old CDMA blocks) are deliberately absent: returning null for them lets the
 * customer choose, which is better than being confidently wrong about their line.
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
 *
 * The provider answers in its own casing and naming — `MTN`, `AIRTEL`, `GLO`,
 * `9MOBILE`, sometimes `ETISALAT` for the network 9mobile used to be, and `T2` for the
 * name it is being rebranded to. Comparing those to a chip id with `===` is how the
 * screen ended up showing "MTN" selected next to "GLO · live prices": the two strings
 * described the same thing and could not be compared.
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
 * ── BROADBAND PROVIDERS ─────────────────────────────────────────────────────
 *
 * Smile and Spectranet, kept deliberately SEPARATE from `NETWORK_IDS` above.
 *
 * They are not mobile networks and must not be modelled as ones. A customer buying a Smile bundle
 * types an ACCOUNT NUMBER, not a phone line — so none of the machinery that makes `NetworkId` work
 * applies: there is no prefix to detect, `detectNetwork` can never return one, and the provider that
 * resolves an MSISDN to a network (9PSB) does not know these exist.
 *
 * That distinction is the whole reason broadband shipped unreachable the first time. The vending path
 * was complete, but the only way to ask for a bundle was a screen that inferred the network from a
 * phone number — an inference that can never produce "Smile". Adding these to `NETWORK_IDS` would
 * have repeated the mistake in a different place: every `detectNetwork` caller would have gained a
 * value it can never return, and the customer would still have had no way to say what they wanted.
 *
 * A broadband purchase is therefore an explicit CHOICE, all the way down.
 */
export const BROADBAND_PROVIDER_IDS = ['Smile', 'Spectranet'] as const;
export type BroadbandProviderId = (typeof BROADBAND_PROVIDER_IDS)[number];

/** Match a provider name from any source — a client, a stored key — onto our id. */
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
 * What to call the number the customer has to type.
 *
 * They genuinely differ, and getting it wrong is not cosmetic: a customer told to enter an "account
 * number" when their provider calls it a "customer ID" will look for something that does not exist on
 * their bill and give up. Held here so both clients say the same thing.
 */
export function broadbandAccountLabel(id: BroadbandProviderId): string {
  return id === 'Smile' ? 'Smile account number' : 'Spectranet customer ID';
}

/**
 * Is this plausibly a broadband account identifier?
 *
 * Deliberately loose — length only, with no format rule. Smile issues numeric account numbers of
 * varying length and Spectranet customer IDs are alphanumeric, so a strict pattern would reject
 * valid customers, and the authoritative check is the provider's own. Refusing something obviously
 * incomplete is worth doing client-side; guessing their format is not.
 */
export function isPlausibleBroadbandAccount(value: string | null | undefined): boolean {
  const trimmed = String(value ?? '').trim();
  return trimmed.length >= 4 && trimmed.length <= 32 && /^[A-Za-z0-9./-]+$/.test(trimmed);
}
