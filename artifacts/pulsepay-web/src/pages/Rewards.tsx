import { Layout } from "@/components/Layout";
import { ReferralCard } from "@/components/ReferralCard";

/**
 * Services → Rewards.
 *
 * Refer & Earn previously sat at the very top of App preferences, which is why
 * customers never found it. It is a service PulsePay offers, so it lives under
 * Services.
 */
export default function Rewards() {
  return (
    <Layout title="Rewards">
      <div className="mx-auto w-full max-w-lg space-y-4">
        <ReferralCard />
        <p className="px-1 text-caption text-muted-foreground">
          Rewards are credited once your invited friend verifies their BVN and funds their wallet.
          Free transfers are applied automatically to your next transfers.
        </p>
      </div>
    </Layout>
  );
}
