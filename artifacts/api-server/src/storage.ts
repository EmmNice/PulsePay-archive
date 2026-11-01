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
/*
 * From the NOTIFICATION module, not the engine. `autoFund.ts` is asserted to contain no `notifyUser`
 * at all — notifications belong outside the money transaction, and keeping the engine free of them is
 * how that stays true. See `vault/__tests__/autoFund.test.ts`.
 */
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
 *
 * 50 covers every screen that exists: the dashboard renders six rows, the transactions
 * list a month. Chosen so the default is useful rather than so the default is safe — a
 * caller that needs more must page, which is what makes the unbounded read impossible.
 */
export const TRANSACTION_PAGE_DEFAULT = 50;

/**
 * The hard ceiling on one page, whatever the caller asks for.
 *
 * A cap rather than trust, because the limit arrives from a query string. Without one,
 * `?limit=999999` restores exactly the unbounded scan this replaced, from the outside,
 * on an endpoint any authenticated customer can call.
 */
export const TRANSACTION_PAGE_MAX = 200;

/**
 * The handle Drizzle hands to a `db.transaction()` callback.
 *
 * Derived from `db` rather than imported as a `PgTransaction<...>` generic so it
 * cannot drift from the actual driver/schema types, and so the test suites that
 * `vi.mock("../db")` with a PGlite-backed instance still typecheck.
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
  /** The most recent page of the ledger. Bounded — see the implementation. */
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
  /** Whose account this is — null when ambiguous. See the implementation's note. */
  resolveAccountOwner(accountNumber: string): Promise<string | null>;
  /** The same answer, plus why it refused — needed to triage a quarantined credit. */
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
     * Required here too, not just on the implementation.
     *
     * The interface used to omit it while the class demanded it, which TypeScript
     * permits — method parameters are compared bivariantly — so an `IStorage`-typed
     * caller could create an account with no stated provider and be type-checked. The
     * column would then fall back to its `'legacy'` default and the customer would hold
     * an account number nothing will ever serve them. Stating it in both places closes
     * that hole at the type level.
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
  /** Just the badge number — avoids shipping fifty rows to count them client-side. */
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
 *
 * One expression, because it is a join key held in two tables and derived in three
 * places: the transfer route stamps it onto the ledger row, `admin/transactionTrace.ts`
 * reads it back, and the settlements below match on it. A second spelling of it would
 * not fail — it would silently match nothing, which is precisely the bug this is used
 * to fix.
 */
export function transferLedgerReference(transferId: number): string {
  return `PP-XFER-${transferId}`;
}

/**
 * The `transactions.gateway_transaction_reference` that belongs to a bank transfer's REFUND credit.
 *
 * ## Why the refund credit needs a reference of its own
 *
 * It had none. `approveTransferRefund` inserted the credit with `gateway_transaction_reference`
 * left NULL, so nothing in the DATABASE prevented a transfer being refunded twice — the guarantee
 * rested entirely on the application reading `refund_status = 'REQUESTED'` under a row lock and
 * declining otherwise.
 *
 * That guard is correct and is not being replaced. But it is a property of today's code, and the
 * bill path had already learned the better answer: every bill refund carries `REFUND-<txId>` and
 * the partial unique index `uniq_bill_refund_ref` makes a second one impossible regardless of what
 * the application believes. A refund is the one operation where "the code checks first" is not
 * enough, because the failure mode is paying a customer twice from PulsePay's own float.
 *
 * So the transfer refund gets the same treatment: a reference derived from the transfer, and an
 * index that refuses a second row carrying it. Belt AND braces — the status guard stops it early
 * and politely, the index stops it absolutely.
 *
 * ## Why `XFER-REFUND-` and not `REFUND-`
 *
 * Deliberately outside `uniq_bill_refund_ref`'s `LIKE 'REFUND-%'` predicate. Bill refunds key on a
 * `transactions.id` and transfer refunds key on a `bank_transfers.id` — two different id spaces, so
 * sharing one namespace would let `REFUND-5` mean either, and a collision between them would be a
 * refund silently refused for the wrong reason. The prefix keeps the two families disjoint and
 * gives each its own index and its own constraint name.
 *
 * It is also outside `transactions_bank_transfer_ref_key`, which is scoped to
 * `type = 'bank_transfer'`; the refund credit is `type = 'reversal'`, so the two never meet. That
 * index's own docblock records the requirement it must not break — the refund credit must not carry
 * the same reference as the original debit — and this format satisfies it.
 */
export function transferRefundReference(transferId: number): string {
  return `XFER-REFUND-${transferId}`;
}

/**
 * Who `refund_actioned_by` names when no person actioned it.
 *
 * `autoReverseFailedTransfer` returns money for failures the provider has confirmed, and that row
 * still has to say who did it. The alternatives were both worse than a sentinel: a NULL would be
 * indistinguishable from "never actioned", and borrowing a real admin's id would attribute a
 * decision to somebody who did not make it — in the audit column an investigation would read first.
 *
 * The `system:` prefix is what makes it unmistakable. Admin ids in this codebase are UUIDs, so this
 * value cannot collide with one, and it cannot be produced by anything a user types.
 *
 * It deliberately does NOT appear in `refund_requested_by`. That column stays NULL for automatic
 * detections, because `approveTransferRefund` reads it to enforce approver ≠ requester and treats
 * NULL as "no human to separate from". Putting this sentinel in both columns would make them equal
 * and trip a self-approval check that exists to constrain people, not processes.
 */
export const SYSTEM_REVERSAL_ACTOR = "system:auto-reversal";

