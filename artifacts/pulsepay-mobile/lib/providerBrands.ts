/**
 * lib/providerBrands.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * The canonical list of billers PulsePay sells, with each one's brand identity.
 *
 * ## Why this exists
 *
 * Two problems, one cause.
 *
 * **The screens had no brand identity.** Airtime, data, cable and electricity rendered
 * their providers as plain text rows. A customer topping up their line looks for the MTN
 * yellow or the Airtel red — that recognition is how they confirm they picked the right one
 * before spending money, and it is most of what makes a payments app feel finished rather
 * than functional. Every bank app in this market shows the mark.
 *
 * **The lists were duplicated per screen.** `NETWORKS` was declared separately in
 * `airtime.tsx` and `data-plans.tsx`, `PROVIDERS` in `cable.tsx`, `DISCOS` in
 * `electricity.tsx`. Four hand-maintained copies of the same catalogue, already drifting.
 * Adding a biller meant remembering which files to edit, and the one that got forgotten
 * would silently offer a different set than the screen next to it.
 *
 * ## Why brand COLOUR and a drawn mark, not downloaded logo images
 *
 * A deliberate decision, not a shortcut:
 *
 *   - **Licensing.** MTN's, Airtel's and DStv's logos are their trademarks. Bundling their
 *     artwork into a distributed binary is a rights question nobody has answered here, and
 *     the answer is not ours to assume. A brand's colour and its name in text are
 *     descriptive use — the same thing a printed receipt does.
 *   - **Size and reliability.** Ten raster logos at every density is a heavier download on a
 *     Nigerian mobile connection, and remote logos would mean a payment screen whose
 *     provider tiles are blank until the network answers — on the exact screen where a
 *     customer is deciding where their money goes.
 *   - **Consistency.** Sourced logos arrive at different aspect ratios, with different
 *     internal padding and different backgrounds. Drawn marks share one geometry, so a row
 *     of them lines up instead of looking assembled.
 *   - **iOS parity for free.** No asset catalogue, no density variants, no per-platform
 *     work. It renders identically on both, which matters because iOS has not shipped yet
 *     and this must not become a second job when it does.
 *
 * ## Pure by design
 *
 * No React, no React Native imports — so the catalogue is unit-testable, and the same data
 * can feed the web app later. `components/ProviderMark.tsx` is the only thing that draws it.
 */

import { DISCOS as SHARED_DISCOS } from '@workspace/nigeria';

export type BillerKind = 'network' | 'cable' | 'disco' | 'broadband';

export interface ProviderBrand {
  /** The id the API expects. Never changed for cosmetic reasons. */
  id: string;
  /** What the customer reads. */
  label: string;
  /** Which catalogue this belongs to. */
  kind: BillerKind;
  /** Brand background, official where the brand publishes one. */
  bg: string;
  /** Foreground chosen for contrast against `bg`, not for taste. */
  fg: string;
  /**
   * The text drawn inside the mark.
   *
   * Set in each brand's own convention — MTN capitalises, airtel and glo are lowercase
   * wordmarks — because a mark that ignores the brand's own styling reads as a knock-off.
   * Kept to four characters or fewer so it stays legible at 40px.
   */
  mark: string;
  /** Longer helper text where a customer may not recognise an abbreviation. */
  hint?: string;
}

/**
 * Mobile networks.
 *
 * Ids match `NETWORK_IDS` in `@workspace/nigeria`, which `detectNetwork()` returns from a
 * phone prefix — so a detected network can be looked up here directly. A mismatch would
 * silently fail to highlight the tile the customer's own number selected.
 */
