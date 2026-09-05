/**
 * Carry the single flat utility fee into the per-biller table, once.
 *
 * ## Why
 *
 * `utility_convenience_fee` was ONE figure applied to electricity and cable alike, because
 * `computeUtilityConvenienceFee()` took no arguments and both routes called it identically.
 * "₦200 on DSTV, ₦100 on Startimes, nothing on electricity" was not expressible.
 * `vas_convenience_fees` replaces it with a per-biller map.
 *
 * ## What this does, and the one judgement in it
 *
 * If the old flat fee was ENABLED and non-zero, its value is copied to every cable biller
 * AND every disco — so the deployment keeps charging exactly what it charged the day before.
 * A migration of a pricing control must not change any price; an operator narrows it
 * afterwards, deliberately, in the admin panel.
 *
 * If it was DISABLED, nothing is written. Seeding figures behind a switch that is off would
 * mean that flipping the master switch later starts charging fees for billers nobody chose —
 * which is the opposite of the explicitness this whole change is for.
 *
 * Idempotent: it only writes when `vas_convenience_fees` is absent or empty, so a second
 * boot leaves an operator's edits alone. That guard is what makes it safe to run forever.
 *
 * Not fatal. If it fails, `vas_convenience_fees` stays empty, `feeForBiller` finds no entry,
 * and no fee is charged. Charging nothing is the safe direction for a failed pricing
 * migration; charging a guess is not.
 */
import { pool } from "./db.js";

const FEES_KEY = "vas_convenience_fees";
const LEGACY_FEE_KEY = "utility_convenience_fee";
const LEGACY_ENABLED_KEY = "vas_convenience_fee_enabled";

/**
 * The billers the legacy flat fee would have applied to.
 *
 * Hardcoded deliberately, and only here: this is a one-time translation of a historic
 * setting, not a catalogue. The live biller list comes from the provider
 * (billerCatalogue.ts). If a disco is missing from this list it simply gets no fee, which
 * is the safe direction — and the operator can add it in the panel.
 */
const CABLE_BILLERS = ["DSTV", "GOTV", "Startimes"];
const DISCOS = ["IKEJA", "EKO", "AEDC", "PHED", "KANO", "ENUGU", "IBEDC", "BEDC", "JOS", "KADUNA"];

async function readControl(key: string): Promise<string | null> {
  const { rows } = await pool.query(`SELECT value FROM bank_controls WHERE key = $1`, [key]);
  const value = rows[0]?.value;
  return value === undefined || value === null ? null : String(value);
}

export async function runPerBillerFeesMigration(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'bank_controls'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] bank_controls absent — skipping per-biller fee translation");
    return;
  }

  /*
   * Already populated? Leave it completely alone.
   *
   * This is the idempotency guard AND the safety guard: once an operator has set per-biller
   * fees, re-running must never overwrite them with a translation of a legacy value they
   * have deliberately moved away from.
   */
  const existing = await readControl(FEES_KEY);
  if (existing) {
    try {
      const parsed = JSON.parse(existing) as Record<string, unknown>;
      const hasEntries = ["cable", "electricity"].some((kind) => {
        const table = parsed?.[kind];
        return !!table && typeof table === "object" && Object.keys(table as object).length > 0;
      });
      if (hasEntries) return; // Operator-configured. Done.
    } catch {
      /*
       * Unparseable. Left as found rather than replaced: `parseUtilityFees` already treats
       * it as "no fees", so it is inert, and overwriting would destroy whatever an operator
       * meant to type in order to tidy up something that is charging nothing anyway.
       */
      console.error(
        `[Migration] ${FEES_KEY} is not valid JSON — left untouched. No fee is being charged ` +
          `while it stays this way; fix it in the admin panel.`,
      );
      return;
    }
  }

  const enabledRaw = (await readControl(LEGACY_ENABLED_KEY)) ?? "false";
  const enabled = enabledRaw.trim().toLowerCase() === "true";
  if (!enabled) {
    /*
     * The switch is off, so nothing was being charged and nothing should be seeded. Writing
     * figures now would mean that turning the master switch on later starts charging fees
     * for billers nobody selected.
     */
    console.log(
      "[Migration] utility fee is disabled — leaving vas_convenience_fees empty so no " +
        "biller carries a fee until one is set deliberately",
    );
    return;
  }

  const legacyRaw = (await readControl(LEGACY_FEE_KEY)) ?? "0";
  const legacy = Number.parseFloat(legacyRaw);
  if (!Number.isFinite(legacy) || legacy <= 0) {
    console.log("[Migration] legacy utility fee is zero or unset — nothing to carry forward");
    return;
  }

  const table = {
    cable: Object.fromEntries(CABLE_BILLERS.map((b) => [b, legacy])),
    electricity: Object.fromEntries(DISCOS.map((d) => [d, legacy])),
  };
  const value = JSON.stringify(table);

  await pool.query(
    `INSERT INTO bank_controls (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
    [FEES_KEY, value],
  );

  console.log(
    `[Migration] carried the ₦${legacy} flat utility fee onto every cable biller and disco. ` +
      `Behaviour is unchanged — narrow it per biller in Admin → Biller Pricing.`,
  );
}