/**
 * Settle the ledger row that belongs to a bank transfer.
 *
 * ## What was wrong
 *
 * The transfer route writes its `transactions` row inside the debit transaction, as
 * `pending`, and settles it once the provider has answered. Its comment states the
 * intent plainly: "gatewayTransactionReference already carries the deterministic
 * PP-XFER-<id> ... so this row is joinable to its bank_transfers row and **a later
 * requery can settle both**."
 *
 * It could not. `updateBankTransferStatus` updated `bank_transfers` and nothing else,
 * so every transfer settled by the reconciler or by an admin requery — rather than in
 * the original request — left its ledger row `pending` for ever. Production had one:
 * transfer 3, `transactions` 146, ₦1,050, still `pending` after the transfer itself
 * had been marked `failed` and queued for refund.
 *
 * Two consequences, and the second is the one that matters:
 *
 *   1. The customer's statement shows a pending debit that never resolves — and after
 *      an approved refund, it sits beside the reversal credit as though the money had
 *      gone out and come back and also still be in flight.
 *
 *   2. `dailySpendScope` in limits.ts counted only `status = 'completed'`. A transfer
 *      that really did leave, but was confirmed by the reconciler instead of by the
 *      original request, therefore never counted towards the customer's KYC daily
 *      limit. The money moved and the limit did not notice. (It now also counts
 *      pending and processing rows; settling a row `failed` here releases it.)
 *
 * ## Why it is guarded on `pending`
 *
 * Only a row that has not been settled may be settled, in SQL rather than by a
 * read-then-write, for the same reason `updateBankTransferStatus` guards its own
 * transition: a redelivery or a race must not walk a terminal row backwards.
 *
 * A no-op is legitimate and is not an error — the row may have been settled by the
 * request that created it, which is the normal case.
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
     * A confirmed payout has to be journalled, or `asset:payouts_in_flight` is encumbered at
     * dispatch and never relieved — it grew by every transfer ever sent and never came down, so
     * the account did not mean "money in flight", it meant "money ever sent". See
     * `postTransferSettlement` for why the fee is recognised at this point rather than at
     * dispatch.
     *
     * Read after the status update rather than passed in, because every caller of
     * `updateBankTransferStatus` has only the id and the outcome, and the split between amount
     * and fee lives on `bank_transfers` — this is the one place both are already in hand.
     *
     * Idempotent on a deterministic ref, so the redelivery path above (which calls this for an
     * already-settled row, on purpose) and two replicas settling at once post exactly once.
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
     * Logged, not thrown. The caller has already settled `bank_transfers`, which is
     * what the refund workflow and the admin views key off; failing the whole
     * settlement because the statement line lagged would turn a cosmetic gap into a
     * transfer stuck `pending` at the provider's word. The row stays `pending` and
     * the next settlement attempt picks it up.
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
   * REMOVED: updateBalance(walletId, amountChange).
   *
   * It mutated a wallet balance with no surrounding transaction, no row lock, and
   * no ledger row — so a balance could change with nothing in `transactions` to
   * account for it, which is the one thing a payment ledger must never allow. Its
   * overdraft guard was also subtly wrong: the comparison omitted the `::numeric`
   * cast every other balance predicate uses, so the addition was evaluated in a
   * context where a string concatenation, rather than arithmetic, was possible.
   *
   * Nothing called it — every money path goes through `debitWallet` or
   * `creditWallet`, which lock the row, guard the balance in SQL and write the
   * matching ledger entry. It is deleted rather than left in place because an
   * unused, unsafe, plausible-looking helper on the storage interface is an
   * invitation: the next person needing to adjust a balance would have found it
   * first.
   *
   * Use `debitWallet` / `creditWallet`. For an administrative correction use the
   * audited adjustment route, which records an actor and a reason.
   */

  async debitWallet(
    walletId: number,
    amount: number,
    note: string,
    type = "debit",
    opts?: { gatewayReference?: string; enforceLimitsForUserId?: string; tx?: DbTransaction; systemDebit?: boolean },
  ): Promise<{ wallet: Wallet; transaction: Transaction }> {
    /*
     * `Number.isFinite` FIRST, because `NaN <= 0` is false.
     *
     * This read `if (amount <= 0)`. NaN fails every comparison in JavaScript, so a NaN
     * amount sailed straight past it and reached the SQL below as the string "NaN",
     * which Postgres accepts as a valid `numeric` value. There it failed closed by luck
     * rather than by design: Postgres orders NaN ABOVE every other number, so
     * `balance >= 'NaN'` is false and the guarded UPDATE matched no row — but the
     * customer was then told "Insufficient balance", which is not what happened and
     * sends whoever reads the log looking in the wrong place.
     *
     * Infinity had the same shape: `Infinity <= 0` is false, `(Infinity).toFixed(2)` is
     * "Infinity", and `'Infinity'::numeric` is legal in Postgres 15.
     *
     * Both are now refused here, with the accurate reason, before any row is touched.
     */
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Debit amount must be greater than zero");
    }

    /*
     * BINDING financial-recovery check, at the chokepoint every wallet debit passes through.
     *
     * A customer who owes a reversed withdrawal must not move the balance out of reach of
     * recovery. The route middleware refuses those attempts with a clear message, but the
     * middleware is per-route and this is per-debit: a route added later without the
     * middleware is still covered here. The same pre-flight/binding split
     * `enforceKycLimits`/`assertSpendWithinLimits` already uses.
     *
     * Run BEFORE the transaction rather than inside it, and this is not a stylistic choice.
     * In Postgres a failed statement poisons the entire transaction, so a query against a
     * table that does not exist yet — an environment where the migration has not run — would
     * abort the debit itself rather than failing open as intended. Outside the transaction it
     * can fail harmlessly. The cost is that a debt raised in the microseconds between this
     * check and the debit is missed once; the restriction catches it on the next attempt,
     * which is the right trade for a guard protecting PulsePay's position rather than the
     * customer's balance.
     *
     * Keyed on the wallet, not a passed user id: most callers do not pass one, and a guard
     * that only ran for those who opted in would not be binding.
     */
    await assertNotUnderRecoveryRestriction(db, { walletId, type });

    const run = async (tx: DbTransaction): Promise<{ wallet: Wallet; transaction: Transaction }> => {
      /*
       * BINDING daily-limit check, in the same transaction as the debit.
       *
       * The transfer routes do this; the bill routes did not. They relied only on
       * the `enforceKycLimits` middleware, which reads and commits nothing before
       * the debit — so N parallel airtime purchases all read the same "spent so
       * far", all concluded there was room, and all went through. A Tier 1
       * customer could exceed their daily ceiling without limit by firing
       * concurrent bill payments, which is precisely the hole limits.ts was
       * written to close for transfers.
       *
       * Opt-in by user id because a handful of callers (fees, reversals) are not
       * customer-initiated spend and must not be counted against a daily limit.
       */
      if (opts?.enforceLimitsForUserId) {
        await assertSpendWithinLimits(tx, {
          userId: opts.enforceLimitsForUserId,
          walletId,
          amount,
        });
      } else if (!opts?.systemDebit) {
        /*
         * BINDING security-restriction check (Duress PIN / Emergency Lock, src/security/).
         * Every customer-initiated debit is refused while the account is restricted, whether or
         * not the caller opted into the limit check (that path already checks it). Takes the same
         * spend lock as activation, so a debit cannot slip in beside it. Only PulsePay's own
         * corrections (admin adjustment, cashback restore) pass `systemDebit` to skip it.
         */
        await assertNoSecurityRestrictionTx(tx, { walletId });
      }

      // Lock the row to prevent race conditions / double-spend
      await tx.execute(sql`SELECT id FROM wallets WHERE id = ${walletId} FOR UPDATE`);

      /*
       * Test actors hold synthetic balances for controlled verification. Their marker is
       * durable, so quarantine the money unconditionally rather than depending on a
       * temporary route, provider mode, account name, or deployment flag.
       */
      const [walletOwner] = await tx
        .select({ isTestActor: users.isTestActor })
        .from(wallets)
        .innerJoin(users, eq(wallets.userId, users.id))
        .where(eq(wallets.id, walletId))
        .limit(1);
      if (!walletOwner) throw new Error("Wallet not found");
      if (walletOwner.isTestActor) throw new Error("TEST_ACCOUNT_DEBIT_NOT_ALLOWED");

      /*
       * ── WHY `> 0` IS IN THE SQL AND NOT ONLY IN JAVASCRIPT ──────────────────
       *
       * `balance = balance - <amount>` with a NEGATIVE amount is a CREDIT, and the
       * `balance >= <amount>` guard does not stop it — every balance is >= a negative
       * number, so the row matches and the wallet goes UP. Proved against a real
       * Postgres 15: a ₦100 wallet debited by -₦500 became ₦600.
       *
       * Nothing exploits that today; every route that reaches here validates the
       * amount first. But the whole point of this being the chokepoint is that it
       * must not depend on its callers being careful, and a single missing check in
       * one route added later would mint money. The guard belongs in the same
       * statement as the deduction, next to the balance test it complements.
       *
       * Written as a predicate on the parameter rather than a JS `if` so it holds for
       * the value the DATABASE actually receives — the same reason `balance >=` is
       * here and not read into JS and compared there.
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
      // Module 5A/5B: `updated.balance` is the post-debit balance. The BEFORE
      // figure is derived in exact kobo — the previous version computed
      // `balanceAfter + amount` in floating point, which can yield a "before"
      // that does not reconcile against the stored 2dp balance.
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
     * ── High-value monitoring, at the chokepoint every wallet debit passes ──────
     *
     * Placed here rather than in a route middleware for the same reason the recovery check
     * above is: a route added later without the middleware is still covered. It also picks up
     * the debits that have no Express request at all — the subscription cron, the maintenance
     * fee sweep, a recurring card charge.
     *
     * AFTER the transaction has committed and fire-and-forget. This is monitoring: it never
     * blocks a lawful payment, and a threshold check that could fail a completed debit would
     * be a strictly worse product for no compliance benefit. `assessHighValue` swallows its
     * own failures for the same reason.
     *
     * The debit's own amount is passed as `singleNgn` so the single-transaction threshold is
     * measured against what actually moved, rather than re-derived from a ledger read that
     * would also pick up the customer's previous payments.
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
   * `opts.tx` lets a caller that is ALREADY inside a `db.transaction()` run the
   * credit on that same transaction instead of opening a nested one. Without it,
   * a caller crediting two wallets "atomically" would get two independent
   * commits on two pooled connections — so a failure on the second side would
   * leave the first side paid, and with `max: 10` the outer transaction holding
   * one client while waiting for another risks exhausting the pool (the deadlock
   * documented in controls.ts). The referral payout credits both parties in one
   * transaction and needs exactly this.
   *
   * Callers with no transaction of their own pass nothing and behave as before.
   */
  async creditWallet(walletId: number, amount: number, note: string, type = "credit", opts?: { gatewayReference?: string; capLimit?: number; tx?: DbTransaction }): Promise<{ wallet: Wallet; transaction: Transaction }> {
    // NaN and Infinity pass `<= 0`, and Postgres accepts both as numeric.
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Credit amount must be greater than zero");
    const run = async (tx: DbTransaction): Promise<{ wallet: Wallet; transaction: Transaction }> => {
      // Lock the row to prevent concurrent credit races
      await tx.execute(sql`SELECT id FROM wallets WHERE id = ${walletId} FOR UPDATE`);
      // Optional KYC balance cap enforced atomically in the SAME locked update to
      // avoid TOCTOU: if resulting balance would exceed the cap, no row updates.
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
      /*
       * `updated.balance` is the post-credit balance; derive the BEFORE snapshot
       * in integer kobo, not floating point.
       *
       * `balanceAfter - amount` in JS floats can produce a "before" that does not
       * reconcile against the previous row's "after" by a kobo, which is exactly
       * the discrepancy a statement is supposed to make impossible to have.
       * debitWallet was fixed for this and carries a comment saying so; this,
       * its mirror image, was not.
       */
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
       * A refunded airtime/data purchase settles its cashback in the SAME transaction: cashback
       * it spent goes back to the cashback balance (and that part leaves the wallet again), and
       * cashback it earned is taken back. Every bill refund path books `bill_refund` with
       * `REFUND-<id>` through here, so this one hook covers them all.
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
     * Outstanding card fees are recovered the moment the customer funds their wallet.
     *
     * Hooked here because this is the one chokepoint every wallet credit passes through —
     * the 9PSB inbound webhook, both Flutterwave funding paths and the admin manual
     * credit all arrive at this function, so a single hook covers them without four
     * call-site edits that could drift apart.
     *
     * AFTER the transaction commits, not inside it. Recovery takes its own row locks on
     * the same wallet, so running it inside this transaction would either deadlock or
     * couple an unrelated failure to the credit — and the credit is the part the customer
     * is waiting on.
     *
     * Filtered to funding-ish types: a refund of our own fee, a referral bonus or a
     * reversal should not be immediately swallowed by arrears recovery, because the
     * customer did not choose to put that money in. `card_funding` appears in both
     * directions in the ledger, which is safe here because this is the credit path.
     *
     * Fire-and-forget and self-contained: `recoverOutstandingCardFees` never throws, and
     * a recovery problem must not turn a completed top-up into an error the customer sees.
     *
     * Skipped entirely when the caller supplied its own transaction. In that case
     * `run` has returned but the enlisting caller has NOT committed yet, so "after the
     * transaction commits" is not something this function can honour — and firing
     * recovery here would reintroduce the very deadlock the paragraph above rules out.
     * A caller that credits inside its own transaction and wants recovery must call
     * `recoverOutstandingCardFees` itself once it has committed.
     */
    if (isCustomerFundingType(type) && !opts?.tx) {
      const creditedUserId = result.wallet?.userId;
      if (creditedUserId) {
        void recoverOutstandingCardFees(creditedUserId).catch(() => {});
        /*
         * Reversal obligations are recovered from the same trigger.
         *
         * "Incoming funds should remain allowed and can be applied toward the outstanding
         * balance" — so money arriving is exactly the event that settles a debt, and it is
         * also what lifts the recovery restriction. Separate from the fee recovery above
         * because the two draw on different sources in a different order; both are
         * self-contained and neither throws.
         */
        void recoverObligations(creditedUserId).catch(() => {});
        /*
         * ── The referral funding milestone ────────────────────────────────────
         *
         * A referral only qualifies when the referee has BOTH verified their BVN AND
         * received at least one qualifying wallet credit. Two conditions means two
         * triggers, because either can be satisfied second.
         *
         * The BVN trigger existed (routes.ts, after identity verification). The funding
         * trigger did NOT — `checkAndProcessMilestone` had exactly one call site in the
         * whole codebase, despite the header comment in referral.ts listing "a wallet
         * funding completes" as trigger (b).
         *
         * The consequence was a referral programme that looked complete and paid almost
         * nobody. Every referee who verified their identity BEFORE funding their wallet —
         * which is the order the product actually pushes people through, because
         * verification is what unlocks a virtual account to fund INTO — had their milestone
         * checked exactly once, at a moment when the funding condition could not yet be
         * true. Nothing ever looked at that row again. The referral sat `pending` forever,
         * both sides believed the reward was coming, and no error was raised anywhere
         * because a milestone that does not qualify is not a failure.
         *
         * Hooked at the same chokepoint as the recovery calls above, for the same reason:
         * every wallet credit in the system passes through here — the 9PSB inbound webhook,
         * both Flutterwave paths, the admin manual credit — so one hook covers them all and
         * cannot drift from a second implementation.
         *
         * `checkAndProcessMilestone` re-derives every condition from the database itself,
         * including whether the credit was large enough and of a qualifying type. So it is
         * safe to call on any credit: this is a "something changed, look again" nudge, not
         * an assertion that the milestone has been met. That is also why the broader
         * `isCustomerFundingType` filter above is not a problem — a `card_funding` credit
         * simply causes a re-check that finds nothing.
         *
         * Fire-and-forget, after the commit, exactly like its neighbours: the function
         * swallows its own errors, and a reward must never turn a completed customer top-up
         * into a failure the customer sees.
         *
         * Imported dynamically, not at the top of this file, because `referral.ts` imports
         * `storage` — paying a reward credits two wallets through it. A static import here
         * would close that cycle, and with `storage` being a module-level `const` the
         * partially-initialised binding is exactly the shape that fails at require time
         * rather than in a test. The same deferred-import pattern is used for the email and
         * alert modules elsewhere for the same reason.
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
   * Generic ledger insert where the CALLER supplies every column.
   *
   * Deliberately does not derive a Module 5B running-balance snapshot: it does not
   * mutate a wallet, so it has no post-mutation balance to snapshot from. Callers
   * that do move money must pass `...runningBalance(...)` themselves — every
   * money-moving path in this codebase now does.
   */
  async createTransaction(transaction: InsertTransaction): Promise<Transaction> {
    const [tx] = await db.insert(transactions).values(transaction).returning();
    return tx;
  }

  /**
   * Rows belonging to a wallet's statement.
   *
   * An internal PulsePay-to-PulsePay transfer is written as a double entry: a
   * `transfer_out` row and a `transfer_in` row. Both rows carry
   * `fromWalletId = sender` AND `toWalletId = recipient`, so a plain
   * `from = w OR to = w` filter returned BOTH rows to BOTH parties. The sender
   * saw a phantom "Transfer received" credit for money they had just sent, the
   * recipient saw a phantom debit, and any money-in/money-out aggregate
   * double-counted the transfer and netted it to zero.
   *
   * Each leg is therefore scoped to the wallet it actually belongs to. The
   * predicate is expressed in terms of `type` rather than `direction` so it is
   * also correct for rows written before `direction` was populated, which means
   * no backfill is required.
   *
   * Every other transaction sets only one of from/to, so this is a no-op for
   * them.
   */
  static walletStatementScope(walletId: number) {
    return or(
      and(eq(transactions.fromWalletId, walletId), ne(transactions.type, "transfer_in")),
      and(eq(transactions.toWalletId, walletId), ne(transactions.type, "transfer_out")),
    );
  }

  /** Instance-level pass-through so callers holding `storage` (not the class) can reuse the same scope. */
  walletStatementScope(walletId: number) {
    return DatabaseStorage.walletStatementScope(walletId);
  }

  /**
   * The most recent page of a customer's ledger.
   *
   * ## Why this now takes a limit
   *
   * It returned the customer's ENTIRE lifetime ledger — no LIMIT, no OFFSET, no cursor,
   * every column — and the web client polled it every 8 seconds. Against a table that had
   * no index to serve it, that was a sequential scan plus an in-memory sort, serialised
   * to JSON uncompressed, several times a minute. It is the single most expensive thing
   * the product did.
   *
   * The `limit` is capped rather than optional: an unbounded read has to be impossible
   * from here, not merely discouraged, because every caller that wanted "all of it"
   * wanted "the recent ones" — the dashboard renders six rows, the transactions screen a
   * month. Statement generation, which genuinely needs a date range, has always used
   * `assembleStatement` and does not come through here.
   *
   * ## Keyset, not OFFSET
   *
   * `before` takes a `created_at` and asks for rows older than it. OFFSET has to count
   * and discard every skipped row, so page 50 costs fifty pages of work; a keyset seek
   * costs the same as page 1 at any depth. It also cannot skip or duplicate a row when
   * something is inserted while the customer is paging, which for a ledger matters more
   * than the speed.
   *
   * `id` breaks ties. Two transactions can share a `created_at` to the millisecond —
   * a transfer writes both legs in one statement — and a cursor on the timestamp alone
   * would either lose one of them or repeat it for ever.
   */
  async getTransactions(
    walletId: number,
    opts: { limit?: number; before?: { createdAt: Date; id: number } } = {},
  ): Promise<Transaction[]> {
    const limit = Math.min(Math.max(opts.limit ?? TRANSACTION_PAGE_DEFAULT, 1), TRANSACTION_PAGE_MAX);

    const conds = [DatabaseStorage.walletStatementScope(walletId)];
    if (opts.before) {
      /*
       * `(created_at, id) < (cursor.createdAt, cursor.id)` expressed as SQL row
       * comparison, which PostgreSQL can satisfy directly from the
       * `(wallet_id, created_at DESC)` indexes rather than filtering after the fact.
       */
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
   * ## The bug this had
   *
   * It set `isActive: false` and nothing else — not `status`, not `updatedAt`. Billing did stop,
   * because the engine's due-set requires `isActive = true`, so the money side was never wrong.
   * The customer-facing side was:
   *
   *   - `subscriptionStatusPresentation` (mobile) prefers `status` over `isActive`, so a cancelled
   *     subscription rendered **"Active", in green, permanently**. The one thing the customer
   *     wanted confirmed was the one thing the screen denied.
   *   - `status` stayed `ACTIVE` in the database, so every report, support query and metric
   *     counted cancelled subscriptions as live.
   *
   * `CANCELLED` is terminal: unlike `PAUSED` and `SUSPENDED` it is not in `RESUMABLE_STATUSES`, so
   * writing it here is also what makes the distinction between "stopped" and "ended" real rather
   * than a label.
   *
   * Scoped to rows that are not already cancelled so a second call is a no-op rather than
   * rewriting `updatedAt` and making the audit trail claim it was cancelled twice.
   */
  async cancelSubscription(id: number, walletId: number): Promise<boolean> {
    const rows = await db
      .update(subscriptions)
      .set({
        isActive: false,
        status: SUBSCRIPTION_STATUS.CANCELLED,
        // Dunning state is meaningless once ended; leaving a retry armed would be misleading.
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
   * Run the recurring biller.
   *
   * The implementation moved to `subscriptions/engine.ts`, which adds the three
   * things this method could not express: a claim so that concurrent instances do
   * not both work the same row, a dunning ladder so an underfunded wallet is
   * retried on a schedule and then given up on rather than retried silently for
   * ever, and an append-only attempt record so a cycle that was tried and failed
   * is distinguishable from a biller that never ran.
   *
   * Kept as a method because `IStorage` declares it and callers use it; it is a
   * delegation, not a second implementation.
   */
  async processRecurringPayments(): Promise<void> {
    await processSubscriptionQueue();
  }

  // ── Virtual Accounts ───────────────────────────────────────────────────────

  /**
   * The customer's own funding account: ACTIVE, and opened by the CURRENT provider.
   *
   * Both filters are load-bearing, and both were missing.
   *
   * `is_active` has existed on this table since it was created and nothing ever
   * filtered on it, so a row retired by an operator kept being served as the customer's
   * account number — the remedy for a bad row had no effect.
   *
   * `provider` is the fix for the isolation defect. Around a dozen call sites read this
   * method — provisioning, the admin repair tool, transfer source resolution, the
   * pending-transfer reconciliation cron, statements — and only one of them applied a
   * provider check of its own. Scoping it HERE means a legacy Monnify/Wema account
   * cannot reach any of them, including call sites added later that would not think to
   * ask. A caller that genuinely needs to see legacy rows (the audit script, the
   * migration) queries the table directly and says so.
   *
   * Returning undefined for a customer who holds only a legacy row is deliberate and is
   * the safe direction: they are treated as having no account and are offered a real
   * one, which is recoverable. Showing them an account number that cannot receive money
   * is not.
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
     * Deliberately NOT filtered by `is_active`, and deliberately still answering when
     * several rows match. This is the "is this number one of ours?" question, asked by
     * the external-transfer guard, and its safety property must not depend on either.
     * An account that is ours but deactivated is still ours, and disbursing to it
     * through 9PSB as though it belonged to a stranger would be just as wrong as doing
     * so for an active one. Returning nothing here would make that guard fail OPEN.
     *
     * Ambiguity is logged rather than acted on, because for this caller any match is a
     * sufficient answer. The question "WHOSE is it?" has the opposite failure mode and
     * is answered by `resolveAccountOwner` below — do not use this method for that.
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
   * Whose account is this — answered only when there is exactly one honest answer.
   *
   * Separate from `getVirtualAccountByNumber` because the two questions fail in
   * opposite directions. That one asks "is this one of ours?" and must answer yes
   * whenever it might be. This one decides which customer receives money, and must
   * refuse rather than guess.
   *
   * The guessing was real: attribution used to take the first row of however many
   * matched. `account_number` has no unique constraint — only `account_reference`
   * does — and the previous provider issued *collection* accounts, shared across
   * customers by design and distinguished by a transaction reference, which is why the
   * old DTO carried a `banks[]` array. Those rows outlived the provider's removal, so
   * two live customers genuinely held the same number, and both were shown it.
   *
   * Refusing means an inbound credit waits for manual reconciliation. That is
   * recoverable. Crediting the wrong wallet means clawing money back from a customer
   * who did nothing wrong, which frequently is not.
   */
  async resolveAccountOwner(accountNumber: string): Promise<string | null> {
    return (await this.describeAccountOwner(accountNumber)).userId;
  }

  /**
   * The same refusal as `resolveAccountOwner`, but it also says WHY it refused.
   *
   * Both callers need the identity; only one needs the reason, and it needs it badly.
   * When an inbound credit cannot be attributed it goes into the suspense account, and
   * "no active account holds this number" and "several active accounts hold it" send an
   * operator to completely different places — the first is a payment to a number we do
   * not recognise at all (wrong digits, a closed account, a number from another
   * platform), the second is a duplicate that a human has to adjudicate between. Writing
   * one row that just says "unattributable" for both, which is what happened before,
   * makes that first triage step guesswork.
   *
   * `resolveAccountOwner` stays as the one-line answer because most callers only get to
   * make a yes/no decision with it, and giving them a shape they must destructure would
   * invite somebody to read `.userId` off a refusal without checking it.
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
          /*
           * Attribution is scoped to the current provider too.
           *
           * A legacy Monnify collection account was shared across customers by design,
           * so it can never identify one person. Money arriving against such a number
           * must go to manual reconciliation, not to whichever customer happens to
           * still carry the row.
           */
          eq(virtualAccounts.provider, VIRTUAL_ACCOUNT_PROVIDER_PSB),
        ),
      )
      // Two is all it takes to know the answer is unsafe.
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
     * The integration that opened this account. REQUIRED — there is no default here.
     *
     * The column defaults to `"legacy"` so that a row inserted by some other path
     * cannot masquerade as approved, but at this seam the caller must say. An account
     * whose provider is unknown is not servable, and silently creating one would
     * present the customer with an account number that this platform then refuses to
     * show them.
     */
    provider: typeof VIRTUAL_ACCOUNT_PROVIDER_PSB;
  }): Promise<VirtualAccount> {
    /*
     * The insert runs inside a transaction, and the two unique indexes on
     * `virtual_accounts` are what actually enforce "one active number, one owner".
     *
     * This used to be a bare `db.insert`. Two things were wrong with that.
     *
     * The transaction: on a constraint violation the statement aborted alone, leaving
     * the caller mid-way through provisioning with no defined boundary — and the caller
     * goes on to write `users.wallet_account_reference`. A partially applied
     * provisioning is the worst of the three possible outcomes, because the user row
     * then claims an account that does not exist.
     *
     * The classification: without one, ANY unique violation looked identical. Two
     * concurrent taps by the same customer (benign — they already have an account) was
     * indistinguishable from the provider handing us a NUBAN another customer already
     * holds (a serious fault). Guessing "already provisioned" in the second case would
     * have attached somebody else's account number to this customer, which is exactly
     * the incident.
     *
     * Note what is NOT here: no `SELECT … WHERE account_number = …` before the insert.
     * A read-then-write cannot be safe — two provisionings racing on one number both
     * read "free" and both insert — and having one would suggest the check was doing the
     * work. The index does the work. This code only interprets its answer.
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
      // Not a uniqueness failure — a dropped connection, a missing column, a bug.
      // Must propagate untouched rather than be reported as a customer-facing conflict.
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
       * The customer already has an active account — another attempt for the SAME person
       * committed first. Return that account rather than raising: from the customer's
       * point of view provisioning succeeded, which it did.
       *
       * Read after the failed insert, not before it, so there is no window: the row is
       * known to exist because the index just said so. If it somehow cannot be read back
       * (retired between the two statements, or the winning row belongs to a retired
       * provider and is therefore not servable) we surface the conflict rather than
       * inventing a result.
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
   * Record real money that arrived and cannot be attributed to exactly one customer.
   *
   * This is the replacement for dropping it. The previous behaviour was to mark the
   * webhook row `failed` with the reason "unattributable" and return, which left a
   * customer's deposit with no owner, no list it appeared on, and nobody informed.
   *
   * Returns whether this was the FIRST time the credit was quarantined. The caller
   * alerts only on the first, because a failed webhook deliberately releases its mutex
   * so the provider keeps retrying — so the same stuck credit arrives again and again,
   * and paging on every redelivery would train whoever is on call to ignore it.
   */
  async quarantineInboundCredit(params: {
    provider: string;
    providerRef: string;
    eventKind?: string;
    /** The PROVIDER-CONFIRMED amount. Never the webhook-stated one. */
    amount: number;
    accountNumber?: string | null;
    reason: QuarantineReason;
    senderName?: string | null;
    senderAccountNumber?: string | null;
    senderBank?: string | null;
  }): Promise<{ id: number; firstTime: boolean }> {
    /*
     * Insert-or-touch against the total unique index on (provider, provider_ref).
     *
     * `onConflictDoUpdate` rather than a select-then-insert because redeliveries of the
     * same credit can be concurrent, and because the conflict target is the same index
     * that guarantees one row per stuck credit — so this cannot create a second row for
     * an operator to credit twice.
     *
     * The update touches only `attempts` and `last_seen_at`. It must NOT overwrite the
     * amount, the reason, or anything else: if a row has already been resolved, the
     * resolution note and the figure it was resolved against are the record of what a
     * human decided, and a provider retry has no business editing that.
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
   * The operator's queue: credits still waiting on a human, oldest first.
   *
   * Oldest first because age is the thing that matters — the longest-held deposit is
   * the customer who has been waiting longest to be told where their money is.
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
   * Close a quarantined credit, recording who decided and what they decided.
   *
   * Deliberately does NOT move money. Crediting a customer goes through
   * `creditWallet` like every other credit, so that it is a real transaction with the
   * real idempotency marker behind it; this method records the decision afterwards.
   * Combining the two would create a second, weaker credit path — and a second credit
   * path is how money gets paid twice.
   *
   * Only an `open` row can be closed. The guard is in the WHERE clause rather than a
   * prior read, so two administrators clicking at the same moment cannot both succeed.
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

  // ── Bank Transfers ─────────────────────────────────────────────────────────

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
   * This was an unguarded `UPDATE ... SET status = $1`: any status to any status,
   * including walking a `completed` payout back to `pending` or a `failed` one to
   * `completed`. Since `bank_transfers.status` is free text with no CHECK
   * constraint, the database would not have objected either, and the refund
   * workflow keys off this row — so a backwards transition could re-open a
   * transfer that had already been resolved.
   *
   * Only forward transitions out of `pending` are allowed. `completed` and
   * `failed` are terminal. The guard is applied in the WHERE clause rather than as
   * a read-then-write, so two concurrent settlements cannot both win.
   */
  async updateBankTransferStatus(id: number, status: string, gatewayReference?: string): Promise<BankTransfer> {
    const updates: any = { status };
    if (gatewayReference) updates.gatewayReference = gatewayReference;

    const [transfer] = await db
      .update(bankTransfers)
      .set(updates)
      // Terminal rows are excluded in SQL. A no-op result means the transfer was
      // already settled, which is reported rather than silently ignored.
      .where(and(eq(bankTransfers.id, id), eq(bankTransfers.status, "pending")))
      .returning();

    if (!transfer) {
      const [current] = await db
        .select({ status: bankTransfers.status })
        .from(bankTransfers)
        .where(eq(bankTransfers.id, id));
      if (!current) throw new Error(`Bank transfer ${id} not found`);
      if (current.status === status) {
        // Idempotent redelivery of the same outcome — not an error. The ledger row
        // is still settled, because a redelivery is exactly when the first attempt
        // may have updated `bank_transfers` and then been interrupted.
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

  // ── Pending-transfer reconciliation ──────────────────────────────────────────
  // Returns transfers still "pending" older than `minutes`, oldest first.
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
   * Returns true to the ONE caller that moved `stuck_escalated_at` from NULL to now, and false to
   * everyone after it. The conditional UPDATE is the lock: two reconciler passes — or two web
   * replicas, which the previous in-memory `Set` could not coordinate at all — race on the same
   * row and Postgres picks one.
   *
   * This replaced `new Set<number>()` held in the reconciler's closure. That Set was emptied by
   * every deploy and every crash, so the next pass re-raised a `high` severity
   * `transfer_stuck_pending` event for every transfer still pending, including ones an admin was
   * already working. It also left no record of what had been raised or when, because the state
   * only ever existed in RAM.
   *
   * Failing closed here means going quiet, so callers must release on a failed alert — see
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
   * Undo a claim whose alert did not get out.
   *
   * Without this, a `logSecurityEvent` that throws would leave the row marked as escalated and the
   * incident permanently unreported — the claim would have suppressed the only notification anyone
   * was going to get. A duplicate alert is an annoyance; a silently dropped one is the failure
   * mode this whole path exists to prevent.
   */
  async releaseTransferStuckEscalation(transferId: number): Promise<void> {
    await db
      .update(bankTransfers)
      .set({ stuckEscalatedAt: null })
      .where(eq(bankTransfers.id, transferId));
  }

  // Mark a stuck transfer as FAILED and flag it for admin refund approval.
  // IMPORTANT: this NEVER credits the wallet. Money is only returned after an
  // admin explicitly approves via approveTransferRefund. Idempotent: a transfer
  // that is no longer "pending" is left untouched.
  /**
   * @param requestedBy The admin who asked for this refund, or `null` for system-initiated.
   *
   * `null` is not "unknown" — it is the honest record for the reconciler cron, the transfer route
   * on a confirmed provider failure, and 9PSB reversal webhooks, none of which involve a person.
   * `approveTransferRefund` reads it to enforce approver ≠ requester, and treats NULL as "no human
   * to separate from", so automatic detections stay approvable by anyone authorised.
   *
   * Callers that ARE a person must pass their id. Omitting it there would silently downgrade a
   * human request to a system one and hand back the self-approval it exists to prevent.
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
      /*
       * In the SAME transaction as the flag, because these two rows are one fact.
       * A statement showing a pending debit for a transfer the refund queue has
       * already given up on is not a lesser version of the truth, it is a different
       * claim — and it is the version the customer reads.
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
      return { flagged: true };
    });
  }

  /**
   * ── AUTOMATIC RETURN, for a failure the provider has CONFIRMED ───────────────────────────
   *
   * Reported symptom: "have you solved this issue of debiting customer account when failed
   * transaction happen or no api call". The honest answer was no. Every failure route on the
   * external-transfer path ended at `flagTransferForRefund`, which moves no money, and the only
   * crediting path needed an admin to press approve. So the time a customer waited to get their
   * own money back after a payout that provably never happened was "however long until a person
   * looks at the admin panel" — with no ceiling, and with the escalation going to a
   * `security_events` row rather than to anybody's inbox.
   *
   * ## What this does NOT change
   *
   * The human approval queue is not being removed or bypassed. It stays, and it is still the only
   * route for the case it was built for: an outcome nobody can prove. A payout that timed out, or
   * that 9PSB keeps reporting as PENDING, may still settle SUCCESS hours later — returning the
   * money there risks paying twice, and a person weighing evidence is the right answer.
   *
   * This path is for the opposite case, where there is nothing to weigh:
   *
   *   - the provider answered with a code its own specification calls definitively FAILED
   *   - the provider was asked afterwards and has no record of the transaction
   *   - no request was ever sent, so no money can have left
   *
   * In all three, "did the money leave?" has a known answer, and it is no.
   *
   * ## Why this composes the two existing operations instead of adding a third
   *
   * There were already three refund implementations in this codebase before they were consolidated,
   * and a fourth that credited a wallet directly would undo that work. So this writes no SQL of its
   * own. It calls `flagTransferForRefund` and then `approveTransferRefund`, which means it inherits
   * every guarantee they were given rather than needing its own copy of each:
   *
   *   - the `XFER-REFUND-<id>` unique index, so one transfer can only ever mint one credit
   *   - the `refund_status = REQUESTED` guard
   *   - settling the customer's `pending` statement line in the same transaction as the flag
   *   - the exact-kobo `runningBalance` snapshots
   *   - the customer notification, after commit only
   *   - the full audit trail: `refund_requested_by`, `refund_actioned_by`, `refund_transaction_id`
   *
   * ## Why this is not a hole in the approver-≠-requester rule
   *
   * That rule exists so a person cannot request money be returned and then approve their own
   * request. It is enforced inside `approveTransferRefund`'s transaction, and it is written to fire
   * only when `refund_requested_by` is a person — its own docblock says a NULL requester has "no
   * human to separate from", because the reconciler and the webhook have no person behind them and
   * refusing them would strand every automatic detection with nobody able to release it.
   *
   * This function flags with `requestedBy: null`, so it is one of exactly those callers. It is not
   * evading the check; it is the case the check was written to permit.
   *
   * The safety property that makes it sound is narrower and worth stating: **it only ever approves
   * the flag it just created.** `flagTransferForRefund` returns `null` unless it moved a `pending`
   * transfer to flagged, so a truthy result proves this call is what set `refund_status`, with a
   * NULL requester. A refund a PERSON requested cannot reach the approval below, because that
   * transfer is no longer `pending` and the flag returns `null` first.
   *
   * ## The crash window, stated rather than hidden
   *
   * These are two transactions, not one. A crash between them leaves the transfer flagged,
   * `REQUESTED`, with a NULL requester — which is precisely the state the system produced before
   * this function existed, sitting in the admin queue for a human to finish. The failure mode
   * degrades to the old behaviour instead of to a worse one, and no money is ever half-moved,
   * because the credit is atomic inside the approval.
   *
   * One transaction would need both of those audited money functions rewritten to accept an
   * external `tx`. That is a real improvement and a separate change; it is not worth coupling to a
   * fix for customers being left out of pocket.
   *
   * @param reason Recorded on the transfer as `refund_reason` and shown to admins. State the
   *   EVIDENCE, not just the outcome — whether a request was sent, and what the provider said —
   *   because this is the sentence somebody reads when asked why money was returned automatically.
   */
  async autoReverseFailedTransfer(
    transferId: number,
    reason: string,
  ): Promise<{ returned: number } | { queuedForAdmin: true } | null> {
    /*
     * ── THIS FUNCTION MUST NOT THROW, AND THAT IS A DOUBLE-DEBIT GUARD ──────────────
     *
     * Its most important caller is inside `POST /api/transfers/external`, which runs under
     * `withIdempotency`. That wrapper's catch is unforgiving in a specific way: for any error other
     * than `MoneyMayHaveMovedError` it DELETES the idempotency row, on the reasoning that "nothing
     * moved: free the key so the customer can fix their input and retry".
     *
     * On this path something has very much moved — the wallet was debited in a committed transaction
     * long before the dispatch was attempted. And `MoneyMayHaveMovedError` has no production throw
     * site anywhere in the codebase, so the parking branch never runs. So an exception escaping from
     * here would release the key, the client would retry, and the retry would debit the customer a
     * SECOND time while the first debit sat unreversed. That is a strictly worse outcome than the bug
     * this whole change exists to fix.
     *
     * Both halves can genuinely throw — they are two database transactions, and a connection can
     * drop between them. So the failure is absorbed here rather than at six call sites, where one of
     * them would eventually be written without the guard.
     *
     * Reported as `queuedForAdmin`, deliberately conservative: the transfer may still be `pending`,
     * in which case the five-minute reconciler will retry it anyway and a human arrives to find it
     * already resolved. Over-reporting an unresolved reversal is recoverable; under-reporting one
     * leaves a customer out of pocket with nobody looking.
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

    /*
     * Not `pending`, so there is nothing to reverse: already completed, already failed and flagged,
     * or already returned. `flagTransferForRefund` is the guard, and it is the same guard that makes
     * this whole function safe to call twice.
     */
    if (!flag?.flagged) return null;

    const done = await this.approveTransferRefund(transferId, SYSTEM_REVERSAL_ACTOR);

    if (done) return { returned: done.refunded };

    /*
     * The flag committed and the return did not — a lost race, or the unique index refusing a
     * second credit for a transfer that already had one. Either way the transfer is now sitting in
     * the admin queue with its reason attached, which is a recoverable state and the one the caller
     * needs to be able to distinguish, because it is the case where a human still has to act.
     */
    console.error(
      `[TransferReversal] transfer ${transferId} was flagged for automatic return but the credit ` +
        `did not apply. It is in the admin refund queue. Reason recorded: ${reason}`,
    );
    return { queuedForAdmin: true };
  }

  // Admin-approved refund. ONLY this path credits the wallet, and only once.
  // Guarded so a transfer whose refund is not REQUESTED (e.g. already REFUNDED or
  // REJECTED) is left untouched — this prevents any double credit.
  async approveTransferRefund(transferId: number, adminId: string): Promise<{ refunded: number } | null> {
    /*
     * ── The database's refusal is an ANSWER, not a fault ────────────────────────
     *
     * The insert now carries `XFER-REFUND-<id>` against a unique index, so a second credit for one
     * transfer raises 23505 and the whole transaction rolls back — the wallet UPDATE and the
     * `refund_status` change with it. Nothing is half-applied.
     *
     * Caught OUT HERE rather than inside the callback on purpose: once Postgres rejects a statement
     * the transaction is aborted and no further work can be done on it, so a `catch` inside would
     * have nothing valid to do. It returns `null`, which is the same answer the `refund_status`
     * guard already gives for "this transfer is not awaiting a refund" — and the route turns it
     * into a 409 rather than a 500. That distinction matters: a correctly-prevented double refund
     * is the system working, and reporting it as a server error is how a working safeguard gets
     * mistaken for a bug and "fixed". This is the same reading `isDuplicateRefund` documents for
     * the bill path.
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
   * Does the work, then notifies the customer once the transaction has committed.
   *
   * The DB transaction returns `creditId` and `userId` alongside the amount — they exist only to
   * key the notification and to address it — and this function narrows back to `{ refunded }` so
   * the route's contract is unchanged. Neither belongs in an API response.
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
       * ── APPROVER ≠ REQUESTER, checked INSIDE the transaction ─────────────────
       *
       * Enforced here rather than only in a route guard, and after the `FOR UPDATE` lock, so it
       * holds for every caller and cannot be raced. A middleware check protects one route; this
       * protects the operation. If a second refund route is added later, or a script calls this
       * directly, the rule still applies — which is the whole difference between an authorisation
       * check and a UI convention.
       *
       * `refundRequestedBy === null` is system-initiated and is NOT a self-approval: the
       * reconciler, the transfer route and the reversal webhook have no human to separate from,
       * and refusing them would strand every automatically-detected failed transfer with nobody
       * able to release it. The rule bites exactly when a person asked.
       *
       * Thrown rather than returned, so it cannot be confused with the `null` that means "not
       * awaiting approval". Those are different answers and deserve different status codes — 403
       * versus 409 — and a caller that conflated them would report a refused self-approval as
       * "already actioned", which is both wrong and unfalsifiable from the outside. The string
       * sentinel matches this file's existing convention (`CAP_EXCEEDED`,
       * `BANK_TRANSFER_REFUND_BLOCKED`).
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
       * Settle the original debit's statement line here too, not only where the
       * refund was flagged.
       *
       * Normally `flagTransferForRefund` has already done it — approval can only act
       * on a transfer it flagged. But a transfer flagged BEFORE that settlement
       * existed still has a `pending` line, and this is the only path it has left:
       * the transfer is no longer `pending`, so no reconciler or requery will look at
       * it again. Production has exactly one such row (transfer 3 / transactions 146,
       * ₦1,050), and approving its refund is the action that will close it.
       *
       * Guarded on `pending` and idempotent, so the normal case where the flag
       * already settled it is a no-op rather than a rewrite.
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

      // Credit the money back to the wallet (locked in the SAME transaction).
      await tx.execute(sql`SELECT id FROM wallets WHERE id = ${transfer.walletId} FOR UPDATE`);
      const [w] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} + ${total.toFixed(2)}::numeric` })
        .where(eq(wallets.id, transfer.walletId))
        .returning();
      if (!w) throw new Error("Wallet not found for refund");

      /*
       * The credit is LINKED back to its transfer, not merely described in a note.
       *
       * Before this the only connection between a refund and the transfer that caused it was the
       * prose in `note`. That made "no transfer is refunded twice" unanswerable structurally: an
       * attempt to check it by matching AMOUNT reported a double refund that had not happened,
       * because transfers 3 and 4 are both ₦1,050 on one wallet and each matched both credits. A
       * ±2-second window failed identically — the two refunds were 23 ms apart.
       *
       * `refund_transaction_id` is UNIQUE, so one credit cannot be claimed by two transfers, and
       * the invariant becomes a join instead of an inference.
       */
      const [credit] = await tx.insert(transactions).values({
        fromWalletId: null,
        toWalletId: transfer.walletId,
        amount: total.toFixed(2),
        type: "reversal",
        // `direction` is supplied by the `runningBalance(...)` spread below, which derives it from
        // the same CREDIT argument it uses to compute the snapshots — so the direction and the
        // arithmetic cannot disagree. Same convention as `debitWallet`.
        status: "completed",
        /*
         * Customer-facing, so it says nothing about HOW it was approved.
         *
         * This read "Refund (admin-approved) — transfer to X (Y) failed." Two problems, both
         * reported: "admin-approved" exposes internal operations wording on a receipt a customer
         * keeps and forwards, and it is now often untrue — `autoReverseFailedTransfer` returns most
         * of these automatically, with no admin involved. The note is written once and shown on the
         * transaction detail and the shared receipt, so it must read as the bank statement line it
         * is. Neutral on the mechanism, clear on the fact: the customer's transfer did not go
         * through and the money came back.
         */
        note: `Refund for your transfer to ${transfer.recipientAccountName} (${transfer.recipientAccountNumber}), which could not be completed.`,
        /*
         * The deterministic refund reference, backed by a unique index.
         *
         * This was NULL, which left "no transfer is refunded twice" as an application guarantee
         * only. See `transferRefundReference`: the insert now fails at the database if a credit for
         * this transfer already exists, whatever the caller believed about `refund_status`.
         */
        gatewayTransactionReference: transferRefundReference(transferId),
        /*
         * Snapshots via the shared helper, in exact kobo.
         *
         * This hand-rolled `(balanceAfter - total).toFixed(2)` in JS floats. Being precise about
         * what that was and was not: for a `numeric(10,2)` wallet balance it is NOT observably
         * wrong. `1000.30 - 0.20` really is `1000.0999999999999`, but `.toFixed(2)` rounds it back
         * to `1000.10`, and at this column's ceiling (~1e8) double spacing is ~1.5e-8 — orders of
         * magnitude below the 0.005 that would change a 2dp result. No production row is wrong
         * because of it, and claiming otherwise would be inventing a bug to justify a diff.
         *
         * It is changed for three real reasons instead:
         *   1. One audited implementation. `creditWallet` and `debitWallet` both use
         *      `runningBalance`; this was a fourth hand-rolled copy of money arithmetic, and the
         *      module docblock is explicit that paths which move money must use the helper.
         *   2. `toKobo` VALIDATES. It refuses a value carrying more than two decimal places rather
         *      than silently rounding it, so a malformed balance becomes a loud failure instead of
         *      a quiet adjustment.
         *   3. The direction and the arithmetic now come from the same argument, so they cannot
         *      disagree — the bug class where a row says CREDIT and subtracts.
         *
         * `w.balance` is the post-credit balance straight from the UPDATE, which is what the helper
         * expects.
         */
        ...runningBalance(w.balance, total.toFixed(2), "CREDIT"),
      }).returning();

      /*
       * A refund without its credit row is not a refund, so this is a hard failure.
       *
       * This was `if (credit) { ...link it... }` — silently skipping the link when the insert
       * returned nothing. `.returning()` on a successful single-row insert always yields a row, so
       * the branch was unreachable; but "unreachable" was doing real damage as a conditional,
       * because the state it tolerated is precisely the one P1 exists to make impossible: the wallet
       * credited, `refund_status` set to REFUNDED, and `refund_transaction_id` left NULL — an
       * unlinked credit, indistinguishable afterwards from a refund that was never recorded.
       *
       * Throwing rolls the whole thing back instead. Same reasoning, and same shape, as
       * `if (!w) throw new Error("Wallet not found for refund")` above.
       *
       * It also removes a nullable that had to be threaded out of this transaction and guarded
       * again outside it, on a path where no test could ever reach the null.
       */
      if (!credit) throw new Error("Refund credit row was not created");

      /*
       * Written in the SAME transaction as the credit. A follow-up UPDATE could fail after the
       * money had moved, leaving exactly the unlinked credit this column exists to prevent.
       */
      await tx
        .update(bankTransfers)
        .set({ refundTransactionId: credit.id })
        .where(eq(bankTransfers.id, transferId));

      return { refunded: total, creditId: credit.id, userId: transfer.userId };
    });

    /*
     * Nothing moved — the transfer was not awaiting approval, or the duplicate index rolled the
     * whole transaction back. There is no refund to announce.
     *
     * An early return rather than wrapping the notification in `if (result)`, so "no money moved
     * means no notification" is structural: there is no path from here to `notifyUser` that does
     * not have a committed credit behind it.
     */
    if (!result) return null;

    /*
     * ── TELL THE CUSTOMER, ONCE, AND ONLY AFTER THE MONEY IS BACK ─────────────
     *
     * There was no customer notification on a transfer refund at all. The money reappeared in the
     * balance and the only trace was a line in the statement, so a customer who had been told
     * "we are confirming this with the receiving bank" days earlier was never told the outcome —
     * they had to go looking. Every other money-moving path in this codebase notifies.
     *
     * AFTER the transaction commits, deliberately. Notifying inside it would announce a refund that
     * a later rollback could undo, and the rule this file follows everywhere is that a customer
     * hears about money only once the money has actually moved. The duplicate-refund rollback in
     * `approveTransferRefund` above is exactly that case: the credit insert raises 23505, the whole
     * transaction unwinds, and no notification is sent because this line is never reached.
     *
     * ## Why this can only fire once — the honest version
     *
     * NOT because of the dedupe key alone. `notifyUser` dedupes the PUSH row
     * (`onConflictDoNothing` on `push_outbox.dedupe_key`) but does NOT dedupe the in-app feed row,
     * so the key on its own would prevent a second push and still permit a second feed entry.
     *
     * What actually makes this once-per-refund is the layer above: the credit carries
     * `XFER-REFUND-<transferId>` against a unique index, so a transfer can only ever mint ONE
     * credit row, and a second approval either returns `null` at the `refund_status` guard or rolls
     * back at the index — both before this point. The dedupe key is defence in depth on the noisiest
     * channel, not the guarantee.
     *
     * Keyed on the CREDIT id rather than the transfer id for a reason that matters: a refund that
     * was rejected and later re-requested and approved is a genuinely different event, with a
     * different credit, and the customer should hear about it. Keying on the transfer would have
     * silently suppressed the second one.
     */
    try {
      /*
       * AWAITED, where ~40 other call sites use `void notifyUser(...)` as that module's docblock
       * prescribes. The deviation is deliberate and narrow.
       *
       * `void` exists there to protect provider webhooks: those callers are mid-request when a 500
       * would make the provider retry against a balance that had already moved. This call site has
       * none of that shape — the transaction is already committed, the caller is an admin pressing a
       * button, and the two inserts are local. What awaiting buys is that the notification is
       * observable: "the customer was told, exactly once, and not on a rejection" becomes a testable
       * claim rather than a race against a floating promise.
       *
       * The try/catch is what makes awaiting safe, and it is not ceremony. `notifyUser` is
       * documented not to throw and does catch both of its own writes — but `truncateForPush` runs
       * BEFORE those try blocks, so "documented not to throw" is not the same as "cannot". If
       * anything did escape, a committed refund would surface as a 500, the admin would press
       * approve again, and the second press would answer 409 "not awaiting approval" for money that
       * is already back. Logged loudly instead: a missed notification is recoverable, a refund the
       * operator believes failed is not.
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
        // The customer's money moved: this belongs on the transactions channel, not general notices.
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

  // Admin rejects the refund request — no money moves.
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
   * ── RECORD-ONLY reconciliation of a stuck 'pending' transfer ────────────────────────────
   *
   * For the one case the pending-transfer review queue cannot otherwise clear: a transfer that
   * genuinely FAILED and whose customer was ALREADY made whole by another route — a manual wallet
   * adjustment, an out-of-band credit — so no system refund ever touched this row and it is
   * stranded on `status = 'pending'` forever. The queue's membership is `status = 'pending'` and
   * nothing else, so such a row lingers with no automatic way out.
   *
   * This is a BOOKKEEPING correction, NOT a refund. It sets `status = 'failed'`,
   * `refundStatus = 'REFUNDED'`, and settles the original debit's statement line — and it
   * deliberately does NONE of the following: credit the wallet, insert a transaction, move the
   * ledger, or call a provider. `refundTransactionId` is left NULL on purpose, which is precisely
   * what distinguishes this from `approveTransferRefund` (the only path that credits, and which
   * always links a credit row). So there is no second-credit surface here at all: the function
   * contains no wallet write.
   *
   * Guarded to `status = 'pending'` under `FOR UPDATE`. A transfer that is already completed,
   * failed, refunded, or awaiting a refund decision is REFUSED — this can neither overwrite a
   * resolved record nor be used to retroactively "tidy away" a transfer that is genuinely still
   * in flight (those must go through requery / the refund flow). Idempotent: a second call sees a
   * non-pending row and is refused, so a double-submit changes nothing.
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
      // Only a stuck pending row can be reconciled this way. Anything else is refused rather
      // than overwritten, so a resolved or in-flight transfer cannot be silently rewritten.
      if (transfer.status !== "pending") {
        return { resolved: false, currentStatus: transfer.status };
      }
      const now = new Date();
      await tx
        .update(bankTransfers)
        .set({
          status: "failed",
          refundStatus: "REFUNDED",
          // Prefixed so the trail is unambiguous: NO PulsePay credit was issued by this action.
          refundReason: `Reconciled — already refunded elsewhere (record only, no wallet credit). ${reason}`,
          refundRequestedBy: adminId,
          refundRequestedAt: now,
          refundActionedBy: adminId,
          refundActionedAt: now,
          // refundTransactionId is deliberately left NULL — there is no credit to link, and its
          // absence is the marker that this was a manual reconciliation, not a system refund.
        })
        .where(eq(bankTransfers.id, transferId));
      // Settle the original debit's statement line, exactly as the flag path does — the transfer
      // failed, so a lingering 'pending' debit line is simply the wrong claim. Not a money movement.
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

  // ── Virtual Cards ──────────────────────────────────────────────────────────

  async getVirtualCards(userId: string): Promise<VirtualCard[]> {
    return await db.select().from(virtualCards).where(eq(virtualCards.userId, userId)).orderBy(desc(virtualCards.createdAt));
  }

  /**
   * Persist a newly issued card.
   *
   * The PAN arrives ALREADY ENCRYPTED (`fullCardNumberEncrypted`) — this layer
   * never sees or stores plaintext. There is deliberately no `cardCvv` parameter:
   * PCI DSS forbids retaining the verification value after authorisation, so it
   * is never written. Do not add it back.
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
     * The issuer that holds this card. Recorded at issuance and never changed.
     *
     * Without it the issuer is re-derived from `currency` on every later call, so
     * changing `PROVIDER_CARD_ISSUING_USD` would retroactively re-address every
     * existing USD card at the new provider — sending one issuer's card id to another,
     * taking a 404, and marking a perfectly live card FAILED. Callers should always
     * pass it; null is tolerated only for rows predating the column.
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

  // ── Vault Savings ──────────────────────────────────────────────────────────

  /**
   * The customer's vaults — the LIVE ones, plus any whose withdrawal still needs them.
   *
   * ## The bug this closes
   *
   * This used to return every row this customer had ever created, forever. A withdrawn vault is
   * only ever FLAGGED (`isBroken = true`, `savedAmount = "0.00"` — see `withdrawFromVault`);
   * nothing deletes or archives it, and settlement never touches `vault_savings` at all. So spent
   * vaults accumulated in the list permanently, each reading "₦0.00 of ₦20,000.00 · Closed" and
   * each opening to a dead screen with no actions.
   *
   * That is not merely untidy. The Services tab renders `…slice(0, 2)` of this list ordered by
   * `created_at`, so two long-dead vaults could occupy both visible slots and hide a vault the
   * customer is actually saving into.
   *
   * ## Why they are hidden rather than DELETEd
   *
   * `vault_payouts.vault_id` is a foreign key onto `vault_savings.id` with no `ON DELETE` clause,
   * and a settled withdrawal keeps that reference for good — it is the audit trail of real money
   * reaching a wallet. So a hard delete would either violate the constraint or require destroying
   * the payout row, and deleting the record of a completed money movement is not something a
   * payments system gets to do for tidiness. `vaultName` is already denormalised onto the payout,
   * so the customer's withdrawal history still reads correctly with the vault row hidden.
   *
   * ## What stays visible, and why each one matters
   *
   * A broken vault is hidden ONLY when its money has definitively arrived. Two states are
   * deliberately kept on screen:
   *
   *   `pending` — the hold is still running. This row is how the customer reaches
   *               "Cancel withdrawal"; hiding it would remove the cancellation window from the
   *               UI, which is the entire point of the hold.
   *   `failed`  — settlement gave up. The money is in neither the vault nor the wallet, and a
   *               vault that quietly vanished in that state would hide a stranded balance. It
   *               must stay where somebody will notice it.
   *
   * Legacy rows from before `vault_payouts` existed (instant withdrawals, no payout row at all)
   * have no pending or failed payout, so they are correctly hidden too.
   */
  async getVaultSavings(userId: string): Promise<VaultSaving[]> {
    return await db
      .select()
      .from(vaultSavings)
      .where(
        and(
          eq(vaultSavings.userId, userId),
          or(
            // Still live — never hidden, whatever its payout history says.
            eq(vaultSavings.isBroken, false),
            /*
             * Broken, but a withdrawal still needs this row on screen. Correlated on `vaultId`
             * AND `userId`: the outer scope already restricts the user, and repeating it here
             * keeps the subquery from depending on that for its own correctness.
             */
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
      /*
       * Zero, because a Vault pays no interest and nothing in the product ever accrues or credits
       * this column. It was "7.00", which no customer could ever be paid — there is no accrual job
       * and no ledger entry for it — and Fin read it and quoted 7% a year to customers.
       */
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
    // Auto-complete if target reached
    if (parseFloat(vault.savedAmount) >= parseFloat(vault.targetAmount)) {
      const [completed] = await db.update(vaultSavings).set({ isCompleted: true }).where(eq(vaultSavings.id, vaultId)).returning();
      return completed;
    }
    return vault;
  }

  /**
   * Request a vault withdrawal. Takes the money OUT of the vault; does NOT credit the wallet.
   *
   * ## What changed and why
   *
   * This used to claim the vault and credit the wallet in the same transaction, so a withdrawal
   * was instantaneous and therefore irreversible. The first the customer knew of one was the
   * balance, and by then the money was spendable and gone — a stolen unlocked phone could empty
   * every vault on the account with nothing to stop it and no interval in which to intervene.
   *
   * It now writes a `pending` row in `vault_payouts` with an `available_at` thirty minutes out.
   * Settlement (`vault/settle.ts`) credits it when that time arrives; until then the customer or
   * support can cancel and the principal goes back. The delay is incidental; the cancellable
   * window is the whole point.
   *
   * ## What this means for the money in between
   *
   * The vault reads ₦0.00 and no wallet balance has changed, so for up to thirty minutes the
   * customer's total is understated by the payout. That is deliberate: it is honest about the
   * money being in transit, and the alternative — credit now, claw back on cancellation — means
   * a wallet balance that can fall without the customer having spent anything.
   *
   * NOTHING is written to the ledger here, and no revenue is booked. A cancelled payout must
   * never have produced a credit or a fee, and it cannot have, because those rows are written at
   * settlement. See `vault/settle.ts`.
   */
  async withdrawFromVault(
    vaultId: number,
    userId: string,
  ): Promise<{ vault: VaultSaving; penalty: number; payout: number; payoutRecord: VaultPayout }> {
    /* Captured inside the transaction and read after it commits, so the customer is told only about a
     * cancellation that actually happened. */
    let stoppedSchedules = 0;
    // ONE transaction: claim the vault and record what was taken. If the payout row cannot be
    // written the claim rolls back and the vault is left exactly as it was.
    const result = await db.transaction(async (tx) => {
      /*
       * Atomically CLAIM the withdrawal, scoped to the owner — succeeds at most once.
       *
       * `savedAmount` is zeroed HERE, in the same statement as the claim.
       *
       * It was not, and that was a real bug: the row kept its pre-withdrawal figure for ever,
       * so a customer who emptied a ₦1,000 vault still saw "₦1,000.00 of ₦5,000.00 — 20%"
       * while the money sat in their wallet. `saved_amount` is a STORED column — nothing
       * derives it from a ledger — so every reader believed it. The web app happened to hide
       * the symptom by filtering `isBroken` rows out of its totals, which is why this only
       * showed on mobile; it was never corrected, only concealed.
       *
       * It also mattered beyond display: `fin/goals.ts` and the Fin health summary sum
       * `saved_amount` for vaults `WHERE is_completed = false` WITHOUT excluding broken ones,
       * so every withdrawn vault permanently inflated the advice the customer was given about
       * their own savings.
       *
       * `RETURNING *` now returns the zeroed row, so the response the client renders is already
       * correct and no refetch is required to make it so. The pre-withdrawal principal is
       * captured from `beforeClaim` below for the payout quote — and, now that settlement is
       * deferred, the `vault_payouts` row is the ONLY surviving record of it, which is why that
       * insert is in this same transaction rather than after it.
       */
      const [beforeClaim] = await tx
        .select({ savedAmount: vaultSavings.savedAmount, isLocked: vaultSavings.isLocked, lockUntil: vaultSavings.lockUntil })
        .from(vaultSavings)
        .where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.userId, userId), eq(vaultSavings.isBroken, false)))
        .for("update")
        .limit(1);
      if (!beforeClaim) throw new Error("Vault not found or already withdrawn");

      /*
       * ── AN EMPTY VAULT CANNOT BE WITHDRAWN FROM ─────────────────────────────
       *
       * Reported: *"how can someone withdraw 0 naira? How is that even possible?"* It was
       * possible because nothing anywhere checked. The route reads no amount (a withdrawal is
       * always the whole principal), `quoteVaultBreak` honestly returns `payout: 0` for an empty
       * vault, and the mobile confirm button was gated only on whether a quote had ARRIVED —
       * never on its value. So a ₦0.00 withdrawal was accepted, and it was not a no-op:
       *
       *   · `is_broken` was set, which retires a vault the customer had not finished with;
       *   · a real `pending` row went into `vault_payouts`;
       *   · the customer was emailed about a withdrawal of nothing;
       *   · the vault sat in "Withdrawing" for thirty minutes with a Cancel button;
       *   · auto-fund schedules on that vault were deactivated as `vault_cancelled`;
       *   · and `vault/settle.ts` then short-circuited on `gross <= 0`, so it settled as
       *     `credited` having moved no money at all.
       *
       * A withdrawal that closes a vault, cancels its funding schedule and sends a receipt while
       * transferring nothing is not a harmless no-op — it is a state change dressed up as a
       * money movement, and the ledger has no record explaining it.
       *
       * Checked HERE, before the claim, so a refusal mutates nothing. It is inside the same
       * transaction and reads the `FOR UPDATE` row, so it cannot race a concurrent deposit: a
       * deposit that commits first is visible to this read, and one that has not committed
       * cannot until this transaction ends.
       *
       * `<= 0` rather than `=== 0`: `saved_amount` is `numeric` arriving as a string, so this
       * also refuses a negative — which should be impossible and must not be paid out if a bug
       * ever makes it possible.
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
          // The vault no longer holds anything. See the note above.
          savedAmount: "0.00",
        })
        .where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.userId, userId), eq(vaultSavings.isBroken, false)))
        .returning();
      if (!updated) throw new Error("Vault not found or already withdrawn");

      /*
       * Quoted from the figure the vault held BEFORE the claim, read under `FOR UPDATE` above,
       * by the same pure function the /withdraw-preview endpoint uses — so the figure the
       * customer confirmed cannot differ from the figure that settles.
       *
       * `updated.savedAmount` is now "0.00" — reading the quote from it would record a payout of
       * nothing and charge no penalty, silently swallowing the customer's principal with no
       * other copy of it left anywhere. This is the one place the zeroing above could have gone
       * catastrophically wrong, so the pre-claim read and the quote are deliberately adjacent.
       */
      const quote = quoteVaultBreak({
        savedAmount: beforeClaim.savedAmount,
        isLocked: beforeClaim.isLocked,
        lockUntil: beforeClaim.lockUntil,
      });
      const { saved, penalty, payout } = quote;

      // Resolve the owner's wallet inside the same tx (create if missing) so the payout row can
      // name the wallet it will land in. Settlement must not have to guess.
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
       * ── A CLOSED VAULT MUST NOT KEEP A LIVE FUNDING SCHEDULE ────────────────
       *
       * In the SAME transaction as the claim, so the two cannot disagree. A vault closed with an
       * active auto-fund schedule is the state the requirement exists to forbid.
       *
       * This is not what makes the guarantee true — `runOneOccurrence` re-reads `isBroken` under a
       * row lock before it debits anything, so a queued occurrence for a cancelled vault is refused
       * even if this line were missing. What this does is stop the system LYING: without it the
       * customer sees a next funding date on a vault that no longer exists, and the worker
       * re-decides the same skip every cadence for ever.
       *
       * Paused schedules are stopped too — see `deactivateSchedulesForVault`.
       */
      stoppedSchedules = await deactivateSchedulesForVault(tx, vaultId, "vault_cancelled");

      return { vault: updated, penalty, payout, payoutRecord };
    });

    /*
     * ── AND TELL THEM THE AUTOMATIC SAVING STOPPED ──────────────────────────────
     *
     * Reported as "my vault auto save canceled". This was silent on every channel: the deactivation
     * writes no occurrence row and returns no outcome, so `autoFundNotify` could never see it, and the
     * vault screen filters cancelled schedules out — so it did not look stopped, it looked as though a
     * schedule had never existed.
     *
     * The withdrawal confirmation is not a substitute. It names an amount and a wallet; nobody reads
     * it and concludes their monthly saving has ended.
     *
     * After the commit, and `void`: a notification queue must never be able to fail a settled
     * withdrawal. See `notifySchedulesStopped`.
     */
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
   * ## The report
   *
   * *"I created a vault by mistake and now I can't see where to cancel it."* They were right that
   * there was nowhere: no close endpoint, no delete endpoint, no archive column, and no control in
   * either app. `vault_savings` has three booleans and no status, and the ONLY way a vault left
   * the list was a withdrawal that settled. So the sole route out of a mistake was to withdraw
   * ₦0.00 from it — which is the other half of this same report, and which is now correctly
   * refused. Fixing that one without adding this would have left the customer with a vault they
   * could neither use nor remove.
   *
   * ## Why closing is restricted to an EMPTY vault
   *
   * This is the whole design, not a limitation of it. An empty vault holds no money, so closing
   * one moves no money: there is no payout, no penalty to quote, no thirty-minute hold to honour,
   * no ledger row to write and no wallet to credit. That makes this a pure lifecycle operation,
   * and it is why it needs no PIN and cannot be a money bug.
   *
   * A FUNDED vault must still go through `withdrawFromVault`, with its penalty quote, its hold
   * and its cancellation window. Adding a "close and pay out" shortcut would create a second
   * money-moving path out of a vault — and, worse, one that bypasses the hold the withdrawal
   * path exists to impose. The customer-facing answer for a funded vault is "withdraw first",
   * which already works.
   *
   * ## Why the emptiness test is part of the UPDATE
   *
   * `saved_amount = '0.00'` is in the WHERE clause rather than checked in a preceding SELECT.
   * Read-then-write would leave a window in which a deposit — or an auto-fund occurrence, which
   * runs on a worker and answers to nobody's UI — lands between the check and the write, and the
   * vault would be closed with money in it, hidden from the list and unreachable by any endpoint.
   * As a compare-and-set the database decides, and a lost race simply updates no rows.
   *
   * ## Why `is_broken` rather than a new column
   *
   * `autoFund.ts` already states the schema's own convention: *"vault_savings has no status
   * column — closure is isBroken"*, and `getVaultSavings` hides `is_broken` rows that have no
   * outstanding payout. So this reuses the existing meaning of "this vault is finished" and the
   * vault disappears from the list immediately, with no migration and no second notion of closed
   * for other readers to disagree about.
   *
   * It does conflate two histories under one flag, so the distinction is worth stating: a vault
   * broken by a withdrawal has a `vault_payouts` row recording the principal, and one closed here
   * has none and never held anything. `is_broken = true AND NOT EXISTS (payout)` is precisely
   * "closed while empty", so the two remain distinguishable in the data.
   *
   * The row is retained rather than DELETEd — `vault_payouts.vault_id` references it with no
   * `ON DELETE`, and a vault the customer once created is history worth keeping.
   *
   * ## Lock is irrelevant here, deliberately
   *
   * The vault in the report showed a "Locked" badge, and a lock is a PRICING signal — it sets
   * the early-break penalty on a withdrawal. A penalty is a percentage of the principal, and the
   * principal is zero, so there is nothing for the lock to govern. Refusing to close an empty
   * locked vault would trap a customer for up to a year over a typo.
   */
  async closeEmptyVault(vaultId: number, userId: string): Promise<VaultSaving> {
    /* Read after the commit, so only a cancellation that actually happened is announced. */
    let stoppedSchedules = 0;
    const result = await db.transaction(async (tx) => {
      /*
       * A pending payout blocks the close, and this is not a formality.
       *
       * `cancelVaultPayout` restores a payout's principal by writing it back into `saved_amount`
       * and clearing `is_broken`. If a vault were closed while a payout was still cancellable,
       * that cancellation would resurrect a closed vault and put money into it. Refusing here
       * keeps the two lifecycle paths from ever overlapping.
       *
       * In practice a vault with a pending payout is not empty either — but that is a
       * consequence of today's withdrawal rules, and this guard must not depend on them.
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
            // The compare-and-set. See the docblock: this is what makes the guarantee true.
            eq(vaultSavings.savedAmount, "0.00"),
          ),
        )
        .returning();

      if (!closed) {
        /*
         * Zero rows means one of: no such vault, not this customer's, already closed, or NOT
         * EMPTY. They are separated here only as far as is safe — the balance is re-read to tell
         * the customer the actionable thing ("withdraw first") without confirming the existence
         * of a vault that may belong to somebody else. The ownership predicate is on this read
         * too, so a stranger's vault still answers "not found".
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

      /*
       * The schedule must go with the vault, for the same reason the withdrawal path deactivates
       * it: a closed vault carrying a live auto-fund schedule is the state that requirement
       * forbids. Without this the customer would keep seeing a next funding date for a vault that
       * no longer exists, and the worker would re-decide the same skip every cadence for ever.
       *
       * Same transaction as the close, so the two cannot disagree.
       */
      stoppedSchedules = await deactivateSchedulesForVault(tx, vaultId, "vault_cancelled");

      return closed;
    });

    /*
     * Same reasoning as the withdrawal path: cancelling somebody's automatic saving is a change to
     * their financial habits, not a detail of another operation, so it is told. Closing an empty vault
     * moves no money and therefore sends no other message at all — without this the customer would get
     * nothing whatsoever.
     */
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
   * ## Why this restores rather than refunds
   *
   * Nothing has been credited, so there is nothing to take back — cancellation is purely a
   * matter of undoing the vault claim. `gross_amount` is written back into `saved_amount`
   * because it IS the pre-withdrawal principal (the claim zeroed the column, so this row is the
   * only record of it), and `is_broken` is cleared so the vault is usable again.
   *
   * `is_completed` is RECOMPUTED from the restored balance against the target rather than being
   * remembered from before. That is the same rule `depositToVault` applies, so a restored vault
   * cannot end up in a state a deposit could not have produced — and storing a fourth boolean
   * purely to replay it would be one more thing able to disagree with the money.
   *
   * ## Why the window is compared against `available_at`
   *
   * Not "within thirty minutes of the request". The two differ when settlement is late, and in
   * that gap the money has NOT moved, so the customer must still be able to stop it. Closing
   * the window on request time would let a fraudulent withdrawal through precisely BECAUSE our
   * own job was slow. See `vault/payoutPolicy.ts`.
   *
   * `cancelledBy` records who did it — 'customer', or 'admin:<id>' — because a disputed
   * cancellation is exactly the case where that matters.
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
      /*
       * Owner scoping is in the QUERY, not a check after the fetch, so somebody else's payout is
       * indistinguishable from one that does not exist and no id can be probed.
       */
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

      // CLAIM the cancellation. Conditional on `pending`, so it succeeds at most once and cannot
      // race the settlement pass — whichever transaction commits first wins and the other's
      // claim matches nothing.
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
          // Recomputed, not remembered — see the note above.
          isCompleted: sql`${vaultSavings.targetAmount} > 0 AND ${cancelled.grossAmount}::numeric >= ${vaultSavings.targetAmount}`,
        })
        .where(eq(vaultSavings.id, cancelled.vaultId))
        .returning();
      if (!restored) throw new Error("Vault not found");

      /*
       * The vault is back, so give the customer their funding schedule back with it — otherwise an
       * auto-fund setup is collateral damage of a withdrawal they changed their mind about within
       * thirty minutes, and they have to rebuild it from memory.
       *
       * Restored PAUSED rather than active, deliberately. See `reinstateSchedulesForVault`: resuming
       * automatic debits on an inference, at the exact moment a customer is reversing a decision
       * about their money, would be the system choosing to spend for them.
       */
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
    // Claim + credit in ONE transaction. The original tx is only marked refunded if
    // the wallet credit also succeeds, so a partial failure can never strand money.
    try {
      return await this.refundTransactionInner(txId);
    } catch (err) {
      /*
       * The `uniq_bill_refund_ref` index refused a SECOND `REFUND-<txId>` credit, so this
       * transaction has already been refunded. That is success for the caller, not an error —
       * the same reading `isDuplicateRefund` applies on the bill path. Returning null (the
       * established "nothing to refund" signal) keeps the contract identical to the
       * application-level guard above, so no caller has to learn a new outcome.
       *
       * Deliberately narrow: ONLY a unique violation is swallowed. Any other failure must
       * still surface, because mistaking a real error for "already done" would silently lose
       * a customer's refund.
       */
      if (isUniqueViolation(err)) return null;
      throw err;
    }
  }

  private async refundTransactionInner(txId: number): Promise<{ refundTransaction: Transaction; amount: string } | null> {
    return await db.transaction(async (tx) => {
      // Lock the original transaction row to serialize concurrent refunds
      await tx.execute(sql`SELECT id FROM transactions WHERE id = ${txId} FOR UPDATE`);
      const [orig] = await tx.select().from(transactions).where(eq(transactions.id, txId));
      if (!orig) throw new Error("Transaction not found");
      if (!orig.fromWalletId) throw new Error("No wallet to refund to");
      // Single source of truth: a bank transfer's money can ONLY be returned through the
      // transfer refund-approval flow (flagTransferForRefund → approveTransferRefund).
      // Refunding its wallet-history row here would double-credit. Block it.
      if (orig.type === "bank_transfer") throw new Error("BANK_TRANSFER_REFUND_BLOCKED");
      /*
       * Application-level idempotency: a failed/already-refunded transaction cannot be
       * refunded again. This is the FIRST of two guards, and deliberately not the only one —
       * it is a status/note heuristic, and a heuristic is not an invariant. The
       * database-enforced guarantee is the `REFUND-<txId>` reference on the credit row below.
       */
      if (orig.status === "failed" || (orig.note ?? "").includes("[Refunded]")) return null;

      const amt = parseFloat(orig.amount);

      // Mark the original as refunded
      await tx
        .update(transactions)
        .set({ status: "failed", note: (orig.note || "") + " [Refunded]" })
        .where(eq(transactions.id, txId));

      // Lock + credit the destination wallet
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
           * ── THE DATABASE-ENFORCED EXACTLY-ONCE GUARANTEE ─────────────────────
           *
           * `REFUND-<txId>` brings this credit under the EXISTING partial unique index
           * `uniq_bill_refund_ref`:
           *
           *   CREATE UNIQUE INDEX uniq_bill_refund_ref ON transactions
           *     (gateway_transaction_reference) WHERE gateway_transaction_reference LIKE 'REFUND-%'
           *
           * (see migrate_provider_rename.ts). Until now this path was the ONE refund route
           * with no such reference: it inserts the credit row directly rather than through
           * `storage.creditWallet` — which is what sets this column from its `gatewayReference`
           * option — so exactly-once rested entirely on the row lock plus the "[Refunded]"
           * note substring above. The lock does serialise two callers on the SAME txId, so this
           * was not trivially exploitable, but a note-string heuristic is not an invariant:
           * anything that rewrote or truncated the note, or a second code path that credited
           * without taking the same lock, would have double-credited a customer.
           *
           * Now the invariant lives where invariants belong. A second refund of the same
           * transaction raises SQLSTATE 23505 and is treated as "already refunded" by the
           * caller below — the same technique, the same index, and the same reference format
           * the bill-refund path has always used. No new migration and no new refund
           * architecture: the constraint already existed, this path simply was not using it.
           */
          gatewayTransactionReference: `REFUND-${txId}`,
          ...runningBalance(updatedWallet.balance, amt.toFixed(2), "CREDIT"),
        })
        .returning();

      return { refundTransaction: refundRec, amount: amt.toFixed(2) };
    });
  }

  // ── Platform Revenue ───────────────────────────────────────────────────────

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

  // ── Admin ──────────────────────────────────────────────────────────────────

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
   * Active banners, optionally for one surface.
   *
   * `placement` is optional rather than required so the existing callers — the
   * admin list and the legacy single-banner route — keep behaving identically. A
   * required argument would have made every one of them declare a surface they
   * never had an opinion about.
   *
   * When a placement IS given, rows are matched on it. There is no "or null"
   * clause because the column is NOT NULL with a `home` default, so every
   * pre-existing banner already answers the question.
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
      // Defaults to the dashboard, matching every banner that existed before
      // placements were a thing.
      placement: data.placement === "support" ? "support" : "home",
      /*
       * How the tap resolves, and where to. `url` is the default for the same reason the column's is:
       * every banner that predates these fields is an external `cta_url`, so anything else would have
       * made the existing ones unclickable. The destination is only meaningful for a `screen` banner
       * and is stored null otherwise, so switching a banner's type cannot leave a stale target behind
       * to be resurrected later. The route validates both before calling this.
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
   * Activate one banner, deactivating its rivals.
   *
   * ⚠ SCOPED TO THE BANNER'S OWN PLACEMENT. This used to be an unqualified
   * `UPDATE app_banners SET is_active = false` across the whole table, which was
   * correct when every banner was a dashboard promo and only one could show.
   *
   * With placements that behaviour becomes a bug: activating a Support Centre
   * notice would silently switch off the home carousel, and an operator posting a
   * security tip would take marketing's promo down without being told. The two
   * surfaces are independent, so the deactivation has to be too.
   *
   * `id === 0` still means "deactivate everything", and that case is deliberately
   * left global — it is the admin "clear all banners" action, and narrowing it
   * would make the button quietly not do what it says.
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
   *
   * Exists because both clients were fetching the fifty-row list and counting in
   * JavaScript to render a badge — web on a 30-second interval, on every authenticated
   * page. `COUNT(*)` with the `(user_id, created_at DESC)` index is an index-only scan:
   * it never touches a notification body.
   */
  async getUnreadNotificationCount(userId: string): Promise<number> {
    const [row] = await db
      .select({ count: sql<number>`cast(count(*) as int)` })
      .from(notifications)
      .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)));
    return row?.count ?? 0;
  }

  async getNotifications(userId: string, limit?: number): Promise<Notification[]> {
    // Capped, and defaulted to the previous fixed 50 so no caller changes behaviour by
    // omitting it. A client that only renders a few asks for a few.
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
   * `ON CONFLICT (token)` reassigns rather than inserting a second row, and that is the
   * point of the constraint being on the token alone. An Expo token identifies one app
   * install: sign user A out and user B in on the same handset and Expo issues the SAME
   * token. Keyed per user, A's row would survive and B's phone would receive A's
   * transaction alerts.
   *
   * `disabled_at` is cleared on re-registration — a device that comes back with a token
   * we had written off is reachable again, and the fresh registration is the evidence.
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
   *
   * A push token is registered per handset. When a customer signs out, the app deletes it — but
   * only if it is online at that moment. If not, the previous account's transaction alerts
   * (amounts, names, balances) kept arriving on a phone that now belonged to a different signed-in
   * customer, until that customer's app happened to re-register the same token. Every sign-in now
   * retires the other accounts' registrations for its device id; the new account re-registers its
   * own as usual. Returns how many rows were retired.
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
   * Mark a token unreachable, keyed by the token alone.
   *
   * No user id: the caller is a delivery receipt from Expo, which knows the token and
   * nothing else. The method this replaces took a user id it did not have and was
   * called as `deletePushSubscription("", endpoint)`, so its `WHERE user_id = ''` never
   * matched and dead subscriptions were never removed.
   */
  async disablePushDevice(token: string, reason: string): Promise<void> {
    await db.execute(sql`
      UPDATE push_devices
      SET disabled_at = now(), disabled_reason = ${reason.slice(0, 48)}
      WHERE token = ${token} AND disabled_at IS NULL
    `);
  }

  /**
   * Remove a device outright, on sign-out.
   *
   * Deleted rather than disabled: this is the customer saying "not this device any
   * more", not Expo reporting it unreachable, and the row should not linger for the
   * next person who signs in on the same handset. Scoped by user id so one account
   * cannot unregister another's device.
   */
  async deletePushDevice(userId: string, token: string): Promise<void> {
    await db.execute(sql`
      DELETE FROM push_devices WHERE user_id = ${userId} AND token = ${token}
    `);
  }

  /**
   * Headline dashboard counters.
   *
   * Three of these were previously unreliable:
   *
   *   totalVolume was SUM(amount) across the whole transactions table. That adds
   *   debits to credits, includes failed and refunded rows as if they had settled,
   *   and double-counts every internal transfer (which is written as two rows). It
   *   is now settled money leaving the platform, excluding internal transfers,
   *   which is a figure with a definition.
   *
   *   totalSupportMessages counted `support_messages` — the table the unified case
   *   system replaced. The dashboard was reporting a count from a table nothing
   *   writes any more. It now counts support_tickets.
   *
   *   totalRevenue was gross fees presented as revenue. It now reports net margin,
   *   with gross alongside it so the difference is visible.
   *
   * GET /api/admin/financial-position is the full breakdown; this stays small
   * because it backs a header strip.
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
    // Query builder, not db.execute: db.execute returns a driver result object
    // rather than an array, so destructuring it yields undefined and the count
    // would have silently reported 0 — the same class of quietly-wrong number this
    // change exists to remove.
    const [ticketCount] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(supportTickets);
    const [revTotal] = await db
      .select({
        gross: sql<string>`coalesce(sum(${platformRevenue.amount}), 0)`,
        net: sql<string>`coalesce(sum(coalesce(${platformRevenue.netMargin}, ${platformRevenue.amount})), 0)`,
      })
      .from(platformRevenue);
    // Customer money held. A liability, surfaced here because it is the single most
    // important figure for a payment business and was absent entirely.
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

  // ── QR code acceptance ─────────────────────────────────────────────────────

  async getQrMerchantByUser(userId: string): Promise<QrMerchant | undefined> {
    const [row] = await db.select().from(qrMerchants).where(eq(qrMerchants.userId, userId)).limit(1);
    return row;
  }

  /**
   * Record the merchant 9PSB just created for us.
   *
   * `onConflictDoNothing` on user_id, then re-read, rather than insert-or-throw.
   * Two registrations racing means 9PSB created two merchants; the second
   * merchantNo is then orphaned at their end, which is untidy but harmless — the
   * damage worth preventing is OUR row being ambiguous about which identity is
   * authoritative. So the first write wins and the caller is handed the winner,
   * not an error, because by this point the provider call has already succeeded
   * and throwing would strand a real merchantNo with nowhere to live.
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
      // Only reachable if the unique collision was on merchant_no belonging to a
      // DIFFERENT user — i.e. 9PSB reissued an identifier already on our books.
      // That is a genuine integrity problem and must not be papered over.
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
   * The QR counterpart of `describeAccountOwner`, and it refuses in the same
   * direction: `LIMIT 2` so that an impossible duplicate is detected rather than
   * silently resolved to whichever row sorted first. The unique index should make
   * two rows unreachable — this is here because "should be unreachable" is not a
   * reason to pay the wrong person if it ever is.
   *
   * Returns a reason rather than null-with-no-explanation so the caller can tell
   * "not one of ours" (a foreign NIBSS code, refuse politely) apart from
   * "disabled" (ours, deliberately switched off) apart from "ambiguous" (a bug).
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
    /** Naira. null means "payer chooses" — deliberately not 0. */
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
