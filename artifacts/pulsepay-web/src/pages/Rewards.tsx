import { useQuery } from "@tanstack/react-query";

import { Layout } from "@/components/Layout";
import { ReferralCard } from "@/components/ReferralCard";
import { apiRequest } from "@/lib/queryClient";
import {
  howItWorksSteps,
  payoutExplainer,
  referralDisplay,
  type ReferralInfo,
} from "@/lib/referralsLogic";

/**
 * Services → Rewards.
 *
 * Refer & Earn previously sat at the very top of App preferences, which is why
 * customers never found it. It is a service PulsePay offers, so it lives under
 * Services.
 *
 * The explanatory copy used to read "Free transfers are applied automatically to
 * your next transfers", which described a reward that no longer exists and
 * implied crediting was instant. Both amounts and the funding bar are read from
 * the API so the page cannot drift from what the server will actually pay.
 */
export default function Rewards() {
  const { data: referral } = useQuery<ReferralInfo>({
    queryKey: ["/api/user/referral"],
    queryFn: async () => {
      const r = await apiRequest("GET", "/api/user/referral");
      return r.json();
    },
    staleTime: 30000,
  });

  const info = referralDisplay(referral);
  const steps = howItWorksSteps(info.rewardPerSideNgn, info.fundingThresholdNgn);

  return (
    <Layout title="Rewards">
      <div className="mx-auto w-full max-w-lg space-y-4">
        <ReferralCard />

        <p className="px-1 text-caption text-muted-foreground" data-testid="text-rewards-explainer">
          {payoutExplainer(info.rewardPerSideNgn, info.fundingThresholdNgn)}
        </p>

        <div className="rounded-2xl border border-border/60 bg-card p-4">
          <p className="mb-3 text-sm font-bold text-foreground">How it works</p>
          <ol className="space-y-3">
            {steps.map((step, i) => (
              <li key={step} className="flex items-start gap-3">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary-fill text-xs font-bold text-primary-foreground">
                  {i + 1}
                </span>
                <span className="text-sm text-foreground">{step}</span>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </Layout>
  );
}
