/**
 * Bills provider dispatcher — 9PSB VAS (primary) with Flutterwave (fallback).
 *
 * Monnify was removed entirely on 2026-08-12. Flutterwave was explicitly
 * authorized as the bill-payment fallback by the product owner on the same day.
 *
 * ── Fallback safety (read this before changing deliverBill) ──────────────────
 * Falling back is only safe when the primary provider provably did NOT attempt
 * a vend. `deliverBill` returns "unconfigured" precisely in that case: the
 * provider is disabled or the product isn't mapped, so no request was ever sent
 * and the wallet is still in its debited-but-undelivered state.
 *
 * Every other status means 9PSB owns the outcome:
 *   delivered → done.
 *   refunded  → 9PSB confirmed failure and already reversed the wallet.
 *   pending   → a vend WAS accepted; retrying elsewhere would double-spend.
 *
 * So we fall back ONLY on "unconfigured". Never widen that condition.
 *
 * Selection can be pinned with BILL_PROVIDER:
 *   BILL_PROVIDER=9psb        → 9PSB only, no fallback
 *   BILL_PROVIDER=flutterwave → Flutterwave only
 *   BILL_PROVIDER=auto        → 9PSB, falling back to Flutterwave (default)
 */
import { eq } from "drizzle-orm";
import { transactions } from "@workspace/db";
import { db } from "./db";
import { storage } from "./storage";
import * as psb from "./psb-bills";
import * as flw from "./flutterwave-bills";
import * as vtpass from "./vtpass-bills";
import * as vtpassApi from "./vtpass";
import { verifyVtpassCustomer } from "./billers/vtpassCatalogue";
import * as psbVas from "./psb-vas";
import { flutterwaveEnabled } from "./flutterwave";
import type { ProviderName } from "./payment/types/IPaymentProvider";
import { providersFor } from "./payment/config/ProviderCapabilities";
import {
  buildBillsRoutingSnapshot,
  isBillProviderUsable,
  recordBillOutcome,
} from "./bills/providerHealth.js";
import { markBillRefunded } from "./bills/outcomeRecord.js";
import { logSecurityEvent } from "./securityTelemetry.js";
import { runProviderChain } from "./payment/ProviderChain";
import { isDuplicateRefund } from "./refundGuard";

/**
 * The bill-vending implementations, keyed by provider.
 *
 * This registry is the ONLY place in the bill pipeline that knows a vendor name —
 * exactly as `PaymentProviderFactory` is the only place that knows adapter names.
 * `dispatchBill` below selects from it by CAPABILITY and never compares a name,
 * so the previous `MODE === "flutterwave"` style comparisons are gone.
 *
 * Both modules already expose an identical `deliverBill(opts) => DeliverBillResult`
 * signature, which is why no wrapping is needed. A new bill provider is added by
 * writing that one function and adding a line here.
 */
interface BillProviderImpl {
  deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult>;
  /** Whether credentials are present. An unusable provider is skipped, not tried. */
  readonly enabled: boolean;
}

const BILL_PROVIDERS: Partial<Record<ProviderName, BillProviderImpl>> = {
  psb: {
    deliverBill: (opts) => psb.deliverBill(opts),
    get enabled() { return psbVas.psbVasEnabled; },
  },
  /*
   * VTpass — all four kinds. This comment used to say "airtime and data only", which stopped
   * being true when `SERVED_KINDS` in vtpass-bills.ts gained electricity and cable; the stale
   * version was actively misleading, because it reads as an explanation for why a cable
   * purchase never reached VTpass when the real reason was elsewhere.
   *
   * Cable here is guarded by price: PulsePay debits from the PRIMARY provider's catalogue, so
   * before vending, VTpass's own price for the bouquet is compared against what the customer
   * paid and a mismatch answers `unconfigured` rather than buying a different package. The two
   * catalogues genuinely disagree — measured 2026-09-07, 9PSB prices DStv Compact at ₦19,000
   * and VTpass at ₦7,900 — so that guard fires often, and it is doing its job when it does.
   *
   * See vtpass-bills.ts for why its reference is written BEFORE the call rather than after: a
   * VTpass request id embeds its send-time date and cannot be recomputed, so it is the one
   * provider whose reference the reconciler must read rather than rebuild.
   */
  vtpass: {
    deliverBill: (opts) => vtpass.deliverBill(opts),
    get enabled() { return vtpass.billProviderEnabled(); },
  },
  flutterwave: {
    deliverBill: (opts) => flw.deliverBill(opts),
    get enabled() { return flutterwaveEnabled; },
  },
};

