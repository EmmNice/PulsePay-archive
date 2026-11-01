import { db } from "./db";
import { isUniqueViolation } from "./idempotency";
import { postTransferSettlement } from "./ledgerPost";
import { runningBalance, toKobo, subKobo, koboToNumber } from "./money";
import { isDuplicateRefund } from "./refundGuard";
import { notifyUser } from "./notifications/notifyUser";
import { assertSpendWithinLimits } from "./limits";
import { assertNoSecurityRestrictionTx } from "./security/restriction";
import { quoteVaultBreak } from "./vault/policy";
import { deactivateSchedulesForVault, reinstateSchedulesForVault } from "./vault/autoFund";
// From the notification module, not the engine: autoFund.ts must not call notifyUser, so notifications stay outside the money transaction.
import { notifySchedulesStopped } from "./vault/autoFundNotify";
import {
  PAYOUT_CANCELLED,
  PAYOUT_CREDITED,
  PAYOUT_PENDING,
  isCancellable,
  payoutAvailableAt,
} from "./vault/payoutPolicy";
import { processSubscriptionQueue } from "./subscriptions/engine";
import { SUBSCRIPTION_STATUS } from "./subscriptions/policy";
import {
  supportTickets,
  wallets,
  transactions,
  subscriptions,
  supportMessages,
  virtualAccounts,
  inboundCreditQuarantine,
  bankTransfers,
  virtualCards,
  vaultSavings,
  vaultPayouts,
  platformRevenue,
  bankControls,
  appBanners,
  adminAuditTrails,
  notifications,
  qrMerchants,
  qrCodes,
  QR_STATUS_ACTIVE,
  type QrMerchant,
  type QrCode,
  type Wallet,
  type Transaction,
  type Subscription,
  type VirtualAccount,
  type InboundCreditQuarantine,
  type BankTransfer,
  type VirtualCard,
  type VaultSaving,
  type VaultPayout,
  type SupportMessage,
  type BankControl,
  type AppBanner,
  type AdminAuditTrail,
  type Notification,
  type InsertTransaction,
  type InsertSubscription,
  type InsertSupportMessage,
} from "@workspace/db";
import { eq, ne, desc, sql, or, and, lt, lte, gte, exists, inArray, isNull } from "drizzle-orm";
import { users, VIRTUAL_ACCOUNT_PROVIDER_PSB, QUARANTINE_STATUS_OPEN } from "@workspace/db";
import type { QuarantineReason } from "@workspace/db";
import { isCustomerFundingType, recoverOutstandingCardFees } from "./cards/feeRecovery";
import { assertNotUnderRecoveryRestriction, recoverObligations } from "./cards/obligations";
import {
  classifyVirtualAccountConflict,
  VirtualAccountConflictError,
} from "./virtualAccountIntegrity";

/**
 * How many ledger rows a single read returns when the caller does not say.
 * Callers that need more must page.
 */
export const TRANSACTION_PAGE_DEFAULT = 50;

/**
 * The hard ceiling on one page. The limit comes from a query string, so it is capped.
 */
export const TRANSACTION_PAGE_MAX = 200;

/**
 * The handle Drizzle passes to a `db.transaction()` callback.
 * Derived from `db` so it tracks the driver/schema types and works with the PGlite test mock.
 */
export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface IStorage {
  // Wallet
  getWallet(userId: string): Promise<Wallet | undefined>;
  createWallet(userId: string): Promise<Wallet>;
  debitWallet(walletId: number, amount: number, note: string, type?: string, opts?: { gatewayReference?: string; enforceLimitsForUserId?: string; tx?: DbTransaction; systemDebit?: boolean }): Promise<{ wallet: Wallet; transaction: Transaction }>;
  creditWallet(walletId: number, amount: number, note: string, type?: string, opts?: { gatewayReference?: string; capLimit?: number; tx?: DbTransaction }): Promise<{ wallet: Wallet; transaction: Transaction }>;
  searchUsers(query: string): Promise<{ id: string; email: string | null; firstName: string | null; lastName: string | null; profileImageUrl: string | null }[]>;

  // Transactions
  createTransaction(transaction: InsertTransaction): Promise<Transaction>;
  /** The most recent page of the ledger. Bounded, see the implementation. */
  getTransactions(
    walletId: number,
    opts?: { limit?: number; before?: { createdAt: Date; id: number } },
  ): Promise<Transaction[]>;
  getTransactionsPaginated(walletId: number, opts: { startDate?: Date; endDate?: Date; limit: number; page: number }): Promise<{ data: Transaction[]; total: number }>;

  // Subscriptions
  createSubscription(subscription: InsertSubscription): Promise<Subscription>;
  getSubscriptions(walletId: number): Promise<Subscription[]>;
  cancelSubscription(id: number, walletId: number): Promise<boolean>;
  processRecurringPayments(): Promise<void>;

  // Support

  // Virtual Accounts (9PSB open_wallet)
  getVirtualAccount(userId: string): Promise<VirtualAccount | undefined>;
  getVirtualAccountByNumber(accountNumber: string): Promise<(VirtualAccount & { user: { id: string; firstName: string | null; lastName: string | null; email: string | null } }) | undefined>;
  /** Whose account this is, or null when ambiguous. See the implementation. */
  resolveAccountOwner(accountNumber: string): Promise<string | null>;
  /** The same answer, plus why it refused. Used to triage a quarantined credit. */
  describeAccountOwner(accountNumber: string): Promise<{
    userId: string | null;
    matchedRows: number;
    ambiguous: boolean;
  }>;
  createVirtualAccount(params: {
    userId: string;
    accountReference: string;
    accountName: string;
    accountNumber: string;
    bankName: string;
    bankCode?: string;
    allAccounts?: string;
    contractCode?: string;
    /**
     * Required on the interface as well as the class. Without it the column defaults to
     * `'legacy'` and the customer gets an account number no provider serves.
     */
    provider: typeof VIRTUAL_ACCOUNT_PROVIDER_PSB;
  }): Promise<VirtualAccount>;

  // Inbound Credit Quarantine (the suspense account)
  /**
   * Hold money that arrived but cannot be attributed to exactly one customer.
   * Returns `firstTime: false` for a provider redelivery of an already-held credit.
   */
  quarantineInboundCredit(params: {
    provider: string;
    providerRef: string;
    eventKind?: string;
    amount: number;
    accountNumber?: string | null;
    reason: QuarantineReason;
    senderName?: string | null;
    senderAccountNumber?: string | null;
    senderBank?: string | null;
  }): Promise<{ id: number; firstTime: boolean }>;
  listQuarantinedCredits(opts?: { status?: string; limit?: number }): Promise<InboundCreditQuarantine[]>;
  resolveQuarantinedCredit(params: {
    id: number;
    status: "resolved" | "returned" | "rejected";
    resolvedBy: string;
    resolutionNote: string;
    creditedUserId?: string | null;
  }): Promise<InboundCreditQuarantine | undefined>;

  // Bank Transfers
  createBankTransfer(params: {
    userId: string;
    walletId: number;
    amount: number;
    fee: number;
    recipientBankCode: string;
    recipientBankName: string;
    recipientAccountNumber: string;
    recipientAccountName: string;
    narration?: string;
    gatewayReference?: string;
    status?: string;
  }): Promise<BankTransfer>;
  updateBankTransferStatus(id: number, status: string, gatewayReference?: string): Promise<BankTransfer>;
  getBankTransfers(userId: string): Promise<BankTransfer[]>;

  // Virtual Cards
  getVirtualCards(userId: string): Promise<VirtualCard[]>;
  createVirtualCard(params: {
    userId: string;
    cardId: string;
    maskedNumber?: string;
    /** AES-256-GCM ciphertext. Plaintext PAN must never reach the storage layer. */
    fullCardNumberEncrypted?: string;
    expiryMonth?: string;
    expiryYear?: string;
    cardType?: string;
    currency?: string;
    balance?: number;
    nameOnCard?: string;
    status?: string;
  }): Promise<VirtualCard>;
  updateVirtualCard(cardId: string, updates: Partial<VirtualCard>): Promise<VirtualCard>;

  // Vault Savings
  getVaultSavings(userId: string): Promise<VaultSaving[]>;
  createVaultSaving(params: {
    userId: string;
    walletId: number;
    name: string;
    targetAmount: number;
    lockUntil?: Date;
    isLocked?: boolean;
  }): Promise<VaultSaving>;
  depositToVault(vaultId: number, amount: number): Promise<VaultSaving>;
  withdrawFromVault(vaultId: number, userId: string): Promise<{ vault: VaultSaving; penalty: number; payout: number }>;
  closeEmptyVault(vaultId: number, userId: string): Promise<VaultSaving>;
  refundTransaction(txId: number): Promise<{ refundTransaction: Transaction; amount: string } | null>;

  // Platform Revenue
  recordRevenue(
    type: string,
    amount: number,
    referenceId?: string,
    description?: string,
    margin?: { wholesaleCost: number; netMargin: number },
  ): Promise<void>;

  // Admin
  getAllUsers(): Promise<{ id: string; email: string | null; firstName: string | null; lastName: string | null; profileImageUrl: string | null; phone: string | null; createdAt: Date | null; balance: string; isAdmin: boolean; isSuperAdmin: boolean; isSuspended: boolean; suspendedReason: string | null; kycTier: number; bvnVerified: boolean }[]>;
  getAllTransactions(): Promise<Transaction[]>;
  getAdminStats(): Promise<{ totalUsers: number; totalTransactions: number; totalVolume: string; totalSupportMessages: number; totalRevenue: string }>;
  setAdminRole(userId: string, isAdmin: boolean): Promise<void>;
  setSuperAdminRole(userId: string, isSuperAdmin: boolean): Promise<void>;
  getUserById(userId: string): Promise<typeof users.$inferSelect | undefined>;

  // Bank Controls
  getAllControls(): Promise<BankControl[]>;
  upsertControl(key: string, value: string, description?: string, updatedBy?: string): Promise<BankControl>;

  // App Banners
  getAllBanners(): Promise<AppBanner[]>;
  getActiveBanner(): Promise<AppBanner | undefined>;
  getActiveBanners(placement?: string): Promise<AppBanner[]>;
  createBanner(data: { title: string; message: string; bgColor?: string; textColor?: string; imageUrl?: string; ctaText?: string; ctaUrl?: string; createdBy?: string; placement?: string; ctaType?: string; ctaDestination?: string | null }): Promise<AppBanner>;
  updateBanner(id: number, data: Partial<AppBanner>): Promise<AppBanner>;
  deleteBanner(id: number): Promise<void>;
  setActiveBanner(id: number): Promise<void>;

  // Audit Trails
  createAuditTrail(data: { adminId: string; adminStaffId?: string | null; adminName?: string | null; adminEmail?: string; action: string; targetType?: string; targetId?: string; details?: string; ipAddress?: string }): Promise<AdminAuditTrail>;
  getAuditTrails(limit?: number): Promise<AdminAuditTrail[]>;

  // Notifications
  getNotifications(userId: string, limit?: number): Promise<Notification[]>;
  /** The unread count only, so the client does not fetch rows to count them. */
  getUnreadNotificationCount(userId: string): Promise<number>;
  markNotificationRead(id: number, userId: string): Promise<void>;
  markAllNotificationsRead(userId: string): Promise<void>;
  createNotification(params: { userId: string; title: string; body: string; type?: string }): Promise<Notification>;

  // Push devices (Expo). Sending lives in notifications/worker.ts.
  savePushDevice(params: { userId: string; token: string; platform: string; deviceId?: string | null }): Promise<void>;
  getLivePushTokens(userId: string): Promise<{ token: string; platform: string }[]>;
  disablePushDevice(token: string, reason: string): Promise<void>;
  deletePushDevice(userId: string, token: string): Promise<void>;
}

