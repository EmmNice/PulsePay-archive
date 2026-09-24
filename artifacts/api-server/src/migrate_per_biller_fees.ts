import { pool } from "./db.js";

const FEES_KEY = "vas_convenience_fees";
const LEGACY_FEE_KEY = "utility_convenience_fee";
const LEGACY_ENABLED_KEY = "vas_convenience_fee_enabled";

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

  const existing = await readControl(FEES_KEY);
  if (existing) {
    try {
      const parsed = JSON.parse(existing) as Record<string, unknown>;
      const hasEntries = ["cable", "electricity"].some((kind) => {
        const table = parsed?.[kind];
        return !!table && typeof table === "object" && Object.keys(table as object).length > 0;
      });
      if (hasEntries) return;
    } catch {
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