function billProviderEligible(name: ProviderName): boolean {
  return BILL_PROVIDERS[name]?.enabled === true;
}

/**
 * Log the resolved chain and each provider's credential state. Called at boot, not at import.
 *
 * This used to run as a module-load side effect, and that broke the moment a third provider
 * arrived: reading `impl.enabled` touches every provider module, and `vtpass-bills` reaches
 * `storage` → … → `subscriptions/engine` → back to this file. Whichever module the process
 * happened to import first decided whether the others were finished initialising, so a test that
 * imported `vtpass-bills` directly crashed on `billProviderEnabled is not a function` while the
 * server booted fine.
 *
 * An import should not depend on the whole graph being resolved. Calling this explicitly at boot
 * is both safer and a better place for it — the log is startup diagnostics, not a property of
 * loading the module.
 */
export function logBillChain(): void {
  console.log(
    `[Bills] chain: ${providersFor("bills").join(" → ")}` +
      ` | configured: ${Object.entries(BILL_PROVIDERS)
        .map(([name, impl]) => `${name}=${impl!.enabled ? "on" : "off"}`)
        .join(" ")}`,
  );
}

/** Shared shape — both providers implement this identically. */
export type DeliverBillOpts = psb.DeliverBillOpts;
export type DeliverBillResult = psb.DeliverBillResult;
export type BillKind = psb.BillKind;

/**
 * Deliver a bill. The caller has ALREADY debited the wallet.
 *
 * Contract preserved from both underlying modules:
 *   - confirmed failure → wallet refunded, tx marked `refunded`
 *   - uncertain outcome → tx marked `processing`, NEVER refunded
 *   - never both delivered and refunded
 */
/**
 * Refund a bill no provider could even attempt.
 *
 * The caller debits the wallet BEFORE calling deliverBill, so an `unconfigured`
 * result means the customer has paid and nothing was vended. Previously that
 * status propagated to the route, which only refunded on `"refunded"` — so the
 * money was silently retained, the transaction stayed `completed`, and the API
 * still answered 201. Returning it is the only honest outcome.
 *
 * Exactly-once by construction: the credit carries the `REFUND-<txId>` gateway
 * reference, and the partial unique index `uniq_bill_refund_ref` rejects a second
 * one, so a retry cannot double-credit.
 */
async function refundUnvended(opts: DeliverBillOpts): Promise<boolean> {
  try {
    /*
     * `provider: null` is the whole point of this call, not an omission.
     *
     * Nobody attempted a vend — that is what `unconfigured` means, and it is why refunding here
     * is safe. Stamping a provider name would claim some provider looked at this and declined it,
     * which would send whoever reconciles the row to a dashboard that has never heard of it. The
     * verdict recorded instead is that the CHAIN had nothing to offer, which is a fact about our
     * configuration rather than about a provider.
     */
    await markBillRefunded({
      transactionId: opts.transactionId,
      provider: null,
      evidence: "no eligible provider",
      note:
        `No configured or healthy provider serves ${opts.kind}/${opts.productKey}, so no vend was ` +
        `attempted. Wallet refunded in full.`,
    });
    await storage.creditWallet(
      opts.walletId,
      opts.refundAmount,
      opts.refundNote,
      "bill_refund",
      { gatewayReference: `REFUND-${opts.transactionId}` },
    );
    return true;
  } catch (err: any) {
    // A unique violation means the refund already happened — that is success, not
    // failure. Anything else needs a human, so it must be loud.
    if (isDuplicateRefund(err)) return true;
    console.error(
      `[Bills] REFUND FAILED for unvended tx ${opts.transactionId} ` +
        `(wallet ${opts.walletId}, ₦${opts.refundAmount}) — MANUAL ACTION REQUIRED: ` +
        `${String(err?.message ?? err)}`,
    );
    return false;
  }
}

/**
 * Was this failure the exactly-once refund guard doing its job?
 *
 * Classified by the Postgres error code, not by message text: Drizzle wraps driver
 * errors so `err.message` is only "Failed query: insert into …" and never mentions
 * the constraint. Matching on text made a correctly-prevented double refund log
 * "MANUAL ACTION REQUIRED", which is a false alarm that would wake somebody up for
 * a system behaving exactly as designed.
 */
