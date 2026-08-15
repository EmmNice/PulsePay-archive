import { useMemo, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Brain,
  ChevronRight,
  Receipt,
  Smartphone,
  TrendingDown,
  TrendingUp,
  Wallet,
  Wifi,
  Zap,
  Tv,
  CreditCard,
  PiggyBank,
  Repeat,
  Banknote,
  ShieldCheck,
  RefreshCw,
} from "lucide-react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
} from "recharts";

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
  type TxCategory,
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
 *   2. Internal moves between the customer's own pots - wallet to card, wallet
 *      to Pulse Vault - are not income or spending. Counting them would
 *      inflate both sides of the cash flow.
 */

type Period = "this-month" | "last-month" | "3-months" | "all";

const PERIODS: { id: Period; label: string }[] = [
  { id: "this-month", label: "This month" },
  { id: "last-month", label: "Last month" },
  { id: "3-months", label: "3 months" },
  { id: "all", label: "All time" },
];

// Swatches for the spending breakdown. Arbitrary categories cycle through the
// five data-visualisation tokens; categories that carry a real financial
// meaning use that semantic token so the colour agrees with the rest of the app.
const CATEGORY_COLORS: Record<string, string> = {
  transfer: "bg-chart-1",
  airtime: "bg-chart-4",
  data: "bg-chart-5",
  electricity: "bg-chart-3",
  cable: "bg-chart-2",
  cards: "bg-chart-1",
  savings: "bg-chart-2",
  subscription: "bg-chart-5",
  funding: "bg-money-in",
  fees: "bg-warning",
  refund: "bg-refunded",
  other: "bg-muted-foreground",
};

const CATEGORY_ICONS: Record<string, typeof Smartphone> = {
  transfer: ArrowUpRight,
  airtime: Smartphone,
  data: Wifi,
  electricity: Zap,
  cable: Tv,
  cards: CreditCard,
  savings: PiggyBank,
  subscription: Repeat,
  funding: Banknote,
  fees: ShieldCheck,
  refund: RefreshCw,
  other: Receipt,
};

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

/** Compute monthly trends from transaction data for charting */
function computeTrends(txs: RawTransaction[], walletId: number | null) {
  const now = new Date();
  const months = 6;
  const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const monthMap: Record<string, { moneyIn: number; moneyOut: number }> = {};
  for (let i = 0; i < months; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - months + 1 + i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    monthMap[key] = { moneyIn: 0, moneyOut: 0 };
  }

  const start = new Date(now.getFullYear(), now.getMonth() - months + 1, 1);

  for (const tx of txs) {
    if (!tx.createdAt) continue;
    const d = new Date(tx.createdAt);
    if (isNaN(d.getTime()) || d < start) continue;
    const status = String((tx as any).status ?? "").toLowerCase();
    if (!["completed", "success", "successful", "delivered"].includes(status)) continue;

    const meta = classifyTransaction(tx, walletId);
    if (meta.internal) continue;

    const amount = Math.abs(Number(tx.amount ?? 0));
    if (!Number.isFinite(amount)) continue;

    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    if (!monthMap[key]) continue;

    if (meta.direction === "in") {
      monthMap[key].moneyIn += amount;
    } else {
      monthMap[key].moneyOut += amount;
    }
  }

  return Object.entries(monthMap)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, v]) => {
      const mo = parseInt(key.split("-")[1]);
      return {
        month: MONTH_NAMES[mo - 1],
        "Money In": Math.round(v.moneyIn),
        "Money Out": Math.round(v.moneyOut),
      };
    });
}

