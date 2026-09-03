/**
 * The electricity distribution companies PulsePay can actually vend to.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS IS SHARED CODE AND NOT A LIST IN EACH APP
 * ─────────────────────────────────────────────────────────────────────────────
 * It was a list in each app, and they had drifted to the point of having **no id in
 * common**:
 *
 *   mobile / server / biller_brands :  IKEJA, EKO, AEDC, PHED, KANO, ENUGU, IBEDC, BEDC
 *   web (pages/Electricity.tsx)     :  "IKEDC (Ikeja)", "EKEDC (Eko)", "AEDC (Abuja)",
 *                                      "KEDCO (Kano)", "PHED (Port Harcourt)", "JED (Jos)",
 *                                      "EEDC (Enugu)", "IBEDC (Ibadan)", "KAEDCO (Kaduna)"
 *
 * Zero overlap. Not one string matched.
 *
 * That was not cosmetic. `POST /api/electricity/pay` builds its provider product key
 * as `` `${disco}:${type}` `` and looks it up in the `bills_product_map_9psb` map,
 * whose keys are the eight ids on the first line. A web payment therefore asked for
 * `"IKEDC (Ikeja):prepaid"`, which cannot be in that map — and because the route's
 * schema had `disco: z.string()`, nothing rejected it. The customer's wallet was
 * **debited first** and the impossibility was discovered afterwards.
 *
 * Web also offered Jos and Kaduna, which PulsePay cannot vend at all, and omitted
 * Benin, which it can.
 *
 * So the list lives here, in a package all three already depend on, and the route's
 * schema is built from it — which makes an unknown id a validation error before any
 * money moves, instead of a mystery afterwards.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CHANGING THIS LIST
 * ─────────────────────────────────────────────────────────────────────────────
 * `id` is sent to the payment provider. It is NOT a display string and must never be
 * "tidied" — renaming one is a silent vending failure that a customer only discovers
 * after typing a meter number and an amount. The customer-facing string is `label`.
 *
 * Adding a DISCO here is not enough to make it work: `bills_product_map_9psb` must
 * also carry `<id>:prepaid` and `<id>:postpaid`. A tile for a DISCO with no mapping
 * is the bug this file exists to prevent, pointed the other way.
 */

export interface Disco {
  /** Sent to the provider. Also the `biller_brands.biller_id` and the product-map key. */
  id: string;
  /** What the customer reads. Safe to change. */
  label: string;
  /** Coverage, shown as a subtitle so somebody can tell Eko from Ikeja. */
  hint: string;
}

/**
 * The eight, in the order they should appear.
 *
 * Order matches `biller_brands.sort_order` so the tiles do not reshuffle between the
 * two apps for no reason.
 */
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
