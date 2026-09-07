/**
 * MockPaymentProvider — In-memory test double implementing IPaymentProvider.
 *
 * Usage in tests:
 *   const mock = new MockPaymentProvider();
 *   PaymentProviderFactory.override("psb", mock);
 *
 *   // Program the response
 *   mock.setResponse("verifyBvn", { bvn: "****1234", ... });
 *   // Or program an error
 *   mock.setError("verifyBvn", new ProviderUnavailableError("psb", "down"));
 *
 *   // Inspect calls
 *   expect(mock.calls("verifyBvn")).toHaveLength(1);
 */

import type { IPaymentProvider, ProviderName } from "../../types/IPaymentProvider.js";
import { UnsupportedOperationError } from "../../types/errors.js";
import type {
  VirtualAccountDTO,
  BvnVerificationDTO,
  NinVerificationDTO,
  WalletTierUpgradeDTO,
  BankDTO,
  BankAccountDTO,
  DisbursementDTO,
  TransactionStatusDTO,
  CardPaymentInitDTO,
  CardPaymentVerifyDTO,
  VirtualCardDTO,
  CardFundingReceipt,
  CardWithdrawalReceipt,
  CardStatusDTO,
  CardTransactionDTO,
  CustomerDTO,
  MerchantTokenDTO,
  WebhookEventDTO,
  HealthCheckDTO,
} from "../../types/dtos.js";

type CallRecord = { args: unknown[]; timestamp: number };

export class MockPaymentProvider implements IPaymentProvider {
  readonly providerName: ProviderName;

  private readonly _responses = new Map<string, unknown>();
  private readonly _errors = new Map<string, Error>();
  private readonly _calls = new Map<string, CallRecord[]>();

  constructor(providerName: ProviderName = "mock") {
    this.providerName = providerName;
  }

  /** Program a successful response for the named method. */
  setResponse<T>(method: string, response: T): this {
    this._responses.set(method, response);
    this._errors.delete(method);
    return this;
  }

  /** Program an error to be thrown when the named method is called. */
  setError(method: string, error: Error): this {
    this._errors.set(method, error);
    this._responses.delete(method);
    return this;
  }

  /** Return all call records for the named method. */
  calls(method: string): CallRecord[] {
    return this._calls.get(method) ?? [];
  }

  /** Reset all programmed responses, errors, and call records. */
  reset(): void {
    this._responses.clear();
    this._errors.clear();
    this._calls.clear();
  }

  private async handle<T>(method: string, args: unknown[]): Promise<T> {
    const record: CallRecord = { args, timestamp: Date.now() };
    const existing = this._calls.get(method) ?? [];
    this._calls.set(method, [...existing, record]);

    const err = this._errors.get(method);
    if (err) throw err;

    const response = this._responses.get(method);
    if (response !== undefined) return response as T;

    throw new UnsupportedOperationError(this.providerName, method);
  }

  // ── All interface methods delegate to handle() ─────────────────────────────

  createVirtualAccount(...args: unknown[]): Promise<VirtualAccountDTO> {
    return this.handle("createVirtualAccount", args);
  }
  getVirtualAccount(...args: unknown[]): Promise<VirtualAccountDTO> {
    return this.handle("getVirtualAccount", args);
  }
  verifyBvn(...args: unknown[]): Promise<BvnVerificationDTO> {
    return this.handle("verifyBvn", args);
  }
  verifyNin(...args: unknown[]): Promise<NinVerificationDTO> {
    return this.handle("verifyNin", args);
  }

  completeIdentityOtp(...args: unknown[]): Promise<{ verified: boolean; message: string }> {
    return this.handle("completeIdentityOtp", args);
  }