export const NETWORK_BRANDS: readonly ProviderBrand[] = [
  { id: 'MTN', label: 'MTN', kind: 'network', bg: '#FFCC00', fg: '#111111', mark: 'MTN' },
  { id: 'Airtel', label: 'Airtel', kind: 'network', bg: '#E40000', fg: '#FFFFFF', mark: 'airtel' },
  { id: 'Glo', label: 'Glo', kind: 'network', bg: '#00A651', fg: '#FFFFFF', mark: 'glo' },
  /*
   * ── 9mobile is T2 now, and I had this backwards ────────────────────────────
   *
   * The network rebranded to T2. An earlier version of this app knew that — the comments in
   * `airtime.tsx` and `data-plans.tsx` still say "9mobile rebranded to T2, so the label is
   * 'T2' while the id stays '9mobile'" — and I changed the label to "9mobile" believing the
   * "T2" I found was a bug. It was correct, and I overwrote it, then wrote a test asserting
   * the wrong answer.
   *
   * The lesson worth keeping: an unfamiliar brand name is not evidence of a bug. Two files
   * documented the rename in prose and I read past both of them.
   *
   * The ID STAYS `9mobile`. It is what `POST /api/airtime/purchase` and the data-plan lookup
   * expect and what `detectNetwork()` returns from a phone prefix; renaming it would be a
   * silent payment failure discovered after somebody has typed an amount. Only the label and
   * the mark are the brand.
   *
   * Colour is T2's orange, taken from the logo supplied. Drawn as a wordmark for the same
   * reasons as every other brand here — see the file header — rather than bundling the logo:
   * a trademarked image in a distributed binary is a rights question that is not ours to
   * assume, and a remote one is a blank tile on the screen where money is committed.
   */
  /*
   * The foreground is near-black rather than white, and only the foreground changed.
   *
   * White on this orange measures 2.86:1, under the 3:1 floor for large text — and unlike MTN or
   * DStv, whose tiles get covered by real artwork, nothing resolves at the logo CDN for T2. So this
   * drawn wordmark is permanently what a customer reads while choosing where to send money. The
   * brand orange above is untouched: it came from supplied artwork and it is the recognition cue,
   * which the text colour is not.
   */
  { id: '9mobile', label: 'T2', kind: 'network', bg: '#FF6B00', fg: '#111111', mark: 'T2' },
];

/**
 * Pay-TV. Ids are the ones `POST /api/cable/subscribe` expects — `DSTV`, `GOTV`,
 * `Startimes`, including that last one's mixed case — not tidied versions of them.
 *
 * GOtv's colour was `#E4003A` here before, which is a red. GOtv's brand is lime green; the
 * red belongs to Airtel. A wrong brand colour is worse than no colour at all, because a
 * customer scanning for the mark they recognise is being actively misdirected on a payment
 * screen.
 */
export const CABLE_BRANDS: readonly ProviderBrand[] = [
  { id: 'DSTV', label: 'DStv', kind: 'cable', bg: '#0067B1', fg: '#FFFFFF', mark: 'DStv' },
  { id: 'GOTV', label: 'GOtv', kind: 'cable', bg: '#A6CE39', fg: '#14310A', mark: 'GOtv' },
  { id: 'Startimes', label: 'StarTimes', kind: 'cable', bg: '#E8500E', fg: '#FFFFFF', mark: 'ST' },
];

/**
 * Broadband — Smile and Spectranet.
 *
 * These were missing, and the symptom was a customer-visible one: the broadband screen drew a
 * neutral slate tile reading `SPE`, because `brandFor('Spectranet')` found nothing and
 * `fallbackBrand` does what it says — first three letters, no colour. The remote catalogue could
 * not help either, since neither provider had a row in `biller_brands` to compose a logo URL from.
 * Both halves are now filled: this gives the tile its brand identity at first paint, and the seed
 * in `migrate_biller_brands.ts` gives it a real logo to fade in over the top.
 *
 * Ids match `BROADBAND_PROVIDER_IDS` in `@workspace/nigeria`, which is what the broadband screen
 * renders from and what `POST /api/data/topup` accepts as `provider`. Same rule as the networks
 * above: a cosmetically tidier id here would silently stop matching.
 *
 * Colours are sampled from each brand's own published wordmark, and cross-checked against the
 * colour tokens in their own stylesheets — Spectranet's navy and Smile's lime both agree between
 * the two sources. That double-check is deliberate: the note on `CABLE_BRANDS` below records what
 * happened when a colour was assumed instead, and a wrong mark on a payment screen actively
 * misdirects the customer who is scanning for the one they recognise.
 *
 * Lowercase wordmarks because that is how both brands set their own name, the same reason `airtel`
 * and `glo` are lowercase. `smile` is five characters, which `markFontSize` already handles — the
 * existing `KEDCO` tile is the same length.
 */
