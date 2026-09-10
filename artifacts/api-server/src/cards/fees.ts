/**
 * Card fees and the non-payment lifecycle — SINGLE SOURCE OF TRUTH.
 *
 * ## What was wrong
 *
 * ISSUANCE FEE DID NOT EXIST. The spec prices a card at $3 USD / ₦2,000 NGN and
 * nothing anywhere charged it. Every card ever issued was free.
 *
 * MAINTENANCE FEE WAS DOUBLE THE SPEC. The cron charged `FX_RATE_NGN_PER_USD`,
 * i.e. exactly $1, while the spec says $0.50.
 *
 * THE FX RATE WAS A SIXTH, STALE COPY. The cron hardcoded 1600 NGN/USD. Card
 * *funding* reads `fx_base_rate` from `card_settings` (default 1650), which an
 * operator can actually update. So fees were charged at a rate nobody could
 * change and which already disagreed with the funding rate. The rate now has
 * exactly one reader, `./fx`, which this module delegates to.
 *
 * NGN CARDS WERE CHARGED A USD MAINTENANCE FEE. The cron selected every active
 * card with no currency filter, so ₦-denominated cards were billed a fee that is
 * defined in dollars and, per spec, does not apply to them at all.
 *
 * ## The non-payment schedule
 *
 * The old escalation advanced ONE step per cron run: nsfDay 0→1→3→7→14→30. Since
 * the cron runs daily, reaching "day 30" took five real days — and the emails
 * said "4 days", "tomorrow" and "30 days", none of which were true. Worse, the
 * step that froze the card also made it stop matching the cron's
 * `status = 'active'` filter, so the terminate step could never be reached and
 * cards stalled frozen forever.
 *
 * Stages are now a pure function of REAL ELAPSED DAYS since the fee fell due, so
 * the schedule means what the emails say. `nsfDay` is no longer a counter that
 * gets incremented; it records the last stage the customer was told about, so a
 * daily run does not re-send the same warning.
 */

import { sql } from "drizzle-orm";
import { cardSettings } from "@workspace/db";
import { assertQuotable, getFxConfig } from "./fx.js";

// ── Pricing ─────────────────────────────────────────────────────────────────

/*
 * ── Prices are OPERATOR-SET, not compiled in ─────────────────────────────────
 *
 * The three constants below are DEFAULTS, used when the operator has not set a price or
 * when the settings table cannot be read. The live figure comes from `card_settings`
 * through `cardPricing()`, so changing a card from $3 to $2 is an admin edit rather than
 * a deploy.
 *
 * Every reader must go through `cardPricing()`. Importing the constants and pricing off
 * them is the bug this replaces: the pricing endpoint, the creation charge, the
 * maintenance cron and the ledger note each read the constant directly, so an operator
 * who changed the price would have found the customer charged one figure and told
 * another — the two disagreeing in whichever places were missed.
 */

/**
 * Default one-off fee to issue a USD card, in USD.
 *
 * PulsePay's price to the customer, NOT the provider's cost to PulsePay — the issuer
 * charges its own issuance fee and the margin between them is a business matter that does
 * not belong in this file.
 */
export const DEFAULT_CARD_ISSUANCE_FEE_USD = 3;
/**
 * Default one-off fee to issue an NGN card, in NGN. Priced directly, not converted.
 *
 * ## ₦2,500 as of 2026-09-07, when naira cards got an issuer
 *
 * Previously ₦2,000, set while NGN card issuing had no live provider — so it was a
 * placeholder nobody could charge. Swerv's Verve card is now the contracted NGN product
 * and this is the price against it.
 *
 * Changing this line alone does NOT move the price on a deployed environment, for the same
 * reason documented on `DEFAULT_CARD_MAINTENANCE_FEE_USD`: the seed in `migrate_swerv.ts`
 * inserts with `ON CONFLICT (key) DO NOTHING` and `cardPricing()` prefers the stored row.
 * The other half is `ISSUANCE_FEE_NGN_SUPERSEDED_VALUES` plus the forward-move that reads it.
 */
