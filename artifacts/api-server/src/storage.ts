import { db } from "./db";
import { runningBalance, toKobo, subKobo, koboToNumber } from "./money";
import { assertSpendWithinLimits } from "./limits";
import { quoteVaultBreak, penaltyNote } from "./vault/policy";
import { processSubscriptionQueue } from "./subscriptions/engine";
import {
  supportTickets,
  wallets,
  transactions,
  subscriptions,
  supportMessages,
  virtualAccounts,
  bankTransfers,
  virtualCards,
  vaultSavings,
  platformRevenue,
  bankControls,
  appBanners,
  adminAuditTrails,
  notifications,
  type Wallet,
  type Transaction,
  type Subscription,
  type VirtualAccount,
  type BankTransfer,
  type VirtualCard,
  type VaultSaving,
  type SupportMessage,
  type BankControl,
  type AppBanner,
  type AdminAuditTrail,
  type Notification,
  type InsertTransaction,
  type InsertSubscription,
  type InsertSupportMessage,
} from "@workspace/db";
import { eq, ne, desc, sql, or, and, lt, lte, gte } from "drizzle-orm";
import { users, VIRTUAL_ACCOUNT_PROVIDER_PSB } from "@workspace/db";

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
  debitWallet(walletId: number, amount: number, note: string, type?: string, opts?: { gatewayReference?: string; enforceLimitsForUserId?: string }): Promise<{ wallet: Wallet; transaction: Transaction }>;
  creditWallet(walletId: number, amount: number, note: string, type?: string, opts?: { gatewayReference?: string; capLimit?: number; tx?: DbTransaction }): Promise<{ wallet: Wallet; transaction: Transaction }>;
  searchUsers(query: string): Promise<{ id: string; email: string | null; firstName: string | null; lastName: string | null; profileImageUrl: string | null }[]>;

  // Transactions
  createTransaction(transaction: InsertTransaction): Promise<Transaction>;
  getTransactions(walletId: number): Promise<Transaction[]>;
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
  createVirtualAccount(params: {
    userId: string;
    accountReference: string;
    accountName: string;
    accountNumber: string;
    bankName: string;
    bankCode?: string;
    allAccounts?: string;
    contractCode?: string;
  }): Promise<VirtualAccount>;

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

  // Virtual Cards (Allawee)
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
  getActiveBanners(): Promise<AppBanner[]>;
  createBanner(data: { title: string; message: string; bgColor?: string; textColor?: string; imageUrl?: string; ctaText?: string; ctaUrl?: string; createdBy?: string }): Promise<AppBanner>;
  updateBanner(id: number, data: Partial<AppBanner>): Promise<AppBanner>;
  deleteBanner(id: number): Promise<void>;
  setActiveBanner(id: number): Promise<void>;

  // Audit Trails
  createAuditTrail(data: { adminId: string; adminEmail?: string; action: string; targetType?: string; targetId?: string; details?: string; ipAddress?: string }): Promise<AdminAuditTrail>;
  getAuditTrails(limit?: number): Promise<AdminAuditTrail[]>;

  // Notifications
  getNotifications(userId: string): Promise<Notification[]>;
  markNotificationRead(id: number, userId: string): Promise<void>;
  markAllNotificationsRead(userId: string): Promise<void>;
  createNotification(params: { userId: string; title: string; body: string; type?: string }): Promise<Notification>;

  // Push devices (Expo). Sending lives in notifications/worker.ts.
  savePushDevice(params: { userId: string; token: string; platform: string; deviceId?: string | null }): Promise<void>;
  getLivePushTokens(userId: string): Promise<{ token: string; platform: string }[]>;
  disablePushDevice(token: string, reason: string): Promise<void>;
  deletePushDevice(userId: string, token: string): Promise<void>;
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
    opts?: { gatewayReference?: string; enforceLimitsForUserId?: string },
  ): Promise<{ wallet: Wallet; transaction: Transaction }> {
    if (amount <= 0) throw new Error("Debit amount must be greater than zero");
    return await db.transaction(async (tx) => {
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
      }
      // Lock the row to prevent race conditions / double-spend
      await tx.execute(sql`SELECT id FROM wallets WHERE id = ${walletId} FOR UPDATE`);
      const [updated] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} - ${amount.toFixed(2)}::numeric` })
        .where(sql`${wallets.id} = ${walletId} AND ${wallets.balance} >= ${amount.toFixed(2)}::numeric`)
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
    });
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
    if (amount <= 0) throw new Error("Credit amount must be greater than zero");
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
      return { wallet: updated, transaction: record };
    };
    return opts?.tx ? await run(opts.tx) : await db.transaction(run);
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

  async getTransactions(walletId: number): Promise<Transaction[]> {
    const results = await db.select({ transaction: transactions }).from(transactions)
      .where(DatabaseStorage.walletStatementScope(walletId))
      .orderBy(desc(transactions.createdAt));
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

  async cancelSubscription(id: number, walletId: number): Promise<boolean> {
    const rows = await db
      .update(subscriptions)
      .set({ isActive: false })
      .where(and(eq(subscriptions.id, id), eq(subscriptions.walletId, walletId)))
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
      return null;
    }
    return rows[0]?.userId ?? null;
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
    const [va] = await db.insert(virtualAccounts).values({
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
        // Idempotent redelivery of the same outcome — not an error.
        const [row] = await db.select().from(bankTransfers).where(eq(bankTransfers.id, id));
        return row;
      }
      throw new Error(
        `Bank transfer ${id} is already '${current.status}' and cannot be changed to '${status}'.`,
      );
    }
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

  // Mark a stuck transfer as FAILED and flag it for admin refund approval.
  // IMPORTANT: this NEVER credits the wallet. Money is only returned after an
  // admin explicitly approves via approveTransferRefund. Idempotent: a transfer
  // that is no longer "pending" is left untouched.
  async flagTransferForRefund(transferId: number, reason: string): Promise<{ flagged: boolean } | null> {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM bank_transfers WHERE id = ${transferId} FOR UPDATE`);
      const [transfer] = await tx.select().from(bankTransfers).where(eq(bankTransfers.id, transferId));
      if (!transfer || transfer.status !== "pending") return null;
      await tx
        .update(bankTransfers)
        .set({ status: "failed", refundStatus: "REQUESTED", refundReason: reason })
        .where(eq(bankTransfers.id, transferId));
      return { flagged: true };
    });
  }

  // Admin-approved refund. ONLY this path credits the wallet, and only once.
  // Guarded so a transfer whose refund is not REQUESTED (e.g. already REFUNDED or
  // REJECTED) is left untouched — this prevents any double credit.
  async approveTransferRefund(transferId: number, adminId: string): Promise<{ refunded: number } | null> {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM bank_transfers WHERE id = ${transferId} FOR UPDATE`);
      const [transfer] = await tx.select().from(bankTransfers).where(eq(bankTransfers.id, transferId));
      if (!transfer || transfer.refundStatus !== "REQUESTED") return null;

      const amount = parseFloat(transfer.amount);
      const fee = parseFloat(transfer.fee ?? "0");
      const total = parseFloat((amount + fee).toFixed(2));

      await tx
        .update(bankTransfers)
        .set({ status: "failed", refundStatus: "REFUNDED", refundActionedBy: adminId, refundActionedAt: new Date() })
        .where(eq(bankTransfers.id, transferId));

      // Credit the money back to the wallet (locked in the SAME transaction).
      await tx.execute(sql`SELECT id FROM wallets WHERE id = ${transfer.walletId} FOR UPDATE`);
      const [w] = await tx
        .update(wallets)
        .set({ balance: sql`${wallets.balance} + ${total.toFixed(2)}::numeric` })
        .where(eq(wallets.id, transfer.walletId))
        .returning();
      if (!w) throw new Error("Wallet not found for refund");

      const balanceAfter = parseFloat(w.balance);
      await tx.insert(transactions).values({
        fromWalletId: null,
        toWalletId: transfer.walletId,
        amount: total.toFixed(2),
        type: "reversal",
        direction: "CREDIT",
        status: "completed",
        note: `Refund (admin-approved) — transfer to ${transfer.recipientAccountName} (${transfer.recipientAccountNumber}) failed.`,
        availableBalanceBefore: (balanceAfter - total).toFixed(2),
        availableBalanceAfter: balanceAfter.toFixed(2),
      });

      return { refunded: total };
    });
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
    }).returning();
    return card;
  }

  async updateVirtualCard(cardId: string, updates: Partial<VirtualCard>): Promise<VirtualCard> {
    const [card] = await db.update(virtualCards).set(updates).where(eq(virtualCards.cardId, cardId)).returning();
    return card;
  }

  // ── Vault Savings ──────────────────────────────────────────────────────────

  async getVaultSavings(userId: string): Promise<VaultSaving[]> {
    return await db.select().from(vaultSavings).where(eq(vaultSavings.userId, userId)).orderBy(desc(vaultSavings.createdAt));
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
      interestRate: "7.00",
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

  async withdrawFromVault(vaultId: number, userId: string): Promise<{ vault: VaultSaving; penalty: number; payout: number }> {
    // Whole operation is ONE transaction: claim the vault, credit the wallet, and
    // record the penalty atomically. If the credit fails, the vault stays intact.
    return await db.transaction(async (tx) => {
      // Atomically CLAIM the withdrawal, scoped to the owner — succeeds at most once.
      const [updated] = await tx
        .update(vaultSavings)
        .set({ isBroken: true, isCompleted: false })
        .where(and(eq(vaultSavings.id, vaultId), eq(vaultSavings.userId, userId), eq(vaultSavings.isBroken, false)))
        .returning();
      if (!updated) throw new Error("Vault not found or already withdrawn");

      // Same pure function the /withdraw-preview endpoint uses, so the figure the
      // customer confirmed cannot differ from the figure charged.
      const quote = quoteVaultBreak({
        savedAmount: updated.savedAmount,
        isLocked: updated.isLocked,
        lockUntil: updated.lockUntil,
      });
      const { saved, penalty, payout } = quote;

      if (saved > 0) {
        // Resolve the owner's wallet inside the same tx (create if missing)
        let [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, userId));
        if (!wallet) {
          [wallet] = await tx.insert(wallets).values({ userId, balance: "0.00", currency: "NGN" }).returning();
        }
        // Lock the wallet for the rest of the transaction
        await tx.execute(sql`SELECT id FROM wallets WHERE id = ${wallet.id} FOR UPDATE`);

        // ── Credit the GROSS principal ────────────────────────────────────────
        // This used to credit the NET payout and write one ledger row for it, so
        // a ₦10,000 vault broken early produced a single ₦9,750 "Vault
        // withdrawal" credit and nothing whatsoever accounting for the missing
        // ₦250. The customer could not reconcile their own statement, and
        // support had no row to point at.
        //
        // Gross credit followed by an explicit penalty debit is the honest
        // double entry: the net cash effect is identical, but both the money
        // returned and the fee charged appear as separate lines with correct
        // running balances.
        const [grossWallet] = await tx
          .update(wallets)
          .set({ balance: sql`${wallets.balance} + ${saved.toFixed(2)}::numeric` })
          .where(eq(wallets.id, wallet.id))
          .returning();
        await tx.insert(transactions).values({
          fromWalletId: null,
          toWalletId: wallet.id,
          amount: saved.toFixed(2),
          type: "vault_withdrawal",
          status: "completed",
          note: `Vault withdrawal: ${updated.name}`,
          ...runningBalance(grossWallet.balance, saved.toFixed(2), "CREDIT"),
        });

        if (penalty > 0) {
          // ── Debit the penalty as its own visible ledger line ────────────────
          const [netWallet] = await tx
            .update(wallets)
            .set({ balance: sql`${wallets.balance} - ${penalty.toFixed(2)}::numeric` })
            .where(eq(wallets.id, wallet.id))
            .returning();
          await tx.insert(transactions).values({
            fromWalletId: wallet.id,
            toWalletId: null,
            amount: penalty.toFixed(2),
            type: "vault_break_penalty",
            status: "completed",
            note: penaltyNote(updated.name, quote),
            ...runningBalance(netWallet.balance, penalty.toFixed(2), "DEBIT"),
          });
          await tx.insert(platformRevenue).values({
            type: "vault_break_penalty",
            amount: penalty.toFixed(2),
            referenceId: String(vaultId),
            description: `Early break penalty for vault ${vaultId}`,
          });
        }
      }

      return { vault: updated, penalty, payout };
    });
  }

  async refundTransaction(txId: number): Promise<{ refundTransaction: Transaction; amount: string } | null> {
    // Claim + credit in ONE transaction. The original tx is only marked refunded if
    // the wallet credit also succeeds, so a partial failure can never strand money.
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
      // Idempotency: a failed/already-refunded transaction cannot be refunded again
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

  async getActiveBanners(): Promise<AppBanner[]> {
    return db.select().from(appBanners).where(eq(appBanners.isActive, true)).orderBy(appBanners.id);
  }

  async createBanner(data: { title: string; message: string; bgColor?: string; textColor?: string; imageUrl?: string; ctaText?: string; ctaUrl?: string; createdBy?: string }): Promise<AppBanner> {
    const [banner] = await db.insert(appBanners).values({
      title: data.title,
      message: data.message,
      bgColor: data.bgColor ?? "#6366f1",
      textColor: data.textColor ?? "#ffffff",
      imageUrl: data.imageUrl,
      ctaText: data.ctaText,
      ctaUrl: data.ctaUrl,
      createdBy: data.createdBy,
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

  async setActiveBanner(id: number): Promise<void> {
    await db.update(appBanners).set({ isActive: false });
    if (id > 0) await db.update(appBanners).set({ isActive: true }).where(eq(appBanners.id, id));
  }

  async createAuditTrail(data: { adminId: string; adminEmail?: string; action: string; targetType?: string; targetId?: string; details?: string; ipAddress?: string }): Promise<AdminAuditTrail> {
    const [trail] = await db.insert(adminAuditTrails).values(data).returning();
    return trail;
  }

  async getAuditTrails(limit = 200): Promise<AdminAuditTrail[]> {
    return db.select().from(adminAuditTrails).orderBy(desc(adminAuditTrails.createdAt)).limit(limit);
  }

  async getNotifications(userId: string): Promise<Notification[]> {
    return db.select().from(notifications).where(eq(notifications.userId, userId)).orderBy(desc(notifications.createdAt)).limit(50);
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
}

export const storage = new DatabaseStorage();
