import { useMemo, useState } from "react";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Brain,
  ChevronLeft,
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

import {
  currentLagosMonth,
  formatMonthKey,
  shiftMonth,
  type MonthKey,
} from "@workspace/statement-period";

import { Layout } from "@/components/Layout";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState, ErrorState, Money as Amount, SectionHeader } from "@/components/ds";
import { useAuth } from "@/hooks/use-auth";
import { classifyTransaction, type RawTransaction } from "@/lib/transactions";
import { formatNaira } from "@/lib/format";

/**
 * Money — where the customer's money went.
 *
 * ## Every figure here is now computed server-side, over the whole ledger
 *
 * What was here: `GET /api/transactions` with NO parameters, then `summariseMoney`,
 * `spendByCategory`, `computeTrends` and `computePreviousPeriodSpend` over whatever rows came
 * back. Three things were wrong with that, and the last is the worst.
 *
 *  1. **"Whatever came back" is 50 rows.** `/api/transactions` is paged
 *     (`TRANSACTION_PAGE_DEFAULT = 50`) and this page sent no `limit` and never paged. So
 *     Money in / Money out / Net / Daily average / Where it went were computed from the
 *     newest 50 transactions — an arbitrary window that silently shrinks in calendar terms
 *     the more the customer transacts. Two customers with identical Septembers saw different
 *     Septembers, and a heavy user's "This month" was really "the last week or so".
 *
 *  2. **"All time" was a straight untruth.** The chip said all time; the arithmetic saw 50
 *     rows.
 *
 *  3. **The 6-month chart fabricated history.** 50 rows cannot span 6 months for any active
 *     account, so the older bars were not "unknown" — they rendered as confident ₦0.00. The
 *     page told a customer who had spent every month that they had spent nothing in five of
 *     them. A missing chart would have been honest; that was not.
 *
 * `/api/money/summary` and `/api/money/trends` already computed all of this correctly, over
 * the entire ledger, in Lagos time — and this page simply never called them, while Fin in the
 * same app did. So the same account reported different spending on two routes. Now there is
 * one answer, computed once, in one place, and mobile's Money tab calls the same endpoints.
 *
 * Two exclusions are applied so the totals reconcile with what a customer would count
 * themselves, and both are still DISCLOSED on screen rather than silently applied:
 *
 *   1. Unsettled rows (pending, processing, failed) are not money that moved.
 *   2. Internal moves between the customer's own pots — wallet to card, wallet to Pulse
 *      Vault — are not income or spending. Counting them would inflate both sides.
 *
 * The counts behind that disclosure now come from `summary.excluded` rather than from local
 * tallies, because moving the arithmetic to the server without moving the disclosure would
 * have left a total that disagrees with the list beside it and no longer says why.
 */

/**
 * How the window is chosen.
 *
 * `month` is the primary view and replaces the old "This month" / "Last month" chips: a
 * navigator that steps one Lagos calendar month at a time strictly supersedes both, and adds
 * the unlimited history they never had. The two genuinely multi-month ranges are kept as
 * chips, because a month navigator cannot express them.
 *
 * These map 1:1 onto what `/api/money/summary` already accepts, so no new server surface was
 * needed for any of it.
 */
type RangeId = "3-months" | "all";

const RANGES: { id: RangeId; label: string }[] = [
  { id: "3-months", label: "Last 3 months" },
  { id: "all", label: "All time" },
];

type View = { kind: "month"; key: MonthKey } | { kind: "range"; id: RangeId };

/** The month summary, as `/api/money/summary` returns it. */
interface MoneySummaryResponse {
  moneyIn: number;
  moneyOut: number;
  net: number;
  periodLabel: string;
  /** `"2026-09"`, or null when the window is not a single calendar month. */
  month: string | null;
  canGoForward: boolean;
  transactionCount: number;
  dailyAverage: number;
  categoryBreakdown: Array<{
    category: string;
    label: string;
    total: number;
    count: number;
    percentage: number;
  }>;
  /** What the totals leave out, so the screen can say so rather than quietly disagree. */
  excluded?: { unsettled: number; internal: number };
  periodComparison?: {
    previousPeriodOut: number;
    changePercent: number;
    direction: "up" | "down" | "same";
    /**
     * Whether a prior period with spending actually existed. Without this the page cannot
     * tell "no history to compare yet" from "spent exactly the same as last period" — both
     * otherwise collapse to changePercent 0.
     */
    hasPrevious: boolean;
  };
}

/** One bar pair, as `/api/money/trends` returns it. */
interface TrendPoint {
  month: string;
  year: number;
  moneyIn: number;
  moneyOut: number;
  net: number;
}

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

