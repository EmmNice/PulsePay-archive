/**
 * The double-entry journal.
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * ## What was wrong with the ledger before this
 *
 * `transactions` is a wallet-scoped journal with running-balance snapshots. A credit is
 * written with `from_wallet_id = NULL`: money appears from nowhere, and nothing anywhere
 * says where it came from. There is no cash account, so the sum of customer balances
 * could not be reconciled against anything — and when ₦125,100 was created by hand with
 * notes like "Hhjjjj", the books had no way to show it as a cost rather than as deposits.
 *
 * A single-sided journal also cannot answer the question that matters after an incident:
 * "is this balance backed?" That is why an unbacked ₦2,998 card balance and a ₦5,000
 * wallet continuity break could both sit unexplained.
 *
 * ## The shape of the fix, and what it deliberately is NOT
 *
 * This is an ADDITIVE journal, not a replacement. `wallets.balance` stays the
 * authoritative spendable figure that every money path already guards atomically. The
 * journal is posted in the SAME database transaction as the balance change, so the two
 * can never disagree by more than a rounding of intent — and a verification job proves
 * they agree, continuously.
 *
 * Making the journal the source of truth for spending is a separate, later change. Doing
 * both at once would mean rewriting all thirteen debit paths on a system holding real
 * customer money, which is how you turn an accounting improvement into an outage.
 *
 * ## Why a database trigger rather than thirteen call-site edits
 *
 * Thirteen places debit a wallet with their own inline UPDATE. Editing each one gives
 * thirteen chances to get it wrong and no protection against the fourteenth. Every one of
 * them writes a `transactions` row inside the same transaction as the balance change, so
 * an `AFTER INSERT` trigger on that table is:
 *
 *   • universal — there is no code path that can bypass it,
 *   • atomic — it is by definition inside the caller's transaction,
 *   • idempotent — `ledger_transactions.ref` is `tx:<id>` and UNIQUE,
 *   • zero-regression-risk to the money paths themselves, which are not touched.
 *
 * ## Movement is derived from the recorded balances, not from `status`
 *
 * The obvious rule — "post rows where status = 'completed'" — is wrong here, and the data
 * says so. Transaction 36 is a ₦1,200 cable purchase with `status = 'refunded'`, and it
 * moved the wallet 18,620 → 17,420. The money DID leave; transaction 37 then brought it
 * back. Posting on status alone would drop the debit and keep the refund, inventing ₦1,200.
 *
 * So when `available_balance_before` and `available_balance_after` are both present, the
 * movement is `after - before`: the amount the wallet actually moved, and the direction it
 * actually moved in. That is a fact recorded at the time by the code that moved it. Only
 * when those snapshots are absent does this fall back to `status = 'completed'` plus the
 * rule's declared side.
 *
 * ## Amounts are integer minor units
 *
 * `amount_minor bigint`, always. `numeric(10,2)` was already exact, but kobo integers
 * remove the question entirely and make the balance assertion a plain integer comparison.
 */
import { pool } from "./db.js";

/** Sum of debits must equal sum of credits, per currency, per transaction. */
export const LEDGER_BALANCE_TRIGGER = "ledger_entries_balance_check";
/** Refuses UPDATE and DELETE on the journal tables. */
export const LEDGER_APPEND_ONLY_TRIGGERS = [
  "ledger_transactions_append_only",
  "ledger_entries_append_only",
] as const;
/** Posts a journal pair for every `transactions` row. */
export const LEDGER_POSTING_TRIGGER = "transactions_post_to_ledger";

/**
 * Accounts that exist independently of any customer.
 *
 * `allow_negative` is the interesting column. A customer wallet liability may never go
 * negative — that is the invariant. A cash or clearing account MUST be allowed to,
 * because a float can legitimately be drawn below zero in the books before a top-up is
 * recorded, and refusing that would block the posting rather than surface the problem.
 */