export const DEFAULT_CARD_ISSUANCE_FEE_NGN = 2_500;
/**
 * Default recurring fee per 30-day cycle for a USD card, in USD.
 *
 * Charged in naira at the configured FX rate — see `maintenanceFeeNgn` — so a rate change
 * moves the naira figure without the price changing.
 *
 * "Active" follows `MAINTENANCE_ELIGIBLE_STATUSES` below: a frozen card still attracts the
 * fee, because the issuer is still holding it open, while a terminated one does not.
 *
 * ## $2.00 as of 2026-09-01, and why changing this line is not enough on its own
 *
 * Previously $1.50, and $0.50 before that. Raising the number here changes the SEED for a fresh
 * deployment and the fallback when the settings row cannot be read — it does NOT change the live
 * charge on any environment that has already run `migrate_swerv.ts`, because that seed inserts
 * with `ON CONFLICT (key) DO NOTHING` and `cardPricing()` prefers the stored row.
 *
 * So the price move needs both halves, and `migrate_swerv.ts` carries the other one: a targeted
 * forward-move of the stored value that leaves a deliberately different operator price alone. See
 * `MAINTENANCE_FEE_SUPERSEDED_VALUES` below.
 */
export const DEFAULT_CARD_MAINTENANCE_FEE_USD = 2;

/**
 * Stored values that are previous DEFAULTS rather than operator decisions.
 *
 * The problem this solves: `card_settings.card_maintenance_fee_usd` holds `'1.5'` on every
 * existing deployment, and there is no column recording whether a human chose that or whether it
 * is simply the seed nobody ever touched. A blanket `UPDATE … SET value = '2'` would silently
 * overwrite an operator who had deliberately priced their cards differently; doing nothing would
 * leave the announced price change unapplied everywhere it matters.
 *
 * Matching on the exact previous defaults is the narrow reading: a row still holding a figure
 * this code once shipped as its default is one nobody has decided about, so moving it forward is
 * the intent. Any other value — `'1.75'`, `'0'`, `'2.5'` — is a choice, and is left untouched.
 *
 * Both spellings of $1.50 are listed because the seed writes `String(1.5)` → `'1.5'` while a
 * human editing the admin field would type `1.50`.
 */
export const MAINTENANCE_FEE_SUPERSEDED_VALUES: readonly string[] = ["0.5", "0.50", "1.5", "1.50"];

/**
 * The same treatment for the NGN issuance fee, moving ₦2,000 → ₦2,500.
 *
 * Identical reasoning to `MAINTENANCE_FEE_SUPERSEDED_VALUES`: a stored row still holding a
 * figure this code once shipped as its own default is one nobody has decided about, so it
 * moves forward. Any other value is an operator's price and is left alone.
 *
 * The ₦2,000 case is stronger than the maintenance one, because there was never a naira card
 * to charge it on — NGN card issuing had no live provider until Swerv's Verve product was
 * contracted, so a stored `'2000'` cannot be a considered decision about a real price.
 *
 * Both spellings are listed because the seed writes `String(2000)` → `'2000'` while a human
 * editing the admin field might type `2000.00`.
 */
export const ISSUANCE_FEE_NGN_SUPERSEDED_VALUES: readonly string[] = ["2000", "2000.00", "2000.0"];

/**
 * A ceiling on each configurable price.
 *
 * Not a business rule — a guard against a slipped decimal. `30` typed where `3` was meant
 * would otherwise be accepted, because it is numerically valid. Same reasoning as the
 * failed-transaction fee's bound.
 */
export const MAX_CARD_ISSUANCE_FEE_USD = 50;
export const MAX_CARD_ISSUANCE_FEE_NGN = 100_000;
export const MAX_CARD_MAINTENANCE_FEE_USD = 20;

/**
 * Length of a billing cycle, in days.
 *
 * The clock starts the day the card is issued. There is NO free period: the first cycle
 * begins at issuance and its fee falls due when that cycle ends. An earlier version of
 * this file described 30 days as "free" and the clients advertised it that way, which
 * described a product PulsePay does not sell.
 */
