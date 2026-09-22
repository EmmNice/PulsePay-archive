/**
 * The PulseGifts HTTP surface: browse, buy, list, reveal.
 *
 * Registered from `app.ts` through `registerVoucherRoutes` rather than being added to the 31,000-line
 * `routes/routes.ts`, following `registerStaffRoutes` and `registerSupportRoutes`. The middleware this
 * file cannot import — `isAuthenticated`, `requireService` and friends are closures local to that file
 * — arrives as `deps`, which is the same shape `registerBillCatalogueAdminRoutes` uses.
 *
 * ## Which routes are gated by the kill switch, and which are not
 *
 * `vouchers_enabled` gates BUYING. It does not gate listing or revealing, and that asymmetry is
 * deliberate: disabling a product must never trap something a customer has already paid for. A voucher
 * they bought last week is their property, and the switch exists to stop new sales during an incident,
 * not to confiscate stock. This is the same rule `vault_enabled` follows — "existing vaults still
 * mature and can still be withdrawn" — and the kill-switch panel's copy promises it in as many words.
 */
import type { Express } from "express";

import { logSecurityEvent } from "../securityTelemetry";
import { financialLimiter, requireRecentActivity } from "../security";
import { requireFundingAccount } from "../requireFundingAccount";
import { requirePinForDebit } from "../pinGate";
import { enforceKycLimits } from "../kyc";
import { enforceComplianceLimits } from "../compliance";
import { enforceRecoveryRestriction } from "../cards/obligations";
import { enforceFraudControls } from "../fraud/middleware";
import { bindMoneyInFlight, fingerprintOf, idempotent } from "../idempotency";
import { assertKycEncryptionConfigured } from "../piiCrypto";
import { storage } from "../storage";
import { createOrder, isSuregiftsTimeout, suregiftsOrderReference } from "../suregifts";
import { PULSEGIFTS_NAME, PULSEGIFTS_NOTE_PREFIX } from "./brand";
import { resolveVoucherPurchase, sellableVoucherProducts, VOUCHER_CURRENCY } from "./catalogue";
import { applyVoucherVerdict, markVoucherTxProcessing } from "./settle";
import {
  assertVoucherTableReady,
  createPendingVoucherOrder,
  getVoucherOrder,
  listVoucherOrders,
  recordVoucherReveal,
  VoucherTableMissingError,
  voucherSecretsFor,
} from "./store";

/** The middleware and helpers that live as closures inside `routes/routes.ts`. */
export interface VoucherRouteDeps {
  isAuthenticated: any;
  checkSuspension: any;
  requireNoLockout: any;
  requireService: (controlKey: string) => any;
  getUserId: (req: any) => string;
  getOrCreateWallet: (userId: string) => Promise<{ id: number }>;
  respondToDebitFailure: (res: any, err: any, fallbackMessage: string) => void;
}

/** Matches the refunded-bill convention: a purchase that reversed itself is a 409, not a 5xx. */
const REFUNDED_STATUS = 409;

/**
 * The client's requested denomination, reduced to one exact naira-and-kobo figure — or `null`.
 *
 * Money must not reach a debit through `parseFloat` alone. Rejected, rather than rounded:
 *
 *   · more than two decimal places. Rounding silently would mean the customer asked for one figure and
 *     was charged another, and `debitWallet` rounds to 2dp while the provider order would not — so the
 *     wallet and the voucher could disagree with nothing to reconcile them against.
 *   · exponent notation (`1e9`) and hex. Legal to `parseFloat`, never typed by a human, and a
 *     plausible way to smuggle a large figure past a naive length check.
 *   · anything non-finite, zero or negative, and anything over a hard ceiling — a denomination is a
 *     retail figure, and a ₦100,000,000 gift card is a manipulated request rather than a purchase.
 *
 * Returning `null` rather than throwing keeps the refusal a 400 with copy, not a 500.
 */
const MAX_VOUCHER_AMOUNT = 5_000_000;

export function canonicaliseAmount(raw: unknown): number | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const text = String(raw).trim();
  // Digits, with at most two decimal places. No sign, no exponent, no separators.
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_VOUCHER_AMOUNT) return null;
  // Re-round through kobo so the value is exactly representable against numeric(12,2).
  return Math.round(value * 100) / 100;
}