export const CORE_ACCOUNTS: Array<{
  code: string;
  name: string;
  type: "ASSET" | "LIABILITY" | "INCOME" | "EXPENSE" | "EQUITY";
  currency: string;
  allowNegative: boolean;
  note: string;
}> = [
  {
    code: "cash:psb:float",
    name: "Cash at 9PSB (float)",
    type: "ASSET",
    currency: "NGN",
    allowNegative: true,
    note:
      "Real naira held at 9PSB in the pooled float. THE BACKING POSITION for customer liabilities: " +
      "debited when a verified inbound settlement is recorded, credited when a payout leaves. It is " +
      "NOT any customer's available balance and must never be treated as one — a customer's " +
      "spendable figure is liability:wallet:N, and the float backs the sum of those.",
  },
  {
    code: "cash:operating:bank",
    name: "PulsePay operating bank account",
    type: "ASSET",
    currency: "NGN",
    allowNegative: true,
    note:
      "PulsePay's OWN funds, as distinct from customer money. Credited when we fund a provider float " +
      "— a VTpass top-up is our money leaving our bank. Nothing debits it yet because the operating " +
      "account itself is not journalled, so it trends negative and is reported by " +
      "unbackedAssetPositions. That is the truthful statement that we do not journal this account, " +
      "rather than a figure pretending we do. NEVER a customer's available balance.",
  },
  {
    code: "cash:in_transit:psb",
    name: "Cash in transit at 9PSB (historical, unreconciled)",
    type: "ASSET",
    currency: "NGN",
    allowNegative: true,
    note:
      "Inbound settlements recorded before the float model existed, when funding was posted here " +
      "on the reading that money at a customer NUBAN awaited a sweep to the float. No sweep " +
      "exists because there is none to wait for: the NUBAN is a virtual address onto the pooled " +
      "float. Nothing posts here any more. The balance is PRESERVED rather than swept, because the " +
      "underlying 9PSB cash movement for those deposits cannot be re-derived and moving it would " +
      "be an invented entry. Classified and reported by psbFloatPosition in ledgerVerify.",
  },
  {
    code: "cash:swerv:float",
    name: "Cash at Swerv (float)",
    type: "ASSET",
    currency: "USD",
    allowNegative: true,
    note: "Card issuer float. Not a customer's available balance and never used as one.",
  },
  {
    code: "asset:payouts_in_flight",
    name: "Payouts in flight",
    type: "ASSET",
    currency: "NGN",
    allowNegative: true,
    note: "Outbound transfers debited from a customer but not yet confirmed settled by 9PSB.",
  },
  {
    code: "asset:vas_prepaid",
    name: "VAS and biller prepaid position",
    type: "ASSET",
    currency: "NGN",
    allowNegative: true,
    note: "Airtime, data, cable and electricity purchases. Drawn down as customers buy.",
  },
  {
    code: "asset:card_at_issuer",
    name: "Card balances held at the issuer",
    type: "ASSET",
    currency: "NGN",
    allowNegative: true,
    note:
      "Our cash sitting on customer cards at Swerv. The asset backing liability:card. " +
      "Kept as one account in phase 1; per-card accounts are a later refinement.",
  },
  {
    code: "liability:internal_clearing",
    name: "Internal transfer clearing",
    type: "LIABILITY",
    currency: "NGN",
    allowNegative: true,
    note:
      "The counterparty for both legs of a PulsePay-to-PulsePay transfer. Must net to zero " +
      "across a matched pair; a non-zero balance means a transfer has one leg.",
  },
  {
    code: "liability:vault",
    name: "Customer vault savings",
    type: "LIABILITY",
    currency: "NGN",
    allowNegative: true,
    note: "Money a customer has locked in a vault. Still owed to them, just not spendable.",
  },
  {
    code: "liability:unattributed_inbound",
    name: "Unattributed inbound credits",
    type: "LIABILITY",
    currency: "NGN",
    allowNegative: true,
    note: "Money received that belongs to somebody we cannot yet identify. Mirrors inbound_credit_quarantine.",
  },
  {
    code: "income:fees",
    name: "Fee and commission income",
    type: "INCOME",
    currency: "NGN",
    allowNegative: true,
    note: "Transfer fees, card fees, maintenance fees, penalties.",
  },
  {
    code: "income:fx_spread",
    name: "FX spread income",
    type: "INCOME",
    currency: "NGN",
    allowNegative: true,
    note: "Margin between the rate quoted to the customer and the rate we settle at.",
  },
  {
    code: "expense:provider_fees",
    name: "Provider fees",
    type: "EXPENSE",
    currency: "NGN",
    allowNegative: true,
    note: "What 9PSB, VTpass and Swerv charge us.",
  },
  {
    code: "expense:goodwill",
    name: "Goodwill, compensation and manual credits",
    type: "EXPENSE",
    currency: "NGN",
    allowNegative: true,
    note:
      "Where a manual balance adjustment comes FROM. This is the account that makes " +
      "`PATCH /users/:id/balance` honest: crediting a customer by hand is a cost to the " +
      "business, and it now appears as one instead of looking like a deposit.",
  },
  {
    code: "equity:opening_balance",
    name: "Opening balance (historical backfill)",
    type: "EQUITY",
    currency: "NGN",
    allowNegative: true,
    note:
      "Used ONLY by the historical backfill, and only where the pre-existing records do not " +
      "say where money came from. Every naira here is an admission that history is " +
      "unexplained, not an invention of a transaction that never happened.",
  },
  {
    code: "suspense:unmapped",
    name: "Unmapped transaction types",
    type: "EQUITY",
    currency: "NGN",
    allowNegative: true,
    note:
      "The counterparty when a transaction type has no posting rule. Keeps the journal " +
      "balanced and complete while making the gap countable, instead of dropping the row.",
  },
];

/**
 * type → (which side the customer wallet is on, what the counterparty account is).
 *
 * Read `wallet_side` as "what happens to the customer's claim on us". DEBIT means their
 * balance goes down; CREDIT means it goes up.
 */
