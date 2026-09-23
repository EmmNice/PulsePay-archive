/**
 * Bank Controls — reads live config from bank_controls table.
 * All financial routes check these before processing.
 */
import { db } from "./db";
import { bankControls } from "@workspace/db";
import { eq } from "drizzle-orm";
import { MANDATE_MIN_HEADROOM_NGN } from "./subscriptions/mandate";

export interface BankControlDefaults {
  transfers_enabled: boolean;
  airtime_enabled: boolean;
  data_enabled: boolean;
  electricity_enabled: boolean;
  cable_enabled: boolean;
  virtual_cards_enabled: boolean;
  /**
   * NGN card top-ups and withdrawals. **Defaults to false — this is a containment flag.**
   *
   * Naira card funding never reached the issuer: it debited the wallet and incremented
   * `virtual_cards.balance`, a figure Swerv never stood behind. See
   * `cards/ngnContainment.ts` and docs/incident-2026-09-09-ngn-card-unbacked-balance.md.
   *
   * Do not set this true to "unblock a customer". Flipping it re-opens the defect —
   * NGN funding has to reach the issuer, or be redesigned as an explicitly separate
   * product that does not present an issuer-backed card balance, before it means anything.
   */
  ngn_card_money_movement_enabled: boolean;
  /**
   * Gift-card vouchers. **Defaults to false — this is a containment flag, not a feature toggle.**
   *
   * A brand-new money-moving product surface ships closed and is opened deliberately, per deployment,
   * once its provider credentials are configured and its egress IP is on the provider's allowlist.
   * The precedent is the flag above: a product that can debit a customer should not become live
   * merely by being deployed.
   *
   * Three things must be true before this is worth setting true, and none of them can be checked from
   * here:
   *
   *   1. `SUREGIFTS_PUBLIC_KEY` and `SUREGIFTS_SECRET_KEY` are set — `readiness` reports this.
   *   2. This deployment's egress IP is on the provider's allowed-IP list. Nothing in the codebase can
   *      verify it; a correct key pair still fails from an unlisted address, and the failure looks
   *      exactly like bad credentials.
   *   3. The `voucher_orders` table exists. Its migration is deliberately not fail-closed, so a
   *      deployment can be serving happily with the table absent.
   *
   * With this false, the purchase route answers 503 `SERVICE_DISABLED` before touching a wallet.
   */
  vouchers_enabled: boolean;
  vault_enabled: boolean;
  wallet_funding_enabled: boolean;
  /**
   * Whether the "Add to Apple Pay / Google Pay" guidance is shown on eligible (USD) cards.
   *
   * DISABLED by default, and deliberately so. Whether a card actually tokenises into a phone
   * wallet is a fact about the issuer's BINs and the card networks, not about our code — Swerv
   * said the USD cards are "contactless ready", but the same integration notes record a Swerv
   * verbal answer being contradicted by their own API, so this stays a claim to VERIFY. Flip it on
   * only once a real USD card has been added to Apple/Google Wallet on a handset and confirmed to
   * tokenise. Off, the client shows nothing; on, eligible cards show the manual-provisioning guide.
   */
  wallet_provisioning_enabled: boolean;
  maintenance_mode: boolean;
  maintenance_message: string;
  // Velocity limits
  max_daily_transfer_ngn: number;
  max_single_transfer_ngn: number;
  min_transfer_ngn: number;
  max_add_funds_daily_ngn: number;
  // Float alert threshold (USD) — triggers low-balance email/badge when provider float drops below
  float_alert_threshold_usd: number;
  // ── Dynamic Fee Engine (Module 1) ──────────────────────────────────────────
  // Inbound (deposit) funding fee. DISABLED by default — enable to start charging.
  inbound_fee_enabled: boolean;
  inbound_fee_type: string;          // 'flat' | 'percentage'
  inbound_flat_rate: number;         // NGN flat fee when type = flat
  inbound_percentage_rate: number;   // % fee when type = percentage (e.g. 0.5)
  inbound_cap: number;               // NGN ceiling for the inbound fee
  // Utilities/VAS convenience fee (electricity/cable). DISABLED by default.
  vas_convenience_fee_enabled: boolean;
  /**
   * DEPRECATED as a charging input — kept as the migration source only.
   *
   * This was ONE flat fee applied to electricity and cable alike, so "charge ₦200 on DSTV
   * but nothing on electricity" was not expressible: the routes both called
   * `computeUtilityConvenienceFee()` with no arguments. Superseded by
   * `vas_convenience_fees` below, which is per biller.
   *
   * `migrate_per_biller_fees.ts` copies this value into that map once, so an existing
   * deployment keeps charging exactly what it charged before. Nothing reads it afterwards.
   */
  utility_convenience_fee: number;
  /**
   * The convenience fee per biller, as JSON: `{"cable":{"DSTV":200},"electricity":{}}`.
   *
   * ## One rule, deliberately
   *
   * **The fee is the value found for that exact biller. No entry means no fee.** That is the
   * whole rule — there is no flat fallback, no per-kind default, and no precedence ladder.
   *
   * That austerity is a direct response to how the last pricing bug happened: two controls
   * with opposite signs and an implicit precedence between them, which an operator read as
   * one setting. A ladder here would recreate exactly that — "why is electricity being
   * charged when I only filled in DSTV?" is the same question in a new costume.
   *
   * So electricity gets no fee by leaving its table empty, which is also the default. Cable
   * gets ₦200 on DSTV by having `{"cable":{"DSTV":200}}` and nothing else.
   *
   * `vas_convenience_fee_enabled` remains the master switch and still forces every fee to
   * zero when off, because one place to stop charging during an incident is worth keeping.
   */
  vas_convenience_fees: string;
  // KYC lookup cost handling. When true, platform absorbs the lookup fee.
  absorb_kyc_costs: boolean;
  kyc_lookup_fee: number;            // NGN charged to user when absorb_kyc_costs = false
  // Outbound transfer fallback fee. Used ONLY when no admin_pricing_tiers row
  // covers the transfer amount. Without this, an empty/misconfigured tier table
  // silently made every transfer free while we still paid 9PSB ₦10–₦40.
  outbound_fee_flat_rate: number;    // NGN flat fee fallback
  // VAS commission margins, expressed as a % discount off face value: the user
  // is debited (amount − commission) and the FULL face value is delivered.
  airtime_commission_percent: number; // default 5 (was hardcoded in routes)
  data_commission_percent: number;    // default 0 = no margin, user pays face value
  // ── Referral cash rewards (see src/referral.ts) ───────────────────────────
  // Paid to BOTH the referrer and the referee, per successful referral.
  referral_cash_reward_ngn: number;
  // Total NAIRA the promotion may ever pay out, and the running total paid.
  //
  // These are deliberately NEW keys rather than a reuse of the old
  // `referral_reward_budget_cap` / `referral_tokens_awarded` pair, which counted
  // free-transfer TOKENS. Repurposing them would have read an existing token
  // count (e.g. 300 tokens) as "₦300 already spent", quietly mispricing the
  // remaining budget on day one.
  referral_cash_budget_cap_ngn: number;
  referral_cash_paid_ngn: number;
  // When FALSE (the default) an earned referral waits for an operator to approve
  // it and no money moves unattended. When TRUE it is paid as soon as it is earned.
  referral_auto_payout: boolean;
  /*
   * The programme's master switch.
   *
   * OFF stops the promotion dead: nothing new becomes `earned`, and nothing already
   * earned can be paid — not by an operator clicking approve, not by the batch route,
   * not by auto-payout. It does NOT stop referral RELATIONSHIPS being recorded at
   * signup, deliberately: a code shared before the programme was paused should still
   * be attributable when it is switched back on, and dropping the relationship would
   * destroy that history irrecoverably.
   *
   * Defaults to TRUE because the programme is live. A default of `false` would switch
   * off a running promotion on the deploy that introduced the switch, which is a
   * business decision and not a deployment side effect.
   *
   * Separate from `referral_auto_payout`, which is only about whether an earned
   * reward waits for approval. This is about whether there is a promotion at all.
   */
  referral_enabled: boolean;
  // Anti-abuse: the referee must have a completed wallet credit of at least this
  // much before either side earns anything. Without a funding requirement a farm
  // of unfunded accounts collects cash.
  referral_funding_threshold_ngn: number;
  /*
   * Require a hardware/platform passkey for EVERY administrator's second factor.
   *
   * Note what this key does and does not do. An administrator who has enrolled a passkey
   * is passkey-only regardless of this setting — leaving SMS OTP available to them would
   * mean the phishable factor is still the way in, chosen by the attacker rather than by
   * the operator. This flag governs the administrators who have NOT enrolled: with it on,
   * they cannot complete a second factor at all and must enrol first.
   *
   * Default OFF, and it must stay off until every administrator holds a passkey.
   * Switching it on with someone un-enrolled locks that person out, which is the correct
   * behaviour for the control and a very unhelpful surprise for a deploy to spring.
   */
  admin_webauthn_required: boolean;
}