/*
 * Moved to refundGuard.ts and shared with all three provider modules.
 *
 * The correct deep implementation lived HERE, with a comment explaining exactly why message
 * matching cannot work — while three provider modules a directory away each kept a shallow copy
 * that could not match a Drizzle-wrapped error. Re-exported so existing importers are unaffected.
 */
export { isDuplicateRefund } from "./refundGuard";

/**
 * Record a refunded bill in the security event log.
 *
 * ## Why this is here and not in each provider
 *
 * `deliverBill` is the ONE place every refund funnels through — the three provider modules and
 * `refundUnvended` all resolve to a `refunded` status that this function returns. Emitting from
 * each provider would be four call sites that have to agree, and the fourth would be forgotten
 * the way `provider_status` was.
 *
 * ## Why an event at all, when the row now carries the reason
 *
 * The row is the record of ONE payment; this is the record of a PATTERN. The question the ledger
 * cannot answer is "are DStv payments failing for everybody since 14:00, or did this customer
 * mistype a smartcard number?" — and that is only visible when refusals are queryable together,
 * independently of which customer's wallet they touched. It is also durable in a way the
 * in-memory circuit breaker is not: `recordBillOutcome` forgets everything on restart, which is
 * precisely how the original diagnosis was lost.
 *
 * Fire-and-forget, like every other call site: a failure to record telemetry must never turn a
 * successfully refunded bill into an error the customer sees.
 */
function reportRefundedBill(
  opts: DeliverBillOpts,
  evidence: string,
  refundSucceeded: boolean,
): void {
  logSecurityEvent("bill_auto_refunded", {
    userId: opts.userId ?? null,
    /*
     * `high` only when the REFUND failed, which is the one shape of this event that needs a
     * human: the customer is out of pocket for something they did not receive and no automated
     * path will fix it. An ordinary refunded bill stays at the `low` default from SEVERITY_MAP —
     * it is a complete, self-correcting outcome, and paging somebody for each one would bury the
     * rare case that matters.
     */
    ...(refundSucceeded ? {} : { severity: "high" as const }),
    details:
      `${opts.kind}/${opts.productKey} tx ${opts.transactionId} refunded: ${evidence}. ` +
      (refundSucceeded
        ? `Wallet ${opts.walletId} credited ₦${opts.refundAmount}.`
        : `REFUND FAILED — wallet ${opts.walletId} is still short ₦${opts.refundAmount} and needs manual credit.`),
  }).catch(() => {});
}

export async function deliverBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  const result = await dispatchBill(opts);

  // No provider could attempt a vend. The wallet is already debited, so give it
  // back rather than reporting a success the customer never received.
  if (result.status === "unconfigured") {
    const refunded = await refundUnvended(opts);
    console.warn(
      `[Bills] No provider configured for ${opts.kind}/${opts.productKey} ` +
        `(tx ${opts.transactionId}) — ${refunded ? "wallet refunded" : "REFUND FAILED"}. ` +
        `Map this product under /api/admin/bills/mapping.`,
    );
    reportRefundedBill(opts, "no eligible provider for this product", refunded);
    return {
      status: "refunded",
      message: refunded
        ? `We cannot process ${opts.kind} payments just yet. Nothing has been charged to your wallet.`
        : `${opts.kind} is not configured and the automatic refund failed. Support has been alerted.`,
    };
  }

  /*
   * A provider refused and reversed the wallet itself. The reason is already on the row (see
   * `markBillRefunded`); this makes it queryable as a pattern too.
   *
   * `result.message` is the customer-facing sentence rather than the provider's raw verdict — the
   * verdict is deliberately not carried back through `DeliverBillResult`, because widening that
   * type would put a provider's words on a path that ends at a customer's screen. The durable
   * copy of the verdict is the `provider_status` column.
   */
  if (result.status === "refunded") {
    reportRefundedBill(opts, result.message ?? "provider declined the vend", true);
  }

  return result;
}

