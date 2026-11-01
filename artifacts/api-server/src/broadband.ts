import {
  BROADBAND_PROVIDER_IDS,
  broadbandAccountLabel,
  broadbandProviderLabel,
  normaliseBroadbandProvider,
  type BroadbandProviderId,
} from "@workspace/nigeria";
import type { NormalisedDataPlan } from "./dataPlans.js";
import type { DataPlanBucket } from "./dataPlans.js";

export type { BroadbandProviderId };

export function productKeyFor(provider: BroadbandProviderId, planId: string): string {
  return `${provider.toLowerCase()}:${planId}`;
}

export interface BroadbandProviderSummary {
  id: BroadbandProviderId;
  label: string;
  accountLabel: string;
}

export function broadbandProviders(): BroadbandProviderSummary[] {
  return BROADBAND_PROVIDER_IDS.map((id) => ({
    id,
    label: broadbandProviderLabel(id),
    accountLabel: broadbandAccountLabel(id),
  }));
}

export interface BroadbandCatalogue {
  available: boolean;
  reason?: string;
  provider: BroadbandProviderId | null;
  accountLabel: string | null;
  plans: NormalisedDataPlan[];
  buckets: DataPlanBucket[];
  fetchedAt: string;
}

export async function broadbandCatalogue(rawProvider: string): Promise<BroadbandCatalogue> {
  const fetchedAt = new Date().toISOString();
  const provider = normaliseBroadbandProvider(rawProvider);

  if (!provider) {
    return {
      available: false,
      reason: `Choose a broadband provider. We support ${BROADBAND_PROVIDER_IDS.join(" and ")}.`,
      provider: null,
      accountLabel: null,
      plans: [],
      buckets: [],
      fetchedAt,
    };
  }

  // No bills provider in the chain sells Smile or Spectranet bundles, so the catalogue is empty
  // until one does. Saying so is better than an empty list the customer cannot explain.
  return {
    available: false,
    reason: "Broadband bundles are not available on this deployment yet.",
    provider,
    accountLabel: broadbandAccountLabel(provider),
    plans: [],
    buckets: [],
    fetchedAt,
  };
}

export async function resolveBroadbandPlan(
  rawProvider: string,
  planId: string,
): Promise<{ plan: NormalisedDataPlan; provider: BroadbandProviderId } | { error: string }> {
  const catalogue = await broadbandCatalogue(rawProvider);
  if (!catalogue.available || !catalogue.provider) {
    return { error: catalogue.reason ?? "Broadband bundles are unavailable right now." };
  }
  const plan = catalogue.plans.find((p) => p.planId === planId);
  if (!plan) {
    return {
      error:
        "That bundle is no longer available from this provider. Please choose one from the current list.",
    };
  }
  return { plan, provider: catalogue.provider };
}
