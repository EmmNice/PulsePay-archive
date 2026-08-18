/**
 * Payout subaccount wallets — the "Flutterwave MFB" structure.
 *
 * Each merchant gets an NGN wallet at the provider. Its creation response reports
 * `bank_name: "Flutterwave MFB"`, which is the phrase the requirements use, and it
 * carries its own NUBAN so it can be funded by transfer. PulsePay reads per-merchant
 * balances and withdraws to the merchant's bank with `debit_subaccount`.
 *
 * PULSEPAY HOLDS MERCHANT FUNDS UNDER THIS MODEL. That is the heavier regulatory
 * posture and it is why `holdsMerchantFunds` is part of the interface rather than a
 * comment — it decides whether the ledger tracks a payable balance PulsePay owes.
 *
 * ONE STRUCTURAL LIMIT WORTH KNOWING EARLY: payout subaccount wallets are NGN-only
 * at the provider. This structure therefore cannot carry USD, EUR or GBP, so
 * enabling another currency later needs a different structure for it rather than a
 * configuration flip. Recorded as a capability limit instead of being discovered
 * when someone enables USD.
 */
import {
  type Capability,
  type ProviderAccountLink,
  type ProviderResult,
  type ProvisionMerchantRequest,
  isSuccess,
  ok,
} from "../../types.js";
import type { FlutterwaveClient } from "../v3/client.js";
import { PAYOUT_SUBACCOUNTS } from "../v3/endpoints.js";
import type { MerchantStructureStrategy, VirtualAccountPayload } from "./types.js";

interface PsaCreateResponse {
  readonly id?: number;
  readonly account_reference?: string;
  readonly account_name?: string;
  readonly barter_id?: string;
  readonly email?: string;
  readonly country?: string;
  readonly nuban?: string;
  readonly bank_name?: string;
  readonly bank_code?: string;
  readonly status?: string;
  readonly created_at?: string;
}

const CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  "merchant.payout_subaccount",
  "merchant.balance",
]);

export const payoutSubaccountWalletStrategy: MerchantStructureStrategy = {
  kind: "payout_subaccount_wallet",
  capabilities: CAPABILITIES,
  holdsMerchantFunds: true,
  /** NGN only, per the provider's own documentation of the feature. */
  supportedCurrencies: ["NGN"],

  async provision(
    request: ProvisionMerchantRequest,
    client: FlutterwaveClient,
  ): Promise<ProviderResult<ProviderAccountLink>> {
    const result = await client.request<PsaCreateResponse>({
      endpoint: PAYOUT_SUBACCOUNTS.create,
      semantics: "money_moving",
      // Provisioning creates a funds-holding wallet. If the call is indeterminate we
      // must be able to find out whether it exists rather than creating a second one.
      reference: request.businessPublicId,
      body: {
        account_name: request.legalName,
        email: request.email,
        mobilenumber: request.phone,
        country: request.country,
        // The provider keys the wallet on our reference, which is what makes a
        // retried provision idempotent at their end rather than ours.
        account_reference: request.businessPublicId,
      },
    });

    if (!isSuccess(result)) return result;

    const data = result.value;
    return ok({
      structure: "payout_subaccount_wallet",
      providerAccountRef: data.account_reference ?? null,
      /** Needed as the destination when funding the wallet wallet-to-wallet. */
      providerWalletRef: data.barter_id ?? null,
      providerNuban: data.nuban ?? null,
      providerBankName: data.bank_name ?? null,
      providerBankCode: data.bank_code ?? null,
      capabilitySnapshot: {
        structure: "payout_subaccount_wallet",
        currenciesSupported: ["NGN"],
        providerStatus: data.status ?? null,
        holdsMerchantFunds: true,
        note:
          "Payout subaccount wallets are NGN-only at the provider. Non-NGN currencies " +
          "cannot route through this structure.",
      },
      raw: data,
    });
  },

  decorateVirtualAccount(
    payload: VirtualAccountPayload,
  ): ProviderResult<VirtualAccountPayload> {
    /*
     * Nothing is added.
     *
     * Under this structure a collection lands in PulsePay's own collection balance
     * and reaches the merchant's wallet afterwards, so the virtual account is
     * PulsePay's and carries no merchant-specific provider field. Attribution to the
     * merchant is ours to do, via `tx_ref` for a dynamic account or the destination
     * account number for a static one.
     */
    return ok(payload);
  },

  payoutSourceOfFunds(link): string | null {
    // `debit_subaccount` names which wallet the transfer draws on, which is exactly
    // what stops one merchant's payout being funded from another's balance.
    return link.providerAccountRef ?? null;
  },
};