/**
 * Provider selection. Separated so deliverBill owns the unconfigured/refund policy.
 *
 * ## The safety rule is UNCHANGED — only the vendor names are gone
 *
 * The old version encoded the rule with literal names: try 9PSB, and fall back to
 * Flutterwave only when 9PSB returned `"unconfigured"`. The rule itself was, and
 * remains, the important part:
 *
 *   unconfigured → the provider was disabled or the product unmapped, so NO
 *                  request was sent and no vend was attempted. Safe to try the
 *                  next provider.
 *   delivered    → done.
 *   refunded     → the provider confirmed failure and already reversed the wallet.
 *   pending      → a vend WAS accepted. Retrying elsewhere would double-spend.
 *
 * So `canFallBack` is exactly `status === "unconfigured"` and nothing else. Never
 * widen it. `runProviderChain` additionally refuses to fall back on a THROWN
 * error, matching the old code, which awaited the primary and let exceptions
 * propagate — an exception says nothing about whether a vend started.
 *
 * A provider without credentials is SKIPPED rather than attempted, which is not a
 * fallback: nothing was tried, so there is nothing to double.
 */
async function dispatchBill(opts: DeliverBillOpts): Promise<DeliverBillResult> {
  const chain = providersFor("bills");

  const outcome = await runProviderChain<DeliverBillResult>({
    capability: "bills",
    /*
     * ── ELIGIBILITY NOW INCLUDES HEALTH, NOT JUST CREDENTIALS ───────────────
     *
     * Airtime, data, electricity and cable were all failing on a deployment where VTpass vends every
     * one of them — confirmed live. The bills never reached VTpass, because 9PSB is first in the
     * chain, its VAS host here is a SANDBOX, and a sandbox rejection is a definitive failure, which
     * becomes `refunded`, which is TERMINAL. Every bill was debited, rejected, refunded, and the
     * healthy provider next in line was never asked.
     *
     * `refunded` has to stay terminal — the wallet was credited back, so vending elsewhere would give
     * the product away. So the fix is not to relax `canFallBack` (untouched below) but to stop asking
     * a provider that has just proved it cannot deliver.
     *
     * Being unhealthy is treated exactly like having no credentials: the provider is SKIPPED, which
     * this chain already documents as safe because nothing is attempted, so there is nothing to
     * double. See bills/providerHealth.ts — including why `unconfigured` is deliberately not a
     * health signal, and why the last usable provider is never shunned.
     */
    isEligible: (provider) => isBillProviderUsable(provider, chain, billProviderEligible, opts.kind),
    attempt: async (provider) => {
      /*
       * ── EACH PROVIDER GETS ITS OWN VEND CODE ────────────────────────────────
       *
       * The two providers' codes are unrelated: our DStv Padi is `ng_dstv_nltese36` at 9PSB and
       * `dstv-padi` at VTpass. `opts.itemId` carries the code the RESOLVER picked, which is the
       * primary's — so handing that same string to the fallback gave it a code it has never heard
       * of, and cable could never fall back. Scoped here, in the one place that knows which provider
       * is being attempted, rather than asking every adapter to re-resolve its own mapping.
       *
       * Falls back to `opts.itemId` when there is no per-provider entry, which keeps electricity and
       * any single-provider caller exactly as they were.
       */
      const scopedItemId = opts.providerItemIds?.[provider] ?? opts.itemId;
      const scoped = scopedItemId === opts.itemId ? opts : { ...opts, itemId: scopedItemId };
      const result = await BILL_PROVIDERS[provider]!.deliverBill(scoped);
      /*
       * Every outcome is recorded, not just the failures. A breaker that only hears about failures
       * cannot close, and would shun a provider permanently after one bad afternoon.
       *
       * `indeterminate` is what separates a `pending` the provider ACCEPTED from one that is merely
       * silence after a timeout. Without it the breaker counted every timeout as a success, so a
       * provider that never answered looked healthy for ever and kept receiving every bill first —
       * which is what left the app showing "Not confirmed yet" after waiting out its own request
       * timeout.
       */
      recordBillOutcome(provider, result.status, result.message, {
        indeterminate: result.indeterminate === true,
        /*
         * Scoped to the KIND, and attributed to the CUSTOMER.
         *
         * Without the kind, two electricity declines shunned VTpass for airtime, data and cable too.
         * Without the customer, one person trying two invalid meter numbers looked like a provider
         * outage — and because VTpass is the only provider that can vend electricity here, the next
         * customer's valid meter was refunded with "no eligible provider" without anything being
         * asked. Both were live.
         */
        kind: opts.kind,
        actorKey: String(opts.walletId),
      });
      return result;
    },
    // THE safety rule. See the block comment above before touching this.
    canFallBack: (result) => result.status === "unconfigured",
    onFallback: ({ from, to }) => {
      console.log(
        `[Bills] ${from} unconfigured for ${opts.kind}/${opts.productKey} ` +
          `(tx ${opts.transactionId}) — falling back to ${to}`,
      );
    },
    onSkip: (provider) => {
      const why = billProviderEligible(provider) ? "unhealthy" : "not configured";
      console.log(`[Bills] ${provider} skipped for tx ${opts.transactionId} — ${why}`);
    },
  }).catch((err) => {
    /*
     * No eligible provider at all is a configuration fault, not a vend outcome.
     * Report it as `unconfigured` so the caller's existing policy applies — the
     * wallet is already debited, and `deliverBill` refunds on this status. That is
     * the same outcome the old code produced when neither provider was enabled.
     */
    if (err instanceof Error && err.name === "NoEligibleProviderError") {
      console.error(`[Bills] ${err.message} (tx ${opts.transactionId})`);
      return {
        result: { status: "unconfigured" as const, message: err.message } as DeliverBillResult,
        servedBy: null,
        attempted: [],
        skipped: [],
      };
    }
    throw err;
  });

  return outcome.result;
}