export const MAINTENANCE_CYCLE_DAYS = 30;

// ── Non-payment schedule, in real days after the fee fell due ───────────────

/** Card is frozen and the customer gets a final warning this many days overdue. */
export const NSF_FINAL_WARNING_DAY = 7;
/** Card is permanently terminated this many days overdue. */
export const NSF_TERMINATION_DAY = 10;
/** Gap between the final warning and termination. Must stay >= 3 days. */
export const NSF_WARNING_LEAD_DAYS = NSF_TERMINATION_DAY - NSF_FINAL_WARNING_DAY;

export type NsfStage = "notice" | "reminder" | "final_warning" | "terminate";

/**
 * Ordered stages. `day` is days overdue at which the stage becomes due.
 * Read in reverse so the most advanced applicable stage wins — a card that was
 * missed for several runs jumps straight to where it should be rather than
 * crawling one stage per run.
 */
export const NSF_SCHEDULE: ReadonlyArray<{ day: number; stage: NsfStage }> = [
  { day: 0, stage: "notice" },
  { day: 3, stage: "reminder" },
  { day: NSF_FINAL_WARNING_DAY, stage: "final_warning" },
  { day: NSF_TERMINATION_DAY, stage: "terminate" },
] as const;

/** The stage a card is at, given how many real days its fee is overdue. */
export function nsfStageFor(daysOverdue: number): NsfStage | null {
  if (!Number.isFinite(daysOverdue) || daysOverdue < 0) return null;
  for (let i = NSF_SCHEDULE.length - 1; i >= 0; i--) {
    if (daysOverdue >= NSF_SCHEDULE[i].day) return NSF_SCHEDULE[i].stage;
  }
  return null;
}

/** Stage encoded into `virtual_cards.nsf_day`, so a stage is only announced once. */
export function nsfDayForStage(stage: NsfStage): number {
  const found = NSF_SCHEDULE.find((s) => s.stage === stage);
  return found ? Math.max(1, found.day) : 0;
}

/** Days remaining before termination, for warning copy. Never negative. */
export function daysUntilTermination(daysOverdue: number): number {
  return Math.max(0, NSF_TERMINATION_DAY - daysOverdue);
}

// ── Billing cycle arithmetic ────────────────────────────────────────────────

export interface CycleInfo {
  /**
   * How many complete 30-day cycles the card has lived through.
   *
   * 0 during the FIRST cycle — which is not a free period. Billing starts the day the
   * card is issued; a fee simply falls due at the END of each cycle, the way a monthly
   * charge does. Cycle 0 means "the first month is still running", not "this month is
   * free", and describing it as free is what put a claim on the create-card screen that
   * PulsePay does not offer.
   */
  cycle: number;
  /** When the current cycle's fee fell due. */
  dueAt: Date;
  /** Whole days since the fee fell due. */
  daysOverdue: number;
  /** True once at least one full cycle has elapsed and a fee is therefore owed. */
  isBillable: boolean;
}

/**
 * Which billing cycle a card is in, anchored to its creation date.
 *
 * Anchoring to `createdAt` (rather than to the last charge) means a card billed
 * late does not have its future cycles pushed back, so a customer cannot delay
 * billing indefinitely by paying late.
 */
export function cycleInfo(createdAt: Date, now: Date = new Date()): CycleInfo {
  const DAY = 24 * 60 * 60 * 1000;
  const daysSinceCreation = Math.floor((now.getTime() - createdAt.getTime()) / DAY);
  const cycle = Math.floor(daysSinceCreation / MAINTENANCE_CYCLE_DAYS);
  const dueAt = new Date(createdAt.getTime() + cycle * MAINTENANCE_CYCLE_DAYS * DAY);
  return {
    cycle,
    dueAt,
    daysOverdue: Math.max(0, Math.floor((now.getTime() - dueAt.getTime()) / DAY)),
    isBillable: cycle >= 1,
  };
}

