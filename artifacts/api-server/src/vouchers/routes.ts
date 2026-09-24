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
import { createOrder, isSuregiftsTimeout, suregiftsOrderReference, voucherStatus } from "../suregifts";
import { notifyUser } from "../notifications/notifyUser";
import { PULSEGIFTS_NAME, PULSEGIFTS_NOTE_PREFIX } from "./brand";
import { resolveVoucherPurchase, sellableVoucherProducts, VOUCHER_CURRENCY } from "./catalogue";
import { applyVoucherVerdict, markVoucherTxProcessing } from "./settle";
import {
  assertVoucherTableReady,
  createPendingVoucherOrder,
  getVoucherOrder,
  listVoucherOrders,
  recordVoucherBalance,
  recordVoucherReveal,
  VoucherTableMissingError,
  voucherSecretsFor,
} from "./store";

export interface VoucherRouteDeps {
  isAuthenticated: any;
  checkSuspension: any;
  requireNoLockout: any;
  requireService: (controlKey: string) => any;
  getUserId: (req: any) => string;
  getOrCreateWallet: (userId: string) => Promise<{ id: number }>;
  respondToDebitFailure: (res: any, err: any, fallbackMessage: string) => void;
}

const REFUNDED_STATUS = 409;

const MAX_VOUCHER_AMOUNT = 5_000_000;

export function canonicaliseAmount(raw: unknown): number | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const text = String(raw).trim();
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_VOUCHER_AMOUNT) return null;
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

  app.get(
    "/api/vouchers/catalogue",
    isAuthenticated,
    requireService("vouchers_enabled"),
    async (_req: any, res: any) => {
      try {
        const { products, refreshedAt } = await sellableVoucherProducts();
        res.json({ products, refreshedAt, currency: VOUCHER_CURRENCY });
      } catch (err: any) {
        console.error(`[Vouchers] catalogue unavailable: ${String(err?.message ?? err)}`);
        res.status(503).json({
          message: `${PULSEGIFTS_NAME} is temporarily unavailable. Please try again shortly.`,
          code: "CATALOGUE_UNAVAILABLE",
        });
      }
    },
  );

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

        const amount = canonicaliseAmount(req.body?.amount);

        if (!productCode) {
          res.status(400).json({ message: "Choose a gift card." });
          return;
        }
        if (amount === null) {
          res.status(400).json({ message: "Enter a valid amount in naira and kobo." });
          return;
        }

        await assertVoucherTableReady();

        assertKycEncryptionConfigured();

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

        const { transaction } = await storage.debitWallet(
          wallet.id,
          amount,
          `${PULSEGIFTS_NOTE_PREFIX} — ${resolved.product.name}`,
          "voucher",
          { enforceLimitsForUserId: userId },
        );

        await bindMoneyInFlight(req, `voucher.purchase:tx=${transaction.id}`);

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

        await markVoucherTxProcessing(transaction.id);

        let classification;
        try {
          classification = await createOrder({
            reference: providerReference,
            productCode: resolved.product.code,
            amount,
          });
        } catch (err: any) {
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

  app.get("/api/vouchers", isAuthenticated, async (req: any, res: any) => {
    try {
      const userId = getUserId(req);
      res.json({ vouchers: await listVoucherOrders(userId) });
    } catch (err: any) {
      console.error(`[Vouchers] list failed: ${String(err?.message ?? err)}`);
      res.status(500).json({ message: "Could not load your gift cards." });
    }
  });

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
          res.status(409).json({
            message:
              secrets.status === "pending"
                ? "This gift card is still being prepared."
                : "This gift card has no code — it was not completed.",
            status: secrets.status,
          });
          return;
        }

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
        console.error(`[Vouchers] reveal failed for voucher ${req.params?.id}: ${String(err?.message ?? err)}`);
        res.status(500).json({ message: "Could not show that code. Please contact support." });
      }
    },
  );

  app.post(
    "/api/vouchers/:id/refresh-balance",
    isAuthenticated,
    checkSuspension,
    financialLimiter,
    async (req: any, res: any) => {
      try {
        const userId = getUserId(req);
        const id = Number.parseInt(String(req.params.id), 10);
        if (!Number.isFinite(id)) {
          res.status(400).json({ message: "Invalid gift card id." });
          return;
        }

        const current = await getVoucherOrder(userId, id);
        if (!current) {
          res.status(404).json({ message: "Gift card not found." });
          return;
        }

        if ((current as { status?: string }).status !== "issued") {
          res.json({ voucher: current, refreshed: false });
          return;
        }

        const secrets = await voucherSecretsFor(userId, id);
        if (!secrets?.code) {
          res.json({ voucher: current, refreshed: false });
          return;
        }

        let live: Awaited<ReturnType<typeof voucherStatus>> | null = null;
        try {
          live = await voucherStatus(secrets.code);
        } catch (err: any) {
          console.error(`[Vouchers] balance refresh failed for voucher ${id}: ${String(err?.message ?? err)}`);
        }

        if (!live || typeof live.value !== "number" || !Number.isFinite(live.value) || live.value < 0) {
          res.json({ voucher: current, refreshed: false });
          return;
        }

        const newBalance = live.value;
        const previousRaw = (current as { balance?: unknown }).balance;
        const previousBalance =
          previousRaw != null && previousRaw !== "" ? Number.parseFloat(String(previousRaw)) : null;

        await recordVoucherBalance({ orderId: id, balance: newBalance });

        if (previousBalance != null && Number.isFinite(previousBalance) && newBalance < previousBalance) {
          const brand = String((current as { productName?: unknown }).productName ?? "Gift card");
          const spent = previousBalance - newBalance;
          void notifyUser({
            userId,
            title: newBalance <= 0 ? `${brand} gift card fully used` : `${brand} gift card updated`,
            body:
              newBalance <= 0
                ? `Your ${brand} gift card has now been fully spent.`
                : `₦${spent.toLocaleString("en-NG")} spent — your ${brand} gift card now has ₦${newBalance.toLocaleString("en-NG")} left.`,
            type: "info",
            category: "MONEY",
            iconType: "gift",
            channelId: "transactions",
            data: { url: `/gift-card-detail?id=${id}` },
            dedupeKey: `voucher-balance:${id}:${newBalance.toFixed(2)}`,
          });
        }

        const refreshed = await getVoucherOrder(userId, id);
        res.json({ voucher: refreshed ?? current, refreshed: true });
      } catch (err: any) {
        console.error(`[Vouchers] balance refresh error for voucher ${req.params?.id}: ${String(err?.message ?? err)}`);
        res.status(500).json({ message: "Could not refresh that gift card balance." });
      }
    },
  );
}
