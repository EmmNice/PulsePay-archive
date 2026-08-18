/**
 * Platform of record.
 *
 * No merchant-specific object exists at the provider. Every collection is
 * PulsePay's, and each merchant's entitlement is a liability in PulsePay's own
 * ledger, paid out from PulsePay's balance.
 *
 * THE HEAVIEST REGULATORY POSTURE OF THE THREE. PulsePay receives and holds funds
 * belonging to third parties, which is the position that most clearly requires the
 * licensing and fund-segregation position recorded as `LEGAL-CBN`. It is
 * implemented because the schema must be able to represent it and because it is the
 * fallback if neither subaccount structure turns out to fit the bank-transfer flow —
 * not because it is preferred.
 *
 * It is also the only structure with no unanswered provider question, which is
 * worth stating plainly: it needs no subaccount feature, so nothing about it waits
 * on `FLW-MERCHANT-STRUCTURE` or `FLW-VA-SPLIT`.
 */
import {
  type Capability,
  type ProviderResult,
  type ProvisionMerchantRequest,
  ok,
} from "../../types.js";
import type { MerchantStructureStrategy, VirtualAccountPayload } from "./types.js";

/** No provider-side merchant object, so no merchant-level capabilities. */
const CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>();

export const platformOfRecordStrategy: MerchantStructureStrategy = {
  kind: "platform_of_record",
  capabilities: CAPABILITIES,
  holdsMerchantFunds: true,
  supportedCurrencies: null,

  async provision(request: ProvisionMerchantRequest): Promise<ProviderResult<never>> {
    /*
     * Nothing is created at the provider, and that is the correct behaviour rather
     * than a stub.
     *
     * The link row still exists so the merchant has a `provider_accounts` record
     * describing how it is represented — with the structure named and the absence of
     * provider references being the meaningful content. Without the row, "no provider
     * account" would be indistinguishable from "provisioning never ran".
     */
    return ok({
      structure: "platform_of_record" as const,
      providerAccountRef: null,
      providerWalletRef: null,
      providerNuban: null,
      providerBankName: null,
      providerBankCode: null,
      capabilitySnapshot: {
        structure: "platform_of_record",
        holdsMerchantFunds: true,
        providerObjectCreated: false,
        businessPublicId: request.businessPublicId,
        note:
          "PulsePay is merchant of record. No provider-side merchant object exists; the " +
          "merchant's entitlement is a liability in PulsePay's ledger. Requires the " +
          "licensing position recorded as LEGAL-CBN before production.",
      },
      raw: null,
    }) as ProviderResult<never>;
  },

  decorateVirtualAccount(payload: VirtualAccountPayload): ProviderResult<VirtualAccountPayload> {
    // The virtual account is PulsePay's own, so there is nothing merchant-specific
    // to add. Attribution is entirely ours: `tx_ref` for a dynamic account, the
    // destination account number for a static one.
    return ok(payload);
  },

  payoutSourceOfFunds(): string | null {
    // PulsePay's own balance funds every payout.
    return null;
  },
};