/**
 * "September 2026" from a month key, for the ONE frame before the server answers.
 *
 * Local, but only ever a placeholder: once `summary.periodLabel` exists it wins, because a
 * label formatted here and figures computed there could disagree about which month it is for
 * an hour after Lagos midnight on the 1st — which is the exact class of bug this change fixes.
 */
const MONTH_NAMES_LONG = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

function monthNameFor(key: MonthKey): string {
  return `${MONTH_NAMES_LONG[key.month - 1]} ${key.year}`;
}

export default function MoneyPage() {
  const { user } = useAuth();

  /*
   * The window being viewed.
   *
   * A month is held as a Lagos month KEY rather than a `Date`, so stepping between months is
   * integer arithmetic that cannot land on 31 February. `shiftMonth` owns the rollover.
   */
  const [view, setView] = useState<View>(() => ({ kind: "month", key: currentLagosMonth() }));

  /*
   * One server-computed summary, replacing four client-side passes over 50 rows.
   *
   * The query string travels in the key, which is how this codebase parameterises the default
   * fetcher (`queryKey.join("/")` — see `getQueryFn`), so each window is cached separately and
   * stepping back to a month already viewed is instant.
   */
  const summaryUrl =
    view.kind === "month"
      ? `/api/money/summary?month=${formatMonthKey(view.key)}`
      : `/api/money/summary?period=${view.id}`;

  const {
    data: summary,
    isLoading,
    isError,
    refetch,
  } = useQuery<MoneySummaryResponse>({
    queryKey: [summaryUrl],
    enabled: !!user,
    staleTime: 60_000,
    /*
     * Keeps the previous window's numbers on screen while the next one loads, so stepping
     * between months does not blank the cards and reflow the page on every click.
     */
    placeholderData: (prev) => prev,
  });

  /*
   * The chart, from the server rather than from 50 rows.
   *
   * Deliberately NOT re-fetched per window: it is a fixed "last 6 months" context strip, and
   * its own axis says so. Tying it to the navigator would make it re-render on every step
   * while showing the same six months.
   */
  const { data: trendData } = useQuery<{ trends: TrendPoint[] }>({
    queryKey: ["/api/money/trends?months=6"],
    enabled: !!user,
    staleTime: 5 * 60_000,
  });

  /*
   * Recharts wants the series names it renders in the legend as the data keys, and the server
   * speaks `moneyIn`/`moneyOut`. Mapped here rather than renaming the API, which mobile and
   * Fin also read.
   */
  const trends = useMemo(
    () =>
      (trendData?.trends ?? []).map((t) => ({
        month: t.month,
        "Money In": Math.round(t.moneyIn),
        "Money Out": Math.round(t.moneyOut),
      })),
    [trendData],
  );

  /*
   * The activity preview still needs real rows, and it is the ONLY thing on this page that
   * does — so it asks for the five it shows instead of the fifty it used to pull.
   *
   * It is deliberately NOT scoped to the window above, and is labelled "Latest activity"
   * rather than "Recent activity" to say so. `/api/transactions` has no date filter (it takes
   * `limit` and a keyset cursor only), so scoping a past month client-side would mean
   * filtering the newest five rows down to — almost always — none, and rendering an empty
   * list under a month that certainly had activity. "See all" goes to the full ledger.
   */
  const { data: latest } = useQuery<RawTransaction[]>({
    queryKey: ["/api/transactions?limit=5"],
    enabled: !!user,
  });

  const { data: wallet } = useQuery<any>({ queryKey: ["/api/wallet"], enabled: !!user });
  const walletId = wallet?.id ?? null;

  const categories = summary?.categoryBreakdown ?? [];
  const topCategoryTotal = categories[0]?.total ?? 0;
  const excludedUnsettled = summary?.excluded?.unsettled ?? 0;
  const excludedInternal = summary?.excluded?.internal ?? 0;

  /*
   * `hasPrevious` distinguishes "no history to compare yet" (a new account) from "spent
   * exactly the same as last period". Both otherwise collapse to changePercent 0, and the
   * comparison used to render as a bare "0%" for an account that had no previous month at all.
   */
  const comparison = summary?.periodComparison;
  const changePercent =
    comparison && comparison.hasPrevious && view.kind !== "range" ? comparison.changePercent : null;

  /*
   * The label the server windowed, not the one this page asked for. Falls back to a locally
   * formatted month for the single frame before the first response — see `monthNameFor`.
   */
  const periodLabel =
    summary?.periodLabel ??
    (view.kind === "month"
      ? monthNameFor(view.key)
      : (RANGES.find((r) => r.id === view.id)?.label ?? ""));

  /*
   * The navigator shows itself only when the server confirms the window IS one calendar
   * month. `summary.month` is null for "Last 3 months" and "All time", and a navigator
   * displaying a month it is not reporting on would be worse than no navigator.
   */
  const navigatorMonth = view.kind === "month" ? view.key : null;
  const canGoForward = summary?.canGoForward ?? false;

  return (
    <Layout title="Money">
      <div className="mx-auto w-full max-w-lg space-y-5">
        {/* Window: monthly (navigator) or one of the two multi-month ranges */}
        <div
          className="flex gap-2 overflow-x-auto scrollbar-hide"
          role="tablist"
          aria-label="Time period"
        >
          <button
            role="tab"
            aria-selected={view.kind === "month"}
            onClick={() =>
              setView((v) => (v.kind === "month" ? v : { kind: "month", key: currentLagosMonth() }))
            }
            className={`min-h-9 shrink-0 rounded-full px-3.5 text-label font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              view.kind === "month"
                ? "bg-primary-fill text-primary-foreground"
                : "bg-muted text-muted-foreground hover:text-foreground"
            }`}
            data-testid="money-period-monthly"
          >
            Monthly
          </button>
          {RANGES.map((r) => (
            <button
              key={r.id}
              role="tab"
              aria-selected={view.kind === "range" && view.id === r.id}
              onClick={() => setView({ kind: "range", id: r.id })}
              className={`min-h-9 shrink-0 rounded-full px-3.5 text-label font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                view.kind === "range" && view.id === r.id
                  ? "bg-primary-fill text-primary-foreground"
                  : "bg-muted text-muted-foreground hover:text-foreground"
              }`}
              data-testid={`money-period-${r.id}`}
            >
              {r.label}
            </button>
          ))}
        </div>

        {/*
         * The month navigator. There is deliberately no backward limit: an account opened
         * this year has no data before it, and an empty month is a truthful answer that the
         * empty state already words properly. `canGoForward` is answered by the SERVER,
         * because "is there a later month" depends on the Lagos clock and a browser in
         * another timezone would get it wrong on the 1st.
         */}
        {navigatorMonth && (
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setView({ kind: "month", key: shiftMonth(navigatorMonth, -1) })}
              aria-label="Previous month"
              className="flex h-9 w-9 items-center justify-center rounded-full bg-muted text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="money-month-prev"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span
              className="text-body-strong text-foreground"
              aria-live="polite"
              data-testid="money-month-label"
            >
              {periodLabel}
            </span>
            <button
              type="button"
              disabled={!canGoForward}
              onClick={() => setView({ kind: "month", key: shiftMonth(navigatorMonth, 1) })}
              aria-label="Next month"
              className="flex h-9 w-9 items-center justify-center rounded-full bg-muted text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 disabled:hover:text-muted-foreground"
              data-testid="money-month-next"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        )}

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
        ) : !summary || summary.transactionCount === 0 ? (
          <Card>
            <EmptyState
              icon={Wallet}
              title={`No money movement in ${periodLabel.toLowerCase()}`}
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
              <p className="text-label text-muted-foreground">Net cash flow · {periodLabel}</p>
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
                  <p className="text-body-strong text-foreground" data-testid="money-daily-average">
                    {formatNaira(summary.dailyAverage)}
                  </p>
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
                      // Server-computed, so the share shown here and the total it is a share
                      // of cannot be derived from two different row sets.
                      const percentage = c.percentage;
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
            {(excludedInternal > 0 || excludedUnsettled > 0) && (
              <Card variant="subtle" className="px-card py-3">
                <p className="text-caption text-muted-foreground" data-testid="money-disclosure">
                  Based on {summary.transactionCount}{" "}
                  {summary.transactionCount === 1 ? "transaction" : "transactions"}.
                  {excludedInternal > 0 && (
                    <>
                      {" "}
                      {excludedInternal} {excludedInternal === 1 ? "transfer" : "transfers"} between
                      your own wallet, card and Vault {excludedInternal === 1 ? "was" : "were"}{" "}
                      excluded, because moving your own money is not income or spending.
                    </>
                  )}
                  {excludedUnsettled > 0 && (
                    <>
                      {" "}
                      {excludedUnsettled} pending or failed{" "}
                      {excludedUnsettled === 1 ? "transaction was" : "transactions were"} excluded.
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
                title="Latest activity"
                description="Your most recent transactions, across all time"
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
                  {(latest ?? []).slice(0, 5).map((tx, i) => {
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
