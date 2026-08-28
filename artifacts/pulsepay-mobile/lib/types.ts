export interface User {
  id: number;
  email: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  tag?: string;
  kycTier: number;
  referralCode?: string;
  pinSet?: boolean;
  /*
   * REMOVED: `accountNumber` and `transferPinHash`.
   *
   * Neither is ever sent by the API, and declaring them here is what let two real
   * bugs typecheck for months:
   *
   *   - `users` has no `account_number` column at all (only `walletAccountReference`).
   *     The home screen read `user?.accountNumber` as its fallback and therefore
   *     always rendered "Verify to get your account number", for every customer,
   *     however verified. The NUBAN lives in `virtual_accounts` and is served by
   *     `GET /api/virtual-account`.
   *   - `transferPinHash` is stripped by `toSafeUser` (it is a bcrypt hash — it must
   *     never leave the server). Security Center read `!!user.transferPinHash` to
   *     decide whether a PIN was set, so the answer was permanently "no": the
   *     badge said Not set, the posture stayed insecure, and enabling biometric
   *     approval was refused with "Set your transaction PIN first" to customers who
   *     already had one.
   *
   * Use the server's presence flags below instead. They exist precisely so the
   * client never needs the secret.
   */
  /** True when a transaction PIN is set. Derived server-side by `toSafeUser`. */
  hasPin?: boolean;
  /**
   * True when the PIN is set AND usable right now. False during a forced reset,
   * which is why this is separate from `hasPin` — prompting for a PIN that the
   * server will reject is worse than sending the customer to set a new one.
   */
  pinReady?: boolean;
  walletBalance?: number;
  phone?: string;
  phoneVerified?: boolean;
  dateOfBirth?: string;
  /** Avatar: a DiceBear URL or a base64 data URL. */
  profileImageUrl?: string | null;
  /** A one-time name edit granted by support; names are editable only when true. */
  allowNameEdit?: boolean;
  createdAt?: string;
}

export interface Wallet {
  /** Wallet row id — used to resolve transaction direction on ambiguous rows. */
  id?: number;
  /**
   * The balance, as the API actually sends it: a STRING.
   *
   * It was declared `number`, and it never was one. `wallets.balance` is a PostgreSQL
   * `numeric` column, and both node-postgres and Drizzle return those as strings rather
   * than risk float precision loss on money — correct of them, and quietly incompatible
   * with this declaration.
   *
   * The lie was invisible because nothing threw. `"19000.00".toLocaleString('en-NG', …)`
   * is a real method call that ignores its options and returns the string, so the balance
   * hero rendered `₦19000.00` with no thousands separator while transaction rows on the
   * same screen showed `-₦1,000.00` — those coerce with `Number()` first.
   *
   * Typed honestly here so a call site that does arithmetic has to coerce deliberately.
   * `formatNaira` accepts both and coerces, so display is covered everywhere.
   */
  balance: string | number;
  /*
   * REMOVED: `accountNumber` and `virtualAccount`.
   *
   * `GET /api/wallet` returns the `wallets` row — id, userId, balance, currency — and
   * joins nothing. Neither field has ever been in that response. Declaring them here
   * is what allowed the home screen to read
   * `walletQ.data?.virtualAccount?.accountNumber || user?.accountNumber` and typecheck
   * cleanly while being `undefined` for every customer, which is why every customer was
   * told to "Verify to get your account number" regardless of their KYC state.
   *
   * The account number comes from `virtual_accounts` via `GET /api/virtual-account`,
   * and on the client only from `hooks/useAccountNumber.ts`. Keeping these declarations
   * would let the same wrong read be written again and still compile.
   */
}

/**
 * The customer's funding account, as `GET /api/virtual-account` returns it.
 *
 * There is deliberately no `provider` field. The server decides whether an account
 * belongs to the current provider and simply does not return rows that do not — a
 * legacy Monnify/Wema record is filtered out server-side, so the client is never in a
 * position to display one or to have an opinion about it.
 */
export interface VirtualAccount {
  accountNumber: string;
  bankName: string;
  accountName: string;
}

