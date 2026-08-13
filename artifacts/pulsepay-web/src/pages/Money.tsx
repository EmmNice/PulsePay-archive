import { useMemo, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownLeft, ArrowUpRight, ChevronRight, Receipt, Wallet } from "lucide-react";

import { Layout } from "@/components/Layout";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState, ErrorState, Money as Amount, SectionHeader } from "@/components/ds";
import { useAuth } from "@/hooks/use-auth";
import {
  classifyTransaction,
  spendByCategory,
  summariseMoney,
  type RawTransaction,
} from "@/lib/transactions";
import { formatNaira } from "@/lib/format";

/**
 * Money — where the customer's money went.
 *
 * Every figure on this screen is derived from the real `/api/transactions`
 * rows. There is no synthetic analytics data anywhere in here.
 *
 * Two exclusions are applied so the totals reconcile with what a customer
 * would count themselves, and both are disclosed on screen rather than being
 * silently applied:
 *
 *   1. Unsettled rows (pending, processing, failed) are not money that moved.
 *   2. Internal moves between the customer's own pots — wallet to card, wallet
 *      to Pulse Vault — are not income or spending. Counting them would
 *      inflate both sides of the cash flow.
 */

type Period = "this-month" | "last-month" | "3-months" | "all";

const PERIODS: { id: Period; label: string }[] = [
  { id: "this-month", label: "This month" },
  { id: "last-month", label: "Last month" },
  { id: "3-months", label: "3 months" },
  { id: "all", label: "All time" },
];

function periodRange(period: Period): { start: Date | null; end: Date | null; label: string } {
  const now = new Date();
  switch (period) {
    case "this-month":
      return {
        start: new Date(now.getFullYear(), now.getMonth(), 1),
        end: null,
        label: now.toLocaleDateString("en-NG", { month: "long", year: "numeric" }),
      };
    case "last-month": {
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      return {
        start,
        end: new Date(now.getFullYear(), now.getMonth(), 1),
        label: start.toLocaleDateString("en-NG", { month: "long", year: "numeric" }),
      };
    }
    case "3-months":
      return {
        start: new Date(now.getFullYear(), now.getMonth() - 2, 1),
        end: null,
        label: "Last 3 months",
      };
    case "all":
      return { start: null, end: null, label: "All time" };
  }
}

function FlowCard({
  label,
  value,
  direction,
  icon: Icon,
  testId,
}: {
  label: string;
  value: number;
  direction: "in" | "out";
  icon: typeof ArrowDownLeft;
  testId: string;
}) {
  return (
    <Card className="px-card py-4">
      <div className="flex items-center gap-2">
        <span
          className={`flex h-7 w-7 items-center justify-center rounded-full ${
            direction === "in" ? "bg-money-in-surface text-money-in" : "bg-muted text-money-out"
          }`}
          aria-hidden="true"
        >
          <Icon className="h-3.5 w-3.5" />
        </span>
        <span className="text-label text-muted-foreground">{label}</span>
      </div>
      <Amount
        value={value}
        direction={direction}
        size="heading"
        className="mt-2"
        data-testid={testId}
      />
    </Card>
  );
}

