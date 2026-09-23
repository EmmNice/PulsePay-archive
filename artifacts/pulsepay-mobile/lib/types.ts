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
  /**
   * The customer's EFFECTIVE limits and label, resolved server-side and grant-aware.
   *
   * This is how an approved Ultimate customer sees "Ultimate" and their real ₦5,000,000 figures
   * instead of the hardcoded "Pro Tier / ₦2,000,000" tier row. Optional because an older app build
   * predates the field and because the server only sets it on `GET /api/auth/user`; screens fall
   * back to the local `TIER_DISPLAY` table when it is absent. `balanceCap` is `null` when the
   * customer is uncapped.
   */
  effectiveLimits?: {
    label: string;
    perTransaction: number;
    daily: number;
    balanceCap: number | null;
  };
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
 * faithful mirror of the backend shape.
 *
 * The counterparty fields below were added when the list route began resolving them. The note that
 * used to sit here said there were "deliberately NO counterparty columns: the backend does not return
 * them" — accurate at the time, and the reason a transfer's title had to fall back to the sender's own
 * narration. There is still no FEE column on this endpoint.
 */
export interface Transaction {
  id: number;
  /**
   * Immutable unique identifier for the ledger row (uuid).
   *
   * Rendered as "Transaction ID", NOT as "Reference" — see `customerReference` below. It used
   * to claim the "Reference" label whenever there was no provider reference, which put
   * `f5a58724-351a-4d6a-…` in front of a customer as the thing they were meant to quote.
   */
  walletTransactionReference: string;
  /** Provider-side reference (9PSB / Flutterwave / internal), when present. */
  gatewayTransactionReference?: string | null;
  /**
   * The reference to SHOW the customer, decided by the server in `withCounterparties`.
   *
   * One field instead of a fallback chain over the two columns above, so the detail screen, the
   * receipt and the emailed receipt cannot disagree. A real provider reference wins; rows that
   * never touched a provider get a readable `TXN-YYYYMMDD-NNNN` form derived from the row's own
   * id and date. Optional so a response from an older server still renders.
   */
  customerReference?: string | null;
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
  /**
   * The person or account on the other side, resolved server-side per request.
   *
   * Not a stored column — the server derives it from the counterparty wallet, or from the
   * `bank_transfers` row the ledger entry references. Absent when the row has no counterparty (an
   * airtime purchase) or when one exists but cannot be named (a closed account); both fall back to
   * the type label rather than to a blank title. See transactions/counterparty.ts on the server.
   */
  counterpartyName?: string | null;
  /** "PulsePay" for an internal transfer, the recipient's bank for an external one. */
  counterpartyBank?: string | null;
  counterpartyAccountNumber?: string | null;
  /**
   * `note`, cleaned for a human by the server on READ.
   *
   * Not a stored column either. Cable and electricity rows were noted with machine text — the
   * brand doubled ("DStv DStv Padi"), or the provider's slug and a bare fourteen-digit IUC spliced
   * into prose ("DSTV (dstv-padi-n4-400) for IUC: 2488624255"). `withCounterparties` attaches this
   * alongside the raw `note`, which stays because it is the audit text.
   *
   * Sent only when it DIFFERS from the note, and optional besides — an app build outlives a server
   * rollback, so every read of this must fall back to `note`. See bills/productTitle.ts on the
   * server.
   */
  displayTitle?: string | null;
  /**
   * The prepaid electricity token, verbatim from the provider.
   *
   * Its own column on the ledger row, so it is no longer read out of the middle of `note`. It used
   * to be appended to the note as ". Token: <digits>", which put it inside the receipt's "Meter
   * number" row with nothing to separate the two numbers. Optional because rows written before the
   * synchronous purchase path populated the column carry it only in the note, and `receiptFields`
   * still recovers it from there for those.
   */
  meterToken?: string | null;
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
  /**
   * Storage vocabulary, and WIDER than it looks.
   *
   * The server's `CardStatus` also has `freeze_pending`, `unfreeze_pending` and
   * `termination_pending`, which this union used to omit — so a card mid-transition
   * type-checked as impossible while arriving perfectly happily at runtime, and the badge
   * rendered the literal string `FREEZE_PENDING` at the customer.
   *
   * Prefer `state` below for anything the customer reads. This stays for the places that
   * legitimately need the raw value.
   */
  status:
    | 'active'
    | 'frozen'
    | 'terminated'
    | 'pending'
    | 'freeze_pending'
    | 'unfreeze_pending'
    | 'termination_pending';
  /**
   * The customer-facing state, derived by the server.
   *
   * `status` cannot answer "what can I do with this card, and who decided that?" —
   * `frozen` covers both a freeze the customer applied and one PulsePay imposed for unpaid
   * fees or suspected fraud. Those need different words and different buttons.
   *
   * Computed in `api-server/src/cards/status.ts` and exposed by `toSafeCard`, deliberately
   * NOT re-derived here: one rule, two clients, and mapping it twice is how web and mobile
   * end up disagreeing about what a frozen card means.
   */
  state?: 'ACTIVE' | 'FROZEN_BY_CUSTOMER' | 'MAINTENANCE_DUE' | 'FROZEN_BY_PULSEPAY' | 'TERMINATED';
  /** Short label for a badge. One wording, both clients. */
  stateLabel?: string;
  /**
   * Whether the customer may lift this freeze themselves.
   *
   * False for a PulsePay or issuer freeze. Used to disable the Unfreeze control rather
   * than offering it and letting the server's 403 explain — the difference between a
   * product that says no and one that looks broken.
   */
  canUnfreeze?: boolean;
  /** Why it is frozen and what clears it. Null unless PulsePay froze it. */
  freezeMessage?: string | null;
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
  /**
   * Whether the card's ISSUER holds a PIN — i.e. whether a terminal would ever ask for one.
   *
   * Derived by the server in `toSafeCard`, so web and mobile cannot disagree about it. False
   * for USD cards: Swerv have confirmed there is no PIN-management API for USD Visa or
   * Mastercard virtual cards, and that those products are intended for online,
   * card-not-present use and are not expected to need a PIN.
   *
   * Read as `!== false`, never as a truthy check — an older server omits it, and the right
   * behaviour then is the previous one rather than telling every customer their PIN is
   * PulsePay-only because a field is missing.
   */
  issuerHoldsPin?: boolean;
  /**
   * Whether this card's issuer can list and revoke the merchants holding billing access to it.
   *
   * Derived by the server in `toSafeCard` from the adapter's own declaration. False for a
   * Swerv-issued card: Swerv has no merchant-token API, so the Connected Subscriptions screen
   * could only ever show an error — and it showed the generic "Something went wrong on our side.
   * Please try again", which asks a customer to retry the impossible and then to contact support
   * about a feature their card does not have.
   *
   * Read as `=== false`, never as a truthy check, for the same reason as `issuerHoldsPin`: an
   * older server omits the field, and the previous behaviour is the safer default there.
   */
  supportsMerchantTokens?: boolean;
  /**
   * Whether this card may be added to Apple Pay / Google Pay ("tap to pay").
   *
   * Server-derived in `toSafeCard`: true only for USD Visa/Mastercard, which the issuer has
   * confirmed are network-tokenised for both wallets; NGN Verve is not supported. Read as a truthy
   * check, and note it is only HALF the gate — the guidance is shown only when this is true AND the
   * `wallet_provisioning_enabled` control is on (GET /api/cards/wallet-provisioning).
   */
  tapToPayEligible?: boolean;
  onlinePaymentsEnabled?: boolean;
  contactlessEnabled?: boolean;
  spendingLimitUsd?: number | string | null;
}