/** Has this cycle's fee already been charged? */
export function isCycleAlreadyCharged(
  lastMaintenanceDate: Date | null | undefined,
  dueAt: Date,
): boolean {
  return !!lastMaintenanceDate && new Date(lastMaintenanceDate) >= dueAt;
}

// ── FX ──────────────────────────────────────────────────────────────────────

/**
 * Re-exported for compatibility. The constant now lives in ./fx, which is the
 * single reader of the operator's rate.
 */
/*
 * `FALLBACK_NGN_PER_USD` used to be re-exported from here. It is deleted, not renamed: a
 * conversion rate nobody configured is not a default, and re-exporting it made a second module
 * look like a legitimate source for one. Callers that need a rate call `ngnPerUsd`, which now
 * throws `FxNotConfiguredError` rather than inventing ₦1,650/$.
 */
export { FxNotConfiguredError, assertQuotable } from "./fx.js";

type Executor = { select: (...args: any[]) => any };

/**
 * NGN per USD, from the same operator-controlled setting card funding uses.
 *
 * Only `fx_base_rate` is applied. The `fx_markup_rate` used when funding is our
 * spread on a customer's conversion; charging it on our own fee would be
 * marking up our own price.
 *
 * This used to read `card_settings` itself, which made it the second of four
 * independent readers of the rate. It now delegates to ./fx so that a change to
 * the fallback chain, the parsing rules, or the settings keys cannot make fees
 * and funding disagree about what the rate is.
 */
export async function ngnPerUsd(exec: Executor): Promise<number> {
  /*
   * Refuses rather than returning a fallback.
   *
   * This returned `config.baseRate`, which used to resolve to 1650 when nothing was configured.
   * The caller is fee conversion — the naira PRICE of a dollar-denominated card fee — so an
   * invented rate here overcharges a customer for issuance or maintenance, silently, at whatever
   * the constant happened to be. `assertQuotable` is the same gate the customer-facing quotes use,
   * so fees and conversions cannot disagree about whether a rate exists.
   */
  const config = await getFxConfig(exec);
  assertQuotable(config);
  return config.baseRate;
}

/** Round a naira amount to kobo. */
export function toNgn(amount: number): number {
  return parseFloat(amount.toFixed(2));
}

/** Settings keys the operator sets card prices with. */
export const CARD_PRICING_SETTING_KEYS = [
  "card_issuance_fee_usd",
  "card_issuance_fee_ngn",
  "card_maintenance_fee_usd",
] as const;

export interface CardPricing {
  /** One-off USD card issuance fee, in USD. */
  issuanceUsd: number;
  /** One-off NGN card issuance fee, in NGN. Priced directly, never converted. */
  issuanceNgn: number;
  /** Recurring USD card fee per cycle, in USD. */
  maintenanceUsd: number;
  /** Where each figure came from. Diagnostic — never a default presented as a price. */
  source: {
    issuanceUsd: "operator" | "default";
    issuanceNgn: "operator" | "default";
    maintenanceUsd: "operator" | "default";
  };
}

/**
 * The operator's card prices. Never throws.
 *
 * One query for all three keys, and the SINGLE place any card price is read. A price the
 * customer is shown and the price they are charged must come from the same call, or an
 * admin edit moves one and not the other.
 *
 * A missing or unparseable setting falls back to the compiled default rather than
 * refusing: a card price that cannot be read must not take card creation down, and
 * `source` says which figures are defaults so an operator can tell.
 */
