import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CalendarClock, Lightbulb, Plus, Trash2, Wallet } from "lucide-react";

import { Layout } from "@/components/Layout";
import { CategoryRing, FlowBars, SEGMENT_COLORS } from "@/components/moneyManager/Charts";
import { PinConfirmSheet } from "@/components/PinConfirmSheet";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EmptyState, ErrorState, Money as Amount, SectionHeader } from "@/components/ds";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, newIdempotencyKey } from "@/lib/queryClient";
import { formatNaira } from "@/lib/format";
import {
  BILL_CATEGORIES,
  bucketLabel,
  canConfirmSalary,
  FREQUENCY_LABEL,
  payHrefFor,
  previewSplits,
  RANGES,
  rangeDates,
  type Analytics,
  type Bill,
  type DrillRow,
  type Overview,
  type RangeId,
  type SalaryEvent,
  type SalaryRule,
} from "@/lib/moneyManager";

const OVERVIEW = "/api/money-manager/overview";

function errorText(e: unknown): string {
  return e instanceof Error && e.message ? e.message : "Something went wrong. Please try again.";
}

/**
 * Money Manager: safe-to-spend, salary planning, budgets, bills, analytics and goals, all read from
 * /api/money-manager. The same service the mobile app uses.
 */
export default function MoneyManagerPage() {
  const overview = useQuery<Overview>({ queryKey: [OVERVIEW] });
  const o = overview.data;

  return (
    <Layout title="Money Manager">
      <div className="space-y-5 pb-10">
        {overview.isLoading ? (
          <div className="space-y-4" data-testid="mm-loading">
            <Skeleton className="h-40 w-full rounded-2xl" />
            <Skeleton className="h-64 w-full rounded-2xl" />
          </div>
        ) : overview.isError || !o ? (
          <ErrorState title="Couldn't load Money Manager" description={errorText(overview.error)} onRetry={() => void overview.refetch()} />
        ) : (
          <>
            <SafeToSpend o={o} />
            <Tabs defaultValue="overview">
              <TabsList className="flex w-full flex-wrap justify-start gap-1">
                <TabsTrigger value="overview">Overview</TabsTrigger>
                <TabsTrigger value="analytics">Analytics</TabsTrigger>
                <TabsTrigger value="salary">Salary</TabsTrigger>
                <TabsTrigger value="budgets">Budgets</TabsTrigger>
                <TabsTrigger value="bills">Bills</TabsTrigger>
                <TabsTrigger value="goals">Goals</TabsTrigger>
              </TabsList>
              <TabsContent value="overview"><OverviewTab o={o} /></TabsContent>
              <TabsContent value="analytics"><AnalyticsTab o={o} /></TabsContent>
              <TabsContent value="salary"><SalaryTab o={o} /></TabsContent>
              <TabsContent value="budgets"><BudgetsTab o={o} /></TabsContent>
              <TabsContent value="bills"><BillsTab o={o} /></TabsContent>
              <TabsContent value="goals"><GoalsTab o={o} /></TabsContent>
            </Tabs>
          </>
        )}
      </div>
    </Layout>
  );
}

function SafeToSpend({ o }: { o: Overview }) {
  const s = o.safeToSpend;
  return (
    <Card className="rounded-2xl bg-primary p-6 text-primary-foreground" data-testid="mm-safe-to-spend">
      <p className="text-sm opacity-85">Safe to spend</p>
      <p className="mt-1 text-4xl font-bold tracking-tight">{formatNaira(s.safeToSpend)}</p>
      <p className="mt-1 text-sm opacity-90">
        About {formatNaira(s.perDay)} a day until {s.windowEndsAtPayday ? `payday, ${bucketLabel(s.windowEnds)}` : bucketLabel(s.windowEnds)}
      </p>
      <div className="mt-4 grid grid-cols-3 gap-3 border-t border-white/30 pt-4 text-sm">
        <div><p className="opacity-80">Bills</p><p className="font-semibold">{formatNaira(s.reserved.bills + s.reserved.subscriptions)}</p></div>
        <div><p className="opacity-80">Savings</p><p className="font-semibold">{formatNaira(s.reserved.savings)}</p></div>
        <div><p className="opacity-80">Kept aside</p><p className="font-semibold">{formatNaira(s.reserved.setAside)}</p></div>
      </div>
      {s.shortfall > 0 ? (
        <p className="mt-3 rounded-lg bg-white/15 px-3 py-2 text-sm">What is due before payday is {formatNaira(s.shortfall)} more than your balance.</p>
      ) : null}
    </Card>
  );
}

