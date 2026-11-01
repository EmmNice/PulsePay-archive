import { Link } from "wouter";

import { Layout } from "@/components/Layout";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ds";
import { NavGroupList } from "@/components/NavGroupList";
import { ACCOUNT_GROUPS } from "@/lib/navigation";
import { useAuth } from "@/hooks/use-auth";
import { standardAvatarUrl } from "@/lib/avatar";
import { initials } from "@/lib/format";
import { accountStanding } from "@/lib/accountTier";

export default function Account() {
  const { user } = useAuth();

  const kycTier = (user as any)?.kycTier ?? 0;
  const standing = accountStanding(user);
  const tier = {
    status: kycTier === 0 ? "unverified" : kycTier === 1 ? "submitted" : "verified",
    label: standing.headline,
    next: standing.next,
  };
  const fullName = [(user as any)?.firstName, (user as any)?.lastName]
    .filter(Boolean)
    .join(" ")
    .trim();

  return (
    <Layout title="My account">
      <div className="mx-auto w-full max-w-lg space-y-5">
        {}
        <Card className="px-card py-card">
          <div className="flex items-center gap-4">
            <div className="h-14 w-14 shrink-0 overflow-hidden rounded-full bg-primary-surface">
              {(user as any)?.profileImageUrl ? (
                <img
                  src={standardAvatarUrl((user as any).profileImageUrl)}
                  alt=""
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center text-heading text-accent-foreground">
                  {initials(fullName || (user as any)?.username)}
                </div>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-subheading text-foreground" data-testid="text-account-name">
                {fullName || (user as any)?.username || "Your account"}
              </p>
              {(user as any)?.email && (
                <p className="mt-0.5 truncate text-label text-muted-foreground">
                  {(user as any).email}
                </p>
              )}
              <StatusBadge
                status={tier.status}
                label={tier.label}
                className="mt-2"
                data-testid="badge-account-tier"
              />
            </div>
          </div>
          {}
          {kycTier < 3 && !standing.isUltimate && (
            <Link href="/kyc">
              <Button variant="outline" size="sm" block className="mt-4">
                {tier.next}
              </Button>
            </Link>
          )}
        </Card>

        <NavGroupList groups={ACCOUNT_GROUPS} testIdPrefix="account" />
      </div>
    </Layout>
  );
}