/**
 * The billing address the CARD ISSUER holds — not the cardholder's own address.
 *
 * Foreign merchants AVS-check the address typed at checkout against this one, and
 * for a USD card it is a US address the issuer assigns. A customer who enters their
 * Nigerian address instead is declined, which is why this is shown alongside the
 * PAN and CVV rather than left for support to explain.
 */
export interface CardBillingAddress {
  street: string;
  postalCode: string;
  city?: string;
  state?: string;
  country?: string;
}

export interface CardReveal {
  /** Full card number with spaces, e.g. "5412 1234 5678 9012" */
  fullCardNumber: string;
  /** Omitted rather than faked when the issuer does not supply it. */
  cvv?: string;
  cvvAvailable?: boolean;
  expiryMonth: string;
  expiryYear: string;
  /** Absent when the issuer supplied no usable address — never partially filled. */
  billingAddress?: CardBillingAddress;
  /** The same address on one line, ready to copy: "1603 Capitol Avenue, Cheyenne, …" */
  billingAddressLine?: string;
}

/** GET /api/cards/pricing — what a card costs, before the customer commits. */
/**
 * `GET /api/cards/issuance-quote` — what creating a card costs right now, with the rate.
 *
 * Distinct from `CardPricing`, which is a cached price LIST. This is the figure a customer is
 * about to be charged, so it carries the rate it was computed at and an expiry.
 *
 * `amountUsd`, `baseRate` and `rateSource` are null for an NGN card: it is priced directly in
 * naira, so there is no conversion and no rate. The UI must not invent one.
 *
 * Mirrors the web declaration in pulsepay-web/src/pages/VirtualCards.tsx — there is no shared
 * package between the two clients, which is the established arrangement in this repo.
 */
export interface IssuanceQuote {
  currency: 'USD' | 'NGN';
  /** What will actually be debited from the naira wallet. The authoritative figure. */
  amountNgn: number;
  /** The price as quoted, e.g. `$3` or `₦2,000`. */
  priced: string;
  amountUsd: number | null;
  /** The WHOLESALE rate the naira was computed at — no markup on our own fee. Null for NGN. */
  baseRate: number | null;
  rateSource: 'operator' | 'env' | 'fallback' | null;
  quotedAt: string;
  expiresAt: string;
  expiresInSeconds: number;
}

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

/**
 * `GET /api/cards/recovery` — what the customer owes on a reversed card withdrawal.
 *
 * A withdrawal the issuer confirmed and then took back after the naira had already been
 * credited. The debt is recovered from incoming funds automatically; until it is settled,
 * outbound money movement is paused. Available WHILE restricted, deliberately — seeing what
 * is owed is the one thing the restriction must not block.
 */
export interface CardRecovery {
  restricted: boolean;
  outstandingNgn: number;
  /** What clears it. `"ADD_FUNDS"` while anything is owed, null once settled. */
  resolution: 'ADD_FUNDS' | null;
  obligations: Array<{
    id: number;
    reason: string;
    amountNgn: number;
    recoveredNgn: number;
    outstandingNgn: number;
    createdAt: string;
  }>;
}