function Meter({ share, tone = "bg-primary" }: { share: number; tone?: string }) {
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
      <div className={`h-2 rounded-full ${tone}`} style={{ width: `${Math.round(Math.max(0, Math.min(1, share)) * 100)}%` }} />
    </div>
  );
}

const budgetTone = (state: string) => (state === "over" ? "bg-destructive" : state === "approaching" ? "bg-warning" : "bg-primary");

function OverviewTab({ o }: { o: Overview }) {
  return (
    <div className="mt-4 grid gap-4 md:grid-cols-2">
      <Card className="p-5">
        <SectionHeader title={o.month.label} />
        <div className="mt-3 grid grid-cols-2 gap-3">
          <div><p className="text-label text-muted-foreground">Money in</p><Amount value={o.month.moneyIn} direction="in" size="heading" /></div>
          <div><p className="text-label text-muted-foreground">Money out</p><Amount value={o.month.moneyOut} direction="out" size="heading" /></div>
        </div>
        {o.month.lastMonthOut > 0 ? (
          <p className="mt-3 text-sm text-muted-foreground">{o.month.lastMonthLabel.split(" ")[0]} you spent {formatNaira(o.month.lastMonthOut)} in total.</p>
        ) : null}
      </Card>

      <Card className="p-5">
        <SectionHeader title="Insights" />
        <div className="mt-3 space-y-3">
          {o.insights.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing stands out yet. As your history grows we point out patterns, overspending and chances to save.</p>
          ) : (
            o.insights.map((i, idx) => (
              <div key={idx} className="flex gap-3 rounded-xl bg-muted/60 p-3">
                {i.kind === "over_budget" || i.kind === "unusual_expense" ? (
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                ) : (
                  <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                )}
                <div>
                  <p className="text-sm font-semibold">{i.title}</p>
                  <p className="text-sm text-muted-foreground">{i.body}</p>
                </div>
              </div>
            ))
          )}
        </div>
      </Card>

      <Card className="p-5">
        <SectionHeader title="Budgets this month" />
        <div className="mt-3 space-y-3">
          {o.budgets.length === 0 ? (
            <p className="text-sm text-muted-foreground">No budgets yet. Add one in the Budgets tab.</p>
          ) : (
            o.budgets.map((b) => (
              <div key={b.key} className="space-y-1.5">
                <div className="flex justify-between text-sm">
                  <span className="font-medium">{b.label}</span>
                  <span className={b.state === "over" ? "font-semibold text-destructive" : "text-muted-foreground"}>
                    {formatNaira(b.spent)} / {formatNaira(b.limit)}
                  </span>
                </div>
                <Meter share={b.limit ? b.spent / b.limit : 0} tone={budgetTone(b.state)} />
              </div>
            ))
          )}
        </div>
      </Card>

      <Card className="p-5">
        <SectionHeader title="Upcoming bills" />
        <div className="mt-3 space-y-2">
          {o.bills.filter((b) => b.isActive).length === 0 ? (
            <p className="text-sm text-muted-foreground">No bills tracked. Add rent, DStv or school fees in the Bills tab.</p>
          ) : (
            o.bills.filter((b) => b.isActive).slice(0, 5).map((b) => (
              <div key={b.id} className="flex items-center justify-between text-sm">
                <span>{b.name} <span className="text-muted-foreground">· {bucketLabel(b.nextDueDate)}</span></span>
                <span className={b.state === "overdue" ? "font-semibold text-destructive" : "font-semibold"}>{formatNaira(b.amount)}</span>
              </div>
            ))
          )}
        </div>
      </Card>
    </div>
  );
}

