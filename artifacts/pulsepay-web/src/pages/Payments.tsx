import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";

import { Layout } from "@/components/Layout";
import { Card } from "@/components/ui/card";
import { Money } from "@/components/ds";
import { PAYMENT_GROUPS, type NavItem } from "@/lib/navigation";
import { useAuth } from "@/hooks/use-auth";

/**
 * The Pay hub.
 *
 * Replaces the flat eight-item "More" sheet. Every way to move or spend money
 * lives here, grouped so the customer can predict where a service will be
 * instead of scanning an undifferentiated grid of icons.
 */
function ServiceRow({ item }: { item: NavItem }) {
  const Icon = item.icon;
  return (
    <Link href={item.href}>
      <button
        className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        data-testid={`pay-${item.label.toLowerCase().replace(/\s+/g, "-")}`}
      >
        <span
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md bg-primary-surface text-accent-foreground"
          aria-hidden="true"
        >
          <Icon className="h-5 w-5" />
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

export default function Payments() {
  const { user } = useAuth();

  const { data: wallet } = useQuery<any>({
    queryKey: ["/api/wallet"],
    enabled: !!user,
  });

  const balance = wallet?.balance;

  return (
    <Layout title="Pay">
      <div className="mx-auto w-full max-w-lg space-y-5">
        {/* Available balance, so the customer never has to leave the hub to
            check whether they can afford what they are about to do. */}
        <Card className="flex items-center justify-between px-card py-4">
          <div>
            <p className="text-label text-muted-foreground">Available balance</p>
            <Money
              value={balance}
              size="heading"
              className="mt-1"
              data-testid="text-pay-balance"
            />
          </div>
          <Link href="/add-funds">
            <button className="min-h-tap rounded-md bg-primary-fill px-4 text-body-strong text-primary-foreground transition-colors hover:bg-primary-hover active:bg-primary-active">
              Add money
            </button>
          </Link>
        </Card>

        {PAYMENT_GROUPS.map((group) => (
          <section key={group.id} aria-labelledby={`pay-group-${group.id}`}>
            <h2
              id={`pay-group-${group.id}`}
              className="mb-2 px-1 text-overline text-muted-foreground"
            >
              {group.title}
            </h2>
            <Card className="overflow-hidden p-0">
              <div className="divide-y divide-border">
                {group.items.map((item) => (
                  <ServiceRow key={item.href} item={item} />
                ))}
              </div>
            </Card>
          </section>
        ))}
      </div>
    </Layout>
  );
}
