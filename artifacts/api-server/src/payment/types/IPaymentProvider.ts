import type {
  VirtualAccountDTO,
  BvnVerificationDTO,
  NinVerificationDTO,
  VerifiedIdentityDTO,
  WalletTierUpgradeDTO,
  WalletTierUpgradeDocuments,
  BankDTO,
  BankAccountDTO,
  DisbursementDTO,
  TransactionStatusDTO,
  TransactionQueryContext,
  CardPaymentInitDTO,
  CardPaymentVerifyDTO,
  VirtualCardDTO,
  CardFundingReceipt,
  CardWithdrawalReceipt,
  CardStatusDTO,
  CardTransactionDTO,
  CustomerDTO,
  CustomerExactMatchLookup,
  VerifiedKycProfile,
  MerchantTokenDTO,
  WebhookEventDTO,
  HealthCheckDTO,
} from "./dtos.js";

export type { HealthCheckDTO };

export type ProviderName = "psb" | "swerv" | "flutterwave" | "mock";

export interface IPaymentProvider {
  readonly providerName: ProviderName;

  createVirtualAccount(params: {
    accountReference: string;
    accountName: string;
    customerEmail: string;
    customerName: string;
    bvn?: string;
  }): Promise<VirtualAccountDTO>;

  getVirtualAccount(accountReference: string): Promise<VirtualAccountDTO>;

  verifyBvn(params: {
    bvn: string;
    name: string;
    dateOfBirth: string;
    mobileNo: string;
    image?: string;
    transactionRef?: string;
  }): Promise<BvnVerificationDTO>;

  verifyNin(
    nin: string,
    opts?: { phoneNo?: string; transactionRef?: string; image?: string },
  ): Promise<NinVerificationDTO>;

  completeIdentityOtp(
    transactionRef: string,
    otp: string,
  ): Promise<{ verified: boolean; message: string; responseCode?: string; identity?: VerifiedIdentityDTO }>;

  upgradeWalletTier(params: {
    accountNumber: string;
    bvn: string;
    nin: string;
    accountName: string;
    phoneNumber: string;
    tier: "2" | "3";
    email: string;
    documents?: WalletTierUpgradeDocuments;
  }): Promise<WalletTierUpgradeDTO>;

  upgradeWalletToTier3?(params: {
    accountNumber: string;
    bvn: string;
    nin: string;
    proofOfAddressVerification: string;
  }): Promise<WalletTierUpgradeDTO>;

  getBanks(forceRefresh?: boolean): Promise<BankDTO[]>;

  verifyBankAccount(
    accountNumber: string,
    bankCode: string,
  ): Promise<BankAccountDTO>;

  disburseFunds(params: {
    amount: number;
    reference: string;
    narration: string;
    destinationBankCode: string;
    destinationAccountNumber: string;
    destinationAccountName: string;
    currency?: string;
    sourceAccountNumber: string;
    idempotencyKey?: string;
  }): Promise<DisbursementDTO>;

  getDisbursementStatus(
    reference: string,
    ctx?: TransactionQueryContext,
  ): Promise<DisbursementDTO>;

  verifyTransaction(
    transactionReference: string,
    ctx?: TransactionQueryContext,
  ): Promise<TransactionStatusDTO>;

  initializeCardPayment(params: {
    email: string;
    amountNgn: number;
    reference: string;
    callbackUrl: string;
    customerName?: string;
    metadata?: Record<string, unknown>;
  }): Promise<CardPaymentInitDTO>;

  verifyCardPayment(reference: string): Promise<CardPaymentVerifyDTO>;

  createVirtualCard(params: {
    userId: string;
    currency: string;
    nameOnCard: string;
    fundingAmountUsd?: number;
    network?: string;
    cardholder?: {
      phone: string;
      documentType?: string;
      documentNumber?: string;
    };
  }): Promise<VirtualCardDTO>;

  getVirtualCard(cardId: string): Promise<VirtualCardDTO>;

  listVirtualCards(userId: string): Promise<VirtualCardDTO[]>;

  freezeVirtualCard(cardId: string): Promise<CardStatusDTO>;

  unfreezeVirtualCard(cardId: string): Promise<CardStatusDTO>;

  terminateVirtualCard(cardId: string): Promise<void>;

  fundVirtualCard(
    cardId: string,
    amount: number,
    currency: string,
  ): Promise<CardFundingReceipt>;

  withdrawFromVirtualCard(
    cardId: string,
    amount: number,
    currency: string,
  ): Promise<CardWithdrawalReceipt>;

  setCardPin?(cardId: string, pin: string): Promise<void>;

  readonly cardPinCurrencies?: readonly string[];

  readonly supportsMerchantTokens?: boolean;

  readonly withdrawalSettlement?: "SYNCHRONOUS" | "CONFIRMED_BY_WEBHOOK";

  getCardTransactions(cardId: string): Promise<CardTransactionDTO[]>;

  createCustomer(params: {
    firstName: string;
    lastName: string;
    email: string;
    bvn: string;
    dateOfBirth: string;
    phone: string;
    /** Swerv's lowest KYC tier (ONE) requires the full address, postcode included. */
    address?: { street: string; city: string; state: string; postalCode: string };
  }): Promise<CustomerDTO>;

  verifyCustomerAddress(params: {
    customerId: string;
    address: string;
    city: string;
    state: string;
    country?: string;
    documentType?: string;
    documentUrl?: string;
  }): Promise<CustomerDTO>;

  getCustomer(customerId: string): Promise<CustomerDTO>;

  /**
   * Optional read-only recovery capability. Implementations must return only a unique exact
   * verified-identity match, never a candidate collection.
   */
  findCustomerByExactMatch?(params: CustomerExactMatchLookup): Promise<CustomerDTO | null>;

  submitCustomerKyc(params: {
    customerId: string;
    profile: VerifiedKycProfile;
  }): Promise<CustomerDTO>;

  terminateCustomerCards(customerId: string): Promise<void>;

  listMerchantTokens(cardId: string): Promise<MerchantTokenDTO[]>;

  revokeMerchantToken(
    cardId: string,
    tokenId: string,
  ): Promise<{ success: boolean; merchantName: string }>;

  processWebhook(
    rawPayload: Record<string, unknown>,
    signature: string,
  ): Promise<WebhookEventDTO>;

  checkProviderHealth(): Promise<HealthCheckDTO>;
}