/**
 * The `transactions.gateway_transaction_reference` that belongs to a bank transfer.
 * Use this everywhere: it is a join key between `bank_transfers` and `transactions`, and a
 * different spelling silently matches nothing.
 */
export function transferLedgerReference(transferId: number): string {
  return `PP-XFER-${transferId}`;
}

/**
 * The `transactions.gateway_transaction_reference` for a bank transfer's refund credit.
 *
 * The refund status guard under a row lock stops a second refund; this reference plus its
 * unique index stops it in the database as well. The `XFER-REFUND-` prefix keeps it outside
 * `uniq_bill_refund_ref` (`REFUND-<txId>`, a different id space) and it never matches
 * `transactions_bank_transfer_ref_key`, which is scoped to `type = 'bank_transfer'`.
 */
export function transferRefundReference(transferId: number): string {
  return `XFER-REFUND-${transferId}`;
}

/**
 * The `refund_actioned_by` value for automatic reversals.
 *
 * NULL would read as "never actioned" and a real admin id would misattribute the decision.
 * Admin ids are UUIDs, so the `system:` prefix cannot collide. It is not written to
 * `refund_requested_by`, which stays NULL so the approver ≠ requester check is not tripped.
 */
export const SYSTEM_REVERSAL_ACTOR = "system:auto-reversal";

/**
 * Settle the ledger row that belongs to a bank transfer.
 *
 * `updateBankTransferStatus` calls this so transfers settled by the reconciler or an admin
 * requery do not leave their `transactions` row `pending`. Guarded on `pending` in SQL so a
 * redelivery or race cannot move a terminal row. A no-op is normal when the original request
 * already settled the row.
 */
async function settleTransferLedgerRow(
  transferId: number,
  status: string,
): Promise<void> {
  if (status !== "completed" && status !== "failed") return;
  try {
    await db
      .update(transactions)
      .set({ status })
      .where(
        and(
          eq(transactions.gatewayTransactionReference, transferLedgerReference(transferId)),
          eq(transactions.type, "bank_transfer"),
          eq(transactions.status, "pending"),
        ),
      );

    /*
     * Journal a confirmed payout so `asset:payouts_in_flight` is relieved. Amount and fee are read
     * from `bank_transfers` because callers only pass the id and outcome. Idempotent on a
     * deterministic ref, so redeliveries and concurrent settlers post once.
     */
    if (status === "completed") {
      const [row] = await db
        .select({ amount: bankTransfers.amount, fee: bankTransfers.fee })
        .from(bankTransfers)
        .where(eq(bankTransfers.id, transferId));
      if (row) {
        await postTransferSettlement({
          transferId,
          amount: row.amount,
          fee: row.fee ?? "0.00",
        });
      }
    }
  } catch (e: any) {
    /*
     * Logged, not thrown. `bank_transfers` is already settled and drives refunds and admin views.
     * The ledger row stays `pending` and the next settlement attempt picks it up.
     */
    console.error(
      `[Transfer] Ledger settle failed for transfer ${transferId} → ${status}:`,
      e?.message,
    );
  }
}

export class DatabaseStorage implements IStorage {
  async getWallet(userId: string): Promise<Wallet | undefined> {
    const [wallet] = await db.select().from(wallets).where(eq(wallets.userId, userId));
    return wallet;
  }

  async createWallet(userId: string): Promise<Wallet> {
    const [wallet] = await db.insert(wallets).values({ userId, balance: "0.00", currency: "NGN" }).returning();
    return wallet;
  }

  /*
   * There is no updateBalance helper. Every balance change goes through `debitWallet` or
   * `creditWallet`, which lock the row, guard the balance in SQL and write the ledger row.
   * For administrative corrections use the audited adjustment route.
   */

  async debitWallet(
    walletId: number,
    amount: number,
    note: string,
    type = "debit",
    opts?: { gatewayReference?: string; enforceLimitsForUserId?: string; tx?: DbTransaction; systemDebit?: boolean },
  ): Promise<{ wallet: Wallet; transaction: Transaction }> {
    // NaN and Infinity pass `amount <= 0` and Postgres accepts both as numeric, so check isFinite first.
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Debit amount must be greater than zero");
    }

    /*
     * Binding recovery check: a customer who owes a reversed withdrawal cannot debit. Route
     * middleware also checks, but this covers every debit. Runs outside the transaction because a
     * failed query (for example, a missing table before migration) would abort the debit; a debt
     * raised in between is caught on the next attempt. Keyed on the wallet, since most callers
     * pass no user id.
     */
    await assertNotUnderRecoveryRestriction(db, { walletId, type });