/**
 * The referral cash reward, in naira, per side — the ONE place the number lives.
 *
 * It is the default for the `referral_cash_reward_ngn` control, so an operator can
 * change the live amount through PATCH /api/admin/controls/:key with no deploy,
 * and this value is only the fallback when the row is absent.
 */
export const REFERRAL_CASH_REWARD_NGN_DEFAULT = 500;

/** Default ceiling on total promotional naira, and the funding bar for the referee. */
export const REFERRAL_CASH_BUDGET_CAP_NGN_DEFAULT = 1_000_000;
export const REFERRAL_FUNDING_THRESHOLD_NGN_DEFAULT = 1_000;

const DEFAULTS: BankControlDefaults = {
  transfers_enabled: true,
  airtime_enabled: true,
  data_enabled: true,
  electricity_enabled: true,
  cable_enabled: true,
  virtual_cards_enabled: true,
  /*
   * CLOSED by default. A containment flag that defaults open protects only the
   * deployments where somebody remembered to close it. Same reasoning as
   * `referral_auto_payout` below: money does not move without an operator opting in.
   */
  /*
   * STILL CLOSED — and deliberately not opened by the commit that made naira funding real.
   *
   * The code reason for closing it is gone: `fundCardAtIssuer` calls `POST /cards/{id}/fund`
   * for both currencies, and a naira withdrawal reaches `POST /cards/{id}/withdraw` instead of
   * fabricating a CONFIRMED settlement. It would be defensible to open it on that basis, and an
   * earlier revision of this branch did.
   *
   * It is closed anyway, because "the code is correct" and "the deployed system has been
   * observed moving real money correctly" are different claims and only the first one is true
   * today. The naira path has been verified against the issuer's sandbox through this
   * repository's own adapter; it has NOT yet been verified end-to-end through the deployed
   * stack, where the webhook, the inbox, the reconciler and the balance sync all participate.
   * Opening this on a deploy would reopen customer money movement on the strength of a test
   * suite, which is precisely the reasoning that produced the ₦2,998 incident.
   *
   * Flipping the ROW (not this default) is how the deployed verification gets run: an operator
   * opens it deliberately, the end-to-end trace is captured, and only then does this default
   * change. See docs/incident-2026-09-09-ngn-card-unbacked-balance.md.
   */
  ngn_card_money_movement_enabled: false,
  // Containment flag — see the interface. Opened per deployment, never by default.
  vouchers_enabled: false,
  vault_enabled: true,
  wallet_funding_enabled: true,
  // Off until a real USD card is confirmed to tokenise into Apple/Google Wallet on a handset.
  wallet_provisioning_enabled: false,
  maintenance_mode: false,
  maintenance_message: "PulsePay is under maintenance. Please check back soon.",
  // Velocity limits — CBN-aligned defaults
  max_daily_transfer_ngn: 1000000,      // ₦1M daily cap
  max_single_transfer_ngn: 500000,      // ₦500k per transaction
  min_transfer_ngn: 100,                // ₦100 minimum
  max_add_funds_daily_ngn: 5000000,     // ₦5M daily funding cap
  // Float monitoring.
  // 0 = OFF, and off is the correct default here. This alert compares the sum of customer USD
  // WALLET balances against the threshold, but in the current model customer USD lives on the
  // cards at the issuer (Swerv), not in a USD wallet float pool — so that sum is normally ~$0 and
  // any positive threshold fires a "top up" alarm that is never a real shortfall. An operator who
  // genuinely holds a USD wallet float and wants to watch it can set a positive threshold; until
  // then the monitor stays quiet instead of crying wolf every four hours.
  float_alert_threshold_usd: 0,
  // Dynamic fee engine — built but OFF by default (enable manually to start charging)
  inbound_fee_enabled: false,
  inbound_fee_type: "flat",
  inbound_flat_rate: 25,
  inbound_percentage_rate: 0.5,
  inbound_cap: 50,
  vas_convenience_fee_enabled: false,
  utility_convenience_fee: 100,
  /*
   * Empty by default, which means NO biller carries a fee. A default with figures in it
   * would start charging real customers the moment the master switch was flipped, for
   * billers nobody had chosen.
   */
  vas_convenience_fees: "{}",
  absorb_kyc_costs: true,               // platform absorbs BVN/NIN lookup costs by default
  kyc_lookup_fee: 50,
  outbound_fee_flat_rate: 50,           // spec default: ₦50 flat when no tier matches
  airtime_commission_percent: 5,        // preserves the previous hardcoded 0.95 multiplier
  data_commission_percent: 0,           // 0 = current behaviour (user pays face value)
  // Referral cash rewards — ₦500 each to referrer and referee.
  referral_cash_reward_ngn: REFERRAL_CASH_REWARD_NGN_DEFAULT,
  referral_cash_budget_cap_ngn: REFERRAL_CASH_BUDGET_CAP_NGN_DEFAULT,
  referral_cash_paid_ngn: 0,
  // OFF by default: money must never move without an operator opting in.
  referral_auto_payout: false,
  referral_funding_threshold_ngn: REFERRAL_FUNDING_THRESHOLD_NGN_DEFAULT,
  // ON by default — see the note on the interface field. Turning a live promotion off
  // is an operator decision, not something a deploy should do on their behalf.
  referral_enabled: true,
  // OFF by default. See the note on the interface field: enabling it is an operator
  // decision that requires every administrator to be enrolled first.
  admin_webauthn_required: false,
};

