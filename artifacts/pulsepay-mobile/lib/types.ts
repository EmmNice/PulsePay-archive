export interface User {
  id: number;
  email: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  accountNumber: string;
  tag?: string;
  kycTier: number;
  referralCode?: string;
  pinSet?: boolean;
  /** Present when the customer has set a transfer PIN (drives Security Center). */
  transferPinHash?: string | null;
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
  balance: number;
  accountNumber?: string;
  virtualAccount?: VirtualAccount;
}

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
  status: 'active' | 'frozen' | 'terminated';
  alertsEnabled?: boolean;
  createdAt?: string;
}

export interface CardReveal {
  /** Full card number with spaces, e.g. "5412 1234 5678 9012" */
  fullCardNumber: string;
  cvv: string;
  expiryMonth: string;
  expiryYear: string;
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