export default function MoneyPage() {
  const { user } = useAuth();
  const [period, setPeriod] = useState<Period>("this-month");

  const {
    data: transactions,
    isLoading,
    isError,
    refetch,
  } = useQuery<RawTransaction[]>({
    queryKey: ["/api/transactions"],
    enabled: !!user,
  });

  const { data: wallet } = useQuery<any>({ queryKey: ["/api/wallet"], enabled: !!user });
  const walletId = wallet?.id ?? null;

  const range = periodRange(period);

  const scoped = useMemo(() => {
    const rows = transactions ?? [];
    if (!range.start && !range.end) return rows;
    return rows.filter((tx) => {
      if (!tx.createdAt) return false;
      const t = new Date(tx.createdAt).getTime();
      if (Number.isNaN(t)) return false;
      if (range.start && t < range.start.getTime()) return false;
      if (range.end && t >= range.end.getTime()) return false;
      return true;
    });
  }, [transactions, range.start?.getTime(), range.end?.getTime()]);

  const summary = useMemo(() => summariseMoney(scoped, walletId), [scoped, walletId]);
  const categories = useMemo(() => spendByCategory(scoped, walletId), [scoped, walletId]);
  const topCategoryTotal = categories[0]?.total ?? 0;

  const recent = useMemo(() => scoped.slice(0, 5), [scoped]);

  return (
    <Layout title="Money">
      <div className="mx-auto w-full max-w-lg space-y-5">
        {/* Period */}
        <div
          className="flex gap-2 overflow-x-auto scrollbar-hide"
          role="tablist"
          aria-label="Time period"
        >
          {PERIODS.map((p) => (
            <button
              key={p.id}
              role="tab"
              aria-selected={period === p.id}
              onClick={() => setPeriod(p.id)}
              className={`min-h-9 shrink-0 rounded-full px-3.5 text-label font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                period === p.id
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted text-muted-foreground hover:text-foreground"
              }`}
              data-testid={`money-period-${p.id}`}
            >
              {p.label}
            </button>
          ))}
        </div>

        {isError ? (
          <Card>
            <ErrorState
              title="We could not load your money summary"
              description="Your balance and transactions are safe. Check your connection and try again."
              onRetry={() => refetch()}
            />
          </Card>
        ) : isLoading ? (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <Skeleton className="h-24 rounded-lg" />
              <Skeleton className="h-24 rounded-lg" />
            </div>
            <Skeleton className="h-20 rounded-lg" />
            <Skeleton className="h-48 rounded-lg" />
          </div>
        ) : summary.countedRows === 0 ? (
          <Card>
            <EmptyState
              icon={Wallet}
              title={`No money movement in ${range.label.toLowerCase()}`}
              description="Once you send, receive or spend money, your cash flow and spending breakdown will appear here."
              action={
                <Link href="/payments">
                  <span className="inline-flex min-h-tap items-center rounded-md bg-primary px-5 text-body-strong text-primary-foreground">
                    Make a payment
                  </span>
                </Link>
              }
            />
          </Card>
        ) : (
          <>
            {/* Money in / out */}
            <div className="grid grid-cols-2 gap-3">
              <FlowCard
                label="Money in"
                value={summary.moneyIn}
                direction="in"
                icon={ArrowDownLeft}
                testId="text-money-in"
              />
              <FlowCard
                label="Money out"
                value={summary.moneyOut}
                direction="out"
                icon={ArrowUpRight}
                testId="text-money-out"
              />
            </div>

            {/* Net */}
            <Card className="px-card py-4">
              <p className="text-label text-muted-foreground">Net cash flow · {range.label}</p>
              <Amount
                value={summary.net}
                direction={summary.net >= 0 ? "in" : "out"}
                size="display"
                signed
                className="mt-1"
                data-testid="text-money-net"
              />
              <p className="mt-2 text-caption text-muted-foreground">
                {summary.net >= 0
                  ? "You received more than you spent in this period."
                  : "You spent more than you received in this period."}
              </p>
            </Card>

            {/* Spending breakdown */}
            <section aria-labelledby="money-spending">
              <SectionHeader
                id="money-spending"
                title="Where it went"
                description={`${categories.length} ${categories.length === 1 ? "category" : "categories"}`}
                className="mb-2 px-1"
              />
              <Card className="px-card py-2">
                {categories.length === 0 ? (
                  <EmptyState size="sm" title="No spending in this period" />
                ) : (
                  <ul className="divide-y divide-border">
                    {categories.map((c) => (
                      <li key={c.category} className="py-3">
                        <div className="flex items-baseline justify-between gap-3">
                          <span className="text-body-strong text-foreground">{c.label}</span>
                          <Amount value={c.total} direction="out" size="body" />
                        </div>
                        <div className="mt-2 flex items-center gap-2">
                          <div
                            className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
                            role="img"
                            aria-label={`${c.label}: ${formatNaira(c.total)} across ${c.count} ${c.count === 1 ? "transaction" : "transactions"}`}
                          >
                            <div
                              className="h-full rounded-full bg-primary"
                              style={{
                                width: `${topCategoryTotal > 0 ? Math.max(2, (c.total / topCategoryTotal) * 100) : 0}%`,
                              }}
                            />
                          </div>
                          <span className="shrink-0 text-caption text-muted-foreground">
                            {c.count}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </section>

            {/* How these numbers were produced. A customer should be able to
                reconcile what they see against their own statement. */}
            {(summary.internalRows > 0 || summary.unsettledRows > 0) && (
              <Card variant="subtle" className="px-card py-3">
                <p className="text-caption text-muted-foreground">
                  Based on {summary.countedRows}{" "}
                  {summary.countedRows === 1 ? "transaction" : "transactions"}.
                  {summary.internalRows > 0 && (
                    <>
                      {" "}
                      {summary.internalRows}{" "}
                      {summary.internalRows === 1 ? "transfer" : "transfers"} between your own
                      wallet, card and Vault{" "}
                      {summary.internalRows === 1 ? "was" : "were"} excluded, because moving your
                      own money is not income or spending.
                    </>
                  )}
                  {summary.unsettledRows > 0 && (
                    <>
                      {" "}
                      {summary.unsettledRows} pending or failed{" "}
                      {summary.unsettledRows === 1 ? "transaction was" : "transactions were"}{" "}
                      excluded.
                    </>
                  )}
                </p>
              </Card>
            )}

            {/* Recent activity */}
            <section aria-labelledby="money-recent">
              <SectionHeader
                id="money-recent"
                title="Recent activity"
                className="mb-2 px-1"
                action={
                  <Link href="/transactions">
                    <span className="inline-flex min-h-9 items-center gap-1 text-label font-semibold text-primary">
                      See all
                      <ChevronRight className="h-4 w-4" />
                    </span>
                  </Link>
                }
              />
              <Card className="overflow-hidden p-0">
                <ul className="divide-y divide-border">
                  {recent.map((tx, i) => {
                    const meta = classifyTransaction(tx, walletId);
                    const Icon = meta.icon;
                    return (
                      <li key={i}>
                        <div className="flex items-center gap-3 px-card py-3">
                          <span
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
                            aria-hidden="true"
                          >
                            <Icon className="h-4 w-4" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-body-strong text-foreground">
                              {meta.label}
                            </p>
                            {tx.note && (
                              <p className="truncate text-caption text-muted-foreground">
                                {tx.note}
                              </p>
                            )}
                          </div>
                          <Amount
                            value={tx.amount}
                            direction={meta.direction}
                            size="body"
                            signed
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </Card>
            </section>

            <Link href="/transactions">
              <Card interactive className="flex items-center gap-3 px-card py-4">
                <Receipt className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="flex-1 text-body-strong text-foreground">All transactions</span>
                <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              </Card>
            </Link>
          </>
        )}
      </div>
    </Layout>
  );
}