/** Every valid control key, derived from DEFAULTS so the two can never drift. */
export const CONTROL_KEYS = Object.keys(DEFAULTS) as (keyof BankControlDefaults)[];

export function isControlKey(key: string): key is keyof BankControlDefaults {
  return Object.prototype.hasOwnProperty.call(DEFAULTS, key);
}

/**
 * The single definition of what a stored boolean control looks like.
 *
 * ## Why this had to be extracted
 *
 * There were two answers to "is this control on", and they disagreed. `validateControlValue`
 * accepted `true/1/yes/on` (and their negatives) from an administrator, while `getControlBool`
 * read the stored row with a bare `val === "true" || val === "1"`.
 *
 * On the admin PATCH path that mismatch is invisible, because validation normalises to the
 * literal `"true"` before storing. It bites on every OTHER way a row can be written: a
 * migration seeding `"TRUE"`, a support engineer running an UPDATE by hand, a restored
 * backup from a system that spelled it `"on"`. All of those store a value the writer plainly
 * intended as true and the reader silently treats as **false**.
 *
 * "Silently false" is the dangerous direction for this particular set of keys. `referral_enabled`
 * reading false pauses a live promotion; a customer is told "referral rewards are paused right
 * now" and no reward accrues, with nothing in any log to say why. The operator who typed
 * `TRUE` has every reason to believe they switched it on.
 *
 * @returns true, false, or null when the string is not a boolean at all — so a caller can
 *          distinguish "explicitly off" from "unparseable", which is the difference between
 *          honouring a value and falling back to the default.
 */