export const POSTING_RULES: Array<{
  txnType: string;
  walletSide: "DEBIT" | "CREDIT";
  counterCode: string;
  note: string;
}> = [
  // ── Money in ───────────────────────────────────────────────────────────────
  /*
   * ── INBOUND SETTLEMENT LANDS IN THE FLOAT ─────────────────────────────────────
   *
   * These two pointed at `cash:in_transit:psb`, on the reading that money sitting at a customer
   * NUBAN had "not been swept to the float" yet. Nothing swept it, so in-transit grew with every
   * deposit forever and `cash:psb:float` — the account the chart itself calls the one customer
   * liabilities are backed by — stayed at exactly zero.
   *
   * The business model is authoritative on this and says there is no sweep to wait for:
   *
   *   external transfer → 9PSB customer NUBAN / 9PSB float → 9PSB processes and SETTLES
   *   → webhook → PulsePay re-queries and verifies server-to-server
   *   → PulsePay records the VERIFIED inbound settlement → customer liability is credited
   *
   * The NUBAN is a virtual address onto the pooled float, not a separate pot. By the time this
   * posting happens the money has been settled by 9PSB and confirmed by us against their own
   * record — `handleInboundWebhook` re-queries `notification_requery` and uses the
   * provider-confirmed gross, never the webhook's figure. There is no intermediate state left to
   * model, so the debit belongs in the float.
   *
   * `cash:in_transit:psb` is NOT repointed or swept. Its existing balance is inbound recorded
   * before this model existed, and the underlying 9PSB cash movement for those cannot be
   * re-derived — so it is preserved and classified as an unreconciled historical position by
   * `psbFloatPosition` in ledgerVerify, rather than moved with an invented entry.
   */
  { txnType: "funding", walletSide: "CREDIT", counterCode: "cash:psb:float", note: "Verified external bank inflow, settled into the 9PSB float." },
  { txnType: "topup", walletSide: "CREDIT", counterCode: "cash:psb:float", note: "Verified external inflow (legacy naming)." },
  { txnType: "card_funding_reversal", walletSide: "CREDIT", counterCode: "asset:card_at_issuer", note: "Card funding that did not land." },
  {
    txnType: "credit",
    walletSide: "CREDIT",
    counterCode: "expense:goodwill",
    note: "Manual admin credit. Booked as a cost to the business, because that is what it is.",
  },
  { txnType: "bill_refund", walletSide: "CREDIT", counterCode: "asset:vas_prepaid", note: "Failed VAS purchase returned." },
  { txnType: "reversal", walletSide: "CREDIT", counterCode: "asset:payouts_in_flight", note: "Failed payout returned." },
  { txnType: "card_issuance_refund", walletSide: "CREDIT", counterCode: "income:fees", note: "Issuance fee given back." },
  { txnType: "card_withdrawal", walletSide: "CREDIT", counterCode: "asset:card_at_issuer", note: "Money moved off a card back to the wallet." },
  { txnType: "vault_withdrawal", walletSide: "CREDIT", counterCode: "liability:vault", note: "Vault unlocked to the wallet." },
  { txnType: "vault_maturity", walletSide: "CREDIT", counterCode: "liability:vault", note: "Vault matured to the wallet." },
  { txnType: "transfer_in", walletSide: "CREDIT", counterCode: "liability:internal_clearing", note: "Receiving leg of an internal transfer." },

  // ── Money out ──────────────────────────────────────────────────────────────
  { txnType: "airtime", walletSide: "DEBIT", counterCode: "asset:vas_prepaid", note: "Airtime purchase." },
  { txnType: "data", walletSide: "DEBIT", counterCode: "asset:vas_prepaid", note: "Data purchase." },
  { txnType: "cable", walletSide: "DEBIT", counterCode: "asset:vas_prepaid", note: "Cable subscription." },
  { txnType: "electricity", walletSide: "DEBIT", counterCode: "asset:vas_prepaid", note: "Electricity token." },
  { txnType: "subscription", walletSide: "DEBIT", counterCode: "asset:vas_prepaid", note: "Recurring subscription charge." },
  { txnType: "bank_transfer", walletSide: "DEBIT", counterCode: "asset:payouts_in_flight", note: "External payout." },
  { txnType: "transfer_out", walletSide: "DEBIT", counterCode: "liability:internal_clearing", note: "Sending leg of an internal transfer." },
  { txnType: "card_funding", walletSide: "DEBIT", counterCode: "asset:card_at_issuer", note: "Wallet money loaded onto a card." },
  { txnType: "card_issuance_fee", walletSide: "DEBIT", counterCode: "income:fees", note: "Card issuance fee." },
  { txnType: "card_maintenance_fee", walletSide: "DEBIT", counterCode: "income:fees", note: "Monthly card maintenance fee." },
  { txnType: "card_failed_txn_fee", walletSide: "DEBIT", counterCode: "income:fees", note: "Declined-transaction fee." },
  { txnType: "card_fee_recovery", walletSide: "DEBIT", counterCode: "income:fees", note: "Arrears collection for a card fee." },
  { txnType: "card_reversal_recovery", walletSide: "DEBIT", counterCode: "asset:card_at_issuer", note: "Recovering a reversed card withdrawal." },
  { txnType: "vault_deposit", walletSide: "DEBIT", counterCode: "liability:vault", note: "Wallet money locked into a vault." },
  { txnType: "vault_break_penalty", walletSide: "DEBIT", counterCode: "income:fees", note: "Early vault break penalty." },
  { txnType: "kyc_lookup_fee", walletSide: "DEBIT", counterCode: "income:fees", note: "BVN/NIN lookup fee." },
  {
    txnType: "debit",
    walletSide: "DEBIT",
    counterCode: "expense:goodwill",
    note: "Manual admin debit — the mirror of `credit`, so a correction is visible in P&L too.",
  },
];

