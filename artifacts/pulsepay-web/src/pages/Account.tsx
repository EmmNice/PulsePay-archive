import { Link } from "wouter";

import { Layout } from "@/components/Layout";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ds";
import { NavGroupList } from "@/components/NavGroupList";
import { ACCOUNT_GROUPS } from "@/lib/navigation";
import { useAuth } from "@/hooks/use-auth";
import { initials } from "@/lib/format";

/**
 * My account — everything about the person, reached from the header avatar.
 *
 * This is the single home for identity, verification, security and
 * preferences. Services must not repeat any of it.
 */

const TIER_STATUS: Record<number, { status: string; label: string; next: string }> = {
  0: { status: "unverified", label: "Tier 0 · Unverified", next: "Verify your BVN to unlock transfers" },
  1: { status: "submitted", label: "Tier 1 · BVN verified", next: "Verify your NIN to raise your limits" },
  2: { status: "verified", label: "Tier 2 · Fully verified", next: "Add your address to reach Premium" },
  3: { status: "verified", label: "Tier 3 · Premium", next: "Maximum limits unlocked" },
};

export default function Account() {
  const { user } = useAuth();

  const kycTier = (user as any)?.kycTier ?? 0;
  const tier = TIER_STATUS[kycTier] ?? TIER_STATUS[0];
  const fullName = [(user as any)?.firstName, (user as any)?.lastName]
    .filter(Boolean)
    .join(" ")
    .trim();

  return (
    <Layout title="My account">
      <div className="mx-auto w-full max-w-lg space-y-5">
        {/* Identity */}
        <Card className="px-card py-card">
          <div className="flex items-center gap-4">
            <div className="h-14 w-14 shrink-0 overflow-hidden rounded-full bg-primary-surface">
              {(user as any)?.profileImageUrl ? (
                <img
                  src={(user as any).profileImageUrl}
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
          {/*
            REMOVED: an account-number row reading `(user as any)?.accountNumber`.

            `users` has no `account_number` column and the auth payload has never carried
            one, so this rendered nothing — but the `as any` cast meant it typechecked,
            and whatever the auth response happened to contain under that name would have
            been printed to the customer as their account number.

            It is the same defect that was removed from five mobile screens (see
            pulsepay-mobile/hooks/useAccountNumber.ts). The account number belongs to the
            `virtual_accounts` record and reaches the UI through
            `GET /api/virtual-account` only — which is provider-scoped server-side, so a
            retired provider's account cannot appear. `AccountState` on the dashboard is
            the component that renders it, with the copy affordance and the
            provisioning states.
          */}
          {kycTier < 3 && (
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
