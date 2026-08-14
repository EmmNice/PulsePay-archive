import { Link } from "wouter";
import { ChevronRight } from "lucide-react";

import { Card } from "@/components/ui/card";
import type { NavGroup, NavItem } from "@/lib/navigation";

/**
 * Grouped list rows for the hub pages (Services, My account).
 *
 * Both hubs render the same shape, so they share one component — otherwise the
 * two menus drift apart in padding, icon size and row height, which is exactly
 * what made the old More/Profile pair look like two different products.
 */

function NavRow({ item, testIdPrefix }: { item: NavItem; testIdPrefix: string }) {
  const Icon = item.icon;
  return (
    <Link href={item.href}>
      <button
        className="flex w-full items-center gap-3.5 px-card py-3.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        data-testid={`${testIdPrefix}-${item.label.toLowerCase().replace(/\s+/g, "-")}`}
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

export function NavGroupList({
  groups,
  testIdPrefix,
}: {
  groups: NavGroup[];
  testIdPrefix: string;
}) {
  return (
    <>
      {groups.map((group) => (
        <section key={group.id} aria-labelledby={`${testIdPrefix}-group-${group.id}`}>
          <h2
            id={`${testIdPrefix}-group-${group.id}`}
            className="mb-2 px-1 text-overline text-muted-foreground"
          >
            {group.title}
          </h2>
          <Card className="overflow-hidden p-0">
            <div className="divide-y divide-border">
              {group.items.map((item) => (
                <NavRow key={item.href} item={item} testIdPrefix={testIdPrefix} />
              ))}
            </div>
          </Card>
        </section>
      ))}
    </>
  );
}