export const BROADBAND_BRANDS: readonly ProviderBrand[] = [
  { id: 'Smile', label: 'Smile', kind: 'broadband', bg: '#B0D235', fg: '#14310A', mark: 'smile' },
  { id: 'Spectranet', label: 'Spectranet', kind: 'broadband', bg: '#2B328B', fg: '#FFFFFF', mark: 'spec' },
];

/**
 * Electricity distribution companies.
 *
 * Initials rather than wordmarks: the discos are known by their acronyms, and "EKEDC" does
 * not fit a 40px tile legibly. `hint` carries the full name so the customer is never asked
 * to decode an abbreviation on a screen where they are about to pay a bill — the tile shows
 * the mark, the row shows the name.
 *
 * Colours are each disco's own where they publish one and a distinct, tasteful assignment
 * where they do not. What matters at this size is that no two adjacent tiles collide, so a
 * customer scanning the list can tell them apart at a glance.
 *
 * Ids are exactly the eight `POST /api/electricity/pay` accepts. Deliberately NOT the full
 * national list of eleven discos: adding YEDC or Kaduna here would put a tile on the screen
 * that the API refuses, which is a worse defect than an absent one — the customer picks it,
 * enters a meter number and an amount, and only then finds out.
 */
/**
 * The tile treatment for each DISCO — the only part that is this app's business.
 *
 * The ids, labels and coverage hints come from `@workspace/nigeria` so they cannot
 * drift from the server's product map or from the web app. That drift was real: web
 * had its own nine entries whose ids shared NOTHING with these eight, so every web
 * electricity payment built a product key the server could not resolve, after
 * debiting the customer.
 *
 * Keyed by id, so a DISCO added to the shared list appears here automatically with a
 * neutral tile rather than vanishing, and one removed from it disappears from the UI
 * without anybody having to remember this file.
 */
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
    // A DISCO the shared list knows about but this app has no artwork for still gets a
    // usable tile. Neutral slate rather than a guess at their brand colour.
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

/** Every biller, in one place. */
export const ALL_BRANDS: readonly ProviderBrand[] = [
  ...NETWORK_BRANDS,
  ...CABLE_BRANDS,
  ...BROADBAND_BRANDS,
  ...DISCO_BRANDS,
];

/**
 * Look a biller up, tolerantly.
 *
 * Case- and separator-insensitive, because these ids arrive from three directions that do
 * not agree: the customer's tap (our own id), `detectNetwork()` from a phone prefix, and a
 * stored transaction from the API, which has historically used both `dstv` and `DSTV`. A
 * lookup that missed on case would render an unbranded tile for a provider we support, which
 * looks exactly like a bug and is impossible to distinguish from one.
 */
export function brandFor(id: string | null | undefined): ProviderBrand | null {
  if (!id) return null;
  const key = id.trim().toLowerCase().replace(/[\s_-]+/g, '');
  return ALL_BRANDS.find((b) => b.id.toLowerCase().replace(/[\s_-]+/g, '') === key) ?? null;
}

/** The brands for one catalogue, in display order. */
export function brandsOfKind(kind: BillerKind): readonly ProviderBrand[] {
  return ALL_BRANDS.filter((b) => b.kind === kind);
}

/**
 * A neutral mark for a provider we have no brand for.
 *
 * Returned rather than `null` so a caller can always render something. A biller added to the
 * API before it is added here still gets a legible tile with its own initials instead of an
 * empty square — the screen degrades in appearance, never in function.
 */
export function fallbackBrand(id: string, kind: BillerKind = 'network'): ProviderBrand {
  const letters = id.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || '?';
  return { id, label: id, kind, bg: '#2A2D34', fg: '#FFFFFF', mark: letters };
}

/**
 * Font size for a mark, so a four-character wordmark and a single digit both sit right.
 *
 * Derived rather than hand-set per brand: a table of sizes is one more thing to forget when
 * a biller is added, and the relationship is simple enough to compute.
 */
export function markFontSize(mark: string, tile: number): number {
  const perChar = mark.length <= 1 ? 0.5 : mark.length <= 3 ? 0.34 : mark.length <= 4 ? 0.26 : 0.2;
  return Math.round(tile * perChar);
}