export function registerVoucherRoutes(app: Express, deps: VoucherRouteDeps): void {
  const {
    isAuthenticated,
    checkSuspension,
    requireNoLockout,
    requireService,
    getUserId,
    getOrCreateWallet,
    respondToDebitFailure,
  } = deps;

  // ── Browse ────────────────────────────────────────────────────────────────

  /**
   * The catalogue.
   *
   * Behind `requireService` even though it moves no money: a product that cannot be bought should not
   * be browsable either, or the first thing a customer meets after choosing a card is a 503.
   */
  app.get(
    "/api/vouchers/catalogue",
    isAuthenticated,
    requireService("vouchers_enabled"),
    async (_req: any, res: any) => {
      try {
        const { products, refreshedAt } = await sellableVoucherProducts();
        res.json({ products, refreshedAt, currency: VOUCHER_CURRENCY });
      } catch (err: any) {
        /*
         * The provider is unreachable or misconfigured. 503 rather than 500: it is a temporary
         * upstream condition, and the copy must not name the provider.
         */
        console.error(`[Vouchers] catalogue unavailable: ${String(err?.message ?? err)}`);
        res.status(503).json({
          message: `${PULSEGIFTS_NAME} is temporarily unavailable. Please try again shortly.`,
          code: "CATALOGUE_UNAVAILABLE",
        });
      }
    },
  );

  // ── Buy ───────────────────────────────────────────────────────────────────

  /**
   * Buy one gift card.
   *
   * The middleware chain is the airtime route's, in the same order, with the voucher control key and
   * scope. Order is load-bearing — `isAuthenticated` must precede `idempotent`, which reads the session
   * to build its key, and `requirePinForDebit` must precede the handler.
   *
   * The fingerprint names BOTH identity fields. `fingerprintOf` is an allowlist, and a field omitted
   * from it collapses two genuinely different purchases into one replay: without `productCode`, buying a
   * ₦5,000 card from one merchant and then a ₦5,000 card from another would answer the second with the
   * first one's voucher.
   */
  app.post(
    "/api/vouchers/purchase",
    isAuthenticated,
    idempotent("voucher.purchase", fingerprintOf({ body: ["productCode", "amount"] })),
    checkSuspension,
    requireFundingAccount(getUserId),
    requireService("vouchers_enabled"),
    requireNoLockout,
    financialLimiter,
    requireRecentActivity,
    requirePinForDebit(getUserId, "voucher_purchase"),
    enforceKycLimits,
    enforceComplianceLimits,
    enforceRecoveryRestriction(getUserId),
    enforceFraudControls("voucher.purchase"),
    async (req: any, res: any) => {
      try {
        const userId = getUserId(req);
        const productCode = typeof req.body?.productCode === "string" ? req.body.productCode.trim() : "";

        /*
         * ── ONE CANONICAL AMOUNT ──────────────────────────────────────────────
         *
         * The client sends a requested denomination and NOTHING else financial — no price, no fee, no
         * currency, no discount. Those are all server-held, and the figure below is the single value
         * used for the balance check, the debit, the provider order and the stored row.
         *
         * `canonicaliseAmount` exists because `parseFloat` is too permissive to be the last word on
         * money. It accepts `1000.999`, `1e3` and `" 1000 "`. That mattered concretely: `debitWallet`
         * writes `amount.toFixed(2)`, so a sub-kobo request would debit ₦1,001.00 while the provider
         * order carried 1000.999 — the customer charged one figure and the voucher minted at another,
         * with no single number to reconcile them against.
         */
        const amount = canonicaliseAmount(req.body?.amount);

        if (!productCode) {
          res.status(400).json({ message: "Choose a gift card." });
          return;
        }
        if (amount === null) {
          res.status(400).json({ message: "Enter a valid amount in naira and kobo." });
          return;
        }

        /*
         * ── EVERYTHING THAT CAN REFUSE, REFUSES BEFORE THE DEBIT ─────────────
         *
         * Each of these four checks is here rather than after the debit because each one, run late,
         * turns a clean refusal into a debit-then-refund the customer watches happen.
         */

        // 1. Can we even store the result? The boot migration is not fail-closed, so this is possible.
        await assertVoucherTableReady();

        /*
         * 2. Can we encrypt? A voucher code stored under a fallback dev key is unrecoverable
         *    ciphertext: the customer paid, the provider minted a real code, and no deployed process
         *    could ever open it. Asserted BEFORE the debit so the failure costs nothing.
         */
        assertKycEncryptionConfigured();

        // 3. Is the product real, and will the provider accept this amount for it?
        const resolved = await resolveVoucherPurchase(productCode, amount);
        if (!resolved.ok) {
          res.status(400).json({
            message:
              resolved.code === "PRODUCT_NOT_FOUND"
                ? "That gift card is not available."
                : "That amount is not available for this gift card. Choose one of the listed amounts.",
            code: resolved.code,
          });
          return;
        }

        const wallet = await getOrCreateWallet(userId);

        /*
         * 4. The debit. `storage.debitWallet` is the single chokepoint — it row-locks the wallet, checks
         *    the balance in the same guarded UPDATE, enforces daily limits inside the transaction and
         *    writes the ledger row itself. Never reimplemented.
         */
        const { transaction } = await storage.debitWallet(
          wallet.id,
          amount,
          `${PULSEGIFTS_NOTE_PREFIX} — ${resolved.product.name}`,
          "voucher",
          { enforceLimitsForUserId: userId },
        );

        /*
         * Money has moved. Bind the idempotency key immediately: this is the exact point after which
         * re-running the handler would charge the customer twice.
         */
        await bindMoneyInFlight(req, `voucher.purchase:tx=${transaction.id}`);

        /*
         * Mint the reference and persist the row BEFORE the provider call. If the process dies during
         * the call, this row plus the `processing` status is the only thing that can find the order
         * again — a reference that existed solely in memory is a paid-for voucher nobody can requery.
         */
        const providerReference = suregiftsOrderReference(transaction.id);
        const order = await createPendingVoucherOrder({
          userId,
          transactionId: transaction.id,
          providerReference,
          productCode: resolved.product.code,
          productName: resolved.product.name,
          faceValue: amount,
          amountPaid: amount,
          currency: VOUCHER_CURRENCY,
        });

        /*
         * `processing` before the call, not after. `debitWallet` wrote `completed`, which is true of the
         * debit and false of the purchase — and a `completed` row is swept by nothing, so a crash here
         * would leave the customer charged, holding no voucher, and in no queue.
         */
        await markVoucherTxProcessing(transaction.id);

        let classification;
        try {
          classification = await createOrder({
            reference: providerReference,
            productCode: resolved.product.code,
            amount,
          });
        } catch (err: any) {
          /*
           * A timeout or a transport failure says NOTHING about whether the order was created, so it
           * must never be read as a failure. The row stays pending and the sweep resolves it.
           */
          const timedOut = isSuregiftsTimeout(err);
          console.warn(
            `[Vouchers] order ${providerReference} ${timedOut ? "timed out" : "failed in transport"}: ` +
              `${String(err?.message ?? err)}`,
          );
          res.status(202).json({
            status: "pending",
            orderId: order.id,
            transactionId: transaction.id,
            message: `Your ${PULSEGIFTS_NAME} card is being prepared. We will let you know as soon as it is ready.`,
          });
          return;
        }

        const settlement = await applyVoucherVerdict({
          classification,
          orderId: order.id,
          transactionId: transaction.id,
          userId,
          walletId: wallet.id,
          amountPaid: amount,
          source: "purchase",
        });

        if (settlement.outcome === "issued") {
          /*
           * 201 with the voucher's identity but NOT its code. The code comes only from the reveal
           * route, which re-authenticates first — a purchase response is the wrong place for a bearer
           * credential, because it is the response most likely to be logged by a client.
           */
          res.status(201).json({
            status: "issued",
            orderId: order.id,
            transactionId: transaction.id,
            product: resolved.product.name,
            amount: amount.toFixed(2),
            message: `Your ${PULSEGIFTS_NAME} card is ready.`,
          });
          return;
        }

        if (settlement.outcome === "refunded") {
          res.status(REFUNDED_STATUS).json({
            status: "refunded",
            refunded: settlement.refunded,
            orderId: order.id,
            message: settlement.refunded
              ? `We could not complete that gift card, and nothing has been charged to your wallet.`
              : `We could not complete that gift card. The refund did not go through automatically and ` +
                `our team has been alerted — your money is not lost.`,
          });
          return;
        }

        /*
         * `pending` and `held` both mean "do not touch the money". They read identically to a customer
         * on purpose: "we don't know yet" and "we don't know and a human is looking" are the same
         * promise from their side, and the difference is already in the security event.
         */
        res.status(202).json({
          status: "pending",
          orderId: order.id,
          transactionId: transaction.id,
          message: `Your ${PULSEGIFTS_NAME} card is being prepared. We will let you know as soon as it is ready.`,
        });
      } catch (err: any) {
        if (err instanceof VoucherTableMissingError) {
          console.error(`[Vouchers] ${err.message}`);
          res.status(503).json({
            message: `${PULSEGIFTS_NAME} is temporarily unavailable. Nothing has been charged.`,
            code: "VOUCHERS_UNAVAILABLE",
          });
          return;
        }
        respondToDebitFailure(res, err, "Failed to buy that gift card");
      }
    },
  );

  // ── List ──────────────────────────────────────────────────────────────────

  /**
   * The customer's own gift cards.
   *
   * No `requireService`: see the file header. Cannot return a code — `listVoucherOrders` selects a fixed
   * public column set that does not include the encrypted columns.
   */
  app.get("/api/vouchers", isAuthenticated, async (req: any, res: any) => {
    try {
      const userId = getUserId(req);
      res.json({ vouchers: await listVoucherOrders(userId) });
    } catch (err: any) {
      console.error(`[Vouchers] list failed: ${String(err?.message ?? err)}`);
      res.status(500).json({ message: "Could not load your gift cards." });
    }
  });

  /** One gift card, public fields only. Ownership is enforced in the query, not in a branch. */
  app.get("/api/vouchers/:id", isAuthenticated, async (req: any, res: any) => {
    try {
      const userId = getUserId(req);
      const id = Number.parseInt(String(req.params.id), 10);
      if (!Number.isFinite(id)) {
        res.status(400).json({ message: "Invalid gift card id." });
        return;
      }
      const row = await getVoucherOrder(userId, id);
      if (!row) {
        res.status(404).json({ message: "Gift card not found." });
        return;
      }
      res.json(row);
    } catch (err: any) {
      console.error(`[Vouchers] fetch failed: ${String(err?.message ?? err)}`);
      res.status(500).json({ message: "Could not load that gift card." });
    }
  });

  // ── Reveal ────────────────────────────────────────────────────────────────

  /**
   * Show the code and PIN — modelled on `POST /api/cards/:cardId/reveal`, because a voucher code plus
   * PIN is a bearer instrument exactly like a PAN plus CVV.
   *
   * POST rather than GET for two reasons the card route records: it carries a PIN in the body, and a GET
   * with a body is not reliably transmitted; and it hands out a spendable credential, which must never
   * sit in a proxy cache or a browser history entry.
   *
   * `financialLimiter` is applied even though nothing is debited. Without a limit this endpoint can be
   * polled, and an endpoint that returns money-equivalent credentials should not be pollable.
   */
  app.post(
    "/api/vouchers/:id/reveal",
    isAuthenticated,
    checkSuspension,
    financialLimiter,
    requirePinForDebit(getUserId, "voucher_reveal"),
    async (req: any, res: any) => {
      try {
        const userId = getUserId(req);
        const id = Number.parseInt(String(req.params.id), 10);
        if (!Number.isFinite(id)) {
          res.status(400).json({ message: "Invalid gift card id." });
          return;
        }

        const secrets = await voucherSecretsFor(userId, id);
        if (!secrets) {
          res.status(404).json({ message: "Gift card not found." });
          return;
        }
        if (secrets.status !== "issued" || !secrets.code) {
          /*
           * 409 rather than 404: the card exists and belongs to them, it simply has no code yet. A 404
           * would tell a customer whose order is still pending that their purchase does not exist.
           */
          res.status(409).json({
            message:
              secrets.status === "pending"
                ? "This gift card is still being prepared."
                : "This gift card has no code — it was not completed.",
            status: secrets.status,
          });
          return;
        }

        /*
         * Record the FACT, never the credential. Same rule as `card_credentials_revealed`: the audit
         * trail must be able to answer "who saw this code and when" after a dispute, and it must not
         * itself become a place the code is stored.
         */
        await recordVoucherReveal(id);
        void logSecurityEvent("voucher_code_revealed", {
          userId,
          endpoint: `/api/vouchers/${id}/reveal`,
          ipAddress: req.ip ?? null,
          details: `${PULSEGIFTS_NAME} voucher ${id} code revealed to its owner (serial ${secrets.serial ?? "unknown"}).`,
        }).catch(() => {});

        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
        res.setHeader("Pragma", "no-cache");
        res.json({
          code: secrets.code,
          pin: secrets.pin,
          serial: secrets.serial,
          expiresAt: secrets.expiresAt,
          warning:
            "Anyone who has this code and PIN can spend it. Treat it like cash and do not share a screenshot.",
        });
      } catch (err: any) {
        /*
         * A decrypt failure lands here and is a 500, deliberately. There is no fallback: showing a
         * fabricated or partial code would send the customer to a till with something that cannot work.
         */
        console.error(`[Vouchers] reveal failed for voucher ${req.params?.id}: ${String(err?.message ?? err)}`);
        res.status(500).json({ message: "Could not show that code. Please contact support." });
      }
    },
  );
}