export async function cardPricing(exec: Executor): Promise<CardPricing> {
  let rows: Array<{ key: string; value: string }> = [];
  try {
    rows = await exec
      .select({ key: cardSettings.key, value: cardSettings.value })
      .from(cardSettings)
      .where(
        sql`${cardSettings.key} IN (${sql.join(
          CARD_PRICING_SETTING_KEYS.map((k) => sql`${k}`),
          sql`, `,
        )})`,
      );
  } catch {
    rows = [];
  }

  const read = (key: string, max: number): number | null => {
    const raw = rows.find((r) => r.key === key)?.value?.trim();
    if (!raw) return null;
    const n = Number(raw);
    // Zero is legal — it is how an operator makes a card free — but a negative price or
    // one past the slipped-decimal ceiling is not.
    if (!Number.isFinite(n) || n < 0 || n > max) return null;
    return n;
  };

  const issuanceUsd = read("card_issuance_fee_usd", MAX_CARD_ISSUANCE_FEE_USD);
  const issuanceNgn = read("card_issuance_fee_ngn", MAX_CARD_ISSUANCE_FEE_NGN);
  const maintenanceUsd = read("card_maintenance_fee_usd", MAX_CARD_MAINTENANCE_FEE_USD);

  return {
    issuanceUsd: issuanceUsd ?? DEFAULT_CARD_ISSUANCE_FEE_USD,
    issuanceNgn: issuanceNgn ?? DEFAULT_CARD_ISSUANCE_FEE_NGN,
    maintenanceUsd: maintenanceUsd ?? DEFAULT_CARD_MAINTENANCE_FEE_USD,
    source: {
      issuanceUsd: issuanceUsd !== null ? "operator" : "default",
      issuanceNgn: issuanceNgn !== null ? "operator" : "default",
      maintenanceUsd: maintenanceUsd !== null ? "operator" : "default",
    },
  };
}

/** Format a USD price the way the customer sees it. `$3` and `$1.50`, never `$3.00`. */
export function formatUsdPrice(amount: number): string {
  return Number.isInteger(amount) ? `$${amount}` : `$${amount.toFixed(2)}`;
}

/** Validate a card price for the admin route. Returns null for a key it does not own. */
export function validateCardPricingSetting(
  key: string,
  value: string,
): { ok: boolean; error?: string } | null {
  const bounds: Record<string, { max: number; label: string; unit: string }> = {
    card_issuance_fee_usd: { max: MAX_CARD_ISSUANCE_FEE_USD, label: "USD card issuance fee", unit: "$" },
    card_issuance_fee_ngn: { max: MAX_CARD_ISSUANCE_FEE_NGN, label: "NGN card issuance fee", unit: "₦" },
    card_maintenance_fee_usd: { max: MAX_CARD_MAINTENANCE_FEE_USD, label: "card maintenance fee", unit: "$" },
  };
  const bound = bounds[key];
  if (!bound) return null;

  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, error: `The ${bound.label} must be a number of 0 or more (0 makes it free).` };
  }
  if (n > bound.max) {
    return {
      ok: false,
      error: `The ${bound.label} cannot exceed ${bound.unit}${bound.max.toLocaleString("en-NG")}. Did you mean ${bound.unit}${(n / 10).toLocaleString("en-NG")}?`,
    };
  }
  return { ok: true };
}

/** Seed rows, so the admin panel has something to edit. */
export const CARD_PRICING_SETTING_SEEDS: ReadonlyArray<{
  key: string;
  value: string;
  description: string;
}> = [
  {
    key: "card_issuance_fee_usd",
    value: String(DEFAULT_CARD_ISSUANCE_FEE_USD),
    description: "One-off fee (USD) charged to the customer to issue a USD virtual card.",
  },
  {
    key: "card_issuance_fee_ngn",
    value: String(DEFAULT_CARD_ISSUANCE_FEE_NGN),
    description: "One-off fee (NGN) charged to the customer to issue an NGN virtual card.",
  },
  {
    key: "card_maintenance_fee_usd",
    value: String(DEFAULT_CARD_MAINTENANCE_FEE_USD),
    description: "Recurring fee (USD) per 30-day cycle for an active USD virtual card.",
  },
];

/** The recurring maintenance fee in NGN, at the operator's price and rate. */
export async function maintenanceFeeNgn(exec: Executor): Promise<number> {
  const [pricing, rate] = await Promise.all([cardPricing(exec), ngnPerUsd(exec)]);
  return toNgn(pricing.maintenanceUsd * rate);
}