/* ── Analytics ── */

function AnalyticsTab({ o }: { o: Overview }) {
  const [range, setRange] = useState<RangeId>("this_month");
  const [bucket, setBucket] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const dates = useMemo(() => rangeDates(range), [range]);
  const analytics = useQuery<Analytics>({ queryKey: [`/api/money-manager/analytics?from=${dates.from}&to=${dates.to}`] });
  const drillUrl =
    `/api/money-manager/transactions?from=${dates.from}&to=${dates.to}` +
    (category ? `&category=${encodeURIComponent(category)}` : "") +
    (bucket ? `&bucket=${bucket}` : "");
  const drill = useQuery<{ transactions: DrillRow[] }>({ queryKey: [drillUrl], enabled: Boolean(bucket || category) });
  const a = analytics.data;

  return (
    <div className="mt-4 space-y-4">
      <div className="flex flex-wrap gap-2">
        {RANGES.map((r) => (
          <Button key={r.id} size="sm" variant={r.id === range ? "default" : "outline"} onClick={() => { setRange(r.id); setBucket(null); }} data-testid={`mm-range-${r.id}`}>
            {r.label}
          </Button>
        ))}
      </div>

      {analytics.isLoading ? (
        <Skeleton className="h-72 w-full rounded-2xl" />
      ) : analytics.isError || !a ? (
        <ErrorState title="Couldn't load your analytics" description={errorText(analytics.error)} onRetry={() => void analytics.refetch()} />
      ) : (
        <>
          <Card className="p-5" data-testid="mm-cashflow">
            <div className="grid grid-cols-3 gap-3">
              <div><p className="text-label text-muted-foreground">In</p><Amount value={a.totals.moneyIn} direction="in" size="heading" /></div>
              <div><p className="text-label text-muted-foreground">Out</p><Amount value={a.totals.moneyOut} direction="out" size="heading" /></div>
              <div><p className="text-label text-muted-foreground">Net</p><Amount value={a.totals.net} direction="auto" size="heading" /></div>
            </div>
            {a.totals.transactionCount === 0 ? (
              <p className="mt-4 text-sm text-muted-foreground">No money in or out in this period.</p>
            ) : (
              <div className="mt-4">
                <FlowBars points={a.series} selected={bucket} onSelect={setBucket} />
              </div>
            )}
            <p className="mt-2 text-xs text-muted-foreground">Click a bar to see that {a.granularity === "day" ? "day" : "month"}'s transactions.</p>
          </Card>

          <div className="grid gap-4 md:grid-cols-2">
            <Card className="p-5" data-testid="mm-categories">
              <SectionHeader title="Where it went" />
              {a.categories.length === 0 ? (
                <p className="mt-3 text-sm text-muted-foreground">No spending in this period.</p>
              ) : (
                <div className="mt-3 flex flex-col items-center gap-4 sm:flex-row">
                  <CategoryRing categories={a.categories} selected={category} onSelect={setCategory} />
                  <div className="w-full space-y-1">
                    {a.categories.map((c, i) => (
                      <button key={c.key} type="button" onClick={() => setCategory(c.key === category ? null : c.key)} className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted ${category === c.key ? "bg-muted" : ""}`}>
                        <span className="h-2.5 w-2.5 rounded-full" style={{ background: SEGMENT_COLORS[i % SEGMENT_COLORS.length] }} />
                        <span className="flex-1">{c.label}</span>
                        <span className="text-muted-foreground">{Math.round(c.share)}%</span>
                        <span className="font-semibold">{formatNaira(c.total)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </Card>

            <Card className="p-5" data-testid="mm-budget-vs-actual">
              <SectionHeader title="Budget vs actual, this month" />
              <div className="mt-3 space-y-3">
                {o.budgets.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Set a budget to compare it with what you spend.</p>
                ) : (
                  o.budgets.map((b) => (
                    <div key={b.key} className="space-y-1.5">
                      <div className="flex justify-between text-sm"><span>{b.label}</span><span>{formatNaira(b.spent)} / {formatNaira(b.limit)}</span></div>
                      <Meter share={b.limit ? b.spent / b.limit : 0} tone={budgetTone(b.state)} />
                    </div>
                  ))
                )}
                {a.topPayees.length ? (
                  <div className="border-t pt-3">
                    <p className="mb-2 text-sm font-semibold">Who you paid most</p>
                    {a.topPayees.map((p) => (
                      <div key={p.name} className="flex justify-between text-sm"><span>{p.name}</span><span className="font-semibold">{formatNaira(p.total)}</span></div>
                    ))}
                  </div>
                ) : null}
              </div>
            </Card>
          </div>

          {bucket || category ? (
            <Card className="p-5" data-testid="mm-drill">
              <div className="flex items-center justify-between">
                <SectionHeader title={[bucket ? bucketLabel(bucket) : null, category ? a.categories.find((c) => c.key === category)?.label : null].filter(Boolean).join(" · ") || "Transactions"} />
                <Button size="sm" variant="ghost" onClick={() => { setBucket(null); setCategory(null); }}>Clear</Button>
              </div>
              {drill.isLoading ? (
                <Skeleton className="mt-3 h-24 w-full" />
              ) : drill.isError ? (
                <ErrorState title="Couldn't load those transactions" description={errorText(drill.error)} onRetry={() => void drill.refetch()} />
              ) : (drill.data?.transactions ?? []).length === 0 ? (
                <p className="mt-3 text-sm text-muted-foreground">No transactions here.</p>
              ) : (
                <div className="mt-3 divide-y">
                  {drill.data!.transactions.map((t) => (
                    <div key={t.id} className="flex items-center justify-between py-2 text-sm">
                      <div>
                        <p className="font-medium">{t.payee || t.description || t.label}</p>
                        <p className="text-xs text-muted-foreground">{new Date(t.date).toLocaleDateString("en-NG", { day: "numeric", month: "short" })} · {t.label}</p>
                      </div>
                      <Amount value={t.amount} direction={t.direction === "in" ? "in" : "out"} />
                    </div>
                  ))}
                </div>
              )}
            </Card>
          ) : null}
        </>
      )}
    </div>
  );
}

/* ── Salary ── */

function SalaryTab({ o }: { o: Overview }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const plan = o.salary.plan;
  const candidate = o.salary.candidates[0];
  const [amount, setAmount] = useState(String(plan?.expectedAmount ?? candidate?.typicalAmount ?? ""));
  const [day, setDay] = useState(String(plan?.expectedDay ?? candidate?.typicalDay ?? 25));
  const [employer, setEmployer] = useState(plan?.employerName ?? candidate?.payerName ?? "");
  const [rules, setRules] = useState<SalaryRule[]>(plan?.rules.map(({ label, destination, vaultId, mode, value }) => ({ label, destination, vaultId, mode, value })) ?? []);
  const [auto, setAuto] = useState(plan?.autoAllocate ?? false);
  const [pinFor, setPinFor] = useState<null | "save" | SalaryEvent>(null);
  const [pinError, setPinError] = useState<string | null>(null);
  const [idemKey, setIdemKey] = useState(newIdempotencyKey());
  const [error, setError] = useState<string | null>(null);
  const salary = Number(amount) || 0;
  const preview = useMemo(() => previewSplits(salary, rules), [salary, rules]);

  useEffect(() => {
    if (pinFor && typeof pinFor !== "string") setIdemKey(newIdempotencyKey());
  }, [pinFor]);

  const done = () => void qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith("/api/money-manager") });

  const save = useMutation({
    mutationFn: (pin?: string) =>
      apiRequest("PUT", "/api/money-manager/salary", {
        employerName: employer.trim() || null,
        expectedAmount: salary,
        expectedDay: Number(day),
        autoAllocate: auto,
        rules,
        ...(pin ? { pin } : {}),
      }).then((r) => r.json()),
    onSuccess: () => {
      setPinFor(null);
      done();
      toast({ title: "Salary plan saved", description: auto ? "Your salary will be split automatically when it arrives." : "We will ask you to confirm the split when it arrives." });
    },
    onError: (e) => (pinFor ? setPinError(errorText(e)) : setError(errorText(e))),
  });

  const split = useMutation({
    mutationFn: ({ event, pin }: { event: SalaryEvent; pin: string }) =>
      apiRequest("POST", `/api/money-manager/salary/events/${event.id}/allocate`, { pin }, { idempotencyKey: idemKey }).then((r) => r.json()),
    onSuccess: (r: { status: string }) => {
      setPinFor(null);
      done();
      toast({ title: r.status === "allocated" ? "Salary split" : "Split not finished", description: r.status === "allocated" ? "Your salary was split as planned." : "Some parts could not be done. Check your balance and try again." });
    },
    onError: (e) => setPinError(errorText(e)),
  });

  const update = (i: number, patch: Partial<SalaryRule>) => setRules((l) => l.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));

  return (
    <div className="mt-4 grid gap-4 md:grid-cols-2">
      {o.salary.events.filter(canConfirmSalary).map((e) => (
        <Card key={e.id} className="flex items-center justify-between p-5 md:col-span-2">
          <div>
            <p className="font-semibold">Salary received: {formatNaira(e.amount)}</p>
            <p className="text-sm text-muted-foreground">{new Date(e.receivedAt).toLocaleDateString("en-NG", { day: "numeric", month: "long" })}</p>
          </div>
          <Button onClick={() => { setPinError(null); setPinFor(e); }}>Split it now</Button>
        </Card>
      ))}

      <Card className="space-y-3 p-5">
        <SectionHeader title="Your salary" />
        <label className="block text-sm">Usual amount (₦)<Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} data-testid="mm-salary-amount" /></label>
        <label className="block text-sm">Usually arrives on day
          <Input type="number" min={1} max={31} value={day} onChange={(e) => setDay(e.target.value)} />
        </label>
        <label className="block text-sm">Paid by (optional)<Input value={employer} onChange={(e) => setEmployer(e.target.value)} placeholder="Employer name as it shows on your alerts" /></label>
        <div className="flex items-center justify-between rounded-xl bg-muted/60 p-3">
          <div>
            <p className="text-sm font-semibold">Split automatically</p>
            <p className="text-xs text-muted-foreground">Vault splits move when your salary arrives. Needs your PIN to turn on.</p>
          </div>
          <Switch checked={auto} onCheckedChange={setAuto} data-testid="mm-salary-auto" />
        </div>
      </Card>

      <Card className="space-y-3 p-5">
        <SectionHeader title="How to split it" />
        {rules.map((r, i) => (
          <div key={i} className="space-y-2 rounded-xl border p-3">
            <div className="flex gap-2">
              <Input value={r.label} onChange={(e) => update(i, { label: e.target.value })} placeholder="Name" />
              <Button variant="ghost" size="icon" onClick={() => setRules((l) => l.filter((_, idx) => idx !== i))} aria-label={`Remove ${r.label}`}><Trash2 className="h-4 w-4" /></Button>
            </div>
            <select
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
              value={r.destination === "vault" ? `vault:${r.vaultId}` : "set_aside"}
              onChange={(e) => update(i, e.target.value === "set_aside" ? { destination: "set_aside", vaultId: null } : { destination: "vault", vaultId: Number(e.target.value.split(":")[1]) })}
            >
              {o.vaults.map((v) => <option key={v.id} value={`vault:${v.id}`}>Vault: {v.name}</option>)}
              <option value="set_aside">Keep aside in my wallet</option>
            </select>
            <div className="flex gap-2">
              <select className="h-10 rounded-md border bg-background px-3 text-sm" value={r.mode} onChange={(e) => update(i, { mode: e.target.value as SalaryRule["mode"] })}>
                <option value="percent">%</option>
                <option value="fixed">₦</option>
              </select>
              <Input inputMode="decimal" value={String(r.value)} onChange={(e) => update(i, { value: Number(e.target.value.replace(/[^0-9.]/g, "")) || 0 })} />
            </div>
          </div>
        ))}
        {rules.length < 8 ? (
          <Button variant="outline" size="sm" onClick={() => setRules((l) => [...l, { label: o.vaults.length ? "Savings" : "Rent", destination: o.vaults.length ? "vault" : "set_aside", vaultId: o.vaults[0]?.id ?? null, mode: "percent", value: 10 }])}>
            <Plus className="mr-1 h-4 w-4" /> Add a split
          </Button>
        ) : null}
        <div className="space-y-1 border-t pt-3 text-sm" data-testid="mm-salary-preview">
          {preview.splits.map((s, i) => <div key={i} className="flex justify-between"><span>{s.label || "Split"}</span><span>{formatNaira(s.amount)}</span></div>)}
          <div className="flex justify-between font-semibold"><span>Left to spend</span><span>{formatNaira(preview.remaining)}</span></div>
        </div>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        <Button className="w-full" disabled={save.isPending} onClick={() => { setError(null); if (auto) { setPinError(null); setPinFor("save"); } else save.mutate(undefined); }} data-testid="mm-salary-save">
          Save salary plan
        </Button>
        {plan?.autoAllocate ? (
          <Button variant="ghost" className="w-full" onClick={() => apiRequest("POST", "/api/money-manager/salary/pause", {}).then(() => { setAuto(false); done(); })}>
            Pause automatic splitting
          </Button>
        ) : null}
      </Card>

      <PinConfirmSheet
        open={pinFor !== null}
        summary={pinFor === "save" ? "Allow your salary to be split into your Vaults when it arrives." : pinFor ? `Split ${formatNaira(pinFor.amount)} now.` : ""}
        confirming={save.isPending || split.isPending}
        error={pinError}
        onConfirm={(pin) => (pinFor === "save" ? save.mutate(pin) : pinFor ? split.mutate({ event: pinFor, pin }) : undefined)}
        onCancel={() => setPinFor(null)}
      />
    </div>
  );
}

/* ── Budgets ── */

function BudgetsTab({ o }: { o: Overview }) {
  const qc = useQueryClient();
  const fin = useQuery<{ categories: Array<{ key: string; label: string }> }>({ queryKey: ["/api/fin/budgets"] });
  const [category, setCategory] = useState("transfers");
  const [limit, setLimit] = useState("");
  const [name, setName] = useState("");
  const [terms, setTerms] = useState("");
  const [customLimit, setCustomLimit] = useState("");
  const [error, setError] = useState<string | null>(null);
  const done = () => {
    void qc.invalidateQueries({ queryKey: [OVERVIEW] });
    void qc.invalidateQueries({ queryKey: ["/api/fin/budgets"] });
  };
  const run = (p: Promise<unknown>, reset: () => void) =>
    p.then(() => { setError(null); reset(); done(); }).catch((e) => setError(errorText(e)));

  return (
    <div className="mt-4 grid gap-4 md:grid-cols-2">
      <Card className="space-y-3 p-5">
        <SectionHeader title="Spending limits" />
        {o.budgets.filter((b) => !b.key.startsWith("custom:")).map((b) => (
          <div key={b.key} className="space-y-1.5">
            <div className="flex items-center justify-between text-sm">
              <span className="font-medium">{b.label}</span>
              <span className="flex items-center gap-2">
                {formatNaira(b.spent)} / {formatNaira(b.limit)}
                <button type="button" aria-label={`Remove ${b.label} budget`} onClick={() => run(apiRequest("DELETE", `/api/fin/budgets/${b.key}`), () => {})}><Trash2 className="h-3.5 w-3.5 text-muted-foreground" /></button>
              </span>
            </div>
            <Meter share={b.limit ? b.spent / b.limit : 0} tone={budgetTone(b.state)} />
          </div>
        ))}
        <div className="flex gap-2 border-t pt-3">
          <select className="h-10 rounded-md border bg-background px-3 text-sm" value={category} onChange={(e) => setCategory(e.target.value)}>
            {(fin.data?.categories ?? []).map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
          </select>
          <Input inputMode="decimal" placeholder="Monthly limit" value={limit} onChange={(e) => setLimit(e.target.value.replace(/[^0-9.]/g, ""))} />
          <Button onClick={() => run(apiRequest("PUT", `/api/fin/budgets/${category}`, { limit: Number(limit) }), () => setLimit(""))}>Save</Button>
        </div>
      </Card>

      <Card className="space-y-3 p-5">
        <SectionHeader title="Your own categories" />
        <p className="text-sm text-muted-foreground">Group spending your way, matched on who you paid or the narration.</p>
        {o.customCategories.map((c) => (
          <div key={c.id} className="flex items-center justify-between text-sm">
            <div>
              <p className="font-medium">{c.name}</p>
              <p className="text-xs text-muted-foreground">Matches {c.matchTerms.join(", ")}</p>
            </div>
            <span className="flex items-center gap-2">
              {formatNaira(c.spent ?? 0)}{c.monthlyLimit ? ` / ${formatNaira(c.monthlyLimit)}` : ""}
              <button type="button" aria-label={`Remove ${c.name}`} onClick={() => run(apiRequest("DELETE", `/api/money-manager/categories/${c.id}`), () => {})}><Trash2 className="h-3.5 w-3.5 text-muted-foreground" /></button>
            </span>
          </div>
        ))}
        <div className="space-y-2 border-t pt-3">
          <Input placeholder="Name, e.g. Food" value={name} onChange={(e) => setName(e.target.value)} />
          <Input placeholder="Words to match, e.g. shoprite, chicken republic" value={terms} onChange={(e) => setTerms(e.target.value)} />
          <Input inputMode="decimal" placeholder="Monthly budget (optional)" value={customLimit} onChange={(e) => setCustomLimit(e.target.value.replace(/[^0-9.]/g, ""))} />
          <Button
            onClick={() =>
              run(apiRequest("POST", "/api/money-manager/categories", { name, matchTerms: terms, monthlyLimit: customLimit ? Number(customLimit) : null }), () => {
                setName("");
                setTerms("");
                setCustomLimit("");
              })
            }
          >
            Add category
          </Button>
        </div>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
      </Card>
    </div>
  );
}

/* ── Bills ── */

function BillsTab({ o }: { o: Overview }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({ name: "", category: "rent", amount: "", frequency: "monthly" as Bill["frequency"], nextDueDate: "", remindDays: "2" });
  const [error, setError] = useState<string | null>(null);
  const done = () => void qc.invalidateQueries({ queryKey: [OVERVIEW] });
  const bills = o.bills;

  return (
    <div className="mt-4 grid gap-4 md:grid-cols-2">
      <Card className="space-y-2 p-5">
        <SectionHeader title="Your bills" />
        {bills.length === 0 ? (
          <EmptyState icon={CalendarClock} title="No bills yet" description="Track rent, DStv, school fees and more. We remind you before each one is due." />
        ) : (
          bills.map((b) => (
            <div key={b.id} className="flex items-center justify-between gap-3 rounded-xl border p-3 text-sm">
              <div className="min-w-0">
                <p className="font-semibold">{b.name}{b.isActive ? "" : " (paused)"}</p>
                <p className={b.state === "overdue" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                  Due {bucketLabel(b.nextDueDate)} · {FREQUENCY_LABEL[b.frequency]}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="font-semibold">{formatNaira(b.amount)}</span>
                <Link href={payHrefFor(b.category)}><Button size="sm" variant="outline">Pay</Button></Link>
                <Button size="sm" variant="ghost" onClick={() => apiRequest("POST", `/api/money-manager/bills/${b.id}/paid`, {}).then(done)}>Paid</Button>
                <button type="button" aria-label={`Remove ${b.name}`} onClick={() => apiRequest("DELETE", `/api/money-manager/bills/${b.id}`).then(done)}><Trash2 className="h-4 w-4 text-muted-foreground" /></button>
              </div>
            </div>
          ))
        )}
      </Card>

      <Card className="space-y-2 p-5">
        <SectionHeader title="Add a bill" />
        <Input placeholder="Name, e.g. House rent" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
          {BILL_CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </select>
        <Input inputMode="decimal" placeholder="Amount" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value.replace(/[^0-9.]/g, "") })} />
        <select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={form.frequency} onChange={(e) => setForm({ ...form, frequency: e.target.value as Bill["frequency"] })}>
          {(Object.keys(FREQUENCY_LABEL) as Bill["frequency"][]).map((f) => <option key={f} value={f}>{FREQUENCY_LABEL[f]}</option>)}
        </select>
        <label className="block text-sm">Next due<Input type="date" value={form.nextDueDate} onChange={(e) => setForm({ ...form, nextDueDate: e.target.value })} /></label>
        <select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={form.remindDays} onChange={(e) => setForm({ ...form, remindDays: e.target.value })}>
          {[0, 1, 2, 3, 5, 7, 14].map((d) => <option key={d} value={d}>{d === 0 ? "Remind me on the day" : `Remind me ${d} day${d === 1 ? "" : "s"} before`}</option>)}
        </select>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        <Button
          className="w-full"
          onClick={() =>
            apiRequest("POST", "/api/money-manager/bills", { ...form, amount: Number(form.amount), remindDays: Number(form.remindDays) })
              .then(() => {
                setError(null);
                setForm({ name: "", category: "rent", amount: "", frequency: "monthly", nextDueDate: "", remindDays: "2" });
                done();
              })
              .catch((e) => setError(errorText(e)))
          }
          data-testid="mm-add-bill"
        >
          Save bill
        </Button>
      </Card>
    </div>
  );
}

/* ── Goals ── */

function GoalsTab({ o }: { o: Overview }) {
  return (
    <div className="mt-4 space-y-3">
      {o.goals.length === 0 && o.vaults.length === 0 ? (
        <EmptyState icon={Wallet} title="No savings goals yet" description="Open a Pulse Vault to save towards a target." />
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {(o.goals.length ? o.goals : o.vaults.map((v) => ({ id: v.id, name: v.name, target: v.target, saved: v.saved, share: v.target ? v.saved / v.target : 0, targetDate: null }))).map((g) => (
            <Card key={g.id} className="space-y-2 p-5">
              <div className="flex justify-between text-sm">
                <span className="font-semibold">{g.name}</span>
                <span>{formatNaira(g.saved ?? 0)} / {formatNaira(g.target)}</span>
              </div>
              <Meter share={g.share ?? 0} />
              {g.targetDate ? <p className="text-xs text-muted-foreground">By {bucketLabel(g.targetDate)}</p> : null}
            </Card>
          ))}
        </div>
      )}
      <Link href="/vault"><Button variant="outline">Open Pulse Vault</Button></Link>
    </div>
  );
}
