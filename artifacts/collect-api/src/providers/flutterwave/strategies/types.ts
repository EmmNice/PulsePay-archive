/**
 * How a merchant is represented at Flutterwave.
 *
 * WHY THIS IS A STRATEGY AND NOT JUST CODE IN THE ADAPTER
 *
 *   Prompt §7 says the platform model uses a subaccount structure documented on
 *   v3. Prompt §19 says merchant funds settle into "Flutterwave MFB wallets" and
 *   NOT to each merchant's own designated bank account. Those two statements point
 *   at two different documented products:
 *
 *     collection subaccounts — Flutterwave splits each charge and settles the
 *       merchant's share to the merchant's own bank. PulsePay never holds
 *       merchant funds. Lightest regulatory posture.
 *
 *     payout subaccounts — each merchant gets an NGN wallet whose creation
 *       response reports `bank_name: "Flutterwave MFB"`, which is where that
 *       phrase comes from. Funds sit there; PulsePay withdraws to the merchant's
 *       bank. PulsePay controls merchant funds.
 *
 *   They differ in money flow, reconciliation model and regulatory posture, so
 *   guessing would produce an integration that looks correct and settles funds the
 *   wrong way. Instead all three candidates are implemented behind this interface
 *   and selected by `COLLECT_FLW_MERCHANT_STRUCTURE`. Answering the question is a
 *   configuration change and one class — not a migration, and not a redesign of
 *   the payment engine.
 */
import type {
  Capability,
  ProviderAccountLink,
  ProviderResult,
  ProvisionMerchantRequest,
} from "../../types.js";
import type { FlutterwaveClient } from "../v3/client.js";
import type { MerchantStructure } from "../../../config/flutterwave.js";

export interface VirtualAccountPayload {
  [field: string]: unknown;
}

export interface MerchantStructureStrategy {
  readonly kind: MerchantStructure;

  /** Capabilities this structure adds. Merged into the adapter's declared set. */
  readonly capabilities: ReadonlySet<Capability>;

  /**
   * Whether PulsePay holds merchant funds under this model.
   *
   * Not decoration: it determines whether the ledger tracks a payable balance that
   * PulsePay owes, and it is the difference between a light and a heavy regulatory
   * posture. Recorded here so the answer is visible in one place.
   */
  readonly holdsMerchantFunds: boolean;

  /** Currencies this structure can carry, or null for no structural limit. */
  readonly supportedCurrencies: readonly string[] | null;

  /** Create whatever represents this merchant at the provider. */
  provision(
    request: ProvisionMerchantRequest,
    client: FlutterwaveClient,
  ): Promise<ProviderResult<ProviderAccountLink>>;

  /**
   * Add structure-specific fields to a virtual-account creation payload.
   *
   * Returns a result rather than a payload because for one structure this is an
   * open question with the provider, and answering it with a guess would be worse
   * than refusing.
   */
  decorateVirtualAccount(
    payload: VirtualAccountPayload,
    link: Pick<ProviderAccountLink, "providerAccountRef" | "providerWalletRef">,
  ): ProviderResult<VirtualAccountPayload>;

  /**
   * Which provider-side balance funds a payout for this merchant.
   *
   * Null means the platform's own balance.
   */
  payoutSourceOfFunds(
    link: Pick<ProviderAccountLink, "providerAccountRef" | "providerWalletRef">,
  ): string | null;
}
