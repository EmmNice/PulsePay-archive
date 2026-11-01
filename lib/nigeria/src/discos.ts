/**
 * The electricity distribution companies PulsePay can vend to, shared by mobile, web and server.
 *
 * `POST /api/electricity/pay` builds its schema from this list, so an unknown id fails validation
 * before the wallet is debited. The route looks up `${disco}:${type}` in `bills_product_map_9psb`.
 *
 * `id` is sent to the provider and must never be renamed; the customer-facing string is `label`.
 * A new DISCO also needs `<id>:prepaid` and `<id>:postpaid` entries in `bills_product_map_9psb`.
 */

export interface Disco {
  /** Sent to the provider. Also the `biller_brands.biller_id` and the product-map key. */
  id: string;
  /** What the customer reads. Safe to change. */
  label: string;
  /** Coverage, shown as a subtitle so somebody can tell Eko from Ikeja. */
  hint: string;
}

/** Display order, matching `biller_brands.sort_order` so both apps show the same order. */
export const DISCOS: readonly Disco[] = [
  { id: "IKEJA", label: "Ikeja Electric",         hint: "Lagos mainland — Ikeja, Shomolu, Oshodi" },
  { id: "EKO",   label: "Eko Electric",           hint: "Lagos island — Lekki, Ajah, Victoria Island" },
  { id: "AEDC",  label: "Abuja Electric",         hint: "FCT, Niger, Kogi, Nasarawa" },
  { id: "PHED",  label: "Port Harcourt Electric", hint: "Rivers, Bayelsa, Cross River, Akwa Ibom" },
  { id: "KANO",  label: "Kano Electric",          hint: "Kano, Jigawa, Katsina" },
  { id: "ENUGU", label: "Enugu Electric",         hint: "Enugu, Anambra, Abia, Imo, Ebonyi" },
  { id: "IBEDC", label: "Ibadan Electric",        hint: "Oyo, Ogun, Osun, Kwara" },
  { id: "BEDC",  label: "Benin Electric",         hint: "Edo, Delta, Ondo, Ekiti" },
] as const;

/** Just the ids, for building a schema enum or validating an inbound value. */
export const DISCO_IDS: readonly string[] = DISCOS.map((d) => d.id);

/**
 * A tuple type for `z.enum`, which needs at least one literal and rejects
 * `string[]`. Kept next to the list so adding a DISCO needs no second edit.
 */
export const DISCO_ID_TUPLE = DISCOS.map((d) => d.id) as [string, ...string[]];

/** Whether a value is a DISCO this platform can actually vend to. */
export function isKnownDisco(value: string | null | undefined): boolean {
  return typeof value === "string" && DISCO_IDS.includes(value);
}

/** The record for an id, or undefined. */
export function discoById(id: string | null | undefined): Disco | undefined {
  return DISCOS.find((d) => d.id === id);
}