export function doubleEntryLedgerCommands(): string[] {
  return [
    // ── 1. Chart of accounts ────────────────────────────────────────────────
    `
    CREATE TABLE IF NOT EXISTS ledger_accounts (
      id          serial PRIMARY KEY,
      code        text NOT NULL UNIQUE,
      name        text NOT NULL,
      type        text NOT NULL CHECK (type IN ('ASSET','LIABILITY','INCOME','EXPENSE','EQUITY')),
      currency    text NOT NULL DEFAULT 'NGN',
      normal_side text NOT NULL CHECK (normal_side IN ('DEBIT','CREDIT')),
      allow_negative boolean NOT NULL DEFAULT false,
      owner_kind  text NOT NULL DEFAULT 'PLATFORM' CHECK (owner_kind IN ('PLATFORM','CUSTOMER','PROVIDER')),
      owner_ref   text,
      note        text,
      created_at  timestamptz NOT NULL DEFAULT now()
    )`,

    // ── 2. The journal. Append-only, enforced by trigger below. ─────────────
    /*
     * `ref` is the idempotency key and it is UNIQUE. Every poster derives it
     * deterministically from the thing it is recording — `tx:<transactions.id>` for the
     * trigger — so the same event can never produce two journal transactions.
     */
    `
    CREATE TABLE IF NOT EXISTS ledger_transactions (
      id           bigserial PRIMARY KEY,
      ref          text NOT NULL UNIQUE,
      kind         text NOT NULL,
      occurred_at  timestamptz NOT NULL DEFAULT now(),
      created_at   timestamptz NOT NULL DEFAULT now(),
      source_table text,
      source_id    text,
      metadata     jsonb
    )`,

    /*
     * `amount_minor` is a positive integer in the currency's minor unit. Direction is
     * carried by the `direction` column, never by the sign of the amount — a signed
     * amount plus a direction is two sources of truth for one fact, and they drift.
     */
    `
    CREATE TABLE IF NOT EXISTS ledger_entries (
      id             bigserial PRIMARY KEY,
      transaction_id bigint NOT NULL REFERENCES ledger_transactions(id),
      account_id     integer NOT NULL REFERENCES ledger_accounts(id),
      direction      text NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
      amount_minor   bigint NOT NULL CHECK (amount_minor > 0),
      currency       text NOT NULL,
      created_at     timestamptz NOT NULL DEFAULT now()
    )`,

    `CREATE INDEX IF NOT EXISTS ledger_entries_txn_idx ON ledger_entries (transaction_id)`,
    `CREATE INDEX IF NOT EXISTS ledger_entries_account_idx ON ledger_entries (account_id, id)`,
    `CREATE INDEX IF NOT EXISTS ledger_transactions_source_idx ON ledger_transactions (source_table, source_id)`,

    /*
     * The derived balance cache.
     *
     * The journal is the record of truth; this is an O(1) read of it, maintained in the
     * same transaction as the entries. A verification job proves cache == SUM(journal),
     * and `ledger_account_balances` is the only mutable table here on purpose: it is a
     * cache, and a cache that cannot be rebuilt is not a cache.
     */
    `
    CREATE TABLE IF NOT EXISTS ledger_account_balances (
      account_id   integer PRIMARY KEY REFERENCES ledger_accounts(id),
      balance_minor bigint NOT NULL DEFAULT 0,
      entry_count  bigint NOT NULL DEFAULT 0,
      updated_at   timestamptz NOT NULL DEFAULT now()
    )`,

    // ── 3. Posting rules ────────────────────────────────────────────────────
    `
    CREATE TABLE IF NOT EXISTS ledger_posting_rules (
      txn_type     text PRIMARY KEY,
      wallet_side  text NOT NULL CHECK (wallet_side IN ('DEBIT','CREDIT')),
      counter_code text NOT NULL,
      note         text
    )`,

    // ── 3b. ROWS THE POSTER COULD NOT PLACE ─────────────────────────────────
    /*
     * Every `RETURN 0` in the poster used to be silent. An unmapped TYPE was always handled
     * well — it posts against `suspense:unmapped`, so the journal stays balanced and the gap
     * is countable — but a row the poster could not place for a DATA reason (no balance
     * snapshots, no wallet attribution, an amount rounding below one kobo) simply vanished.
     * The journal was then short by an amount nobody could name, which is the precise
     * condition this whole migration exists to end: the ₦5,000 break that sat open for five
     * days did so because nothing recorded that anything was missing.
     *
     * So a skip is now a row here. Not append-only, because this is a live worklist rather
     * than a journal: a row is deleted when it becomes postable, and `reason` is refreshed if
     * it is skipped again for a different cause. `ledgerVerify` reports the count.
     */
    `
    CREATE TABLE IF NOT EXISTS ledger_skipped_transactions (
      transaction_id bigint PRIMARY KEY,
      reason         text NOT NULL,
      txn_type       text,
      amount         numeric(12,2),
      status         text,
      first_seen_at  timestamptz NOT NULL DEFAULT now(),
      last_seen_at   timestamptz NOT NULL DEFAULT now()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_ledger_skipped_reason
       ON ledger_skipped_transactions (reason)`,

    // ── 4. APPEND-ONLY ──────────────────────────────────────────────────────
    /*
     * A financial journal that can be edited is not a journal. Corrections are new
     * reversing entries, never an UPDATE — so these triggers refuse both UPDATE and
     * DELETE outright rather than trying to police which columns are safe to change.
     */
    `
    CREATE OR REPLACE FUNCTION ledger_refuse_mutation() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION
        'ledger is append-only: % on % is refused. Correct a mistake with a new reversing entry.',
        TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
    END;
    $$ LANGUAGE plpgsql`,

    `DROP TRIGGER IF EXISTS ledger_transactions_append_only ON ledger_transactions`,
    `CREATE TRIGGER ledger_transactions_append_only
       BEFORE UPDATE OR DELETE ON ledger_transactions
       FOR EACH ROW EXECUTE FUNCTION ledger_refuse_mutation()`,

    `DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries`,
    `CREATE TRIGGER ledger_entries_append_only
       BEFORE UPDATE OR DELETE ON ledger_entries
       FOR EACH ROW EXECUTE FUNCTION ledger_refuse_mutation()`,

    // ── 5. DEBITS MUST EQUAL CREDITS ────────────────────────────────────────
    /*
     * Deferred to COMMIT, which is what makes it usable: entries are inserted one row at
     * a time, so a check that fired per-statement would reject the first leg of every
     * balanced pair. Per currency, because a USD leg cannot balance an NGN leg.
     */
    `
    CREATE OR REPLACE FUNCTION ledger_assert_balanced() RETURNS trigger AS $$
    DECLARE
      offending record;
    BEGIN
      SELECT e.currency,
             SUM(CASE WHEN e.direction = 'DEBIT'  THEN e.amount_minor ELSE 0 END) AS dr,
             SUM(CASE WHEN e.direction = 'CREDIT' THEN e.amount_minor ELSE 0 END) AS cr
        INTO offending
        FROM ledger_entries e
       WHERE e.transaction_id = NEW.transaction_id
       GROUP BY e.currency
      HAVING SUM(CASE WHEN e.direction = 'DEBIT'  THEN e.amount_minor ELSE 0 END)
          <> SUM(CASE WHEN e.direction = 'CREDIT' THEN e.amount_minor ELSE 0 END)
       LIMIT 1;

      IF found THEN
        RAISE EXCEPTION
          'ledger transaction % is unbalanced in %: debits % <> credits %',
          NEW.transaction_id, offending.currency, offending.dr, offending.cr
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql`,

    `DROP TRIGGER IF EXISTS ledger_entries_balance_check ON ledger_entries`,
    `CREATE CONSTRAINT TRIGGER ledger_entries_balance_check
       AFTER INSERT ON ledger_entries
       DEFERRABLE INITIALLY DEFERRED
       FOR EACH ROW EXECUTE FUNCTION ledger_assert_balanced()`,

    // ── 6. NO NEGATIVE CUSTOMER BALANCES ────────────────────────────────────
    /*
     * Enforced on the cache rather than by re-summing the journal on every posting: the
     * cache is updated in the same transaction, so a guard here is exactly as binding and
     * does not turn every entry into a full-history scan.
     */
    /*
     * ── WHY THIS CONSULTS THE AUTHORITY MODE, AND NOT JUST allow_negative ─────────
     *
     * This trigger reproduced a real failure: `check_violation` raised INSIDE a customer's money
     * transaction, so a legitimate payment failed because the accounting mirror had a gap in its own
     * history. The immediate cause was that `ledgerBackfill` created `liability:wallet:N` with
     * `allow_negative = false` while the poster passed `true`.
     *
     * Making those two agree fixed the instance and not the cause. There were two causes:
     *
     *   1. `ledger_account_id` RETURNS EARLY for a code that already exists (see line ~526) and
     *      silently discards `p_allow_negative`. So the flag is decided by whichever caller creates
     *      the account first, and every later caller's intent is ignored without any signal. Any
     *      future caller passing a different value reintroduces the same defect, undetectably.
     *
     *   2. More fundamentally: while the journal is a MIRROR, no journal enforcement should be able
     *      to fail a money path at all. Whether it can was a property of a per-account boolean set at
     *      creation time — which is not a decision anybody was making deliberately.
     *
     * So for a CUSTOMER position, negativity is refused if and only if the journal is the AUTHORITY.
     * `allow_negative` is no longer consulted for customer accounts, which makes cause (1) unable to
     * affect a money path: creation order cannot matter for a flag nothing reads. In REPORT mode — the
     * mirror phase — a negative derived position is recorded and reported as a CRITICAL finding by
     * `ledgerVerify.negativeCustomerBalances`, exactly as before, and the customer's payment proceeds.
     * The customer's real protection is the CHECK constraint on `wallets.balance`, which is
     * independent of all of this and is proven separately.
     *
     * In ENFORCE mode refusing IS the correct behaviour: that is the overspend refusal, and it is
     * what Phase 2 stage 3 switches on. One setting, the same one stage 1 uses, rather than a flag
     * per account.
     *
     * PLATFORM accounts keep their declared flag. None is strict today, and a strict one would be a
     * deliberate statement about an account that holds no customer's money.
     *
     * The mode lookup is wrapped because `ledger_authority_config` is created by a LATER migration
     * (`migrate_ledger_authority.ts`). A missing table reads as REPORT — failing towards not blocking
     * money, which is the only safe direction for a default here.
     */
    `
    CREATE OR REPLACE FUNCTION ledger_assert_not_negative() RETURNS trigger AS $$
    DECLARE
      acct record;
      v_mode text;
    BEGIN
      IF NEW.balance_minor >= 0 THEN RETURN NEW; END IF;

      SELECT code, allow_negative, owner_kind INTO acct
        FROM ledger_accounts WHERE id = NEW.account_id;

      IF acct.owner_kind = 'CUSTOMER' THEN
        BEGIN
          SELECT mode INTO v_mode FROM ledger_authority_config WHERE only_row;
        EXCEPTION WHEN undefined_table THEN
          v_mode := 'REPORT';
        END;

        IF COALESCE(v_mode, 'REPORT') IS DISTINCT FROM 'ENFORCE' THEN
          -- Mirror phase. Recorded by ledgerVerify, never raised: an additive mirror must not be
          -- able to refuse a payment the authoritative ledger has already approved.
          RETURN NEW;
        END IF;

        RAISE EXCEPTION
          'customer ledger account % may not go negative (attempted %) — the journal is authoritative',
          acct.code, NEW.balance_minor
          USING ERRCODE = 'check_violation';
      END IF;

      IF NOT acct.allow_negative THEN
        RAISE EXCEPTION
          'ledger account % may not go negative (attempted %)', acct.code, NEW.balance_minor
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql`,

  /*
   * ── AFTER, NOT BEFORE, AND THIS IS A CORRECTNESS FIX ──────────────────────────
   *
   * This was `BEFORE INSERT OR UPDATE`, and against `ledger_post_pair` that reads the WRONG NUMBER.
   *
   * The primitive moves a balance with `INSERT ... ON CONFLICT (account_id) DO UPDATE SET
   * balance_minor = existing + EXCLUDED.balance_minor`, so the row it PROPOSES carries the DELTA,
   * not the resulting balance. A BEFORE INSERT trigger fires on that proposed row, before the
   * conflict is resolved — so the guard was comparing a debit's delta against zero as though it were
   * the final position.
   *
   * Measured: a wallet account holding ₦10,000 being debited ₦2,500 presented the guard with
   * −250000, and it refused a payment that leaves the customer with ₦7,500. The account was
   * ₦10,000 in credit at the time.
   *
   * It never fired in practice only because every customer account was created `allow_negative =
   * true`, so the branch was unreachable. Making customer negativity depend on the authority mode
   * made it reachable — which means that as written, switching Phase 2 stage 3 to ENFORCE would have
   * refused essentially EVERY debit on any account that already had a balance row. That is the whole
   * product, and it would have been discovered at the flip.
   *
   * `AFTER` sees the row as it will be: for a fresh account the inserted value, and for an existing
   * one the merged result of the DO UPDATE. Raising in an AFTER trigger still aborts the statement
   * and rolls the transaction back, so nothing is lost by moving it — the guard simply now reads the
   * balance it is supposed to be guarding.
   */
    `DROP TRIGGER IF EXISTS ledger_balances_not_negative ON ledger_account_balances`,
    `CREATE TRIGGER ledger_balances_not_negative
       AFTER INSERT OR UPDATE ON ledger_account_balances
       FOR EACH ROW EXECUTE FUNCTION ledger_assert_not_negative()`,

    // ── 7. The posting primitive ────────────────────────────────────────────
    /*
     * Resolves (or lazily creates) an account by code. Per-customer accounts are created
     * on first use rather than provisioned up front, so a new wallet needs no migration.
     */
    `
    CREATE OR REPLACE FUNCTION ledger_account_id(
      p_code text, p_type text, p_currency text, p_owner_kind text, p_owner_ref text,
      p_allow_negative boolean
    ) RETURNS integer AS $$
    DECLARE
      v_id integer;
      v_side text;
    BEGIN
      /*
       * Create-only: an existing account is returned as it stands, and p_allow_negative,
       * p_type and p_currency are NOT applied to it.
       *
       * That is deliberate — silently rewriting an account's type or normal_side would
       * retroactively change what every historical entry on it MEANS — but it was also the
       * mechanism behind a real defect: the backfill and the poster passed different
       * p_allow_negative values for a customer wallet, so the flag was decided by whichever ran
       * first and a legitimate payment could then be refused by the mirror.
       *
       * That flag is no longer read for CUSTOMER accounts. ledger_assert_not_negative decides
       * customer negativity from the authority mode instead, so which caller created the account
       * cannot affect whether money moves. See the long note on that function.
       */
      SELECT id INTO v_id FROM ledger_accounts WHERE code = p_code;
      IF v_id IS NOT NULL THEN RETURN v_id; END IF;

      v_side := CASE WHEN p_type IN ('ASSET','EXPENSE') THEN 'DEBIT' ELSE 'CREDIT' END;
      INSERT INTO ledger_accounts (code, name, type, currency, normal_side, allow_negative, owner_kind, owner_ref)
      VALUES (p_code, p_code, p_type, p_currency, v_side, p_allow_negative, p_owner_kind, p_owner_ref)
      ON CONFLICT (code) DO NOTHING
      RETURNING id INTO v_id;

      IF v_id IS NULL THEN
        SELECT id INTO v_id FROM ledger_accounts WHERE code = p_code;
      END IF;
      RETURN v_id;
    END;
    $$ LANGUAGE plpgsql`,

    /*
     * Post one balanced pair and move the cache.
     *
     * `ON CONFLICT (ref) DO NOTHING` is the idempotency: a second call with the same ref
     * inserts nothing, writes no entries, and moves no balance. It returns 0 so a caller
     * can tell "already posted" from "posted".
     */
    `
    CREATE OR REPLACE FUNCTION ledger_post_pair(
      p_ref text, p_kind text, p_occurred_at timestamptz,
      p_source_table text, p_source_id text,
      p_debit_account integer, p_credit_account integer,
      p_amount_minor bigint, p_currency text, p_metadata jsonb
    ) RETURNS bigint AS $$
    DECLARE
      v_txn bigint;
    BEGIN
      IF p_amount_minor IS NULL OR p_amount_minor <= 0 THEN
        RETURN 0;
      END IF;

      INSERT INTO ledger_transactions (ref, kind, occurred_at, source_table, source_id, metadata)
      VALUES (p_ref, p_kind, COALESCE(p_occurred_at, now()), p_source_table, p_source_id, p_metadata)
      ON CONFLICT (ref) DO NOTHING
      RETURNING id INTO v_txn;

      IF v_txn IS NULL THEN
        RETURN 0;
      END IF;

      INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor, currency)
      VALUES (v_txn, p_debit_account,  'DEBIT',  p_amount_minor, p_currency),
             (v_txn, p_credit_account, 'CREDIT', p_amount_minor, p_currency);

      -- Asset/expense accounts rise on a debit; liability/income/equity rise on a credit.
      INSERT INTO ledger_account_balances (account_id, balance_minor, entry_count, updated_at)
      SELECT p_debit_account,
             CASE WHEN a.normal_side = 'DEBIT' THEN p_amount_minor ELSE -p_amount_minor END,
             1, now()
        FROM ledger_accounts a WHERE a.id = p_debit_account
      ON CONFLICT (account_id) DO UPDATE
        SET balance_minor = ledger_account_balances.balance_minor + EXCLUDED.balance_minor,
            entry_count   = ledger_account_balances.entry_count + 1,
            updated_at    = now();

      INSERT INTO ledger_account_balances (account_id, balance_minor, entry_count, updated_at)
      SELECT p_credit_account,
             CASE WHEN a.normal_side = 'CREDIT' THEN p_amount_minor ELSE -p_amount_minor END,
             1, now()
        FROM ledger_accounts a WHERE a.id = p_credit_account
      ON CONFLICT (account_id) DO UPDATE
        SET balance_minor = ledger_account_balances.balance_minor + EXCLUDED.balance_minor,
            entry_count   = ledger_account_balances.entry_count + 1,
            updated_at    = now();

      RETURN v_txn;
    END;
    $$ LANGUAGE plpgsql`,

    // ── 7b. Recording a row the poster could not place ──────────────────────
    /*
     * Called at every skip exit in the poster. Deliberately cannot fail the caller: it
     * writes to a diagnostic worklist, and a money path must not break because a note about
     * it could not be filed.
     */
    `
    CREATE OR REPLACE FUNCTION ledger_record_skip(p_txn_id bigint, p_reason text)
    RETURNS void AS $$
    BEGIN
      INSERT INTO ledger_skipped_transactions
        (transaction_id, reason, txn_type, amount, status, first_seen_at, last_seen_at)
      SELECT t.id, p_reason, t.type, t.amount, t.status, now(), now()
        FROM transactions t WHERE t.id = p_txn_id
      ON CONFLICT (transaction_id) DO UPDATE
        SET reason = EXCLUDED.reason,
            status = EXCLUDED.status,
            amount = EXCLUDED.amount,
            last_seen_at = now();
    END;
    $$ LANGUAGE plpgsql`,

    // ── 8. The universal poster ─────────────────────────────────────────────
    /*
     * Runs for every `transactions` row, in the caller's transaction.
     *
     * Deliberately never raises on a mapping problem. An unmapped type posts against
     * `suspense:unmapped`, which keeps the journal balanced and complete and makes the
     * gap countable — whereas raising here would take a money path down over an
     * accounting classification, which is the wrong trade for a system holding real
     * balances. The only exceptions it can produce are the invariant violations
     * themselves: unbalanced entries, or a customer wallet driven negative.
     */
    `
    CREATE OR REPLACE FUNCTION ledger_post_transaction(p_txn_id bigint) RETURNS bigint AS $$
    DECLARE
      NEW          record;
      v_rule       record;
      v_side       text;
      v_amount     bigint;
      v_wallet_id  integer;
      v_wallet_acc integer;
      v_counter    integer;
      v_counter_code text;
      v_counter_type text;
      v_dr integer;
      v_cr integer;
      v_moved numeric;
      v_posted bigint;
    BEGIN
      SELECT * INTO NEW FROM transactions WHERE id = p_txn_id;
      IF NEW.id IS NULL THEN RETURN 0; END IF;

      SELECT * INTO v_rule FROM ledger_posting_rules WHERE txn_type = NEW.type;

      /*
       * Movement comes from the recorded balance snapshots when they exist, because they
       * are what actually happened. 'status' is not a reliable proxy: a 'refunded' bill
       * DID debit the wallet, and was returned by a separate row.
       */
      IF NEW.available_balance_before IS NOT NULL AND NEW.available_balance_after IS NOT NULL THEN
        v_moved := NEW.available_balance_after - NEW.available_balance_before;
        IF v_moved = 0 THEN
          /*
           * Snapshots agree, so no money moved and there is nothing to post. That is a
           * correct no-op for a genuinely zero row — but a row that CLAIMS a non-zero
           * amount while its own snapshots say the balance did not move is a contradiction
           * in the source record, and the journal is the wrong place to resolve it silently.
           */
          IF COALESCE(NEW.amount, 0) <> 0 THEN
            PERFORM ledger_record_skip(p_txn_id, 'amount_without_recorded_movement');
          END IF;
          RETURN 0;
        END IF;
        v_side   := CASE WHEN v_moved < 0 THEN 'DEBIT' ELSE 'CREDIT' END;
        v_amount := ROUND(ABS(v_moved) * 100)::bigint;
      ELSE
        IF NEW.status IS DISTINCT FROM 'completed' THEN
          /*
           * No snapshots and not settled: nothing has moved YET, so not posting is right.
           * It is recorded because the poster used to be AFTER INSERT only, which made this
           * skip permanent — the row settled, the money moved, and the journal never heard.
           * The transactions_post_to_ledger_after_update trigger now re-attempts on the
           * status change, and this row is cleared when it posts.
           */
          PERFORM ledger_record_skip(p_txn_id, 'awaiting_settlement');
          RETURN 0;
        END IF;
        IF v_rule.txn_type IS NULL THEN
          v_side := CASE WHEN NEW.from_wallet_id IS NOT NULL THEN 'DEBIT' ELSE 'CREDIT' END;
        ELSE
          v_side := v_rule.wallet_side;
        END IF;
        v_amount := ROUND(ABS(COALESCE(NEW.amount, 0)) * 100)::bigint;
      END IF;

      IF v_amount IS NULL OR v_amount <= 0 THEN
        -- A non-zero amount that rounds below one kobo is a real figure the journal cannot
        -- represent, not a no-op. An exactly-zero row is a no-op and is left alone.
        IF COALESCE(NEW.amount, 0) <> 0 OR v_moved IS NOT NULL THEN
          PERFORM ledger_record_skip(p_txn_id, 'amount_below_one_kobo');
        END IF;
        RETURN 0;
      END IF;

      -- Whose wallet moved. The side tells us which of the two ids is the owner's.
      IF v_side = 'DEBIT' THEN
        v_wallet_id := COALESCE(NEW.from_wallet_id, NEW.to_wallet_id);
      ELSE
        v_wallet_id := COALESCE(NEW.to_wallet_id, NEW.from_wallet_id);
      END IF;

      IF v_wallet_id IS NULL THEN
        /*
         * Money moved with neither wallet id set. There is no correct account to post the
         * customer side to, so this cannot be journalled — but it is the most serious of the
         * skips, not the least: an amount moved and the journal cannot say whose.
         */
        PERFORM ledger_record_skip(p_txn_id, 'no_wallet_attribution');
        RETURN 0;
      END IF;

      /*
       * ── WHY allow_negative IS TRUE ON A CUSTOMER WALLET ACCOUNT ──────────────
       *
       * This looks like it contradicts "customer balances must never go negative". It
       * does not, and the distinction is the most important one in this file.
       *
       * The customer's SPENDABLE balance is wallets.balance. That is what every money
       * path guards atomically, and it carries a CHECK constraint
       * (wallets_balance_is_a_sane_amount) making a negative value impossible at the
       * database level. That is the customer protection, and it is proven.
       *
       * liability:wallet:N is a DERIVED accounting view of the same money. Requiring it
       * to be non-negative is requiring the journal to be complete and correctly seeded
       * — a reconciliation property, not a customer-protection property.
       *
       * If this raised instead, the journal could REFUSE a payment that the authoritative
       * ledger had already approved: an accounting mirror would be declining customer
       * transactions because of a gap in its own history. That is the wrong failure. An
       * additive mirror must never be able to fail a money path.
       *
       * So a negative derived balance is recorded and reported as a CRITICAL
       * reconciliation discrepancy (ledgerVerify.negativeCustomerBalances) rather than
       * thrown. The enforcement trigger stays in place and stays tested, because flipping
       * this flag to false is exactly the switch that makes the journal authoritative in
       * phase 2 — at which point refusing IS the correct behaviour.
       */
      v_wallet_acc := ledger_account_id(
        'liability:wallet:' || v_wallet_id, 'LIABILITY', 'NGN', 'CUSTOMER', v_wallet_id::text, true
      );

      IF v_rule.txn_type IS NULL THEN
        v_counter_code := 'suspense:unmapped';
        v_counter_type := 'EQUITY';
      ELSE
        v_counter_code := v_rule.counter_code;
        SELECT type INTO v_counter_type FROM ledger_accounts WHERE code = v_counter_code;
        IF v_counter_type IS NULL THEN
          v_counter_code := 'suspense:unmapped';
          v_counter_type := 'EQUITY';
        END IF;
      END IF;

      v_counter := ledger_account_id(v_counter_code, v_counter_type, 'NGN', 'PLATFORM', NULL, true);

      IF v_side = 'DEBIT' THEN
        v_dr := v_wallet_acc; v_cr := v_counter;
      ELSE
        v_dr := v_counter;    v_cr := v_wallet_acc;
      END IF;

      v_posted := ledger_post_pair(
        'tx:' || NEW.id,
        COALESCE(NEW.type, 'unknown'),
        COALESCE(NEW.created_at, now()),
        'transactions',
        NEW.id::text,
        v_dr, v_cr, v_amount, 'NGN',
        jsonb_build_object(
          'txn_type', NEW.type,
          'status', NEW.status,
          'wallet_id', v_wallet_id,
          'derived_from', CASE
            WHEN NEW.available_balance_before IS NOT NULL AND NEW.available_balance_after IS NOT NULL
            THEN 'balance_snapshot' ELSE 'amount_and_status' END,
          'unmapped', (v_rule.txn_type IS NULL)
        )
      );

      /*
       * The row is placed, so it is no longer outstanding. Deleted unconditionally rather
       * than only when v_posted <> 0: a ref conflict means some other call posted it, which
       * is equally "no longer missing from the journal".
       */
      DELETE FROM ledger_skipped_transactions WHERE transaction_id = p_txn_id;

      RETURN v_posted;
    END;
    $$ LANGUAGE plpgsql`,

    /*
     * The trigger is a two-line wrapper on purpose.
     *
     * The historical backfill has to apply exactly the same classification to rows that
     * were inserted before this trigger existed. Two implementations of "which accounts
     * does this transaction touch" would drift, and the drift would only show up as an
     * unexplained residual months later — so there is one implementation, and both the
     * live path and the backfill call it.
     */
    `
    CREATE OR REPLACE FUNCTION transactions_post_to_ledger_fn() RETURNS trigger AS $$
    BEGIN
      PERFORM ledger_post_transaction(NEW.id);
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql`,

    /*
     * `CREATE OR REPLACE TRIGGER` rather than `DROP` + `CREATE`, which is what this was.
     *
     * The drop and the create were two separate autocommitted statements on the hottest
     * table in the schema, run on EVERY boot of EVERY instance. That left a committed window
     * in which `transactions` had no posting trigger, so any money that moved during it was
     * never journalled — and nothing recorded that the window happened, because the caller
     * only logs a throw. Two instances booting concurrently could also interleave as
     * drop-drop-create-create, where the second create fails with 42710 and aborts the rest
     * of the command list.
     *
     * Replacing atomically closes both. Available since PostgreSQL 14; verified on the
     * deployment target (15) and on PGlite 0.5.4 (18.3), which is what the suites run.
     */
    `CREATE OR REPLACE TRIGGER transactions_post_to_ledger
       AFTER INSERT ON transactions
       FOR EACH ROW EXECUTE FUNCTION transactions_post_to_ledger_fn()`,

    /*
     * ── AND AGAIN WHEN THE ROW SETTLES ──────────────────────────────────────
     *
     * AFTER INSERT alone was not sufficient, and the hole was not the refund paths — those
     * all return money by inserting a NEW row, so they post correctly. It was a row inserted
     * before its money moved: no balance snapshots and a status other than 'completed' hits
     * the `awaiting_settlement` exit, and with no UPDATE trigger nothing ever revisited it.
     * The row settled, the wallet moved, and the journal was permanently short.
     *
     * Re-posting is safe by construction rather than by care: `ledger_post_pair` is
     * `ON CONFLICT (ref) DO NOTHING` on the deterministic ref `tx:<id>`, so a row that is
     * already journalled writes nothing, moves no balance, and returns 0. That is also why
     * this fires on any UPDATE rather than only on a status transition — cheap when there is
     * nothing to do, and it cannot double-post.
     *
     * Note this does NOT make the journal mutable: a correction to an already-posted row
     * still requires a new reversing entry, because the original ref is taken.
     */
    `CREATE OR REPLACE TRIGGER transactions_post_to_ledger_after_update
       AFTER UPDATE ON transactions
       FOR EACH ROW EXECUTE FUNCTION transactions_post_to_ledger_fn()`,
  ];
}