// ── Admin catalog browsing ───────────────────────────────────────────────────
// 9PSB's discovery flow is categories → billers → fields; Flutterwave exposes
// a flat bill-categories list. Both are surfaced so admins can build the
// product maps for whichever provider they intend to use.

export const getBillerCategories = () => psbVas.getCategories();
export const listBillers = (categoryId: string) => psbVas.getCategoryBillers(categoryId);
export const getBillerProducts = (billerId: string) => psbVas.getBillerFields(billerId);

/** Flutterwave's own catalog, for building the Flutterwave product map. */
export const getFlutterwaveBillerCategories = () => flw.getBillerCategories();
export const getFlutterwaveElectricityBillers = () => flw.getElectricityBillers();

// ── Product maps (per-provider; they use different code shapes) ───────────────

/**
 * Verify a meter / smartcard holder before the money moves.
 *
 * ── NOW PROVIDER-AWARE, AND WHY THAT MATTERED ────────────────────────────────
 *
 * This used to be `psb.verifyBillerCustomer(opts)` — 9PSB only, with the note that the fallback had
 * no equivalent lookup so a deployment on the fallback simply showed no name.
 *
 * That reasoning held while the fallback was Flutterwave, which genuinely has no lookup. It does not
 * hold for VTpass, which has `POST /api/merchant-verify` and its own set of supported billers. Asking
 * 9PSB about a meter that VTpass is going to serve answers the wrong question twice over: 9PSB may
 * not carry that disco at all, and a name confirmed at 9PSB says nothing about whether VTpass will
 * accept the number.
 *
 * So the chain is walked in the SAME ORDER a vend would take, and the first provider that can
 * actually answer, answers. `unsupported` from a provider means "I cannot ask", not "this customer is
 * wrong", so it moves to the next one rather than being reported to the customer.
 *
 * The order is deliberately identical to `providersFor("bills")`. A verification that consulted a
 * different provider from the one that will vend would be worse than none: it would confirm a name
 * against a biller nobody is about to pay.
 *
 * ── WHY BROADBAND IS HERE TOO ────────────────────────────────────────────────
 *
 * A Smile account number is the same shape of hazard as a meter number — a long digit string with
 * no checksum, where paying the wrong one is unrecoverable — but broadband shipped with no lookup at
 * all. Two account numbers a customer typed were both rejected by VTpass AFTER the debit, so the
 * flow was: charge, vend, refuse, refund, show a 502. The refund worked, but the customer was told
 * nothing useful and their money round-tripped for a typo VTpass could have caught for free.
 *
 * VTpass answers `merchant-verify` for `smile-direct`, and answers it with `content.error` and no
 * `Customer_Name` for a number that does not exist — which is precisely `not_found`. So broadband
 * gets the same treatment as electricity and cable, and 9PSB is not asked: it does not sell Smile or
 * Spectranet, so its answer would be `unsupported` at best and a lookup against the wrong biller's
 * catalogue at worst.
 */
export type VerifyCustomerResult = psb.VerifyCustomerResult;

