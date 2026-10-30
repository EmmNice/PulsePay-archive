import { useQuery } from "@tanstack/react-query";

import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/ds";
import { formatNaira } from "@/lib/format";

interface Summary {
  totals: {
    salary_plans?: number;
    automatic_plans?: number;
    customers_tracking_bills?: number;
    active_bills?: number;
    customers_with_categories?: number;
  };
  last30Days: {
    salaries: Record<string, { count: number; amount: number }>;
    splits: Record<string, { count: number; amount: number }>;
  };
}

const SALARY_LABELS: Record<string, string> = {
  detected: "Waiting to be processed",
  allocated: "Split in full",
  partial: "Split in part",
  failed: "Not split",
  not_authorised: "Waiting for the customer",
};

const SPLIT_LABELS: Record<string, string> = {
  moved: "Moved to Vaults",
  set_aside: "Kept aside (no money moved)",
  insufficient: "Not enough balance",
  vault_unavailable: "Vault closed",
  failed: "Failed",
};

/**
 * Money Manager for staff: how many customers use each part, and how salary splits are going over
 * the last 30 days. Counts and totals only; no customer is identifiable from this screen.
 * The service itself is switched on and off under Kill Switches.
 */
export default function MoneyManagerPanel() {
  const q = useQuery<Summary>({ queryKey: ["/api/admin/money-manager/summary"] });

  if (q.isLoading) return <Skeleton className="h-48 w-full" />;
  if (q.isError || !q.data) {
    return <ErrorState title="Couldn't load the Money Manager summary" onRetry={() => void q.refetch()} />;
  }

  const t = q.data.totals;
  const stat = (label: string, value: number | undefined) => (
    <Card className="p-4" key={label}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-bold">{value ?? 0}</p>
    </Card>
  );
  const table = (rows: Record<string, { count: number; amount: number }>, labels: Record<string, string>) => {
    const entries = Object.entries(rows);
    if (!entries.length) return <p className="text-sm text-muted-foreground">Nothing in the last 30 days.</p>;
    return (
      <div className="divide-y text-sm">
        {entries.map(([status, v]) => (
          <div key={status} className="flex justify-between py-2">
            <span>{labels[status] ?? status}</span>
            <span className="font-medium">{v.count} · {formatNaira(v.amount)}</span>
          </div>
        ))}
      </div>
    );
  };

  return (
    <div className="space-y-5" data-testid="admin-money-manager">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {stat("Salary plans", t.salary_plans)}
        {stat("Automatic splitting on", t.automatic_plans)}
        {stat("Customers tracking bills", t.customers_tracking_bills)}
        {stat("Active bills", t.active_bills)}
        {stat("Customers with own categories", t.customers_with_categories)}
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Card className="p-5">
          <p className="mb-2 font-semibold">Salaries recognised, last 30 days</p>
          {table(q.data.last30Days.salaries, SALARY_LABELS)}
        </Card>
        <Card className="p-5">
          <p className="mb-2 font-semibold">Salary splits, last 30 days</p>
          {table(q.data.last30Days.splits, SPLIT_LABELS)}
        </Card>
      </div>
    </div>
  );
}
