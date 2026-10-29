import { db } from "./db";
import { bankControls } from "@workspace/db";
import { eq } from "drizzle-orm";
import { MANDATE_MIN_HEADROOM_NGN } from "./subscriptions/mandate";
import { CASHBACK_MAX_PERCENT, CASHBACK_RATE_CONTROLS } from "./cashback/limits";

export interface BankControlDefaults {
  transfers_enabled: boolean;
  airtime_enabled: boolean;
  data_enabled: boolean;
  electricity_enabled: boolean;
  cable_enabled: boolean;
  virtual_cards_enabled: boolean;
  ngn_card_money_movement_enabled: boolean;
  vouchers_enabled: boolean;
  vault_enabled: boolean;
  wallet_funding_enabled: boolean;
  wallet_provisioning_enabled: boolean;
  maintenance_mode: boolean;
  maintenance_message: string;
  max_daily_transfer_ngn: number;
  max_single_transfer_ngn: number;
  min_transfer_ngn: number;
  max_add_funds_daily_ngn: number;
  float_alert_threshold_usd: number;
  inbound_fee_enabled: boolean;
  inbound_fee_type: string;
  inbound_flat_rate: number;
  inbound_percentage_rate: number;
  inbound_cap: number;
  vas_convenience_fee_enabled: boolean;
  utility_convenience_fee: number;
  vas_convenience_fees: string;
  absorb_kyc_costs: boolean;
  kyc_lookup_fee: number;
  outbound_fee_flat_rate: number;
  /*
   * PulsePay-to-PulsePay pricing — its own transfer type, priced apart from bank transfers
   * (admin_pricing_tiers / outbound_fee_flat_rate are untouched by these). See pricing.ts
   * `quoteP2PTransferFee`. Defaults keep today's behaviour: every PulsePay transfer is free.
   *   p2p_pricing_mode          "free" (unlimited, no fee ever) | "allowance"
   *   p2p_free_daily_allowance  free PulsePay transfers per customer per day, in "allowance" mode
   *   p2p_fee_after_allowance   naira charged per transfer once the day's allowance is used
   *   p2p_allowance_reset       "lagos_day" (resets at midnight, Lagos time) | "rolling_24h"
   */
  p2p_pricing_mode: string;
  p2p_free_daily_allowance: number;
  p2p_fee_after_allowance: number;
  p2p_allowance_reset: string;
  airtime_commission_percent: number;
  data_commission_percent: number;
  /** Largest cashback any single airtime or data purchase can earn, in naira. 0 = no cap. */
  cashback_max_per_txn_ngn: number;
  /** Total cashback the programme may pay out (earned minus reversed), in naira. 0 = no budget cap. */
  cashback_budget_ngn: number;
  referral_cash_reward_ngn: number;
  referral_cash_budget_cap_ngn: number;
  referral_cash_paid_ngn: number;
  referral_auto_payout: boolean;
  referral_enabled: boolean;
  referral_funding_threshold_ngn: number;
  admin_webauthn_required: boolean;
}

export const REFERRAL_CASH_REWARD_NGN_DEFAULT = 500;

export const REFERRAL_CASH_BUDGET_CAP_NGN_DEFAULT = 1_000_000;
export const REFERRAL_FUNDING_THRESHOLD_NGN_DEFAULT = 1_000;

const DEFAULTS: BankControlDefaults = {
  transfers_enabled: true,
  airtime_enabled: true,
  data_enabled: true,
  electricity_enabled: true,
  cable_enabled: true,
  virtual_cards_enabled: true,
  ngn_card_money_movement_enabled: false,
  vouchers_enabled: false,
  vault_enabled: true,
  wallet_funding_enabled: true,
  wallet_provisioning_enabled: true,
  maintenance_mode: false,
  maintenance_message: "PulsePay is under maintenance. Please check back soon.",
  max_daily_transfer_ngn: 1000000,
  max_single_transfer_ngn: 500000,
  min_transfer_ngn: 100,
  max_add_funds_daily_ngn: 5000000,
  float_alert_threshold_usd: 0,
  inbound_fee_enabled: false,
  inbound_fee_type: "flat",
  p2p_pricing_mode: "free",
  p2p_free_daily_allowance: 5,
  p2p_fee_after_allowance: 0,
  p2p_allowance_reset: "lagos_day",
  inbound_flat_rate: 25,
  inbound_percentage_rate: 0.5,
  inbound_cap: 50,
  vas_convenience_fee_enabled: false,
  utility_convenience_fee: 100,
  vas_convenience_fees: "{}",
  absorb_kyc_costs: true,
  kyc_lookup_fee: 50,
  outbound_fee_flat_rate: 50,
  airtime_commission_percent: 5,
  data_commission_percent: 0,
  cashback_max_per_txn_ngn: 5000,
  cashback_budget_ngn: 0,
  referral_cash_reward_ngn: REFERRAL_CASH_REWARD_NGN_DEFAULT,
  referral_cash_budget_cap_ngn: REFERRAL_CASH_BUDGET_CAP_NGN_DEFAULT,
  referral_cash_paid_ngn: 0,
  referral_auto_payout: false,
  referral_funding_threshold_ngn: REFERRAL_FUNDING_THRESHOLD_NGN_DEFAULT,
  referral_enabled: true,
  admin_webauthn_required: false,
};

export const CONTROL_KEYS = Object.keys(DEFAULTS) as (keyof BankControlDefaults)[];

