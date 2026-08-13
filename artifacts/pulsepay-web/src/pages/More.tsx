import { Link } from "wouter";
import { ChevronRight, LogOut } from "lucide-react";

import { Layout } from "@/components/Layout";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ThemeToggle } from "@/components/ThemeToggle";
import { StatusBadge } from "@/components/ds";
import { MORE_GROUPS, type NavItem } from "@/lib/navigation";
import { useAuth } from "@/hooks/use-auth";
import { initials } from "@/lib/format";

/**
 * The More hub — identity, security, preferences, help and legal.
 *
 * Replaces the profile bottom sheet. A real page rather than a sheet so it can
 * be deep-linked, navigated back out of, and read by a screen reader in
 * document order.
 */

const TIER_STATUS: Record<number, { status: string; label: string; next: string }> = {
  0: { status: "unverified", label: "Tier 0 · Unverified", next: "Verify your BVN to unlock transfers" },
  1: { status: "submitted", label: "Tier 1 · BVN verified", next: "Verify your NIN to raise your limits" },
  2: { status: "verified", label: "Tier 2 · Fully verified", next: "Add your address to reach Premium" },
  3: { status: "verified", label: "Tier 3 · Premium", next: "Maximum limits unlocked" },
};

function MoreRow({ item }: { item: NavItem }) {
  const Icon = item.icon;
  return (
    <Link href={item.href}>
      <button
        className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        data-testid={`more-${item.label.toLowerCase().replace(/\s+/g, "-")}`}
      >
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
          aria-hidden="true"
        >
          <Icon className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-body-strong text-foreground">{item.label}</span>
          {item.description && (
            <span className="mt-0.5 block text-label text-muted-foreground">
              {item.description}
            </span>
          )}
        </span>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    </Link>
  );
}

export default function More() {
  const { user, logout } = useAuth();

  const kycTier = (user as any)?.kycTier ?? 0;
  const tier = TIER_STATUS[kycTier] ?? TIER_STATUS[0];
  const fullName = [(user as any)?.firstName, (user as any)?.lastName]
    .filter(Boolean)
    .join(" ")
    .trim();

  return (
    <Layout title="More">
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
              <p className="truncate text-subheading text-foreground" data-testid="text-more-name">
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
                data-testid="badge-more-tier"
              />
            </div>
          </div>
          {kycTier < 3 && (
            <Link href="/kyc">
              <Button variant="outline" size="sm" block className="mt-4">
                {tier.next}
              </Button>
            </Link>
          )}
        </Card>

        {MORE_GROUPS.map((group) => (
          <section key={group.id} aria-labelledby={`more-group-${group.id}`}>
            <h2
              id={`more-group-${group.id}`}
              className="mb-2 px-1 text-overline text-muted-foreground"
            >
              {group.title}
            </h2>
            <Card className="overflow-hidden p-0">
              <div className="divide-y divide-border">
                {group.items.map((item) => (
                  <MoreRow key={item.href} item={item} />
                ))}
              </div>
            </Card>
          </section>
        ))}

        {/* Appearance + sign out */}
        <Card className="flex items-center justify-between px-card py-3">
          <span className="text-body-strong text-foreground">Appearance</span>
          <ThemeToggle />
        </Card>

        <Button
          variant="outline"
          block
          onClick={() => logout()}
          className="text-destructive"
          data-testid="button-logout"
        >
          <LogOut className="h-4 w-4" />
          Sign out
        </Button>

        <p className="pb-2 text-center text-caption text-muted-foreground">
          PulsePay · Banking services provided by 9 Payment Service Bank
        </p>
      </div>
    </Layout>
  );
}
