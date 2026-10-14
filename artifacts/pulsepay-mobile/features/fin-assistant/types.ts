import type { ReactNode } from 'react';

export type FinPaymentKind =
  | 'transfer'
  | 'airtime'
  | 'data'
  | 'electricity'
  | 'cable';

export interface FinAssistantPalette {
  background: string;
  card: string;
  border: string;
  foreground: string;
  mutedForeground: string;
  primary: string;
  primaryForeground: string;
  destructive: string;
  success: string;
}

export interface FinAssistantOption {
  id: string;
  label: string;
}

export interface FinAssistantBank extends FinAssistantOption {
  code: string;
}

export interface FinAssistantPlan extends FinAssistantOption {
  price: number;
  payable?: number;
  itemId?: string;
  purchasable?: boolean;
}

export interface FinAssistantPlanCatalogue {
  available: boolean;
  network: string | null;
  plans: FinAssistantPlan[];
  reason?: string;
}

export interface FinAssistantBiller {
  id: string;
  label: string;
  packages: FinAssistantPlan[];
}

export interface FinAssistantRecipient {
  kind: 'internal' | 'external';
  accountNumber: string;
  accountName: string;
  bankCode?: string;
  bankName: string;
  userId?: string;
}

export type FinAssistantRecipientResolution =
  | { status: 'needs_bank' }
  | { status: 'unresolved'; message: string }
  | { status: 'self'; message: string }
  | { status: 'resolved'; recipient: FinAssistantRecipient };

export interface FinAssistantBillerVerification {
  status: 'ok' | 'not_found' | 'unavailable';
  customerName?: string;
  message?: string;
}

export interface FinPaymentDraft {
  kind: FinPaymentKind;
  amount: number;
  recipient?: FinAssistantRecipient;
  note?: string;
  network?: string;
  phoneNumber?: string;
  planId?: string;
  provider?: string;
  meterNumber?: string;
  meterType?: 'prepaid' | 'postpaid';
  smartcardNumber?: string;
  planName?: string;
  itemId?: string;
}

export interface FinAssistantQuote {
  amount: number;
  fee: number;
  total: number;
  note?: string;
}

export type FinAssistantPaymentResult =
  | { status: 'completed'; message: string }
  | { status: 'pending'; message: string }
  | { status: 'refunded'; message: string }
  | { status: 'unknown'; message: string };

export interface FinPaymentAdapter {
  options: {
    networks: FinAssistantOption[];
    cableProviders: FinAssistantOption[];
    electricityProviders: FinAssistantOption[];
  };
  newIdempotencyKey(): string;
  getBanks(): Promise<FinAssistantBank[]>;
  resolveRecipient(
    accountNumber: string,
    bankCode?: string,
  ): Promise<FinAssistantRecipientResolution>;
  getDataPlans(phoneNumber: string): Promise<FinAssistantPlanCatalogue>;
  getBillers(kind: 'cable' | 'electricity'): Promise<FinAssistantBiller[]>;
  verifyBiller(input: {
    kind: 'cable' | 'electricity';
    productKey: string;
    customerId: string;
    itemId?: string;
  }): Promise<FinAssistantBillerVerification>;
  quote(input: {
    kind: FinPaymentKind;
    amount: number;
    billerId?: string;
  }): Promise<FinAssistantQuote>;
  submitPayment(input: {
    draft: FinPaymentDraft;
    pin: string;
    idempotencyKey: string;
  }): Promise<FinAssistantPaymentResult>;
}

export interface FinPinStepProps {
  summary: string;
  loading: boolean;
  error?: string;
  attemptsLeft?: number | null;
  onComplete: (pin: string) => void;
  onBack: () => void;
}

export interface FinPaymentAssistantProps {
  adapter: FinPaymentAdapter;
  palette: FinAssistantPalette;
  renderPinStep: (props: FinPinStepProps) => ReactNode;
  onPaymentComplete?: () => void;
}