/**
 * The one-off issuance fee in NGN for the given card currency.
 *
 * An NGN card is priced directly in naira rather than converted from a dollar
 * figure, so its price does not move when the FX rate does.
 */
export async function issuanceFeeNgn(exec: Executor, currency: "USD" | "NGN"): Promise<number> {
  const pricing = await cardPricing(exec);
  if (currency === "NGN") return toNgn(pricing.issuanceNgn);
  return toNgn(pricing.issuanceUsd * (await ngnPerUsd(exec)));
}

/* -------------------------------------------------------------------------- */
/* Issuance quote                                                             */
/* -------------------------------------------------------------------------- */

/**
 * How long an issuance quote is presented as good for.
 *
 * ## What this does and does not guarantee
 *
 * It is a REFRESH HINT, not a rate lock. There is no quote store anywhere in this codebase
 * and this does not add one — see the note on `issuanceQuote` for why price agreement is a
 * strictly better guarantee than a clock.
 *
 * Ninety seconds because it has to be long enough to read a confirmation dialog and short
 * enough that the figure on screen is still the figure being charged. The operator changes the
 * rate by hand in the admin console, so drift is an occasional event rather than a market
 * feed — this is about not showing somebody a stale number, not about racing a ticker.
 */
export const ISSUANCE_QUOTE_TTL_SECONDS = 90;

/**
 * What creating a card will cost, broken down.
 *
 * `amountUsd`, `baseRate` and `rateSource` are NULL for an NGN card, and that is the honest
 * shape rather than an inconvenience: an NGN card is priced directly in naira, so there is no
 * conversion, no rate, and nothing whose movement could change the price. Filling those in
 * with a rate that was not applied would invite a client to display one.
 */
export interface IssuanceQuote {
  currency: "USD" | "NGN";
  /** What will actually be debited from the naira wallet. The authoritative figure. */
  amountNgn: number;
  /** The price as the customer is quoted it, e.g. `$3` or `₦2,000`. */
  priced: string;
  /** The USD price, for a USD card. Null for NGN. */
  amountUsd: number | null;
  /**
   * The rate `amountNgn` was computed at. Null for NGN.
   *
   * The WHOLESALE rate, deliberately. `issuanceFeeNgn` converts at `ngnPerUsd` — the base
   * rate with no markup — because charging the customer FX spread on top of PulsePay's own
   * fee would be marking up our own price. A quote built from `effectiveRate` would display
   * a rate 1.5% worse than the one being charged, and worse, a client that then computed the
   * naira from it would disagree with the debit.
   */
  baseRate: number | null;
  /** Whether that rate came from the operator, the environment, or the compiled fallback. */
  rateSource: "operator" | "env" | "unconfigured" | null;
  quotedAt: string;
  expiresAt: string;
  expiresInSeconds: number;
}

/**
 * Quote the cost of issuing a card, with an expiry.
 *
 * ## Why the expiry is advisory and the price check is not
 *
 * The obvious design is a stored quote with an id, which the create request then redeems. That
 * would need a table, a sweeper for abandoned rows, and a decision about what to do when a
 * redemption arrives one second late — and it would still not protect the customer, because
 * the thing that hurts them is being charged a price they did not see, not being charged a
 * price whose timestamp is old.
 *
 * So the guarantee lives in the create request instead: the client sends back the naira figure
 * it displayed, and the server refuses if its own freshly-computed figure disagrees. That is
 * the same shape as the funding route's `expectedUsd` → `409 FX_RATE_CHANGED` guard, and it is
 * strictly stronger than a clock in both directions:
 *
 *   · A quote that is technically stale but whose price has not moved is harmless, and
 *     rejecting it would make customers re-confirm for nothing.
 *   · A quote that is seconds old but whose price HAS moved is rejected, which a TTL alone
 *     would have let through.
 *
 * `expiresAt` therefore exists so the client knows when to re-fetch and can stop presenting a
 * figure it no longer trusts. It is not a promise that the server will honour it.
 *
 * Reads through `cardPricing` and `getFxConfig` — the operator's price and the operator's rate
 * — so an admin edit moves this quote, the debit and the ledger note together.
 */