export function parseControlBool(raw: string): boolean | null {
  const t = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on", "y", "t"].includes(t)) return true;
  if (["false", "0", "no", "off", "n", "f"].includes(t)) return false;
  return null;
}

/**
 * Validate + normalise an admin-supplied control value against the type implied
 * by its default. Without this, `PATCH /api/admin/controls/:key` accepted any
 * string for any key — writing "abc" to a fee key, or inventing a typo'd key
 * that silently does nothing, both of which corrupt money math.
 */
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
    return { ok: true, value: String(n) };
  }

  // String-typed controls with a closed set of legal values.
  if (key === "inbound_fee_type") {
    const t = str.toLowerCase();
    if (t !== "flat" && t !== "percentage") {
      return { ok: false, error: `inbound_fee_type must be "flat" or "percentage", got "${str}"` };
    }
    return { ok: true, value: t };
  }

  /*
   * The per-biller fee table is JSON, and it is validated HERE rather than trusted.
   *
   * `parseUtilityFees` treats anything malformed as "no fees" — the right behaviour at read
   * time, because a broken config must never invent a charge. But that same tolerance means
   * a typo saved through this endpoint would be accepted, displayed back as saved, and
   * silently stop charging every fee the operator had configured. The failure would be
   * invisible until somebody noticed the revenue had gone.
   *
   * So the write path is strict where the read path is lenient: bad JSON, a non-object, a
   * negative, or an unrecognised kind is refused with a message naming the problem.
   */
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
        /*
         * Negatives refused outright rather than clamped. A negative fee is a DISCOUNT, and
         * the cable and electricity routes do not discount — conflating the two is exactly
         * the bug this whole area was fixed for. Zero is allowed, because "explicitly free"
         * is a legitimate thing to record.
         */
        if (n < 0) {
          return {
            ok: false,
            error:
              `${key}.${kind}.${biller} cannot be negative. A negative would be a discount, ` +
              `and utility routes only ever add a fee. Use 0 for free.`,
          };
        }
        /*
         * Upper bound, coupled to the subscription mandate headroom.
         *
         * This fee is added at charge time to EVERY payment for the biller, including the
         * automated debit of a subscription. A subscription's authorised ceiling is
         * `amount + max(10%, ₦MANDATE_MIN_HEADROOM_NGN)` (`subscriptions/mandate.ts`), and the
         * flat ₦300 floor of that headroom is the only part guaranteed to be present on a
         * SMALL subscription. So a convenience fee above that floor can push a fee-bearing
         * subscription past its authorised ceiling on its first automated cycle — and the
         * mandate check then refuses the charge and dunning suspends the subscription. The
         * customer's standing order is cancelled by an admin edit to an unrelated fee, with no
         * signal that the two were connected.
         *
         * The read path could not defend against this (it only sees a number); the mandate
         * could not either (it is sized before any biller is known). So the write path caps it,
         * against the SAME constant the headroom is built from — change the headroom and the
         * cap follows, with no second magic number to drift. A fee genuinely worth more than
         * this is a product decision that should raise the headroom too, deliberately.
         */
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
    // Re-serialised from the parsed value, so stored JSON is always canonical.
    return { ok: true, value: JSON.stringify(parsed) };
  }

  return { ok: true, value: str };
}

