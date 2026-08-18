/**
 * Collection subaccounts with split payments.
 *
 * Flutterwave splits each charge between the platform and the merchant's
 * subaccount, and settles the merchant's share to the merchant's own bank account
 * on the settlement cycle. PulsePay never holds merchant funds, which is the
 * lightest regulatory posture of the three candidates.
 *
 * ⚠ AN OPEN QUESTION THIS STRATEGY CANNOT ANSWER ITSELF
 *
 *   Split payments are documented on CHARGES: Flutterwave Inline, Standard, hosted
 *   checkout and direct card charge all accept a `subaccounts` array. The
 *   virtual-account creation endpoint documents no such parameter — its documented
 *   fields are email, amount, tx_ref, phone, names, narration, bank_code,
 *   is_permanent, bvn and frequency.
 *
 *   So whether an inflow to a virtual account can be split to a collection
 *   subaccount is NOT documented. Since Collect's NGN flow is bank transfer into a
 *   virtual account, that is not a detail — it is the whole money path.
 *
 *   `decorateVirtualAccount` therefore refuses rather than inventing a parameter.
 *   A guessed field would most likely be ignored silently, and the failure mode of
 *   that is the worst available: collections would land entirely in PulsePay's
 *   balance while the platform believed each merchant had been paid directly.
 *   Recorded as `FLW-VA-SPLIT`.
 */
import {
  type Capability,
  type ProviderAccountLink,
  type ProviderResult,
  type ProvisionMerchantRequest,
  failed,
  isSuccess,
  ok,
} from "../../types.js";
import type { FlutterwaveClient } from "../v3/client.js";
import { COLLECTION_SUBACCOUNTS } from "../v3/endpoints.js";
import type { MerchantStructureStrategy, VirtualAccountPayload } from "./types.js";

interface SubaccountCreateResponse {
  readonly id?: number;
  readonly subaccount_id?: string;
  readonly account_number?: string;
  readonly account_bank?: string;
  readonly bank_name?: string;
  readonly full_name?: string;
  readonly split_type?: string;
  readonly split_value?: number;
}

const CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  "merchant.collection_subaccount",
  "split.percentage",
  "split.flat",
]);

export const collectionSubaccountSplitStrategy: MerchantStructureStrategy = {
  kind: "collection_subaccount_split",
  capabilities: CAPABILITIES,
  /** Flutterwave settles the merchant's share directly to the merchant's bank. */
  holdsMerchantFunds: false,
  /** The provider documents subaccounts as currency-agnostic. */
  supportedCurrencies: null,

  async provision(
    request: ProvisionMerchantRequest,
    client: FlutterwaveClient,
  ): Promise<ProviderResult<ProviderAccountLink>> {
    if (!request.settlementBankCode || !request.settlementAccountNumber) {
      // Under this structure the merchant's bank account IS the settlement
      // destination, so provisioning without it would create a subaccount that can
      // never be paid.
      return failed(
        "settlement_account_required",
        "A collection subaccount settles to the merchant's own bank account, so the bank " +
          "code and account number are required before it can be created.",
        false,
      );
    }

    const result = await client.request<SubaccountCreateResponse>({
      endpoint: COLLECTION_SUBACCOUNTS.create,
      semantics: "money_moving",
      reference: request.businessPublicId,
      body: {
        account_bank: request.settlementBankCode,
        account_number: request.settlementAccountNumber,
        business_name: request.legalName,
        business_email: request.email,
        business_mobile: request.phone,
        country: request.country,
        // Basis points are converted to the fraction the provider expects. Our
        // configuration stays in integers so no float enters a fee.
        ...(request.splitPercentageBp !== undefined
          ? { split_type: "percentage", split_value: request.splitPercentageBp / 10_000 }
          : {}),
        ...(request.splitFlatAmount !== undefined
          ? {
              split_type: "flat",
              // The provider expects major units here, not minor.
              split_value: request.splitFlatAmount.minor / 100,
            }
          : {}),
      },
    });

    if (!isSuccess(result)) return result;

    const data = result.value;
    return ok({
      structure: "collection_subaccount_split",
      providerAccountRef: data.subaccount_id ?? null,
      providerWalletRef: null,
      providerNuban: null,
      providerBankName: data.bank_name ?? null,
      providerBankCode: data.account_bank ?? null,
      capabilitySnapshot: {
        structure: "collection_subaccount_split",
        holdsMerchantFunds: false,
        splitType: data.split_type ?? null,
        splitValue: data.split_value ?? null,
        virtualAccountSplitConfirmed: false,
        note:
          "Split is documented on charges, not on virtual-account creation. Whether a " +
          "virtual-account inflow can be split is unconfirmed (FLW-VA-SPLIT).",
      },
      raw: data,
    });
  },

  decorateVirtualAccount(): ProviderResult<VirtualAccountPayload> {
    /*
     * Refused deliberately.
     *
     * There is no documented way to attach a subaccount split to a virtual account,
     * and a guessed field would almost certainly be ignored without error — leaving
     * every collection in PulsePay's own balance while the platform recorded each
     * merchant as settled directly. That is a silent, compounding reconciliation
     * failure, which is worse than a refusal on the first attempt.
     */
    return failed(
      "va_split_unconfirmed",
      "Splitting a virtual-account inflow to a collection subaccount is not documented by " +
        "Flutterwave. Split is documented on charges only. Either confirm the parameter with " +
        "Flutterwave (FLW-VA-SPLIT) or use the payout_subaccount_wallet structure for the " +
        "bank-transfer flow.",
      false,
    );
  },

  payoutSourceOfFunds(): string | null {
    // The provider settles the merchant directly, so PulsePay initiates no payout
    // under this structure. A payout request should not reach here at all.
    return null;
  },
};
