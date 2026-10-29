import { pool } from "./db.js";

export const LEDGER_BALANCE_TRIGGER = "ledger_entries_balance_check";
export const LEDGER_APPEND_ONLY_TRIGGERS = [
  "ledger_transactions_append_only",
  "ledger_entries_append_only",
] as const;
export const LEDGER_POSTING_TRIGGER = "transactions_post_to_ledger";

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
    code: "cash:flutterwave:settlement",
    name: "Card collections due from Flutterwave",
    type: "ASSET",
    currency: "NGN",
    allowNegative: true,
    note:
      "Wallet top-ups paid by card through Flutterwave, before Flutterwave pays them out to us. " +
      "The customer pays the processing fee on top, so each top-up is due in full.",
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
    code: "liability:cashback",
    name: "Customer cashback balances",
    type: "LIABILITY",
    currency: "NGN",
    allowNegative: true,
    note: "Cashback owed to customers. Spendable only on airtime and data, never withdrawable.",
  },
  {
    code: "expense:cashback",
    name: "Cashback rewards",
    type: "EXPENSE",
    currency: "NGN",
    allowNegative: true,
    note: "The cost of cashback awarded on airtime and data, net of reversals.",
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

export const POSTING_RULES: Array<{
  txnType: string;
  walletSide: "DEBIT" | "CREDIT";
  /**
   * Counter account when the wallet was CREDITED under this type, if different. `card_funding`
   * names two movements: wallet money loaded onto a virtual card (debit, against the card) and a
   * wallet top-up paid by card (credit, against what Flutterwave owes us).
   */
  creditCounterCode?: string;
  counterCode: string;
  note: string;
}> = [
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
  { txnType: "cashback_redemption", walletSide: "CREDIT", counterCode: "liability:cashback", note: "Cashback balance spent on airtime or data, moved into the wallet for the purchase." },

  { txnType: "airtime", walletSide: "DEBIT", counterCode: "asset:vas_prepaid", note: "Airtime purchase." },
  { txnType: "data", walletSide: "DEBIT", counterCode: "asset:vas_prepaid", note: "Data purchase." },
  { txnType: "cable", walletSide: "DEBIT", counterCode: "asset:vas_prepaid", note: "Cable subscription." },
  { txnType: "electricity", walletSide: "DEBIT", counterCode: "asset:vas_prepaid", note: "Electricity token." },
  { txnType: "subscription", walletSide: "DEBIT", counterCode: "asset:vas_prepaid", note: "Recurring subscription charge." },
  { txnType: "bank_transfer", walletSide: "DEBIT", counterCode: "asset:payouts_in_flight", note: "External payout." },
  { txnType: "transfer_out", walletSide: "DEBIT", counterCode: "liability:internal_clearing", note: "Sending leg of an internal transfer." },
  { txnType: "card_funding", walletSide: "DEBIT", counterCode: "asset:card_at_issuer", creditCounterCode: "cash:flutterwave:settlement", note: "Wallet money loaded onto a card; a credit is a wallet top-up paid by card." },
  { txnType: "card_issuance_fee", walletSide: "DEBIT", counterCode: "income:fees", note: "Card issuance fee." },
  { txnType: "card_maintenance_fee", walletSide: "DEBIT", counterCode: "income:fees", note: "Monthly card maintenance fee." },
  { txnType: "card_failed_txn_fee", walletSide: "DEBIT", counterCode: "income:fees", note: "Declined-transaction fee." },
  { txnType: "card_fee_recovery", walletSide: "DEBIT", counterCode: "income:fees", note: "Arrears collection for a card fee." },
  { txnType: "card_reversal_recovery", walletSide: "DEBIT", counterCode: "asset:card_at_issuer", note: "Recovering a reversed card withdrawal." },
  { txnType: "vault_deposit", walletSide: "DEBIT", counterCode: "liability:vault", note: "Wallet money locked into a vault." },
  { txnType: "cashback_restore", walletSide: "DEBIT", counterCode: "liability:cashback", note: "Cashback a refunded purchase had spent, returned to the cashback balance." },
  { txnType: "vault_break_penalty", walletSide: "DEBIT", counterCode: "income:fees", note: "Early vault break penalty." },
  { txnType: "kyc_lookup_fee", walletSide: "DEBIT", counterCode: "income:fees", note: "BVN/NIN lookup fee." },
  { txnType: "p2p_transfer_fee", walletSide: "DEBIT", counterCode: "income:fees", note: "PulsePay-to-PulsePay transfer fee (after the free allowance)." },
  {
    txnType: "debit",
    walletSide: "DEBIT",
    counterCode: "expense:goodwill",
    note: "Manual admin debit — the mirror of `credit`, so a correction is visible in P&L too.",
  },
];

export function doubleEntryLedgerCommands(): string[] {
  return [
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

    `
    CREATE TABLE IF NOT EXISTS ledger_account_balances (
      account_id   integer PRIMARY KEY REFERENCES ledger_accounts(id),
      balance_minor bigint NOT NULL DEFAULT 0,
      entry_count  bigint NOT NULL DEFAULT 0,
      updated_at   timestamptz NOT NULL DEFAULT now()
    )`,

    `
    CREATE TABLE IF NOT EXISTS ledger_posting_rules (
      txn_type     text PRIMARY KEY,
      wallet_side  text NOT NULL CHECK (wallet_side IN ('DEBIT','CREDIT')),
      counter_code text NOT NULL,
      note         text
    )`,

    // Counter account for a CREDIT under a type whose DEBIT means something else (card_funding).
    `ALTER TABLE ledger_posting_rules ADD COLUMN IF NOT EXISTS credit_counter_code text`,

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

    `DROP TRIGGER IF EXISTS ledger_balances_not_negative ON ledger_account_balances`,
    `CREATE TRIGGER ledger_balances_not_negative
       AFTER INSERT OR UPDATE ON ledger_account_balances
       FOR EACH ROW EXECUTE FUNCTION ledger_assert_not_negative()`,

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
        v_counter_code := CASE
          WHEN v_side = 'CREDIT' AND v_rule.credit_counter_code IS NOT NULL THEN v_rule.credit_counter_code
          ELSE v_rule.counter_code
        END;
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

    `
    CREATE OR REPLACE FUNCTION transactions_post_to_ledger_fn() RETURNS trigger AS $$
    BEGIN
      PERFORM ledger_post_transaction(NEW.id);
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql`,

    `CREATE OR REPLACE TRIGGER transactions_post_to_ledger
       AFTER INSERT ON transactions
       FOR EACH ROW EXECUTE FUNCTION transactions_post_to_ledger_fn()`,

    `CREATE OR REPLACE TRIGGER transactions_post_to_ledger_after_update
       AFTER UPDATE ON transactions
       FOR EACH ROW EXECUTE FUNCTION transactions_post_to_ledger_fn()`,
  ];
}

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
      INSERT INTO ledger_posting_rules (txn_type, wallet_side, counter_code, credit_counter_code, note)
      VALUES ('${esc(r.txnType)}', '${r.walletSide}', '${esc(r.counterCode)}',
              ${r.creditCounterCode ? `'${esc(r.creditCounterCode)}'` : "NULL"}, '${esc(r.note)}')
      ON CONFLICT (txn_type) DO UPDATE
        SET wallet_side = EXCLUDED.wallet_side, counter_code = EXCLUDED.counter_code,
            credit_counter_code = EXCLUDED.credit_counter_code, note = EXCLUDED.note`;
  });

  const seedBalances = `
    INSERT INTO ledger_account_balances (account_id, balance_minor, entry_count)
    SELECT a.id, 0, 0 FROM ledger_accounts a
    ON CONFLICT (account_id) DO NOTHING`;

  return [...accounts, ...rules, seedBalances];
}

export async function ensureDoubleEntryLedger(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`SET lock_timeout = '5s'`);
    for (const cmd of doubleEntryLedgerCommands()) {
      await client.query(cmd);
    }
    for (const cmd of ledgerSeedCommands()) {
      await client.query(cmd);
    }
  } finally {
    await client.query(`RESET lock_timeout`).catch(() => {});
    client.release();
  }
}
