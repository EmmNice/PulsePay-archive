/**
 * Bank Controls — reads live config from bank_controls table.
 * All financial routes check these before processing.
 */
import { db } from "./db";
import { bankControls } from "@shared/schema";
import { eq } from "drizzle-orm";

export interface BankControlDefaults {
  transfers_enabled: boolean;
  airtime_enabled: boolean;
  data_enabled: boolean;
  electricity_enabled: boolean;
  cable_enabled: boolean;
  virtual_cards_enabled: boolean;
  vault_enabled: boolean;
  wallet_funding_enabled: boolean;
  transfer_fee_percent: number;
  maintenance_mode: boolean;
  maintenance_message: string;
  // Velocity limits
  max_daily_transfer_ngn: number;
  max_single_transfer_ngn: number;
  min_transfer_ngn: number;
  max_add_funds_daily_ngn: number;
  // Float alert threshold (USD) — triggers low-balance email/badge when provider float drops below
  float_alert_threshold_usd: number;
}

const DEFAULTS: BankControlDefaults = {
  transfers_enabled: true,
  airtime_enabled: true,
  data_enabled: true,
  electricity_enabled: true,
  cable_enabled: true,
  virtual_cards_enabled: true,
  vault_enabled: true,
  wallet_funding_enabled: true,
  transfer_fee_percent: 0.5,
  maintenance_mode: false,
  maintenance_message: "PulsePay is under maintenance. Please check back soon.",
  // Velocity limits — CBN-aligned defaults
  max_daily_transfer_ngn: 1000000,      // ₦1M daily cap
  max_single_transfer_ngn: 500000,      // ₦500k per transaction
  min_transfer_ngn: 100,                // ₦100 minimum
  max_add_funds_daily_ngn: 5000000,     // ₦5M daily funding cap
  // Float monitoring
  float_alert_threshold_usd: 1000,      // Alert when card provider float < $1,000
};

export async function getControl(key: keyof BankControlDefaults): Promise<string> {
  const [row] = await db.select({ value: bankControls.value }).from(bankControls).where(eq(bankControls.key, key));
  return row?.value ?? String(DEFAULTS[key]);
}

export async function getControlBool(key: keyof BankControlDefaults): Promise<boolean> {
  const val = await getControl(key);
  return val === "true" || val === "1";
}

export async function getControlNumber(key: keyof BankControlDefaults): Promise<number> {
  const val = await getControl(key);
  const n = parseFloat(val);
  return isNaN(n) ? (DEFAULTS[key] as number) : n;
}

export async function seedDefaultControls(): Promise<void> {
  for (const [key, defaultVal] of Object.entries(DEFAULTS)) {
    const [existing] = await db.select({ id: bankControls.id }).from(bankControls).where(eq(bankControls.key, key));
    if (!existing) {
      await db.insert(bankControls).values({ key, value: String(defaultVal), description: `Default: ${defaultVal}` });
    }
  }
  console.log("[Controls] Default bank controls seeded.");
}
