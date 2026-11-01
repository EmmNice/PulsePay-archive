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
  hasPin?: boolean;
  pinReady?: boolean;
  pinResetRequired?: boolean;
  walletBalance?: number;
  phone?: string;
  phoneVerified?: boolean;
  /** Email verified. */
  isVerified?: boolean;
  /** Server registration step: ACCOUNT | VERIFY | PROFILE | COMPLETE (legacy PERSONAL/ADDRESS). */
  onboardingStep?: string;
  dateOfBirth?: string;
  gender?: string | null;
  /** Canonical registration street line; `address` is the derived display string. */
  streetAddress?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  lga?: string | null;
  postalCode?: string | null;
  placeOfBirth?: string | null;
  bvnVerified?: boolean;
  profileImageUrl?: string | null;
  allowNameEdit?: boolean;
  effectiveLimits?: {
    label: string;
    perTransaction: number;
    daily: number;
    balanceCap: number | null;
    /** The ₦20,000 / 24-hour limit after a new device or a phone-number change, while it applies. */
    reducedLimit?: ReducedLimit | null;
  };
  createdAt?: string;
}

export interface ReducedLimit {
  amount: number;
  until: string;
  reason: 'NEW_DEVICE' | 'PHONE_CHANGE';
  message: string;
}

export interface Wallet {
  id?: number;
  balance: string | number;
}

export interface VirtualAccount {
  accountNumber: string;
  bankName: string;
  accountName: string;
}

export interface Transaction {
  id: number;
  walletTransactionReference: string;
  gatewayTransactionReference?: string | null;
  customerReference?: string | null;
  fromWalletId?: number | null;
  toWalletId?: number | null;
  amount: string;
  availableBalanceBefore?: string | null;
  availableBalanceAfter?: string | null;
  type: string;
  direction?: 'CREDIT' | 'DEBIT' | null;
  status: string;
  note?: string | null;
  transferNote?: string | null;
  createdAt: string;
  counterpartyName?: string | null;
  counterpartyBank?: string | null;
  /** The bank's logo, from the server's logo service. Absent when we do not know the bank. */
  counterpartyBankLogoUrl?: string | null;
  counterpartyAccountNumber?: string | null;
  counterpartyIsPulsePay?: boolean | null;
  displayTitle?: string | null;
  meterToken?: string | null;
}

export interface Card {
  id: number;
  cardId: string;
  maskedNumber: string;
  expiryMonth: string;
  expiryYear: string;
  currency: string;
  balance: string | number;
  status:
    | 'active'
    | 'frozen'
    | 'terminated'
    | 'pending'
    | 'freeze_pending'
    | 'unfreeze_pending'
    | 'termination_pending';
  state?: 'ACTIVE' | 'FROZEN_BY_CUSTOMER' | 'MAINTENANCE_DUE' | 'FROZEN_BY_PULSEPAY' | 'TERMINATED';
  stateLabel?: string;
  canUnfreeze?: boolean;
  freezeMessage?: string | null;
  alertsEnabled?: boolean;
  createdAt?: string;
  nameOnCard?: string | null;
  cardType?: string | null;
  hasCardPin?: boolean;
  issuerHoldsPin?: boolean;
  supportsMerchantTokens?: boolean;
  tapToPayEligible?: boolean;
  onlinePaymentsEnabled?: boolean;
  contactlessEnabled?: boolean;
  spendingLimitUsd?: number | string | null;
  issuanceId?: string;
  issuanceStatus?: import('./cardIssuance').CardIssuanceStatus;
  issuanceOperatorActionRequired?: boolean;
  issuanceMessage?: string | null;
}

export interface CardBillingAddress {
  street: string;
  postalCode: string;
  city?: string;
  state?: string;
  country?: string;
}

export interface CardReveal {
  fullCardNumber: string;
  cvv?: string;
  cvvAvailable?: boolean;
  expiryMonth: string;
  expiryYear: string;
  billingAddress?: CardBillingAddress;
  billingAddressLine?: string;
}

export interface IssuanceQuote {
  currency: 'USD' | 'NGN';
  amountNgn: number;
  priced: string;
  amountUsd: number | null;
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

export interface MerchantToken {
  id: string;
  merchantName: string;
  status?: string;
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
  /** Lock terms, from the server. A vault with no lock is flexible: no early-break penalty. */
  isLocked?: boolean;
  lockUntil?: string | null;
}

export interface Bank {
  code: string;
  name: string;
  logoUrl?: string | null;
}

export interface AccountVerification {
  accountName: string;
  accountNumber: string;
}

export interface PinVerifyResult {
  valid: boolean;
}

export interface CardRecovery {
  restricted: boolean;
  outstandingNgn: number;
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