    const run = async (tx: DbTransaction): Promise<{ wallet: Wallet; transaction: Transaction }> => {
      /*
       * Binding daily-limit check in the same transaction as the debit, so concurrent payments
       * cannot all read the same "spent so far". Opt-in by user id because fees and reversals are
       * not customer spend.
       */
      if (opts?.enforceLimitsForUserId) {
        await assertSpendWithinLimits(tx, {
          userId: opts.enforceLimitsForUserId,
          walletId,
          amount,
        });
      } else if (!opts?.systemDebit) {
        /*
         * Security restriction check (Duress PIN / Emergency Lock, src/security/). Refuses every
         * customer debit while restricted and takes the same spend lock as activation. Only
         * PulsePay's own corrections pass `systemDebit` to skip it.
         */
        await assertNoSecurityRestrictionTx(tx, { walletId });
      }

      // Row lock against concurrent debits and double-spend.
      await tx.execute(sql`SELECT id FROM wallets WHERE id = ${walletId} FOR UPDATE`);

      // Test actors hold synthetic balances and can never be debited.
      const [walletOwner] = await tx
        .select({ isTestActor: users.isTestActor })
        .from(wallets)
        .innerJoin(users, eq(wallets.userId, users.id))
        .where(eq(wallets.id, walletId))
        .limit(1);
      if (!walletOwner) throw new Error("Wallet not found");
      if (walletOwner.isTestActor) throw new Error("TEST_ACCOUNT_DEBIT_NOT_ALLOWED");

      /*
       * The `> 0` check sits in the SQL as well as JS. A negative amount in `balance - amount`
       * is a credit and still passes `balance >= amount`, so without it a bad caller could mint
       * money. Checking in the same statement covers the value the database actually receives.
       */
      const [updated] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} - ${amount.toFixed(2)}::numeric` })
        .where(sql`${wallets.id} = ${walletId} AND ${wallets.balance} >= ${amount.toFixed(2)}::numeric AND ${amount.toFixed(2)}::numeric > 0`)
        .returning();
      if (!updated) {
        const [existing] = await tx.select({ balance: wallets.balance }).from(wallets).where(eq(wallets.id, walletId));
        if (!existing) throw new Error("Wallet not found");
        const available = parseFloat(existing.balance).toLocaleString("en-NG");
        throw new Error(`Insufficient balance. Available: ₦${available}`);
      }
      // `updated.balance` is post-debit; the before figure is derived in exact kobo, not float.
      const [record] = await tx.insert(transactions).values({
        fromWalletId: walletId,
        toWalletId: null,
        amount: amount.toFixed(2),
        type,
        status: "completed",
        note,
        gatewayTransactionReference: opts?.gatewayReference ?? null,
        ...runningBalance(updated.balance, amount, "DEBIT"),
      }).returning();
      return { wallet: updated, transaction: record };
    };
    const result = opts?.tx ? await run(opts.tx) : await db.transaction(run);

    /*
     * High-value monitoring for every debit, including cron and fee sweeps. Runs after commit
     * and fire-and-forget so it never blocks or fails a payment. `singleNgn` is this debit's
     * amount so the single-transaction threshold measures what actually moved.
     */
    const debitedUserId = result.wallet?.userId;
    if (debitedUserId && !opts?.tx) {
      void import("./risk/highValue.js")
        .then((risk) => risk.assessHighValue({ userId: debitedUserId, singleNgn: amount }))
        .catch(() => {});
    }

    return result;
  }

  /**
   * Credit a wallet and write the matching ledger row.
   *
   * Pass `opts.tx` when already inside a `db.transaction()` so both sides commit together
   * and the caller does not hold one pooled connection while waiting for another (see the
   * deadlock note in controls.ts).
   */
  async creditWallet(walletId: number, amount: number, note: string, type = "credit", opts?: { gatewayReference?: string; capLimit?: number; tx?: DbTransaction }): Promise<{ wallet: Wallet; transaction: Transaction }> {
    // NaN and Infinity pass `<= 0`, and Postgres accepts both as numeric.
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Credit amount must be greater than zero");
    const run = async (tx: DbTransaction): Promise<{ wallet: Wallet; transaction: Transaction }> => {
      // Row lock against concurrent credits.
      await tx.execute(sql`SELECT id FROM wallets WHERE id = ${walletId} FOR UPDATE`);
      // Optional KYC balance cap, enforced in the same locked update; no row updates if exceeded.
      const cap = opts?.capLimit;
      const enforceCap = cap != null && cap !== Number.MAX_SAFE_INTEGER;
      const whereClause = enforceCap
        ? sql`${wallets.id} = ${walletId} AND ${wallets.balance} + ${amount.toFixed(2)}::numeric <= ${cap!.toFixed(2)}::numeric`
        : eq(wallets.id, walletId);
      const [updated] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} + ${amount.toFixed(2)}::numeric` })
        .where(whereClause)
        .returning();
      if (!updated) {
        if (enforceCap) {
          const [existing] = await tx.select({ id: wallets.id }).from(wallets).where(eq(wallets.id, walletId));
          if (existing) throw new Error("CAP_EXCEEDED");
        }
        throw new Error("Wallet not found");
      }
      // `updated.balance` is post-credit; derive the before figure in integer kobo so it reconciles with the previous row.
      const balanceAfterKobo = toKobo(updated.balance);
      const balanceBeforeKobo = subKobo(balanceAfterKobo, toKobo(amount.toFixed(2)));
      const [record] = await tx.insert(transactions).values({
        fromWalletId: null,
        toWalletId: walletId,
        amount: amount.toFixed(2),
        type,
        direction: "CREDIT",
        status: "completed",
        note,
        gatewayTransactionReference: opts?.gatewayReference ?? null,
        availableBalanceBefore: koboToNumber(balanceBeforeKobo).toFixed(2),
        availableBalanceAfter: koboToNumber(balanceAfterKobo).toFixed(2),
      }).returning();
      /*
       * A refunded airtime/data purchase settles its cashback in the same transaction: spent
       * cashback is restored and earned cashback is taken back. Every bill refund books
       * `bill_refund` with `REFUND-<id>` through here.
       */
      const refundOf = type === "bill_refund" ? /^REFUND-(\d+)$/.exec(opts?.gatewayReference ?? "") : null;
      if (refundOf) {
        const { cashbackOnBillRefund } = await import("./cashback/engine.js");
        const effects = await cashbackOnBillRefund(
          tx,
          { transactionId: Number(refundOf[1]), walletId },
          { debitWallet: (w, a, n, t, o) => this.debitWallet(w, a, n, t, o) },
        );
        if (effects.restored > 0) {
          const [after] = await tx.select().from(wallets).where(eq(wallets.id, walletId));
          if (after) return { wallet: after, transaction: record };
        }
      }
      return { wallet: updated, transaction: record };
    };
    const result = opts?.tx ? await run(opts.tx) : await db.transaction(run);

    /*
     * Recover outstanding card fees when a customer funds their wallet. Every wallet credit
     * passes here (9PSB webhook, Flutterwave, admin credit). Runs after commit because recovery
     * takes its own locks on the same wallet. Only funding types qualify, not refunds, bonuses
     * or reversals. Fire-and-forget; it never throws. Skipped when the caller passed `tx`,
     * since that caller has not committed and must call recovery itself afterwards.
     */
    if (isCustomerFundingType(type) && !opts?.tx) {
      const creditedUserId = result.wallet?.userId;
      if (creditedUserId) {
        void recoverOutstandingCardFees(creditedUserId).catch(() => {});
        // Reversal obligations are also settled by incoming funds, which lifts the recovery restriction.
        void recoverObligations(creditedUserId).catch(() => {});
        /*
         * Referral funding milestone. A referral qualifies once the referee has verified their BVN and
         * received a qualifying credit, so both events must trigger a check. `checkAndProcessMilestone`
         * re-derives every condition from the database, so calling it on any credit is safe.
         * Fire-and-forget after commit. Imported dynamically because referral.ts imports `storage`.
         */
        void import("./referral")
          .then(({ checkAndProcessMilestone }) => checkAndProcessMilestone(creditedUserId))
          .catch(() => {});
      }
    }

    return result;
  }


  async searchUsers(query: string): Promise<{ id: string; email: string | null; firstName: string | null; lastName: string | null; profileImageUrl: string | null }[]> {
    return await db.select({ id: users.id, email: users.email, firstName: users.firstName, lastName: users.lastName, profileImageUrl: users.profileImageUrl })
      .from(users)
      .where(or(sql`${users.email} ILIKE ${'%' + query + '%'}`, sql`${users.firstName} ILIKE ${'%' + query + '%'}`))
      .limit(10);
  }

  /**
   * Generic ledger insert where the caller supplies every column.
   * It does not move money, so it adds no running-balance snapshot; money-moving callers
   * must pass `...runningBalance(...)` themselves.
   */
  async createTransaction(transaction: InsertTransaction): Promise<Transaction> {
    const [tx] = await db.insert(transactions).values(transaction).returning();
    return tx;
  }

  /**
   * Rows belonging to a wallet's statement.
   *
   * An internal transfer writes a `transfer_out` and a `transfer_in` row, both carrying
   * `fromWalletId = sender` and `toWalletId = recipient`. Each leg is scoped to the wallet it
   * belongs to, by `type` rather than `direction` so rows written before `direction` existed
   * are also correct. Other transactions set only one of from/to.
   */
  static walletStatementScope(walletId: number) {
    return or(
      and(eq(transactions.fromWalletId, walletId), ne(transactions.type, "transfer_in")),
      and(eq(transactions.toWalletId, walletId), ne(transactions.type, "transfer_out")),
    );
  }

  /** Instance pass-through so callers holding `storage` can reuse the same scope. */
  walletStatementScope(walletId: number) {
    return DatabaseStorage.walletStatementScope(walletId);
  }

  /**
   * The most recent page of a customer's ledger.
   *
   * The limit is always capped so an unbounded read is impossible; statements use
   * `assembleStatement` instead. Paging is keyset on `(created_at, id)`, not OFFSET, so deep
   * pages stay cheap and concurrent inserts cannot skip or repeat rows. `id` breaks ties,
   * since both legs of a transfer can share a `created_at`.
   */
  async getTransactions(
    walletId: number,
    opts: { limit?: number; before?: { createdAt: Date; id: number } } = {},
  ): Promise<Transaction[]> {
    const limit = Math.min(Math.max(opts.limit ?? TRANSACTION_PAGE_DEFAULT, 1), TRANSACTION_PAGE_MAX);

    const conds = [DatabaseStorage.walletStatementScope(walletId)];
    if (opts.before) {
      // Row comparison, which Postgres can serve from the `(wallet_id, created_at DESC)` indexes.
      conds.push(
        sql`(${transactions.createdAt}, ${transactions.id}) < (${opts.before.createdAt}, ${opts.before.id})`,
      );
    }

    const results = await db.select({ transaction: transactions }).from(transactions)
      .where(and(...conds))
      .orderBy(desc(transactions.createdAt), desc(transactions.id))
      .limit(limit);
    return results.map((r) => r.transaction);
  }

  async getTransactionsPaginated(
    walletId: number,
    opts: { startDate?: Date; endDate?: Date; limit: number; page: number },
  ): Promise<{ data: Transaction[]; total: number }> {
    const conds = [DatabaseStorage.walletStatementScope(walletId)];
    if (opts.startDate) conds.push(gte(transactions.createdAt, opts.startDate));
    if (opts.endDate) conds.push(lte(transactions.createdAt, opts.endDate));
    const whereClause = and(...conds);

    const [{ count }] = await db
      .select({ count: sql<number>`cast(count(*) as int)` })
      .from(transactions)
      .where(whereClause);

    const offset = (opts.page - 1) * opts.limit;
    const data = await db
      .select()
      .from(transactions)
      .where(whereClause)
      .orderBy(desc(transactions.createdAt))
      .limit(opts.limit)
      .offset(offset);

    return { data, total: count ?? 0 };
  }

  async createSubscription(subscription: InsertSubscription): Promise<Subscription> {
    const nextPaymentDate = typeof subscription.nextPaymentDate === "string" ? new Date(subscription.nextPaymentDate) : subscription.nextPaymentDate;
    const [sub] = await db.insert(subscriptions).values([{ ...subscription, nextPaymentDate }]).returning();
    return sub;
  }

  async getSubscriptions(walletId: number): Promise<Subscription[]> {
    return await db.select().from(subscriptions).where(eq(subscriptions.walletId, walletId)).orderBy(desc(subscriptions.createdAt));
  }

  /**
   * End a subscription for good.
   *
   * Sets `status` to `CANCELLED` as well as `isActive: false`, because the mobile app and
   * reports read `status`. `CANCELLED` is terminal (not in `RESUMABLE_STATUSES`). Already
   * cancelled rows are skipped so a second call does not rewrite `updatedAt`.
   */
  async cancelSubscription(id: number, walletId: number): Promise<boolean> {
    const rows = await db
      .update(subscriptions)
      .set({
        isActive: false,
        status: SUBSCRIPTION_STATUS.CANCELLED,
        // Clear any dunning retry once the subscription has ended.
        nextRetryAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(subscriptions.id, id),
          eq(subscriptions.walletId, walletId),
          ne(subscriptions.status, SUBSCRIPTION_STATUS.CANCELLED),
        ),
      )
      .returning({ id: subscriptions.id });
    return rows.length > 0;
  }

  /**
   * Run the recurring biller. Delegates to `subscriptions/engine.ts`, which handles claiming,
   * dunning and attempt records; kept because `IStorage` declares it.
   */
  async processRecurringPayments(): Promise<void> {
    await processSubscriptionQueue();
  }

  /**
   * The customer's own funding account: active, and opened by the current provider.
   *
   * Scoping by provider here keeps legacy Monnify/Wema rows away from every caller. Callers
   * that need legacy rows (audit script, migration) query the table directly. A customer with
   * only a legacy row gets undefined and is offered a new account, which is recoverable.
   */
  async getVirtualAccount(userId: string): Promise<VirtualAccount | undefined> {
    const [va] = await db
      .select()
      .from(virtualAccounts)
      .where(
        and(
          eq(virtualAccounts.userId, userId),
          eq(virtualAccounts.isActive, true),
          eq(virtualAccounts.provider, VIRTUAL_ACCOUNT_PROVIDER_PSB),
        ),
      );
    return va;
  }

  async getVirtualAccountByNumber(accountNumber: string): Promise<(VirtualAccount & { user: { id: string; firstName: string | null; lastName: string | null; email: string | null } }) | undefined> {
    const rows = await db
      .select({
        va: virtualAccounts,
        userId: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        email: users.email,
      })
      .from(virtualAccounts)
      .innerJoin(users, eq(virtualAccounts.userId, users.id))
      .where(eq(virtualAccounts.accountNumber, accountNumber));
    if (!rows[0]) return undefined;

    /*
     * Not filtered by `is_active`, and still answers when several rows match. This answers
     * "is this number one of ours?" for the external-transfer guard, which must not fail open
     * for a deactivated account. For "whose is it?" use `resolveAccountOwner`.
     */
    if (rows.length > 1) {
      console.error(
        `[VirtualAccount] AMBIGUOUS: account number ${accountNumber} is held by ${rows.length} ` +
        `rows (users ${rows.map((r) => r.userId).join(", ")}). Safe for the internal-account ` +
        "guard, NOT safe for attribution. Retire the stale rows — see " +
        "scripts/audit-virtual-accounts.ts.",
      );
    }

    const { va, userId, firstName, lastName, email } = rows[0];
    return { ...va, user: { id: userId, firstName, lastName, email } };
  }

  /**
   * Whose account this is, answered only when exactly one active row matches.
   *
   * `account_number` is not unique and legacy collection accounts were shared across
   * customers, so this refuses rather than guesses. A refused inbound credit waits for manual
   * reconciliation, which is recoverable; crediting the wrong wallet often is not.
   */
  async resolveAccountOwner(accountNumber: string): Promise<string | null> {
    return (await this.describeAccountOwner(accountNumber)).userId;
  }

  /**
   * The same refusal as `resolveAccountOwner`, plus why it refused.
   * Quarantine triage needs to tell "no account holds this number" from "several do".
   */
  async describeAccountOwner(accountNumber: string): Promise<{
    userId: string | null;
    /** How many active current-provider rows hold this number, capped at 2. */
    matchedRows: number;
    /** True when the number resolves to more than one customer. */
    ambiguous: boolean;
  }> {
    const rows = await db
      .select({ userId: virtualAccounts.userId })
      .from(virtualAccounts)
      .where(
        and(
          eq(virtualAccounts.accountNumber, accountNumber),
          eq(virtualAccounts.isActive, true),
          // Legacy Monnify collection accounts were shared across customers, so only the current provider can identify one person.
          eq(virtualAccounts.provider, VIRTUAL_ACCOUNT_PROVIDER_PSB),
        ),
      )
      // Two rows are enough to know the answer is unsafe.
      .limit(2);

    if (rows.length > 1) {
      console.error(
        `[VirtualAccount] AMBIGUOUS OWNER for ${accountNumber} — more than one active row. ` +
        "Refusing to attribute. Retire the stale rows with scripts/audit-virtual-accounts.ts.",
      );
      return { userId: null, matchedRows: rows.length, ambiguous: true };
    }
    return { userId: rows[0]?.userId ?? null, matchedRows: rows.length, ambiguous: false };
  }

  async createVirtualAccount(params: {
    userId: string;
    accountReference: string;
    accountName: string;
    accountNumber: string;
    bankName: string;
    bankCode?: string;
    allAccounts?: string;
    contractCode?: string;
    /**
     * The integration that opened this account. Required, with no default here; the column
     * defaults to `"legacy"`, which is never served to customers.
     */
    provider: typeof VIRTUAL_ACCOUNT_PROVIDER_PSB;
  }): Promise<VirtualAccount> {
    /*
     * Insert inside a transaction so a constraint violation leaves no partial provisioning.
     * The unique indexes on `virtual_accounts` enforce one active number per owner; the catch
     * classifies a violation as a benign repeat by the same customer or a NUBAN held by
     * someone else. There is no read-before-insert because it cannot be race-safe.
     */
    try {
      return await db.transaction(async (tx) => {
        const [va] = await tx.insert(virtualAccounts).values({
          userId: params.userId,
          accountReference: params.accountReference,
          accountName: params.accountName,
          accountNumber: params.accountNumber,
          bankName: params.bankName,
          bankCode: params.bankCode,
          provider: params.provider,
          allAccounts: params.allAccounts,
          contractCode: params.contractCode,
          currencyCode: "NGN",
          isActive: true,
        }).returning();
        return va;
      });
    } catch (err) {
      const kind = classifyVirtualAccountConflict(err);
      // Not a uniqueness failure (dropped connection, bug): propagate rather than report a conflict.
      if (!kind) throw err;

      if (kind === "account_number_taken" || kind === "unknown_constraint") {
        console.error(
          `[VirtualAccount] ⛔ REFUSED to attach account ${params.accountNumber} to user ` +
          `${params.userId}: the database rejected it (${kind}). No account was created and ` +
          "the existing account number has NOT been reassigned.",
        );
        throw new VirtualAccountConflictError({
          kind,
          accountNumber: params.accountNumber,
          userId: params.userId,
        });
      }

      /*
       * A concurrent attempt for the same customer committed first, so return that account.
       * Read after the failed insert, when the row is known to exist; if it cannot be read back
       * (retired, or an unservable provider) surface the conflict.
       */
      const existing = await this.getVirtualAccount(params.userId);
      if (existing) {
        console.warn(
          `[VirtualAccount] User ${params.userId} already had an active account ` +
          `(${existing.accountNumber}); a concurrent provisioning attempt won. Returning theirs ` +
          `and discarding ${params.accountNumber}.`,
        );
        return existing;
      }
      throw new VirtualAccountConflictError({
        kind,
        accountNumber: params.accountNumber,
        userId: params.userId,
      });
    }
  }

  /**
   * Record money that arrived and cannot be attributed to exactly one customer.
   * Returns whether this was the first time it was quarantined; the caller alerts only then,
   * because the provider keeps redelivering a failed webhook.
   */
  async quarantineInboundCredit(params: {
    provider: string;
    providerRef: string;
    eventKind?: string;
    /** The provider-confirmed amount, never the webhook-stated one. */
    amount: number;
    accountNumber?: string | null;
    reason: QuarantineReason;
    senderName?: string | null;
    senderAccountNumber?: string | null;
    senderBank?: string | null;
  }): Promise<{ id: number; firstTime: boolean }> {
    /*
     * Insert-or-touch on the unique index (provider, provider_ref), safe under concurrent
     * redeliveries and never a second row. The update touches only `attempts` and
     * `last_seen_at` so a retry cannot edit a resolved row's amount or note.
     */
    const [row] = await db
      .insert(inboundCreditQuarantine)
      .values({
        provider: params.provider,
        providerRef: params.providerRef,
        eventKind: params.eventKind,
        amount: params.amount.toFixed(2),
        accountNumber: params.accountNumber ?? null,
        reason: params.reason,
        senderName: params.senderName ?? null,
        senderAccountNumber: params.senderAccountNumber ?? null,
        senderBank: params.senderBank ?? null,
        status: QUARANTINE_STATUS_OPEN,
      })
      .onConflictDoUpdate({
        target: [inboundCreditQuarantine.provider, inboundCreditQuarantine.providerRef],
        set: {
          attempts: sql`${inboundCreditQuarantine.attempts} + 1`,
          lastSeenAt: new Date(),
        },
      })
      .returning({ id: inboundCreditQuarantine.id, attempts: inboundCreditQuarantine.attempts });

    return { id: row.id, firstTime: row.attempts === 1 };
  }

  /**
   * The operator's queue of credits awaiting a human, oldest first.
   */
  async listQuarantinedCredits(opts: { status?: string; limit?: number } = {}): Promise<InboundCreditQuarantine[]> {
    return db
      .select()
      .from(inboundCreditQuarantine)
      .where(eq(inboundCreditQuarantine.status, opts.status ?? QUARANTINE_STATUS_OPEN))
      .orderBy(inboundCreditQuarantine.createdAt)
      .limit(Math.min(opts.limit ?? 100, 500));
  }

  /**
   * Close a quarantined credit, recording who decided and what.
   *
   * It moves no money: crediting goes through `creditWallet` with its idempotency marker.
   * Only an `open` row can be closed, guarded in the WHERE clause so two admins cannot both win.
   */
  async resolveQuarantinedCredit(params: {
    id: number;
    status: "resolved" | "returned" | "rejected";
    resolvedBy: string;
    resolutionNote: string;
    creditedUserId?: string | null;
  }): Promise<InboundCreditQuarantine | undefined> {
    const [row] = await db
      .update(inboundCreditQuarantine)
      .set({
        status: params.status,
        resolutionNote: params.resolutionNote,
        resolvedBy: params.resolvedBy,
        creditedUserId: params.creditedUserId ?? null,
        resolvedAt: new Date(),
      })
      .where(
        and(
          eq(inboundCreditQuarantine.id, params.id),
          eq(inboundCreditQuarantine.status, QUARANTINE_STATUS_OPEN),
        ),
      )
      .returning();
    return row;
  }

  async createBankTransfer(params: {
    userId: string;
    walletId: number;
    amount: number;
    fee: number;
    recipientBankCode: string;
    recipientBankName: string;
    recipientAccountNumber: string;
    recipientAccountName: string;
    narration?: string;
    gatewayReference?: string;
    status?: string;
  }): Promise<BankTransfer> {
    const [transfer] = await db.insert(bankTransfers).values({
      userId: params.userId,
      walletId: params.walletId,
      amount: params.amount.toFixed(2),
      fee: params.fee.toFixed(2),
      recipientBankCode: params.recipientBankCode,
      recipientBankName: params.recipientBankName,
      recipientAccountNumber: params.recipientAccountNumber,
      recipientAccountName: params.recipientAccountName,
      narration: params.narration,
      gatewayReference: params.gatewayReference,
      status: params.status ?? "pending",
    }).returning();
    return transfer;
  }

  /**
   * Move a bank transfer's status forward.
   *
   * Only transitions out of `pending` are allowed; `completed` and `failed` are terminal.
   * The guard is in the WHERE clause so two concurrent settlements cannot both win.
   */
  async updateBankTransferStatus(id: number, status: string, gatewayReference?: string): Promise<BankTransfer> {
    const updates: any = { status };
    if (gatewayReference) updates.gatewayReference = gatewayReference;

    const [transfer] = await db
      .update(bankTransfers)
      .set(updates)
      // Terminal rows are excluded in SQL. A no-op means already settled, reported below.
      .where(and(eq(bankTransfers.id, id), eq(bankTransfers.status, "pending")))
      .returning();

    if (!transfer) {
      const [current] = await db
        .select({ status: bankTransfers.status })
        .from(bankTransfers)
        .where(eq(bankTransfers.id, id));
      if (!current) throw new Error(`Bank transfer ${id} not found`);
      if (current.status === status) {
        // Idempotent redelivery of the same outcome. Still settle the ledger row, in case the first attempt was interrupted.
        await settleTransferLedgerRow(id, status);
        const [row] = await db.select().from(bankTransfers).where(eq(bankTransfers.id, id));
        return row;
      }
      throw new Error(
        `Bank transfer ${id} is already '${current.status}' and cannot be changed to '${status}'.`,
      );
    }
    await settleTransferLedgerRow(id, status);
    return transfer;
  }

  async getBankTransfers(userId: string): Promise<BankTransfer[]> {
    return await db.select().from(bankTransfers).where(eq(bankTransfers.userId, userId)).orderBy(desc(bankTransfers.createdAt));
  }

  // Transfers still "pending" older than `minutes`, oldest first.
  async getStalePendingTransfers(minutes: number): Promise<BankTransfer[]> {
    const cutoff = new Date(Date.now() - minutes * 60 * 1000);
    return await db
      .select()
      .from(bankTransfers)
      .where(and(eq(bankTransfers.status, "pending"), lt(bankTransfers.createdAt, cutoff)))
      .orderBy(bankTransfers.createdAt);
  }

  /**
   * Claim the right to raise this transfer as stuck, exactly once.
   *
   * The conditional UPDATE from NULL is the lock, so only one reconciler pass or replica gets
   * true. Callers must release the claim if the alert fails, see
   * `releaseTransferStuckEscalation`.
   */
  async claimTransferStuckEscalation(transferId: number): Promise<boolean> {
    const claimed = await db
      .update(bankTransfers)
      .set({ stuckEscalatedAt: new Date() })
      .where(and(eq(bankTransfers.id, transferId), isNull(bankTransfers.stuckEscalatedAt)))
      .returning({ id: bankTransfers.id });
    return claimed.length > 0;
  }

  /**
   * Undo a claim whose alert did not get out, so the incident is not left unreported.
   */
  async releaseTransferStuckEscalation(transferId: number): Promise<void> {
    await db
      .update(bankTransfers)
      .set({ stuckEscalatedAt: null })
      .where(eq(bankTransfers.id, transferId));
  }

  /**
   * Mark a stuck transfer as failed and flag it for admin refund approval.
   * It never credits the wallet; money is returned only by approveTransferRefund.
   * Idempotent: a transfer no longer `pending` is left untouched.
   *
   * @param requestedBy The admin who asked for this refund, or `null` for system-initiated
   *   (reconciler, confirmed provider failure, 9PSB reversal webhook). `approveTransferRefund`
   *   enforces approver ≠ requester, so a person must pass their id.
   */
  async flagTransferForRefund(
    transferId: number,
    reason: string,
    requestedBy: string | null = null,
  ): Promise<{ flagged: boolean } | null> {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM bank_transfers WHERE id = ${transferId} FOR UPDATE`);
      const [transfer] = await tx.select().from(bankTransfers).where(eq(bankTransfers.id, transferId));
      if (!transfer || transfer.status !== "pending") return null;
      await tx
        .update(bankTransfers)
        .set({
          status: "failed",
          refundStatus: "REQUESTED",
          refundReason: reason,
          refundRequestedBy: requestedBy,
          refundRequestedAt: new Date(),
        })
        .where(eq(bankTransfers.id, transferId));
      // Same transaction as the flag, so the statement line never shows pending for a failed transfer.
      await tx
        .update(transactions)
        .set({ status: "failed" })
        .where(
          and(
            eq(transactions.gatewayTransactionReference, transferLedgerReference(transferId)),
            eq(transactions.type, "bank_transfer"),
            eq(transactions.status, "pending"),
          ),
        );
      return { flagged: true };
    });
  }

  /**
   * Return the money automatically for a transfer whose failure is confirmed.
   *
   * Confirmed means the provider returned a definitive FAILED code, has no record of the
   * transaction, or no request was ever sent. Unprovable outcomes (timeouts, 9PSB still PENDING)
   * stay in the admin queue, because they may still settle SUCCESS. This composes
   * `flagTransferForRefund` and `approveTransferRefund` and writes no SQL of its own, so it keeps
   * their guarantees (`XFER-REFUND-<id>` unique index, `REQUESTED` guard, kobo snapshots,
   * notification after commit, audit columns). It flags with `requestedBy: null` and only approves
   * a flag it just created. A crash between the two transactions leaves the transfer `REQUESTED`
   * in the admin queue; no money is half-moved.
   *
   * @param reason Recorded as `refund_reason` and shown to admins. State the evidence: whether a
   *   request was sent and what the provider said.
   */
  async autoReverseFailedTransfer(
    transferId: number,
    reason: string,
  ): Promise<{ returned: number } | { queuedForAdmin: true } | null> {
    /*
     * Must not throw. The external-transfer route runs under `withIdempotency`, which deletes the
     * idempotency key on any error other than `MoneyMayHaveMovedError`; the wallet is already
     * debited here, so a throw would let a retry debit the customer twice. Failures are reported
     * as `queuedForAdmin`: a still-pending transfer is retried by the reconciler within five minutes.
     */
    try {
      return await this.autoReverseFailedTransferInner(transferId, reason);
    } catch (err: any) {
      console.error(
        `[TransferReversal] transfer ${transferId} could not be returned automatically: ` +
          `${err?.message ?? err}. It has NOT been abandoned — if it is still pending the ` +
          `reconciler will retry within five minutes, and if it was flagged it is in the admin ` +
          `refund queue. Reason recorded: ${reason}`,
      );
      return { queuedForAdmin: true };
    }
  }

  private async autoReverseFailedTransferInner(
    transferId: number,
    reason: string,
  ): Promise<{ returned: number } | { queuedForAdmin: true } | null> {
    const flag = await this.flagTransferForRefund(transferId, reason, null);

    // Not `pending`, so nothing to reverse. This guard also makes the function safe to call twice.
    if (!flag?.flagged) return null;

    const done = await this.approveTransferRefund(transferId, SYSTEM_REVERSAL_ACTOR);

    if (done) return { returned: done.refunded };

    /*
     * The flag committed but the credit did not (a lost race, or the unique index refusing a second
     * credit). The transfer is in the admin queue with its reason, and a human must act.
     */
    console.error(
      `[TransferReversal] transfer ${transferId} was flagged for automatic return but the credit ` +
        `did not apply. It is in the admin refund queue. Reason recorded: ${reason}`,
    );
    return { queuedForAdmin: true };
  }

  // Admin-approved refund. This is the only path that credits the wallet, and only once:
  // a transfer whose refund is not REQUESTED is left untouched.
  async approveTransferRefund(transferId: number, adminId: string): Promise<{ refunded: number } | null> {
    /*
     * A second credit for one transfer hits the `XFER-REFUND-<id>` unique index (23505) and rolls
     * the whole transaction back. Caught outside the callback because an aborted transaction
     * accepts no further statements. Returns `null`, which the route maps to 409, as with the
     * `refund_status` guard. See `isDuplicateRefund`.
     */
    try {
      return await this.approveTransferRefundInner(transferId, adminId);
    } catch (err) {
      if (isDuplicateRefund(err)) {
        console.warn(
          `[TransferRefund] transfer ${transferId} already has a refund credit — the unique index ` +
            `refused a second one and nothing was applied. Treating as already refunded.`,
        );
        return null;
      }
      throw err;
    }
  }

  /**
   * Does the work, then notifies the customer after commit. `creditId` and `userId` are only for
   * the notification and are dropped from the return value.
   */
  private async approveTransferRefundInner(
    transferId: number,
    adminId: string,
  ): Promise<{ refunded: number } | null> {
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM bank_transfers WHERE id = ${transferId} FOR UPDATE`);
      const [transfer] = await tx.select().from(bankTransfers).where(eq(bankTransfers.id, transferId));
      if (!transfer || transfer.refundStatus !== "REQUESTED") return null;

      /*
       * Approver ≠ requester, checked after the `FOR UPDATE` lock so it holds for every caller and
       * cannot be raced. A null `refundRequestedBy` is system-initiated and may be approved by anyone
       * authorised. Thrown rather than returned so the route can answer 403, not the 409 that `null` means.
       */
      if (transfer.refundRequestedBy && transfer.refundRequestedBy === adminId) {
        throw new Error("REFUND_SELF_APPROVAL");
      }

      const amount = parseFloat(transfer.amount);
      const fee = parseFloat(transfer.fee ?? "0");
      const total = parseFloat((amount + fee).toFixed(2));

      await tx
        .update(bankTransfers)
        .set({ status: "failed", refundStatus: "REFUNDED", refundActionedBy: adminId, refundActionedAt: new Date() })
        .where(eq(bankTransfers.id, transferId));

      /*
       * Settle the original debit's statement line here as well, for transfers flagged before the
       * flag path did it. Guarded on `pending`, so it is a no-op in the normal case.
       */
      await tx
        .update(transactions)
        .set({ status: "failed" })
        .where(
          and(
            eq(transactions.gatewayTransactionReference, transferLedgerReference(transferId)),
            eq(transactions.type, "bank_transfer"),
            eq(transactions.status, "pending"),
          ),
        );

      // Credit the money back, with the wallet row locked in the same transaction.
      await tx.execute(sql`SELECT id FROM wallets WHERE id = ${transfer.walletId} FOR UPDATE`);
      const [w] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} + ${total.toFixed(2)}::numeric` })
        .where(eq(wallets.id, transfer.walletId))
        .returning();
      if (!w) throw new Error("Wallet not found for refund");

      // Linked to its transfer through `refund_transaction_id`, which is UNIQUE, so one credit cannot be claimed by two transfers.
      const [credit] = await tx.insert(transactions).values({
        fromWalletId: null,
        toWalletId: transfer.walletId,
        amount: total.toFixed(2),
        type: "reversal",
        // `direction` comes from the `runningBalance(...)` spread below, so it matches the arithmetic.
        status: "completed",
        // Customer-facing and shown on receipts, so it does not say how the refund was approved.
        note: `Refund for your transfer to ${transfer.recipientAccountName} (${transfer.recipientAccountNumber}), which could not be completed.`,
        // Deterministic refund reference backed by a unique index, see `transferRefundReference`.
        gatewayTransactionReference: transferRefundReference(transferId),
        /*
         * Snapshots in exact kobo through the shared helper, like `creditWallet` and `debitWallet`.
         * `toKobo` rejects values with more than two decimal places. `w.balance` is the post-credit
         * balance from the UPDATE.
         */
        ...runningBalance(w.balance, total.toFixed(2), "CREDIT"),
      }).returning();

      // A refund without its credit row would leave an unlinked credit, so fail and roll back.
      if (!credit) throw new Error("Refund credit row was not created");

      // Same transaction as the credit, so the credit can never be left unlinked.
      await tx
        .update(bankTransfers)
        .set({ refundTransactionId: credit.id })
        .where(eq(bankTransfers.id, transferId));

      return { refunded: total, creditId: credit.id, userId: transfer.userId };
    });

    // Nothing moved (not awaiting approval, or rolled back by the duplicate index), so no notification.
    if (!result) return null;

    /*
     * Notify the customer only after the money is back, so a rollback never announces a refund.
     * It fires once because a transfer can mint only one credit (`XFER-REFUND-<id>` index); the
     * dedupe key only dedupes the push, not the in-app feed row. Keyed on the credit id so a refund
     * rejected, re-requested and approved later is still announced.
     */
    try {
      /*
       * Awaited rather than `void`, since the transaction is committed and the caller is an admin
       * request, which makes the notification testable. The try/catch stays because `truncateForPush`
       * runs outside notifyUser's own error handling; a throw here would show a completed refund as a 500.
       */
      await notifyUser({
        userId: result.userId,
        title: "Refund credited",
        body:
          `₦${result.refunded.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ` +
          `has been credited to your PulsePay wallet for a bank transfer that was not completed.`,
        type: "success",
        category: "MONEY",
        iconType: "wallet",
        // Money moved, so this goes on the transactions channel.
        channelId: "transactions",
        data: { url: "/transactions" },
        dedupeKey: `transfer-refund:${result.creditId}`,
      });
    } catch (err) {
      console.error(
        `[TransferRefund] transfer ${transferId} was refunded but the customer notification ` +
          `failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return { refunded: result.refunded };
  }

  // Admin rejects the refund request. No money moves.
  async rejectTransferRefund(transferId: number, adminId: string): Promise<{ rejected: boolean } | null> {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM bank_transfers WHERE id = ${transferId} FOR UPDATE`);
      const [transfer] = await tx.select().from(bankTransfers).where(eq(bankTransfers.id, transferId));
      if (!transfer || transfer.refundStatus !== "REQUESTED") return null;
      await tx
        .update(bankTransfers)
        .set({ refundStatus: "REJECTED", refundActionedBy: adminId, refundActionedAt: new Date() })
        .where(eq(bankTransfers.id, transferId));
      return { rejected: true };
    });
  }

  /**
   * Record-only reconciliation of a stuck `pending` transfer whose customer was already made whole
   * another way (manual adjustment, out-of-band credit).
   *
   * Bookkeeping only: sets `status = 'failed'`, `refundStatus = 'REFUNDED'` and settles the
   * debit's statement line. It never credits the wallet, inserts a transaction or calls a provider,
   * and leaves `refundTransactionId` NULL. Only a `pending` row under `FOR UPDATE` qualifies;
   * anything else is refused, so a repeat call changes nothing.
   */
  async resolveTransferAsRefundedElsewhere(
    transferId: number,
    adminId: string,
    reason: string,
  ): Promise<
    | { resolved: true; previousStatus: string; userId: string }
    | { resolved: false; currentStatus: string }
    | null
  > {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM bank_transfers WHERE id = ${transferId} FOR UPDATE`);
      const [transfer] = await tx.select().from(bankTransfers).where(eq(bankTransfers.id, transferId));
      if (!transfer) return null;
      // Only a stuck pending row can be reconciled this way; anything else is refused, not overwritten.
      if (transfer.status !== "pending") {
        return { resolved: false, currentStatus: transfer.status };
      }
      const now = new Date();
      await tx
        .update(bankTransfers)
        .set({
          status: "failed",
          refundStatus: "REFUNDED",
          // Prefixed so the trail shows no PulsePay credit was issued.
          refundReason: `Reconciled — already refunded elsewhere (record only, no wallet credit). ${reason}`,
          refundRequestedBy: adminId,
          refundRequestedAt: now,
          refundActionedBy: adminId,
          refundActionedAt: now,
          // refundTransactionId stays NULL: there is no credit, and that marks a manual reconciliation.
        })
        .where(eq(bankTransfers.id, transferId));
      // Settle the original debit's statement line, as the flag path does. Not a money movement.
      await tx
        .update(transactions)
        .set({ status: "failed" })
        .where(
          and(
            eq(transactions.gatewayTransactionReference, transferLedgerReference(transferId)),
            eq(transactions.type, "bank_transfer"),
            eq(transactions.status, "pending"),
          ),
        );
      return { resolved: true, previousStatus: "pending", userId: transfer.userId };
    });
  }

  // Transfers awaiting an admin refund decision.
  async getPendingRefunds(): Promise<BankTransfer[]> {
    return await db
      .select()
      .from(bankTransfers)
      .where(eq(bankTransfers.refundStatus, "REQUESTED"))
      .orderBy(bankTransfers.createdAt);
  }

  async getVirtualCards(userId: string): Promise<VirtualCard[]> {
    return await db.select().from(virtualCards).where(eq(virtualCards.userId, userId)).orderBy(desc(virtualCards.createdAt));
  }

  /**
   * Persist a newly issued card.
   * The PAN arrives already encrypted and plaintext is never stored. There is no `cardCvv`
   * parameter: PCI DSS forbids retaining the verification value after authorisation.
   */
  async createVirtualCard(params: {
    userId: string;
    cardId: string;
    maskedNumber?: string;
    fullCardNumberEncrypted?: string;
    expiryMonth?: string;
    expiryYear?: string;
    cardType?: string;
    currency?: string;
    balance?: number;
    nameOnCard?: string;
    status?: string;
    /**
     * The issuer that holds this card, recorded at issuance and never changed. Re-deriving it
     * from `currency` would send existing cards to a new provider if `PROVIDER_CARD_ISSUING_USD`
     * changes. Null only for rows that predate the column.
     */
    provider?: string;
  }): Promise<VirtualCard> {
    const [card] = await db.insert(virtualCards).values({
      userId: params.userId,
      cardId: params.cardId,
      maskedNumber: params.maskedNumber,
      fullCardNumberEncrypted: params.fullCardNumberEncrypted,
      expiryMonth: params.expiryMonth,
      expiryYear: params.expiryYear,
      cardType: params.cardType ?? "VISA",
      currency: params.currency ?? "USD",
      balance: (params.balance ?? 0).toFixed(2),
      nameOnCard: params.nameOnCard,
      status: params.status ?? "active",
      provider: params.provider,
    }).returning();
    return card;
  }

  async updateVirtualCard(cardId: string, updates: Partial<VirtualCard>): Promise<VirtualCard> {
    const [card] = await db.update(virtualCards).set(updates).where(eq(virtualCards.cardId, cardId)).returning();
    return card;
  }

  /**
   * The customer's live vaults, plus broken ones whose withdrawal still needs them.
   *
   * Withdrawn vaults are flagged, not deleted, because `vault_payouts.vault_id` references them
   * (no `ON DELETE`) as the record of the payout. A broken vault stays visible while its payout is
   * `pending` (the customer needs "Cancel withdrawal") or `failed` (the money is stranded and must
   * be noticed). Legacy instant withdrawals have no payout row and are hidden.
   */
  async getVaultSavings(userId: string): Promise<VaultSaving[]> {
    return await db
      .select()
      .from(vaultSavings)
      .where(
        and(
          eq(vaultSavings.userId, userId),
          or(
            // Live vaults are always shown.
            eq(vaultSavings.isBroken, false),
            // Broken, but a withdrawal still needs this row. Correlated on `userId` as well, so the subquery is correct on its own.
            exists(
              db
                .select({ one: sql`1` })
                .from(vaultPayouts)
                .where(
                  and(
                    eq(vaultPayouts.vaultId, vaultSavings.id),
                    eq(vaultPayouts.userId, userId),
                    inArray(vaultPayouts.status, ["pending", "failed"]),
                  ),
                ),
            ),
          ),
        ),
      )
      .orderBy(desc(vaultSavings.createdAt));
  }

  async createVaultSaving(params: {
    userId: string;
    walletId: number;
    name: string;
    targetAmount: number;
    lockUntil?: Date;
    isLocked?: boolean;
  }): Promise<VaultSaving> {
    const [vault] = await db.insert(vaultSavings).values({
      userId: params.userId,
      walletId: params.walletId,
      name: params.name,
      targetAmount: params.targetAmount.toFixed(2),
      savedAmount: "0.00",
      // A Vault pays no interest and nothing accrues this column, so it is zero.
      interestRate: "0.00",
      lockUntil: params.lockUntil,
      isLocked: params.isLocked ?? false,
      isBroken: false,
      isCompleted: false,
    }).returning();
    return vault;
  }

  async depositToVault(vaultId: number, amount: number): Promise<VaultSaving> {
    const [vault] = await db.update(vaultSavings)
      .set({ savedAmount: sql`${vaultSavings.savedAmount} + ${amount.toFixed(2)}::numeric` })
      .where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.isBroken, false)))
      .returning();
    if (!vault) throw new Error("Vault not found or already broken");
    if (parseFloat(vault.savedAmount) >= parseFloat(vault.targetAmount)) {
      const [completed] = await db.update(vaultSavings).set({ isCompleted: true }).where(eq(vaultSavings.id, vaultId)).returning();
      return completed;
    }
    return vault;
  }

  /**
   * Request a vault withdrawal. Takes the money out of the vault; does not credit the wallet.
   *
   * Writes a `pending` `vault_payouts` row with `available_at` thirty minutes out, and
   * `vault/settle.ts` credits it then. Until settlement the customer or support can cancel and the
   * principal goes back. Nothing is written to the ledger or booked as revenue here, so a cancelled
   * payout never produces a credit or fee.
   */
  async withdrawFromVault(
    vaultId: number,
    userId: string,
  ): Promise<{ vault: VaultSaving; penalty: number; payout: number; payoutRecord: VaultPayout }> {
    /* Set inside the transaction and read after commit, so only a real cancellation is announced. */
    let stoppedSchedules = 0;
    // One transaction: if the payout row cannot be written, the claim rolls back.
    const result = await db.transaction(async (tx) => {
      /*
       * Claim the withdrawal under `FOR UPDATE`, scoped to the owner, at most once. `savedAmount` is
       * zeroed in the claim because readers (including `fin/goals.ts`) trust the stored column. The
       * pre-claim principal from `beforeClaim` feeds the quote, and the `vault_payouts` row is then
       * its only record, so that insert is in this transaction.
       */
      const [beforeClaim] = await tx
        .select({ savedAmount: vaultSavings.savedAmount, isLocked: vaultSavings.isLocked, lockUntil: vaultSavings.lockUntil })
        .from(vaultSavings)
        .where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.userId, userId), eq(vaultSavings.isBroken, false)))
        .for("update")
        .limit(1);
      if (!beforeClaim) throw new Error("Vault not found or already withdrawn");

      /*
       * An empty vault cannot be withdrawn from: a ₦0 withdrawal would retire the vault, cancel its
       * schedules and email a receipt while moving no money. Checked before the claim on the locked
       * row, so a refusal mutates nothing and cannot race a deposit. `<= 0` also refuses a negative.
       */
      const principal = Number(beforeClaim.savedAmount);
      if (!Number.isFinite(principal) || principal <= 0) {
        throw new Error("This vault is empty, so there is nothing to withdraw");
      }

      const [updated] = await tx
        .update(vaultSavings)
        .set({
          isBroken: true,
          isCompleted: false,
          // The vault no longer holds anything. See above.
          savedAmount: "0.00",
        })
        .where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.userId, userId), eq(vaultSavings.isBroken, false)))
        .returning();
      if (!updated) throw new Error("Vault not found or already withdrawn");

      /*
       * Quoted from the pre-claim figure by the same function as /withdraw-preview, so the
       * confirmed figure is the one that settles. `updated.savedAmount` is now "0.00" and must
       * not be used here.
       */
      const quote = quoteVaultBreak({
        savedAmount: beforeClaim.savedAmount,
        isLocked: beforeClaim.isLocked,
        lockUntil: beforeClaim.lockUntil,
      });
      const { saved, penalty, payout } = quote;

      // Resolve (or create) the owner's wallet in the same tx so the payout row names where it lands.
      let [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, userId));
      if (!wallet) {
        [wallet] = await tx.insert(wallets).values({ userId, balance: "0.00", currency: "NGN" }).returning();
      }

      const requestedAt = new Date();
      const [payoutRecord] = await tx
        .insert(vaultPayouts)
        .values({
          vaultId,
          userId,
          walletId: wallet.id,
          vaultName: updated.name,
          grossAmount: saved.toFixed(2),
          penaltyAmount: penalty.toFixed(2),
          netAmount: payout.toFixed(2),
          status: PAYOUT_PENDING,
          requestedAt,
          availableAt: payoutAvailableAt(requestedAt),
        })
        .returning();

      /*
       * A closed vault must not keep a live funding schedule, so deactivate them in the same
       * transaction. `runOneOccurrence` also re-checks `isBroken` under a row lock before debiting;
       * this keeps the displayed schedule accurate. Paused schedules are stopped too.
       */
      stoppedSchedules = await deactivateSchedulesForVault(tx, vaultId, "vault_cancelled");

      return { vault: updated, penalty, payout, payoutRecord };
    });

    // Tell the customer their auto-save stopped. After commit and `void`, so it cannot fail the withdrawal.
    void notifySchedulesStopped({
      userId,
      vaultId,
      vaultName: result.vault.name,
      stopped: stoppedSchedules,
    });

    return result;
  }

  /**
   * Close a vault that holds nothing.
   *
   * Only an empty vault can be closed, so no money moves and no PIN is needed; a funded vault
   * must go through `withdrawFromVault` and its hold. `saved_amount = '0.00'` is in the UPDATE's
   * WHERE clause so a concurrent deposit or auto-fund cannot land between check and write.
   * Closure reuses `is_broken`; a closed-while-empty vault has no `vault_payouts` row. The row is
   * kept, not deleted. The lock is irrelevant because the penalty on a zero principal is zero.
   */
  async closeEmptyVault(vaultId: number, userId: string): Promise<VaultSaving> {
    /* Read after commit, so only a cancellation that actually happened is announced. */
    let stoppedSchedules = 0;
    const result = await db.transaction(async (tx) => {
      /*
       * A pending payout blocks the close: `cancelVaultPayout` writes the principal back and clears
       * `is_broken`, which would reopen a closed vault with money in it.
       */
      const [outstanding] = await tx
        .select({ id: vaultPayouts.id })
        .from(vaultPayouts)
        .where(and(eq(vaultPayouts.vaultId, vaultId), eq(vaultPayouts.status, "pending")))
        .limit(1);
      if (outstanding) {
        throw new Error("This vault has a withdrawal in progress, so it cannot be closed yet");
      }

      const [closed] = await tx
        .update(vaultSavings)
        .set({ isBroken: true, isCompleted: false })
        .where(
          and(
            eq(vaultSavings.id, vaultId),
            eq(vaultSavings.userId, userId),
            eq(vaultSavings.isBroken, false),
            // Compare-and-set on emptiness, see the docblock.
            eq(vaultSavings.savedAmount, "0.00"),
          ),
        )
        .returning();

      if (!closed) {
        /*
         * Zero rows: no such vault, not this customer's, already closed, or not empty. Re-read with
         * the ownership predicate so a stranger's vault still answers "not found".
         */
        const [existing] = await tx
          .select({ savedAmount: vaultSavings.savedAmount, isBroken: vaultSavings.isBroken })
          .from(vaultSavings)
          .where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.userId, userId)))
          .limit(1);
        if (!existing || existing.isBroken) throw new Error("Vault not found");
        throw new Error(
          "This vault still holds money. Withdraw it first, then the vault can be closed",
        );
      }

      // A closed vault must not keep a live auto-fund schedule. Same transaction as the close.
      stoppedSchedules = await deactivateSchedulesForVault(tx, vaultId, "vault_cancelled");

      return closed;
    });

    // Tell the customer their auto-save stopped; closing an empty vault sends no other message.
    void notifySchedulesStopped({
      userId,
      vaultId,
      vaultName: result.name,
      stopped: stoppedSchedules,
    });

    return result;
  }

  /**
   * Call back a pending vault payout and put the principal back in the vault.
   *
   * Nothing has been credited, so this restores rather than refunds: `gross_amount` goes back into
   * `saved_amount` and `is_broken` is cleared. `is_completed` is recomputed from the target, as
   * `depositToVault` does. The window closes at `available_at`, not request time, so a late
   * settlement job still lets the customer cancel (see `vault/payoutPolicy.ts`). `cancelledBy` is
   * 'customer' or 'admin:<id>'.
   */
  async cancelVaultPayout(
    payoutId: number,
    opts: { userId?: string; cancelledBy: string; now?: Date },
  ): Promise<{ payout: VaultPayout; vault: VaultSaving }> {
    const now = opts.now ?? new Date();
    return await db.transaction(async (tx) => {
      const [pending] = await tx
        .select()
        .from(vaultPayouts)
        .where(
          opts.userId
            ? and(eq(vaultPayouts.id, payoutId), eq(vaultPayouts.userId, opts.userId))
            : eq(vaultPayouts.id, payoutId),
        )
        .for("update")
        .limit(1);
      // Owner scoping is in the query, so another customer's payout looks the same as a missing one.
      if (!pending) throw new Error("Payout not found");
      if (!isCancellable(pending, now)) {
        throw new Error(
          pending.status === PAYOUT_CREDITED
            ? "This withdrawal has already been paid into your wallet"
            : pending.status === PAYOUT_PENDING
              ? "The cancellation window for this withdrawal has closed"
              : "This withdrawal is no longer pending",
        );
      }

      // Claim the cancellation, conditional on `pending`, so it cannot race settlement; the first commit wins.
      const [cancelled] = await tx
        .update(vaultPayouts)
        .set({ status: PAYOUT_CANCELLED, cancelledAt: now, cancelledBy: opts.cancelledBy })
        .where(and(eq(vaultPayouts.id, payoutId), eq(vaultPayouts.status, PAYOUT_PENDING)))
        .returning();
      if (!cancelled) throw new Error("This withdrawal is no longer pending");

      const [restored] = await tx
        .update(vaultSavings)
        .set({
          savedAmount: cancelled.grossAmount,
          isBroken: false,
          // Recomputed, see the docblock.
          isCompleted: sql`${vaultSavings.targetAmount} > 0 AND ${cancelled.grossAmount}::numeric >= ${vaultSavings.targetAmount}`,
        })
        .where(eq(vaultSavings.id, cancelled.vaultId))
        .returning();
      if (!restored) throw new Error("Vault not found");

      // Reinstate the vault's funding schedules, paused rather than active (see `reinstateSchedulesForVault`).
      await reinstateSchedulesForVault(tx, cancelled.vaultId, now);

      return { payout: cancelled, vault: restored };
    });
  }

  /** A customer's payouts, newest first. Powers the "arriving soon" strip. */
  async getVaultPayouts(userId: string, limit = 20): Promise<VaultPayout[]> {
    return await db
      .select()
      .from(vaultPayouts)
      .where(eq(vaultPayouts.userId, userId))
      .orderBy(desc(vaultPayouts.requestedAt))
      .limit(limit);
  }

  async refundTransaction(txId: number): Promise<{ refundTransaction: Transaction; amount: string } | null> {
    // Claim and credit in one transaction, so the original is only marked refunded if the credit succeeds.
    try {
      return await this.refundTransactionInner(txId);
    } catch (err) {
      /*
       * `uniq_bill_refund_ref` refused a second `REFUND-<txId>` credit, so it is already refunded;
       * return null like the application-level guard. Only unique violations are swallowed.
       */
      if (isUniqueViolation(err)) return null;
      throw err;
    }
  }

  private async refundTransactionInner(txId: number): Promise<{ refundTransaction: Transaction; amount: string } | null> {
    return await db.transaction(async (tx) => {
      // Row lock on the original transaction serialises concurrent refunds.
      await tx.execute(sql`SELECT id FROM transactions WHERE id = ${txId} FOR UPDATE`);
      const [orig] = await tx.select().from(transactions).where(eq(transactions.id, txId));
      if (!orig) throw new Error("Transaction not found");
      if (!orig.fromWalletId) throw new Error("No wallet to refund to");
      // A bank transfer can only be refunded through flagTransferForRefund → approveTransferRefund;
      // refunding its ledger row here would double-credit.
      if (orig.type === "bank_transfer") throw new Error("BANK_TRANSFER_REFUND_BLOCKED");
      // First guard: status/note check. The database guarantee is the `REFUND-<txId>` reference below.
      if (orig.status === "failed" || (orig.note ?? "").includes("[Refunded]")) return null;

      const amt = parseFloat(orig.amount);

      // Mark the original as refunded
      await tx
        .update(transactions)
        .set({ status: "failed", note: (orig.note || "") + " [Refunded]" })
        .where(eq(transactions.id, txId));

      // Lock and credit the destination wallet.
      await tx.execute(sql`SELECT id FROM wallets WHERE id = ${orig.fromWalletId} FOR UPDATE`);
      const [updatedWallet] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} + ${amt.toFixed(2)}::numeric` })
        .where(eq(wallets.id, orig.fromWalletId))
        .returning();
      if (!updatedWallet) throw new Error("Wallet not found");

      const [refundRec] = await tx
        .insert(transactions)
        .values({
          fromWalletId: null,
          toWalletId: orig.fromWalletId,
          amount: amt.toFixed(2),
          type: "credit",
          status: "completed",
          note: `Refund for transaction #${txId}`,
          /*
           * `REFUND-<txId>` falls under the partial unique index `uniq_bill_refund_ref`
           * (`WHERE gateway_transaction_reference LIKE 'REFUND-%'`, see migrate_provider_rename.ts),
           * so a second refund raises 23505 and the caller treats it as already refunded.
           */
          gatewayTransactionReference: `REFUND-${txId}`,
          ...runningBalance(updatedWallet.balance, amt.toFixed(2), "CREDIT"),
        })
        .returning();

      return { refundTransaction: refundRec, amount: amt.toFixed(2) };
    });
  }

  async recordRevenue(
    type: string,
    amount: number,
    referenceId?: string,
    description?: string,
    margin?: { wholesaleCost: number; netMargin: number },
  ): Promise<void> {
    await db.insert(platformRevenue).values({
      type,
      amount: amount.toFixed(2),
      referenceId,
      description,
      wholesaleCost: margin ? margin.wholesaleCost.toFixed(2) : null,
      netMargin: margin ? margin.netMargin.toFixed(2) : null,
    });
  }

  async getAllUsers(): Promise<{ id: string; email: string | null; firstName: string | null; lastName: string | null; profileImageUrl: string | null; phone: string | null; createdAt: Date | null; balance: string; isAdmin: boolean; isSuperAdmin: boolean; isSuspended: boolean; suspendedReason: string | null; kycTier: number; bvnVerified: boolean }[]> {
    const rows = await db
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        profileImageUrl: users.profileImageUrl,
        phone: users.phone,
        createdAt: users.createdAt,
        isAdmin: users.isAdmin,
        isSuperAdmin: users.isSuperAdmin,
        isSuspended: users.isSuspended,
        suspendedReason: users.suspendedReason,
        kycTier: users.kycTier,
        bvnVerified: users.bvnVerified,
        balance: sql<string>`coalesce(${wallets.balance}::text, '0.00')`,
      })
      .from(users)
      .leftJoin(wallets, eq(wallets.userId, users.id))
      .orderBy(desc(users.createdAt));
    return rows;
  }

  async setAdminRole(userId: string, isAdmin: boolean): Promise<void> {
    await db.update(users).set({ isAdmin }).where(eq(users.id, userId));
  }

  async setSuperAdminRole(userId: string, isSuperAdmin: boolean): Promise<void> {
    await db.update(users).set({ isSuperAdmin, isAdmin: isSuperAdmin ? true : undefined }).where(eq(users.id, userId));
  }

  async getUserById(userId: string): Promise<typeof users.$inferSelect | undefined> {
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    return user;
  }

  async getAllTransactions(): Promise<Transaction[]> {
    return await db.select().from(transactions).orderBy(desc(transactions.createdAt)).limit(500);
  }

  async getAllControls(): Promise<BankControl[]> {
    return db.select().from(bankControls).orderBy(bankControls.key);
  }

  async upsertControl(key: string, value: string, description?: string, updatedBy?: string): Promise<BankControl> {
    const [existing] = await db.select().from(bankControls).where(eq(bankControls.key, key));
    if (existing) {
      const [updated] = await db.update(bankControls)
        .set({ value, description: description ?? existing.description, updatedAt: new Date(), updatedBy })
        .where(eq(bankControls.key, key)).returning();
      return updated;
    }
    const [created] = await db.insert(bankControls).values({ key, value, description, updatedBy }).returning();
    return created;
  }

  async getAllBanners(): Promise<AppBanner[]> {
    return db.select().from(appBanners).orderBy(desc(appBanners.createdAt));
  }

  async getActiveBanner(): Promise<AppBanner | undefined> {
    const [banner] = await db.select().from(appBanners).where(eq(appBanners.isActive, true)).limit(1);
    return banner;
  }

  /**
   * Active banners, optionally for one surface. `placement` is NOT NULL with a `home` default,
   * so no null case is needed.
   */
  async getActiveBanners(placement?: string): Promise<AppBanner[]> {
    const active = eq(appBanners.isActive, true);
    return db
      .select()
      .from(appBanners)
      .where(placement ? and(active, eq(appBanners.placement, placement)) : active)
      .orderBy(appBanners.id);
  }

  async createBanner(data: { title: string; message: string; bgColor?: string; textColor?: string; imageUrl?: string; ctaText?: string; ctaUrl?: string; createdBy?: string; placement?: string; ctaType?: string; ctaDestination?: string | null }): Promise<AppBanner> {
    const [banner] = await db.insert(appBanners).values({
      title: data.title,
      message: data.message,
      bgColor: data.bgColor ?? "#6366f1",
      textColor: data.textColor ?? "#ffffff",
      imageUrl: data.imageUrl,
      ctaText: data.ctaText,
      ctaUrl: data.ctaUrl,
      createdBy: data.createdBy,
      // Defaults to the dashboard, like every banner created before placements.
      placement: data.placement === "support" ? "support" : "home",
      /*
       * `url` is the default because older banners all use an external `cta_url`. The destination is
       * stored only for `screen` banners so a type change leaves no stale target. The route validates both.
       */
      ctaType: data.ctaType ?? "url",
      ctaDestination: data.ctaType === "screen" ? (data.ctaDestination ?? null) : null,
      isActive: true,
    }).returning();
    return banner;
  }

  async updateBanner(id: number, data: Partial<AppBanner>): Promise<AppBanner> {
    const [updated] = await db.update(appBanners).set(data).where(eq(appBanners.id, id)).returning();
    if (!updated) throw new Error("Banner not found");
    return updated;
  }

  async deleteBanner(id: number): Promise<void> {
    await db.delete(appBanners).where(eq(appBanners.id, id));
  }

  /**
   * Activate one banner and deactivate the others in the same placement, so home and Support
   * Centre banners are independent. `id <= 0` deactivates every banner (the admin "clear all" action).
   */
  async setActiveBanner(id: number): Promise<void> {
    if (id <= 0) {
      await db.update(appBanners).set({ isActive: false });
      return;
    }

    const [target] = await db.select().from(appBanners).where(eq(appBanners.id, id)).limit(1);
    if (!target) throw new Error("Banner not found");

    await db
      .update(appBanners)
      .set({ isActive: false })
      .where(eq(appBanners.placement, target.placement));
    await db.update(appBanners).set({ isActive: true }).where(eq(appBanners.id, id));
  }

  async createAuditTrail(data: { adminId: string; adminStaffId?: string | null; adminName?: string | null; adminEmail?: string; action: string; targetType?: string; targetId?: string; details?: string; ipAddress?: string }): Promise<AdminAuditTrail> {
    const [trail] = await db.insert(adminAuditTrails).values(data).returning();
    return trail;
  }

  async getAuditTrails(limit = 200): Promise<AdminAuditTrail[]> {
    return db.select().from(adminAuditTrails).orderBy(desc(adminAuditTrails.createdAt)).limit(limit);
  }

  /**
   * How many unread notifications this customer has.
   * `COUNT(*)` on the `(user_id, created_at DESC)` index is an index-only scan.
   */
  async getUnreadNotificationCount(userId: string): Promise<number> {
    const [row] = await db
      .select({ count: sql<number>`cast(count(*) as int)` })
      .from(notifications)
      .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)));
    return row?.count ?? 0;
  }

  async getNotifications(userId: string, limit?: number): Promise<Notification[]> {
    // Capped at 50, which is also the default.
    const take = Math.min(Math.max(limit ?? 50, 1), 50);
    return db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, userId))
      .orderBy(desc(notifications.createdAt))
      .limit(take);
  }

  async markNotificationRead(id: number, userId: string): Promise<void> {
    await db.update(notifications).set({ isRead: true }).where(and(eq(notifications.id, id), eq(notifications.userId, userId)));
  }

  async markAllNotificationsRead(userId: string): Promise<void> {
    await db.update(notifications).set({ isRead: true }).where(eq(notifications.userId, userId));
  }

  async deleteNotification(userId: string, notificationId: number): Promise<void> {
    await db.delete(notifications).where(
      and(eq(notifications.id, notificationId), eq(notifications.userId, userId))
    );
  }

  async deleteAllNotifications(userId: string): Promise<void> {
    await db.delete(notifications).where(eq(notifications.userId, userId));
  }

  async createNotification(params: { userId: string; title: string; body: string; type?: string }): Promise<Notification> {
    const [n] = await db.insert(notifications).values({
      userId: params.userId,
      title: params.title,
      body: params.body,
      type: params.type ?? "info",
      isRead: false,
    }).returning();
    return n;
  }

  /**
   * Register a device, or move an existing token to this user.
   *
   * Keyed on the token alone: an Expo token identifies one app install, so a second user signing
   * in on the same handset gets the same token, and a per-user key would send A's alerts to B.
   * Re-registration clears `disabled_at`.
   */
  async savePushDevice(params: { userId: string; token: string; platform: string; deviceId?: string | null }): Promise<void> {
    await db.execute(sql`
      INSERT INTO push_devices (user_id, token, platform, device_id, last_seen_at)
      VALUES (${params.userId}, ${params.token}, ${params.platform}, ${params.deviceId ?? null}, now())
      ON CONFLICT (token) DO UPDATE SET
        user_id = ${params.userId},
        platform = ${params.platform},
        device_id = ${params.deviceId ?? null},
        disabled_at = NULL,
        disabled_reason = NULL,
        last_seen_at = now()
    `);
  }

  /**
   * Stop sending a previous account's notifications to a phone someone else has signed in on.
   * Sign-out deletes the token only if the app is online, so each sign-in retires other accounts'
   * registrations for its device id. Returns how many rows were retired.
   */
  async disablePushDevicesOfOtherUsers(deviceId: string, userId: string): Promise<number> {
    if (!deviceId || !userId) return 0;
    const result = await db.execute(sql`
      UPDATE push_devices
      SET disabled_at = now(), disabled_reason = 'other_account_signed_in'
      WHERE device_id = ${deviceId} AND user_id <> ${userId} AND disabled_at IS NULL
    `);
    return Number((result as any)?.rowCount ?? 0);
  }

  /** Reachable devices only. A disabled token is an address that no longer exists. */
  async getLivePushTokens(userId: string): Promise<{ token: string; platform: string }[]> {
    const rows = await db.execute(sql`
      SELECT token, platform FROM push_devices
      WHERE user_id = ${userId} AND disabled_at IS NULL
    `);
    return (rows as any).rows ?? rows as any;
  }

  /**
   * Mark a token unreachable, keyed by the token alone, because Expo delivery receipts carry no user id.
   */
  async disablePushDevice(token: string, reason: string): Promise<void> {
    await db.execute(sql`
      UPDATE push_devices
      SET disabled_at = now(), disabled_reason = ${reason.slice(0, 48)}
      WHERE token = ${token} AND disabled_at IS NULL
    `);
  }

  /**
   * Remove a device on sign-out. Deleted rather than disabled so it does not linger for the next
   * person on the handset; scoped by user id so one account cannot unregister another's device.
   */
  async deletePushDevice(userId: string, token: string): Promise<void> {
    await db.execute(sql`
      DELETE FROM push_devices WHERE user_id = ${userId} AND token = ${token}
    `);
  }

  /**
   * Headline dashboard counters.
   *
   * totalVolume is settled money leaving the platform, excluding internal transfers (which are two
   * rows). totalSupportMessages counts support_tickets. totalRevenue is net margin, with gross
   * alongside. GET /api/admin/financial-position has the full breakdown.
   */
  async getAdminStats(): Promise<{
    totalUsers: number;
    totalTransactions: number;
    totalVolume: string;
    totalSupportMessages: number;
    totalRevenue: string;
    totalRevenueGross: string;
    customerFundsHeld: string;
  }> {
    const [userCount] = await db.select({ count: sql<number>`count(*)` }).from(users);
    const [txCount] = await db.select({ count: sql<number>`count(*)` }).from(transactions);
    const [settled] = await db
      .select({ volume: sql<string>`coalesce(sum(${transactions.amount}), 0)` })
      .from(transactions)
      .where(
        sql`${transactions.status} = 'completed'
            AND ${transactions.type} NOT IN ('transfer_out','transfer_in')
            AND (${transactions.direction} = 'DEBIT'
                 OR (${transactions.direction} IS NULL
                     AND ${transactions.fromWalletId} IS NOT NULL
                     AND ${transactions.toWalletId} IS NULL))`,
      );
    // Query builder, not db.execute: db.execute returns a driver result object, so destructuring it gives undefined.
    const [ticketCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(supportTickets);
    const [revTotal] = await db
      .select({
        gross: sql<string>`coalesce(sum(${platformRevenue.amount}), 0)`,
        net: sql<string>`coalesce(sum(coalesce(${platformRevenue.netMargin}, ${platformRevenue.amount})), 0)`,
      })
      .from(platformRevenue);
    // Customer money held, a liability.
    const [funds] = await db
      .select({ v: sql<string>`coalesce(sum(${wallets.balance}), 0)` })
      .from(wallets);

    return {
      totalUsers: Number(userCount?.count ?? 0),
      totalTransactions: Number(txCount?.count ?? 0),
      totalVolume: Number(settled?.volume ?? 0).toFixed(2),
      totalSupportMessages: Number(ticketCount?.count ?? 0),
      totalRevenue: Number(revTotal?.net ?? 0).toFixed(2),
      totalRevenueGross: Number(revTotal?.gross ?? 0).toFixed(2),
      customerFundsHeld: Number(funds?.v ?? 0).toFixed(2),
    };
  }

  async getQrMerchantByUser(userId: string): Promise<QrMerchant | undefined> {
    const [row] = await db.select().from(qrMerchants).where(eq(qrMerchants.userId, userId)).limit(1);
    return row;
  }

  /**
   * Record the merchant 9PSB just created for us.
   *
   * `onConflictDoNothing` on user_id, then re-read. If two registrations race, 9PSB creates two
   * merchants; the first write wins and the caller gets it, because the provider call has already
   * succeeded and throwing would strand a real merchantNo.
   */
  async createQrMerchant(params: {
    userId: string;
    merchantNo: string;
    name: string;
    email?: string | null;
    address?: string | null;
    tin: string;
    accountNo: string;
    accountName?: string | null;
    merchantBearsFee: boolean;
  }): Promise<QrMerchant> {
    await db
      .insert(qrMerchants)
      .values({
        userId: params.userId,
        merchantNo: params.merchantNo,
        name: params.name,
        email: params.email ?? null,
        address: params.address ?? null,
        tin: params.tin,
        accountNo: params.accountNo,
        accountName: params.accountName ?? null,
        merchantBearsFee: params.merchantBearsFee,
      })
      .onConflictDoNothing();

    const existing = await this.getQrMerchantByUser(params.userId);
    if (!existing) {
      // Only reachable if merchant_no already belongs to a different user, i.e. 9PSB reissued an identifier.
      throw new Error(
        `9PSB returned merchantNo ${params.merchantNo}, which is already recorded ` +
        `against another user — refusing to attach it to a second account.`,
      );
    }
    return existing;
  }

  async listQrCodes(userId: string): Promise<QrCode[]> {
    return db
      .select()
      .from(qrCodes)
      .where(eq(qrCodes.userId, userId))
      .orderBy(desc(qrCodes.createdAt));
  }

  async getQrCodeById(userId: string, id: number): Promise<QrCode | undefined> {
    const [row] = await db
      .select()
      .from(qrCodes)
      .where(and(eq(qrCodes.userId, userId), eq(qrCodes.id, id)))
      .limit(1);
    return row;
  }

  /**
   * Resolve a scanned code to its owner.
   *
   * Like `describeAccountOwner`, `LIMIT 2` detects a duplicate rather than paying whichever row sorts
   * first. The reason separates "not one of ours" (a foreign NIBSS code), "disabled" and "ambiguous" (a bug).
   */
  async resolveQrCodeOwner(subMerchantNo: string): Promise<
    | { ok: true; code: QrCode }
    | { ok: false; reason: "not_found" | "ambiguous" | "disabled" }
  > {
    const rows = await db
      .select()
      .from(qrCodes)
      .where(eq(qrCodes.subMerchantNo, subMerchantNo))
      .limit(2);

    if (rows.length === 0) return { ok: false, reason: "not_found" };
    if (rows.length > 1) return { ok: false, reason: "ambiguous" };
    if (rows[0].status !== QR_STATUS_ACTIVE) return { ok: false, reason: "disabled" };
    return { ok: true, code: rows[0] };
  }

  async createQrCode(params: {
    userId: string;
    merchantNo: string;
    subMerchantNo: string;
    reference: string;
    providerReference?: string | null;
    type: string;
    codeUrl: string;
    /** Naira. null means "payer chooses", not 0. */
    fixedAmount?: number | null;
    orderNo?: string | null;
    orderSn?: string | null;
    label?: string | null;
  }): Promise<QrCode> {
    const [row] = await db
      .insert(qrCodes)
      .values({
        userId: params.userId,
        merchantNo: params.merchantNo,
        subMerchantNo: params.subMerchantNo,
        reference: params.reference,
        providerReference: params.providerReference ?? null,
        type: params.type,
        codeUrl: params.codeUrl,
        fixedAmount:
          params.fixedAmount === undefined || params.fixedAmount === null
            ? null
            : params.fixedAmount.toFixed(2),
        orderNo: params.orderNo ?? null,
        orderSn: params.orderSn ?? null,
        label: params.label ?? null,
      })
      .returning();
    return row;
  }

  async setQrCodeStatus(userId: string, id: number, status: string): Promise<QrCode | undefined> {
    const [row] = await db
      .update(qrCodes)
      .set({ status, updatedAt: new Date() })
      .where(and(eq(qrCodes.userId, userId), eq(qrCodes.id, id)))
      .returning();
    return row;
  }
}

export const storage = new DatabaseStorage();