/** Compute previous period spending for comparison */
function computePreviousPeriodSpend(
  txs: RawTransaction[],
  walletId: number | null,
  period: Period,
): number {
  const now = new Date();
  let prevStart: Date;
  let prevEnd: Date;

  switch (period) {
    case "this-month":
      prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      prevEnd = new Date(now.getFullYear(), now.getMonth(), 1);
      break;
    case "last-month":
      prevStart = new Date(now.getFullYear(), now.getMonth() - 2, 1);
      prevEnd = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      break;
    case "3-months":
      prevStart = new Date(now.getFullYear(), now.getMonth() - 5, 1);
      prevEnd = new Date(now.getFullYear(), now.getMonth() - 2, 1);
      break;
    default:
      return 0;
  }

  let total = 0;
  for (const tx of txs) {
    if (!tx.createdAt) continue;
    const d = new Date(tx.createdAt);
    if (isNaN(d.getTime())) continue;
    if (d < prevStart || d >= prevEnd) continue;
    const status = String((tx as any).status ?? "").toLowerCase();
    if (!["completed", "success", "successful", "delivered"].includes(status)) continue;

    const meta = classifyTransaction(tx, walletId);
    if (meta.internal || meta.direction !== "out") continue;

    const amount = Math.abs(Number(tx.amount ?? 0));
    if (!Number.isFinite(amount)) continue;
    total += amount;
  }
  return total;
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

  const trends = useMemo(() => computeTrends(transactions ?? [], walletId), [transactions, walletId]);

  const previousPeriodOut = useMemo(
    () => computePreviousPeriodSpend(transactions ?? [], walletId, period),
    [transactions, walletId, period],
  );

  const changePercent = useMemo(() => {
    if (previousPeriodOut <= 0 || period === "all") return null;
    return Math.round(((summary.moneyOut - previousPeriodOut) / previousPeriodOut) * 100);
  }, [summary.moneyOut, previousPeriodOut, period]);

  // Daily average
  const dailyAverage = useMemo(() => {
    if (!range.start) return 0;
    const now = new Date();
    const days = Math.max(1, Math.ceil((now.getTime() - range.start.getTime()) / (1000 * 60 * 60 * 24)));
    return Math.round((summary.moneyOut / days) * 100) / 100;
  }, [summary.moneyOut, range.start]);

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
                  ? "bg-primary-fill text-primary-foreground"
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
                  <span className="inline-flex min-h-tap items-center rounded-md bg-primary-fill px-5 text-body-strong text-primary-foreground">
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

            {/* Net + Daily Average + Period Comparison */}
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

              <div className="mt-3 flex items-center gap-4 border-t border-border/50 pt-3">
                {/* Daily average */}
                <div className="flex-1">
                  <p className="text-caption text-muted-foreground">Daily avg spend</p>
                  <p className="text-body-strong text-foreground">{formatNaira(dailyAverage)}</p>
                </div>

                {/* Period comparison */}
                {changePercent !== null && (
                  <div className="flex-1">
                    <p className="text-caption text-muted-foreground">vs last period</p>
                    <div className="flex items-center gap-1">
                      {changePercent > 0 ? (
                        <TrendingUp className="h-3.5 w-3.5 text-warning" />
                      ) : changePercent < 0 ? (
                        <TrendingDown className="h-3.5 w-3.5 text-success" />
                      ) : null}
                      <span
                        className={`text-body-strong ${
                          changePercent > 0
                            ? "text-warning"
                            : changePercent < 0
                              ? "text-success"
                              : "text-muted-foreground"
                        }`}
                      >
                        {changePercent > 0 ? "+" : ""}
                        {changePercent}%
                      </span>
                    </div>
                  </div>
                )}
              </div>

              <p className="mt-2 text-caption text-muted-foreground">
                {summary.net >= 0
                  ? "You received more than you spent in this period."
                  : "You spent more than you received in this period."}
              </p>
            </Card>

            {/* Spending Trends Chart */}
            {trends.length > 0 && (
              <section aria-labelledby="money-trends">
                <SectionHeader
                  id="money-trends"
                  title="Cash flow trends"
                  description="Last 6 months"
                  className="mb-2 px-1"
                />
                <Card className="px-card py-4">
                  <div className="h-48 w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={trends}
                        margin={{ top: 5, right: 5, left: -20, bottom: 5 }}
                      >
                        <CartesianGrid strokeDasharray="3 3" className="opacity-30" />
                        <XAxis
                          dataKey="month"
                          tick={{ fontSize: 11 }}
                          tickLine={false}
                          axisLine={false}
                        />
                        <YAxis
                          tick={{ fontSize: 10 }}
                          tickLine={false}
                          axisLine={false}
                          tickFormatter={(v) =>
                            v >= 1000000
                              ? `${(v / 1000000).toFixed(1)}M`
                              : v >= 1000
                                ? `${(v / 1000).toFixed(0)}k`
                                : String(v)
                          }
                        />
                        <Tooltip
                          formatter={(value: number) => [formatNaira(value), undefined]}
                          contentStyle={{
                            borderRadius: "12px",
                            border: "1px solid hsl(var(--border))",
                            background: "hsl(var(--card))",
                            fontSize: "12px",
                          }}
                        />
                        <Bar
                          dataKey="Money In"
                          fill="hsl(var(--money-in))"
                          radius={[4, 4, 0, 0]}
                        />
                        <Bar
                          dataKey="Money Out"
                          fill="hsl(var(--money-out))"
                          radius={[4, 4, 0, 0]}
                        />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                  <div className="mt-3 flex items-center justify-center gap-4 text-xs text-muted-foreground">
                    <span className="flex items-center gap-1.5">
                      <span className="inline-block h-2.5 w-2.5 rounded-sm bg-money-in" />
                      Money In
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="inline-block h-2.5 w-2.5 rounded-sm bg-money-out" />
                      Money Out
                    </span>
                  </div>
                </Card>
              </section>
            )}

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
                    {categories.map((c) => {
                      const colorClass = CATEGORY_COLORS[c.category] ?? "bg-muted-foreground";
                      const CatIcon = CATEGORY_ICONS[c.category] ?? Receipt;
                      const percentage = summary.moneyOut > 0 ? Math.round((c.total / summary.moneyOut) * 100) : 0;
                      return (
                        <li key={c.category} className="py-3">
                          <div className="flex items-center gap-3">
                            <span
                              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${colorClass}/15`}
                            >
                              <CatIcon className={`h-4 w-4 ${colorClass.replace("bg-", "text-")}`} />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-baseline justify-between gap-3">
                                <span className="text-body-strong text-foreground">{c.label}</span>
                                <Amount value={c.total} direction="out" size="body" />
                              </div>
                              <div className="mt-1.5 flex items-center gap-2">
                                <div
                                  className="h-2 flex-1 overflow-hidden rounded-full bg-muted"
                                  role="img"
                                  aria-label={`${c.label}: ${formatNaira(c.total)} across ${c.count} ${c.count === 1 ? "transaction" : "transactions"}`}
                                >
                                  <div
                                    className={`h-full rounded-full ${colorClass}`}
                                    style={{
                                      width: `${topCategoryTotal > 0 ? Math.max(4, (c.total / topCategoryTotal) * 100) : 0}%`,
                                    }}
                                  />
                                </div>
                                <span className="shrink-0 text-caption text-muted-foreground">
                                  {percentage}%
                                </span>
                              </div>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Card>
            </section>

            {/* How these numbers were produced */}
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

            {/* Fin CTA — the financial intelligence assistant, formerly "Money AI" */}
            <Link href="/fin">
              <Card interactive className="overflow-hidden p-0">
                <div className="relative bg-primary-surface px-card py-4">
                  <div className="flex items-center gap-3">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-primary/10">
                      <Brain className="h-5 w-5 text-primary" />
                    </div>
                    <div className="flex-1">
                      <p className="text-body-strong text-foreground">Fin</p>
                      <p className="text-caption text-muted-foreground">
                        Ask questions about your spending, get insights, and plan better
                      </p>
                    </div>
                    <ChevronRight className="h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
                  </div>
                  {/* Decorative gradient accent */}
                  <div className="pointer-events-none absolute -right-4 -top-4 h-24 w-24 rounded-full bg-primary/5 blur-2xl" />
                </div>
              </Card>
            </Link>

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