export type VerifiableBillKind = "electricity" | "cable" | "broadband";

export async function verifyBillerCustomer(opts: {
  kind: VerifiableBillKind;
  productKey: string;
  customerId: string;
  itemId?: string;
}): Promise<VerifyCustomerResult> {
  const verifiers: Partial<Record<ProviderName, () => Promise<VerifyCustomerResult>>> = {
    /*
     * 9PSB is not asked about broadband. Its VAS catalogue carries neither Smile nor Spectranet —
     * the same fact that made the broadband screen necessary in the first place (see
     * app/broadband.tsx) — so there is no biller id to resolve and nothing it could confirm.
     * Stated here rather than left to `resolveBillerId` returning null, so the reason is visible
     * at the point the decision is made.
     */
    psb: () =>
      opts.kind === "broadband"
        ? Promise.resolve<VerifyCustomerResult>({ status: "unsupported" })
        : psb.verifyBillerCustomer({ ...opts, kind: opts.kind }),
    vtpass: async () => {
      const r = await verifyVtpassCustomer({
        kind: opts.kind,
        productKey: opts.productKey,
        customerId: opts.customerId,
      });
      switch (r.outcome) {
        case "ok":
          return {
            status: "ok",
            customerName: r.customerName ?? "",
            /*
             * The extra facts VTpass returns, folded into the one field the client already renders.
             * A customer about to renew DStv benefits from seeing the amount VTpass will actually
             * charge — it can be discounted below the list price — and an address confirms a meter
             * belongs to the right building before ₦20,000 goes into it.
             */
            detail:
              [
                r.address,
                r.currentPackage ? `Current: ${r.currentPackage}` : null,
                r.renewalAmount ? `Renewal ₦${r.renewalAmount.toLocaleString("en-NG")}` : null,
                r.dueDate ? `Due ${String(r.dueDate).slice(0, 10)}` : null,
              ]
                .filter(Boolean)
                .join(" · ") || undefined,
          };
        case "not_found":
          return { status: "not_found" };
        case "unavailable":
          return { status: "unavailable", reason: "We could not check that number just now." };
        default:
          return { status: "unsupported" };
      }
    },
    // Flutterwave has no customer lookup. Stated rather than omitted, so the gap is visible here
    // instead of being inferred from an absence.
    flutterwave: async () => ({ status: "unsupported" }),
  };

  let lastUnavailable: VerifyCustomerResult | null = null;
  for (const name of providersFor("bills")) {
    if (!billProviderEligible(name)) continue;
    const verify = verifiers[name];
    if (!verify) continue;
    const result = await verify().catch(
      (err: any): VerifyCustomerResult => ({
        status: "unavailable",
        reason: String(err?.message ?? "lookup failed"),
      }),
    );
    if (result.status === "ok" || result.status === "not_found") return result;
    // Remember an outage, but keep looking — the next provider may be able to answer.
    if (result.status === "unavailable") lastUnavailable = result;
  }
  /*
   * Nobody could answer. `unavailable` is preferred over `unsupported` when at least one provider
   * TRIED and failed, because those mean different things to the customer: "we could not check right
   * now" invites a retry, "we cannot check this" does not.
   */
  return lastUnavailable ?? { status: "unsupported" };
}

export const getProductMap = () => psb.getProductMap();
export const setProductMap = (map: psb.ProductMap) => psb.setProductMap(map);

export const getFlutterwaveProductMap = () => flw.getProductMap();
export const setFlutterwaveProductMap = (map: flw.ProductMap) => flw.setProductMap(map);

export const getVtpassProductMap = () => vtpass.getProductMap();
export const setVtpassProductMap = (map: vtpass.VtpassProductMap) => vtpass.setProductMap(map);
/** VTpass's own plan catalogue, for building the data half of its product map. */
export const getVtpassVariations = (serviceID: string) => vtpassApi.serviceVariations(serviceID);

// ── Reconciliation ───────────────────────────────────────────────────────────
//
// Each reconciler sweeps only its own rows, enforced by `transactions.bill_provider`.
//
// It used to rest on reference namespaces (`9P…` vs `FW…`) and the fact that both providers'
// references are pure functions of `(kind, txId)` — so a reconciler could rebuild the reference
// for ANY pending row and simply learn nothing useful about rows that were not its own. Wasteful
// but harmless.
//
// VTpass cannot participate in that scheme: its request id embeds the send-time date and cannot
// be rebuilt later, so it must be told which rows are its own. `bill_provider` is that answer,
// and the 9PSB and Flutterwave sweeps now exclude rows another provider has claimed while still
// picking up legacy rows where the column is NULL.