export async function issuanceQuote(
  exec: Executor,
  currency: "USD" | "NGN",
  now: Date = new Date(),
): Promise<IssuanceQuote> {
  const pricing = await cardPricing(exec);
  const quotedAt = new Date(now.getTime());
  const expiresAt = new Date(now.getTime() + ISSUANCE_QUOTE_TTL_SECONDS * 1000);

  const common = {
    currency,
    quotedAt: quotedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    expiresInSeconds: ISSUANCE_QUOTE_TTL_SECONDS,
  };

  if (currency === "NGN") {
    return {
      ...common,
      currency: "NGN",
      amountNgn: toNgn(pricing.issuanceNgn),
      priced: `₦${pricing.issuanceNgn.toLocaleString("en-NG")}`,
      amountUsd: null,
      baseRate: null,
      rateSource: null,
    };
  }

  const fx = await getFxConfig(exec);
  /*
   * Guarded, because this quote is a PRICE shown to a customer before they commit.
   *
   * It reads `getFxConfig` directly rather than going through `ngnPerUsd`, so it did not inherit
   * that function's refusal — with no rate configured it returned a quote whose `amountNgn` was
   * `NaN` and whose `rateSource` was `"fallback"`, i.e. a card issuance price of "₦NaN" presented
   * as though a rate had been applied. Found by this change's own test suite.
   */
  assertQuotable(fx);
  return {
    ...common,
    currency: "USD",
    /*
     * Computed from the same two inputs `issuanceFeeNgn` uses, in the same order.
     *
     * NOT a call to `issuanceFeeNgn`, because that would read `cardPricing` and `getFxConfig`
     * a second time — and a rate change landing between the two reads would make the quote
     * disagree with itself: a naira figure from one rate presented next to a different rate.
     * One read of each, shared.
     */
    amountNgn: toNgn(pricing.issuanceUsd * fx.baseRate),
    priced: formatUsdPrice(pricing.issuanceUsd),
    amountUsd: pricing.issuanceUsd,
    baseRate: fx.baseRate,
    rateSource: fx.source,
  };
}

/**
 * Whether a naira figure the client displayed still matches what will be charged.
 *
 * One kobo of tolerance. The comparison is between two values that both came from
 * `toNgn`, so they are already rounded to kobo and an exact match would normally hold —
 * the tolerance is there because the figure makes a round trip through JSON and a client's
 * float, and refusing a payment over a rounding artefact would be its own bug.
 *
 * Returns false only for a REAL disagreement, which is a price the customer did not agree to.
 */
export function issuancePriceAgrees(displayedNgn: number, actualNgn: number): boolean {
  /*
   * Deliberately redundant, and kept anyway.
   *
   * `Math.abs(NaN - x) < 0.01` is already `false`, so the comparison below rejects `NaN` and
   * `Infinity` on its own — mutation-testing this line confirms removing it changes no
   * behaviour. It stays because that safety is an accident of IEEE-754 comparison semantics
   * rather than something this function states, and the direction of the accident matters: a
   * mangled body must fail CLOSED. Anyone who later rewrites the comparison — an epsilon
   * helper, a kobo-integer compare, a `<=` — would silently inherit the opposite default
   * without this line to stop them.
   */
  if (!Number.isFinite(displayedNgn)) return false;
  return Math.abs(displayedNgn - actualNgn) < 0.01;
}

/** Only USD cards carry a recurring maintenance fee. */
export function attractsMaintenanceFee(currency: string | null | undefined): boolean {
  return (currency ?? "USD").toUpperCase() === "USD";
}

/** Statuses the maintenance cron must consider. */
export const MAINTENANCE_ELIGIBLE_STATUSES = ["active", "frozen"] as const;
