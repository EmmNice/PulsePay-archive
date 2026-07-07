export interface User {
  id: number;
  email: string;
  firstName: string;
  lastName: string;
  accountNumber: string;
  tag?: string;
  kycTier: number;
  referralCode?: string;
  pinSet?: boolean;
  walletBalance?: number;
  createdAt?: string;
}

export interface Wallet {
  balance: number;
  accountNumber?: string;
  virtualAccount?: VirtualAccount;
}

export interface VirtualAccount {
  accountNumber: string;
  bankName: string;
  accountName: string;
}

export interface Transaction {
  id: number;
  type: 'debit' | 'credit';
  amount: number;
  description: string;
  createdAt: string;
  status: 'success' | 'pending' | 'failed';
  reference?: string;
  narration?: string;
  recipientName?: string;
  senderName?: string;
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