  upgradeWalletTier(...args: unknown[]): Promise<WalletTierUpgradeDTO> {
    return this.handle("upgradeWalletTier", args);
  }
  getBanks(...args: unknown[]): Promise<BankDTO[]> {
    return this.handle("getBanks", args);
  }
  verifyBankAccount(...args: unknown[]): Promise<BankAccountDTO> {
    return this.handle("verifyBankAccount", args);
  }
  disburseFunds(...args: unknown[]): Promise<DisbursementDTO> {
    return this.handle("disburseFunds", args);
  }
  getDisbursementStatus(...args: unknown[]): Promise<DisbursementDTO> {
    return this.handle("getDisbursementStatus", args);
  }
  verifyTransaction(...args: unknown[]): Promise<TransactionStatusDTO> {
    return this.handle("verifyTransaction", args);
  }
  initializeCardPayment(...args: unknown[]): Promise<CardPaymentInitDTO> {
    return this.handle("initializeCardPayment", args);
  }
  verifyCardPayment(...args: unknown[]): Promise<CardPaymentVerifyDTO> {
    return this.handle("verifyCardPayment", args);
  }
  createVirtualCard(...args: unknown[]): Promise<VirtualCardDTO> {
    return this.handle("createVirtualCard", args);
  }
  getVirtualCard(...args: unknown[]): Promise<VirtualCardDTO> {
    return this.handle("getVirtualCard", args);
  }
  listVirtualCards(...args: unknown[]): Promise<VirtualCardDTO[]> {
    return this.handle("listVirtualCards", args);
  }
  freezeVirtualCard(...args: unknown[]): Promise<CardStatusDTO> {
    return this.handle("freezeVirtualCard", args);
  }
  unfreezeVirtualCard(...args: unknown[]): Promise<CardStatusDTO> {
    return this.handle("unfreezeVirtualCard", args);
  }
  terminateVirtualCard(...args: unknown[]): Promise<void> {
    return this.handle("terminateVirtualCard", args);
  }
  fundVirtualCard(...args: unknown[]): Promise<CardFundingReceipt> {
    return this.handle("fundVirtualCard", args);
  }
  withdrawFromVirtualCard(...args: unknown[]): Promise<CardWithdrawalReceipt> {
    return this.handle("withdrawFromVirtualCard", args);
  }
  /**
   * Card currencies this mock claims a PIN for.
   *
   * `undefined` by default, which is what the real the issuer and PSB adapters effectively
   * declare — they have no PIN concept. A test that cares assigns to it, so PIN capability is
   * something a test opts into rather than something every mock silently advertises.
   *
   * Not `readonly` here, unlike on the interface, precisely so a test can set it.
   */
  cardPinCurrencies: readonly string[] | undefined = undefined;
  /**
   * Present so the capability gate can be exercised.
   *
   * The interface declares `setCardPin` optional and instructs adapters that cannot do it to
   * omit the method — so this mock previously had no `setCardPin` at all, which made
   * `cardPinSupported` false for every mock regardless of `cardPinCurrencies` and left the
   * currency gate untestable. A test that needs the method-absent branch deletes it from the
   * instance.
   */
  setCardPin(...args: unknown[]): Promise<void> {
    return this.handle("setCardPin", args);
  }
  getCardTransactions(...args: unknown[]): Promise<CardTransactionDTO[]> {
    return this.handle("getCardTransactions", args);
  }
  createCustomer(...args: unknown[]): Promise<CustomerDTO> {
    return this.handle("createCustomer", args);
  }
  verifyCustomerAddress(...args: unknown[]): Promise<CustomerDTO> {
    return this.handle("verifyCustomerAddress", args);
  }
  getCustomer(...args: unknown[]): Promise<CustomerDTO> {
    return this.handle("getCustomer", args);
  }
  submitCustomerKyc(...args: unknown[]): Promise<CustomerDTO> {
    return this.handle("submitCustomerKyc", args);
  }
  terminateCustomerCards(...args: unknown[]): Promise<void> {
    return this.handle("terminateCustomerCards", args);
  }
  listMerchantTokens(...args: unknown[]): Promise<MerchantTokenDTO[]> {
    return this.handle("listMerchantTokens", args);
  }
  revokeMerchantToken(...args: unknown[]): Promise<{ success: boolean; merchantName: string }> {
    return this.handle("revokeMerchantToken", args);
  }
  processWebhook(...args: unknown[]): Promise<WebhookEventDTO> {
    return this.handle("processWebhook", args);
  }
  checkProviderHealth(...args: unknown[]): Promise<HealthCheckDTO> {
    return this.handle("checkProviderHealth", args);
  }
}