export function isControlKey(key: string): key is keyof BankControlDefaults {
  return Object.prototype.hasOwnProperty.call(DEFAULTS, key);
}

export function parseControlBool(raw: string): boolean | null {
  const t = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on", "y", "t"].includes(t)) return true;
  if (["false", "0", "no", "off", "n", "f"].includes(t)) return false;
  return null;
}

export function validateControlValue(
  key: keyof BankControlDefaults,
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  const expected = DEFAULTS[key];
  const str = String(raw).trim();

  if (typeof expected === "boolean") {
    const parsed = parseControlBool(str);
    if (parsed === null) {
      return { ok: false, error: `${key} expects a boolean (true/false), got "${str}"` };
    }
    return { ok: true, value: parsed ? "true" : "false" };
  }

  if (typeof expected === "number") {
    const n = Number(str);
    if (!Number.isFinite(n)) return { ok: false, error: `${key} expects a number, got "${str}"` };
    if (n < 0) return { ok: false, error: `${key} cannot be negative` };
    if (key.endsWith("_percent") && n > 100) {
      return { ok: false, error: `${key} is a percentage and cannot exceed 100` };
    }
    // These two set the airtime and data CASHBACK rate (see cashback/engine.ts).
    if ((CASHBACK_RATE_CONTROLS as readonly string[]).includes(key) && n > CASHBACK_MAX_PERCENT) {
      return { ok: false, error: `${key} sets the cashback rate and cannot exceed ${CASHBACK_MAX_PERCENT}%` };
    }
    if (key === "cashback_max_per_txn_ngn" && n > 50_000) {
      return { ok: false, error: `${key} cannot exceed ₦50,000` };
    }
    if (key === "p2p_free_daily_allowance" && (!Number.isInteger(n) || n > 1000)) {
      return { ok: false, error: `${key} must be a whole number of transfers between 0 and 1000` };
    }
    if (key === "p2p_fee_after_allowance" && (n > 1000 || Math.round(n * 100) !== n * 100)) {
      return { ok: false, error: `${key} must be a naira amount between 0 and 1,000, to the kobo` };
    }
    return { ok: true, value: String(n) };
  }

  if (key === "p2p_pricing_mode") {
    const t = str.toLowerCase();
    if (t !== "free" && t !== "allowance") {
      return { ok: false, error: `p2p_pricing_mode must be "free" or "allowance", got "${str}"` };
    }
    return { ok: true, value: t };
  }

  if (key === "p2p_allowance_reset") {
    const t = str.toLowerCase();
    if (t !== "lagos_day" && t !== "rolling_24h") {
      return { ok: false, error: `p2p_allowance_reset must be "lagos_day" or "rolling_24h", got "${str}"` };
    }
    return { ok: true, value: t };
  }

  if (key === "inbound_fee_type") {
    const t = str.toLowerCase();
    if (t !== "flat" && t !== "percentage") {
      return { ok: false, error: `inbound_fee_type must be "flat" or "percentage", got "${str}"` };
    }
    return { ok: true, value: t };
  }

  if (key === "vas_convenience_fees") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(str || "{}");
    } catch {
      return { ok: false, error: `${key} must be valid JSON, e.g. {"cable":{"DSTV":200}}` };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `${key} must be a JSON object, e.g. {"cable":{"DSTV":200}}` };
    }
    for (const [kind, table] of Object.entries(parsed as Record<string, unknown>)) {
      if (kind !== "cable" && kind !== "electricity") {
        return { ok: false, error: `${key}: unknown kind "${kind}" — expected cable or electricity` };
      }
      if (!table || typeof table !== "object" || Array.isArray(table)) {
        return { ok: false, error: `${key}.${kind} must be an object of biller → naira` };
      }
      for (const [biller, value] of Object.entries(table as Record<string, unknown>)) {
        const n = typeof value === "number" ? value : Number(value);
        if (!Number.isFinite(n)) {
          return { ok: false, error: `${key}.${kind}.${biller} must be a number, got "${value}"` };
        }
        if (n < 0) {
          return {
            ok: false,
            error:
              `${key}.${kind}.${biller} cannot be negative. A negative would be a discount, ` +
              `and utility routes only ever add a fee. Use 0 for free.`,
          };
        }
        if (n > MANDATE_MIN_HEADROOM_NGN) {
          return {
            ok: false,
            error:
              `${key}.${kind}.${biller} cannot exceed ₦${MANDATE_MIN_HEADROOM_NGN}. This fee is ` +
              `added to every charge including automated subscription debits, and a larger one ` +
              `would push a small fee-bearing subscription past the amount its owner authorised ` +
              `and suspend it. Raising it means raising the subscription mandate headroom too.`,
          };
        }
      }
    }
    return { ok: true, value: JSON.stringify(parsed) };
  }

  return { ok: true, value: str };
}

type Executor = Pick<typeof db, "select">;

export async function getControl(key: keyof BankControlDefaults, exec: Executor = db): Promise<string> {
  const [row] = await exec.select({ value: bankControls.value }).from(bankControls).where(eq(bankControls.key, key));
  return row?.value ?? String(DEFAULTS[key]);
}

export async function getControlBool(key: keyof BankControlDefaults, exec: Executor = db): Promise<boolean> {
  const val = await getControl(key, exec);
  const parsed = parseControlBool(val);
  return parsed ?? (DEFAULTS[key] as boolean);
}

export async function getControlNumber(key: keyof BankControlDefaults, exec: Executor = db): Promise<number> {
  const val = await getControl(key, exec);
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