/** Seed rows for the chart of accounts and the posting rules. Idempotent. */
export function ledgerSeedCommands(): string[] {
  const accounts = CORE_ACCOUNTS.map((a) => {
    const side = a.type === "ASSET" || a.type === "EXPENSE" ? "DEBIT" : "CREDIT";
    const esc = (s: string) => s.replace(/'/g, "''");
    return `
      INSERT INTO ledger_accounts (code, name, type, currency, normal_side, allow_negative, owner_kind, note)
      VALUES ('${esc(a.code)}', '${esc(a.name)}', '${a.type}', '${a.currency}', '${side}',
              ${a.allowNegative}, 'PLATFORM', '${esc(a.note)}')
      ON CONFLICT (code) DO UPDATE
        SET name = EXCLUDED.name, type = EXCLUDED.type, currency = EXCLUDED.currency,
            normal_side = EXCLUDED.normal_side, allow_negative = EXCLUDED.allow_negative,
            note = EXCLUDED.note`;
  });

  const rules = POSTING_RULES.map((r) => {
    const esc = (s: string) => s.replace(/'/g, "''");
    return `
      INSERT INTO ledger_posting_rules (txn_type, wallet_side, counter_code, note)
      VALUES ('${esc(r.txnType)}', '${r.walletSide}', '${esc(r.counterCode)}', '${esc(r.note)}')
      ON CONFLICT (txn_type) DO UPDATE
        SET wallet_side = EXCLUDED.wallet_side, counter_code = EXCLUDED.counter_code,
            note = EXCLUDED.note`;
  });

  // Every account needs a cache row so the trial balance covers it even at zero.
  const seedBalances = `
    INSERT INTO ledger_account_balances (account_id, balance_minor, entry_count)
    SELECT a.id, 0, 0 FROM ledger_accounts a
    ON CONFLICT (account_id) DO NOTHING`;

  return [...accounts, ...rules, seedBalances];
}

/**
 * Ensure the journal exists. Safe to run on every boot.
 *
 * Note the ordering: DDL and functions first, then seeds, because the posting trigger
 * resolves `suspense:unmapped` by code and would otherwise create it with defaults.
 */
export async function ensureDoubleEntryLedger(): Promise<void> {
  const client = await pool.connect();
  try {
    /*
     * A bound on how long any statement here may WAIT for a lock.
     *
     * Replacing the trigger on `transactions` needs ACCESS EXCLUSIVE on it, and a DDL request
     * that is waiting also queues every reader and writer that arrives behind it — so an
     * unbounded wait during boot turns a routine migration into a ledger-wide stall for as
     * long as some in-flight statement holds its lock. Failing instead is the better outcome:
     * the caller already treats this whole migration as non-fatal and retries on next boot,
     * and until it succeeds the journal is merely absent rather than the product being down.
     *
     * Session-level `SET` rather than `SET LOCAL` because these statements run in autocommit;
     * `SET LOCAL` outside a transaction is a no-op that only warns.
     */
    await client.query(`SET lock_timeout = '5s'`);
    for (const cmd of doubleEntryLedgerCommands()) {
      await client.query(cmd);
    }
    for (const cmd of ledgerSeedCommands()) {
      await client.query(cmd);
    }
  } finally {
    /*
     * Reset before the connection returns to the pool, or every later query on it inherits
     * the timeout. `RESET` is cheap and a failure here must not mask a migration error.
     */
    await client.query(`RESET lock_timeout`).catch(() => {});
    client.release();
  }
}
