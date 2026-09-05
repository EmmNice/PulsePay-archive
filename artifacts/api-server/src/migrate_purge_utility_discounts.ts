/**
 * Purge the inert cable and electricity entries from `biller_instant_discounts`.
 *
 * ## Why there is stale data to purge
 *
 * Those two kinds were never applied. `POST /api/cable/pay` and
 * `POST /api/electricity/pay` debit `amount + utility_convenience_fee` and have never
 * called `quoteDiscount`. But the admin editor offered the inputs, the endpoint served
 * them, and the mobile screens rendered them as a green "Save ₦200" pill on a package the
 * customer was then charged full price for.
 *
 * The code paths are gone: `customerFacingDiscountRules` stops them reaching a client, the
 * editor no longer offers the inputs, and `setDiscountRules` drops them on write. What
 * remains is the row somebody already saved, and a row is not harmless just because
 * nothing reads it:
 *
 *   • The admin GET deliberately still returns the unfiltered table, so an operator can
 *     see WHY a legacy value is being ignored. Once nothing can act on it, that
 *     explanation has served its purpose and the value is just clutter that reads like a
 *     configured discount.
 *   • Anyone reinstating a filtered code path later would silently reactivate a ₦200
 *     "discount" nobody remembers setting.
 *
 * So the data goes too, once.
 *
 * ## Why this rewrites JSON rather than deleting the row
 *
 * The key holds ONE object for all four kinds, and `airtime` and `data` are live and
 * commercially set. Deleting the row would wipe real airtime and data discounts — a
 * revenue change disguised as a cleanup. This reads the value, removes exactly two keys,
 * and writes it back.
 *
 * ## Why failure is not fatal
 *
 * Nothing reads the purged keys, so a failure leaves the system in the state it is already
 * in and the boot continues. It is logged at error level because a migration that silently
 * did nothing is indistinguishable from one that was never needed.
 *
 * Idempotent: after the first run there is nothing left to match, and the update is skipped
 * without a write.
 */
import { pool } from "./db.js";

const DISCOUNT_RULES_KEY = "biller_instant_discounts";

/** The kinds no purchase route applies. Mirrors APPLIED_DISCOUNT_KINDS in billerDiscounts.ts. */
const INERT_KINDS = ["cable", "electricity"] as const;

export async function runPurgeUtilityDiscountsMigration(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_name = 'bank_controls'`,
  );
  if (rows.length === 0) {
    console.log("[Migration] bank_controls absent — skipping utility discount purge");
    return;
  }

  const existing = await pool.query(`SELECT value FROM bank_controls WHERE key = $1`, [
    DISCOUNT_RULES_KEY,
  ]);
  const raw = existing.rows[0]?.value;
  if (!raw) {
    // Nothing ever configured. Not an error, and not worth a line in a healthy boot log.
    return;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(String(raw)) as Record<string, unknown>;
  } catch {
    /*
     * Unparseable. Left exactly as found rather than replaced with `{}`.
     *
     * `parseDiscountRules` already treats a malformed value as "no discounts", so the
     * broken row is inert on every read path. Overwriting it here would destroy whatever an
     * operator meant to type — including live airtime and data rules — to tidy up something
     * that is already having no effect.
     */
    console.error(
      `[Migration] ${DISCOUNT_RULES_KEY} is not valid JSON — left untouched. ` +
        `Discounts are already inactive while it stays this way; fix it in the admin editor.`,
    );
    return;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;

  const present = INERT_KINDS.filter((kind) => {
    const table = parsed[kind];
    return !!table && typeof table === "object" && Object.keys(table as object).length > 0;
  });
  if (present.length === 0) return; // Already clean.

  /*
   * What is being removed, named in the log.
   *
   * This is a destructive one-way edit to a commercial setting, and "purged 2 keys" is not
   * enough to reconstruct what was there if somebody later asks why their cable discount
   * vanished. The values were never applied, so printing them leaks nothing a customer was
   * ever charged.
   */
  for (const kind of present) {
    console.log(
      `[Migration] purging inert ${kind} discounts: ${JSON.stringify(parsed[kind])} ` +
        `(never applied at checkout — the utility fee is utility_convenience_fee)`,
    );
  }

  for (const kind of INERT_KINDS) delete parsed[kind];

  await pool.query(
    `UPDATE bank_controls SET value = $1, updated_at = NOW() WHERE key = $2`,
    [JSON.stringify(parsed), DISCOUNT_RULES_KEY],
  );

  console.log(
    `[Migration] biller_instant_discounts cleaned — ${present.join(" and ")} removed, ` +
      `airtime and data left untouched`,
  );
}