/**
 * All control readers accept an optional Drizzle executor.
 *
 * Pass the transaction (`tx`) when reading from inside a db.transaction().
 * Otherwise the read borrows a SECOND connection from the pool while the
 * transaction still holds the first — with `max: 10`, ten concurrent transfers
 * would each hold one client and then wait for another, exhausting the pool and
 * deadlocking every transfer. Reading via `tx` also keeps the value consistent
 * with the transaction's snapshot.
 */
type Executor = Pick<typeof db, "select">;

export async function getControl(key: keyof BankControlDefaults, exec: Executor = db): Promise<string> {
  const [row] = await exec.select({ value: bankControls.value }).from(bankControls).where(eq(bankControls.key, key));
  return row?.value ?? String(DEFAULTS[key]);
}

export async function getControlBool(key: keyof BankControlDefaults, exec: Executor = db): Promise<boolean> {
  const val = await getControl(key, exec);
  const parsed = parseControlBool(val);
  /*
   * An unparseable value falls back to the declared default rather than to `false`.
   *
   * Defaulting to false would mean that corrupt data silently disables a feature — and for
   * the keys where the default is `true` (transfers, funding, the referral programme) that
   * turns one bad row into a self-inflicted outage nobody can explain. Falling back to the
   * default gives the same behaviour as no row at all, which is the honest reading of a value
   * we cannot interpret.
   */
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