/**
 * A wallet ledger row, exactly as `GET /api/transactions` and
 * `GET /api/transactions/:id` return it (the raw `transactions` table row).
 *
 * The taxonomy — direction, category, label, icon — is derived from `type` and
 * `direction` by `lib/transactionsLogic.ts`, not stored here, so this stays a
 * faithful mirror of the backend shape. There are deliberately NO counterparty
 * (recipient/sender) or fee columns: the backend does not return them on this
 * endpoint.
 */
export interface Transaction {
  id: number;
  /** Immutable public reference (uuid) shown to the customer and on receipts. */
  walletTransactionReference: string;
  /** Provider-side reference (9PSB / Flutterwave / internal), when present. */
  gatewayTransactionReference?: string | null;
  fromWalletId?: number | null;
  toWalletId?: number | null;
  /** Numeric string, e.g. "1500.00". Parse with `parseAmount`. */
  amount: string;
  availableBalanceBefore?: string | null;
  availableBalanceAfter?: string | null;
  /** Business category: funding | transfer_out | transfer_in | airtime | ... */
  type: string;
  /** Normalised money direction, when the backend populated it. */
  direction?: 'CREDIT' | 'DEBIT' | null;
  /** completed | pending | failed | refunded | reversed | processing */
  status: string;
  note?: string | null;
  transferNote?: string | null;
  createdAt: string;
}

export interface Card {
  /** Internal DB integer id */
  id: number;
  /** External UUID used in API subroutes (/api/cards/:cardId/reveal etc.) */
  cardId: string;
  /** Masked number string, e.g. "**** **** **** 4321" */
  maskedNumber: string;
  expiryMonth: string;
  expiryYear: string;
  currency: string;
  /** Numeric balance as string from backend */
  balance: string | number;
  status: 'active' | 'frozen' | 'terminated' | 'pending';
  alertsEnabled?: boolean;
  createdAt?: string;
  /** Embossed name. Web prints this on the card as CARD HOLDER. */
  nameOnCard?: string | null;
  /** Card network, e.g. "MASTERCARD". Drives which network mark is drawn. */
  cardType?: string | null;
  /**
   * Whether a card PIN has been set.
   *
   * This is `hasCardPin`, not `cardPinHash`. `toSafeCard` deletes the hash and
   * derives this flag — so the old declaration described a field that never
   * arrived, and every screen reading it concluded "no card PIN" forever. After
   * successfully setting one, the row still offered to "Set a PIN".
   */
  hasCardPin?: boolean;
  onlinePaymentsEnabled?: boolean;
  contactlessEnabled?: boolean;
  spendingLimitUsd?: number | string | null;
}

export interface CardReveal {
  /** Full card number with spaces, e.g. "5412 1234 5678 9012" */
  fullCardNumber: string;
  /** Omitted rather than faked when the issuer does not supply it. */
  cvv?: string;
  cvvAvailable?: boolean;
  expiryMonth: string;
  expiryYear: string;
}

/** GET /api/cards/pricing — what a card costs, before the customer commits. */
export interface CardPricing {
  ngnPerUsd?: number | null;
  issuance: Record<string, { amountNgn: number; priced: string }>;
  maintenance: Record<
    string,
    {
      amountNgn: number;
      priced: string;
      everyDays: number | null;
      freeForFirstDays: number | null;
    }
  >;
  nonPayment?: { warningAfterDays?: number | null; terminatedAfterDays?: number | null };
}

/** A merchant holding a stored-credential token against a card. */
export interface MerchantToken {
  id: string;
  merchantName: string;
  status?: string;
  /**
   * When this merchant last charged the card.
   *
   * Named to match the API DTO. It was previously declared as `lastUsedAt`, which
   * the server never sends, so the card screen's "last charged" line was always
   * undefined and every row silently fell back to the generic "Can charge this
   * card" caption — hiding the real charge history even when it was present.
   */
  lastChargeDate?: string | null;
  lastChargeAmount?: number | null;
  currency?: string | null;
  merchantId?: string | null;
  category?: string | null;
  createdAt?: string | null;
}

export interface Vault {
  id: number;
  name: string;
  target: number;
  balance: number;
  currency?: string;
  status?: string;
  createdAt?: string;
}

export interface Bank {
  code: string;
  name: string;
}

export interface AccountVerification {
  accountName: string;
  accountNumber: string;
}

export interface PinVerifyResult {
  valid: boolean;
}