/**
 * Reconcile pending vends across every configured bill provider.
 *
 * Iterates the registry rather than naming two vendors, so a provider added to
 * `BILL_PROVIDERS` is reconciled automatically instead of being silently skipped —
 * an unreconciled pending vend is money in limbo, so "forgot to add it here" is a
 * failure mode worth designing out.
 *
 * Reconciliation passes are independent: one provider's failure must not stop the
 * others, so each is caught separately (as before).
 */
const BILL_RECONCILERS: Partial<Record<ProviderName, () => Promise<void>>> = {
  psb: () => psb.reconcilePendingBills(),
  vtpass: () => vtpass.reconcilePendingBills(),
  flutterwave: () => flw.reconcilePendingBills(),
};

export const reconcilePendingBills = async () => {
  for (const [name, reconcile] of Object.entries(BILL_RECONCILERS) as Array<
    [ProviderName, () => Promise<void>]
  >) {
    if (!billProviderEligible(name)) continue;
    await reconcile().catch((e: any) =>
      console.error(`[BillRecon] ${name} pass failed:`, e?.message),
    );
  }
};

/**
 * The configured bill chain, for diagnostics.
 *
 * Was `MODE` — a three-valued string ("9psb" | "flutterwave" | "auto") that
 * conflated *which* providers were in play with *whether* fallback was enabled.
 * The chain expresses both directly: one entry means no fallback, two or more
 * means fallback in that order.
 */
export const activeBillProviders = (): ProviderName[] => providersFor("bills");

/**
 * The bill routing picture, for the readiness endpoint.
 *
 * Assembled here rather than in `readiness.ts` because this is the only module that knows both the
 * configured order and each provider's credential state, and re-deriving either there would give a
 * diagnostic that can disagree with the code it describes.
 */
export const billsRoutingSnapshot = () =>
  buildBillsRoutingSnapshot(providersFor("bills"), billProviderEligible);

/**
 * The last few bill vends and WHICH PROVIDER served each.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this exists
 *
 * "Now that this works, how will I know if it's 9PSB or VTpass?" — and there was no answer. The
 * breaker's health map is in-memory, so a deploy wipes it, and a deploy is exactly what happens
 * between shipping a fix and testing it. Twice now a test purchase has been made and the routing
 * question was unanswerable minutes later.
 *
 * `transactions.bill_provider` has recorded it durably all along — it is written next to the provider
 * reference by whichever provider claimed the row, and it is what scopes each reconciler to its own
 * rows. It simply was not surfaced anywhere.
 *
 * ## What is deliberately NOT in here
 *
 * No amount, no customer id, no phone number, no meter or smartcard number, no transaction id, and no
 * provider reference. `/api/diag/readiness` is public, so this carries only what a status page may
 * carry: when, what kind, who served it, and how it ended. That is enough to answer the routing
 * question and not enough to identify a customer or a payment.
 *
 * A `null` provider means the row was never claimed — no provider attempted a vend — which is itself
 * the answer to "why did nothing happen?".
 */
export async function recentBillVends(limit = 10): Promise<
  { at: string | null; kind: string; provider: string | null; status: string }[]
> {
  const { transactions } = await import("@workspace/db");
  const { db } = await import("./db.js");
  const { desc, inArray } = await import("drizzle-orm");

  const rows = await db
    .select({
      at: transactions.createdAt,
      kind: transactions.type,
      provider: transactions.billProvider,
      status: transactions.status,
    })
    .from(transactions)
    .where(inArray(transactions.type, ["airtime", "data", "electricity", "cable"]))
    .orderBy(desc(transactions.createdAt))
    .limit(Math.min(Math.max(limit, 1), 25))
    .catch((err: any) => {
      console.warn(`[Bills] could not read recent vends: ${err?.message}`);
      return [] as { at: Date | null; kind: string; provider: string | null; status: string }[];
    });

  return rows.map((r) => ({
    at: r.at ? new Date(r.at).toISOString() : null,
    kind: r.kind,
    provider: r.provider,
    status: r.status,
  }));
}
