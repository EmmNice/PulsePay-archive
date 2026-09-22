/**
 * PulseGifts — the customer-facing name for gift cards.
 *
 * Defined once, on the server, because the server composes the strings a customer keeps: the
 * `transactions.note` that becomes a receipt line, the notification title, the email subject. Both
 * clients mirror it as their own named constant for the same reason `RECEIPT_PLATFORM_LINE` is
 * mirrored — three packages, no shared import path, so the defence against drift is that each copy is
 * a named constant rather than a literal typed into a template.
 *
 * ## Why the product has a PulsePay name at all
 *
 * This is the entire point of a white label. A customer buys a PulseGifts voucher from PulsePay; the
 * fulfilment house behind it is our operational detail and its name is banned from rendered copy by
 * `no-vendor-names-in-ui.test.ts`. Naming the product ourselves is what makes that ban livable —
 * without a name of our own, copy drifts toward either the vendor's name or a generic "gift card
 * partner", and the euphemism sweep bans that too.
 *
 * `PulseGifts` also fits the family the product already uses: PulsePay, Pulse Vault, and the mark
 * itself. A customer who has seen one recognises the next.
 *
 * ## Why the internal vocabulary stays "voucher"
 *
 * The table is `voucher_orders`, the control key is `vouchers_enabled`, the module is `vouchers/`.
 * That is deliberate and it is not an oversight to be tidied later:
 *
 *   · A `bank_controls` key is DATA. Renaming `vouchers_enabled` to `pulsegifts_enabled` later means
 *     migrating a row in a table an operator may already have set, and a half-migrated flag on a
 *     money-moving product is a product that is off when it reads as on.
 *   · The domain word is the stable one. Marketing names change; "a voucher with a code and a PIN"
 *     does not. `vault_enabled` backs the Discipline Vault for exactly this reason.
 *
 * So: `PulseGifts` everywhere a customer reads, `voucher` everywhere the code and the database speak.
 * Admin surfaces may label the control PulseGifts while its key stays `vouchers_enabled`.
 */

/** The product name. Never abbreviated, never pluralised into "PulseGift". */
export const PULSEGIFTS_NAME = "PulseGifts";

/**
 * The transaction note prefix, so every gift-card row in a statement reads the same way.
 *
 * Kept as a prefix rather than a whole sentence because the note is completed with the product the
 * customer chose — and that name comes from the provider's catalogue, which means it must be
 * sanitised before it lands here. A merchant called "Shoprite" is fine; the provider's own brand
 * appearing in a catalogue entry is not, and `no-vendor-names-in-ui.test.ts` will not catch it because
 * the string arrives at runtime rather than living in the source.
 */
export const PULSEGIFTS_NOTE_PREFIX = `${PULSEGIFTS_NAME} voucher`;

/**
 * Where it lives in the app: under Services, beside the other things a customer buys.
 *
 * Recorded here because it is a product decision rather than a routing detail — Services is the hub
 * for "spend money on something", which is what a gift card is, as opposed to Money (move it) or
 * Cards (hold it). The tile is registered in `pulsepay-mobile/lib/homeActions.ts` and in the web hub
 * that `NavGroupList` renders.
 */
export const PULSEGIFTS_SURFACE = "services" as const;
