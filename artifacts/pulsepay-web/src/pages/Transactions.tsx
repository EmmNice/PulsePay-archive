import { useState, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { useAuth } from "@/hooks/use-auth";
import { apiRequest, API_BASE } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { format, startOfMonth, endOfMonth, subMonths, isWithinInterval, parseISO } from "date-fns";
import { toUserMessage } from "@/lib/errors";
import {
  MAX_STATEMENT_DAYS,
  STATEMENT_PRESETS,
  formatYmd,
  lagosToday,
  presetRange,
  resolveStatementPeriod,
  statementFilename,
  statementPeriodLabel,
  type StatementPresetId,
} from "@workspace/statement-period";
import {
  ArrowDownLeft, ArrowUpRight, ChevronLeft, ChevronRight,
  Download, FileText, Search, Filter, Loader2, X, Mail,
  Calendar, CheckCircle2, BarChart3, TrendingDown, TrendingUp,
} from "lucide-react";

const MONTHS = [
  "January","February","March","April","May","June",
  "July","August","September","October","November","December"
];

function fmt(n: number | string) {
  const v = typeof n === "string" ? parseFloat(n) : n;
  if (isNaN(v)) return "\u20a6--";
  return "\u20a6" + v.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function typeLabel(t: string) {
  const map: Record<string, string> = {
    transfer: "Transfer", internal: "Transfer", external: "Transfer",
    topup: "Top-up", credit: "Credit", debit: "Debit",
    airtime: "Airtime", data: "Data", electricity: "Electricity",
    cable: "Cable TV", vault: "Vault",
  };
  return map[t] || t;
}

function typeIcon(t: string, isIn: boolean) {
  if (isIn) return <ArrowDownLeft className="w-4 h-4 text-money-in" />;
  return <ArrowUpRight className="w-4 h-4 text-muted-foreground" />;
}

function isIncoming(t: any) {
  return t.type === "topup" || t.type === "credit" || t.direction === "credit";
}

export default function Transactions() {
  const { user } = useAuth();
  const { toast } = useToast();

  const { data: transactions = [], isLoading } = useQuery<any[]>({
    queryKey: ["/api/transactions"],
  });

  // ── Date navigation: month-based ────────────────────────────────
  const now = new Date();
  const [viewYear,  setViewYear]  = useState(now.getFullYear());
  const [viewMonth, setViewMonth] = useState(now.getMonth()); // 0-indexed

  const prevMonth = () => {
    if (viewMonth === 0) { setViewMonth(11); setViewYear(y => y - 1); }
    else setViewMonth(m => m - 1);
  };
  const nextMonth = () => {
    const isCurrentMonth = viewYear === now.getFullYear() && viewMonth === now.getMonth();
    if (isCurrentMonth) return;
    if (viewMonth === 11) { setViewMonth(0); setViewYear(y => y + 1); }
    else setViewMonth(m => m + 1);
  };

  // ── Filter state ─────────────────────────────────────────────────
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState("all");
  const [showFilter, setShowFilter] = useState(false);

  /*
   * ── Statement request modal ───────────────────────────────────────
   *
   * The period is a real date range, not a month. It used to be two dropdowns — a
   * month and one of three years — so "15 March to 20 August" was simply not
   * expressible, and a customer needing a six-month statement for a visa application
   * had to request six separate documents.
   *
   * The shortcuts, the parsing, the Lagos day boundaries and the 12-month limit all
   * come from @workspace/statement-period, which is the same module the server
   * validates with. So the error text below is the error text the API would return,
   * and a range this screen accepts is a range the API accepts.
   */
  const [showStatement, setShowStatement] = useState(false);
  const [preset, setPreset] = useState<StatementPresetId>("last_30_days");
  const today = useMemo(() => lagosToday(), []);
  const initialRange = useMemo(() => presetRange("last_30_days", today)!, [today]);
  const [startDate, setStartDate] = useState(initialRange.startDate);
  const [endDate, setEndDate] = useState(initialRange.endDate);

  const todayYmd = formatYmd(today);

  /** Applying a shortcut sets both dates; "Custom range" leaves them for the customer. */
  function applyPreset(id: StatementPresetId) {
    setPreset(id);
    const range = presetRange(id, today);
    if (range) {
      setStartDate(range.startDate);
      setEndDate(range.endDate);
    }
  }

  /*
   * Editing a date by hand is what "custom" means.
   *
   * Without this the chip would keep claiming "Last 30 days" while the inputs said
   * something else — the screen would be lying about what it is going to send.
   */
  function editStart(value: string) {
    setStartDate(value);
    setPreset("custom");
  }
  function editEnd(value: string) {
    setEndDate(value);
    setPreset("custom");
  }

  const period = useMemo(() => resolveStatementPeriod({ startDate, endDate }), [startDate, endDate]);
  const periodLabel = period.ok ? statementPeriodLabel(period.from, period.to) : null;
  const periodProblem = period.ok ? null : period.message;

  const [downloading, setDownloading] = useState(false);

  /**
   * Fetch the PDF and save it.
   *
   * Deliberately fetch-then-blob rather than pointing the browser at the URL: the
   * endpoint requires the session cookie and returns JSON on error, so a plain
   * navigation would either download an error document or leave the customer on a
   * blank tab with no explanation.
   */
  async function downloadStatement() {
    if (!period.ok) return;
    setDownloading(true);
    try {
      /*
       * Plain `YYYY-MM-DD`, not `toISOString()`.
       *
       * The old code sent a UTC instant built from the browser's local midnight, so
       * the server received a moment that could belong to the day before or after the
       * one the customer picked. Sending the calendar date lets the server apply Lagos
       * day boundaries, which is what a Nigerian bank statement's days are.
       */
      const res = await apiRequest(
        "GET",
        `/api/transactions/statement.pdf?startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}`,
      );
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = statementFilename(period.from, period.to);
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setShowStatement(false);
    } catch (e: any) {
      toast({ title: "Could not download", description: toUserMessage(e, "load"), variant: "destructive" });
    } finally {
      setDownloading(false);
    }
  }

  const stmtMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/transactions/statement", {
        startDate,
        endDate,
      });
      return res.json();
    },
    onSuccess: (data: any) => {
      // The server echoes the period it actually issued, which is what to confirm —
      // not what this screen believes it asked for.
      const label = data?.period?.label ? ` for ${data.period.label}` : "";
      toast({
        title: "Statement sent",
        description: `Your PDF statement${label} is on its way to ${data?.sentTo ?? "your email"}.`,
      });
      setShowStatement(false);
    },
    onError: (e: any) => toast({ title: "Failed", description: toUserMessage(e, "load"), variant: "destructive" }),
  });

  // ── Filter transactions ─────────────────────────────────────────
  const monthStart = startOfMonth(new Date(viewYear, viewMonth));
  const monthEnd   = endOfMonth(new Date(viewYear, viewMonth));

  const filtered = useMemo(() => {
    return (transactions || []).filter(t => {
      const d = t.createdAt ? new Date(t.createdAt) : null;
      if (!d) return false;
      if (!isWithinInterval(d, { start: monthStart, end: monthEnd })) return false;
      if (typeFilter !== "all" && t.type !== typeFilter) return false;
      if (search) {
        const q = search.toLowerCase();
        const haystack = [t.type, t.note, t.reference, t.recipientName, t.recipientBank].filter(Boolean).join(" ").toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [transactions, viewYear, viewMonth, typeFilter, search]);

  // ── Monthly summary ─────────────────────────────────────────────
  const summary = useMemo(() => {
    let inflow = 0, outflow = 0;
    filtered.forEach(t => {
      const amt = parseFloat(t.amount || "0");
      if (isIncoming(t)) inflow += amt;
      else outflow += amt;
    });
    return { inflow, outflow, net: inflow - outflow, count: filtered.length };
  }, [filtered]);

  const isCurrentMonth = viewYear === now.getFullYear() && viewMonth === now.getMonth();

  return (
    <Layout>
      <div className="max-w-2xl mx-auto pb-24 space-y-4">

        {/* ── Header ── */}
        <div className="flex items-center justify-between pt-1">
          <h1 className="text-xl font-bold">Transactions</h1>
          <button onClick={() => setShowStatement(true)}
            className="flex items-center gap-1.5 text-xs font-semibold px-3 py-2 rounded-xl border border-border hover:bg-muted transition-colors">
            <FileText className="w-3.5 h-3.5" />
            Get Statement
          </button>
        </div>

        {/* ── Month Navigator ── */}
        <div className="flex items-center justify-between rounded-2xl border border-border bg-card px-4 py-3 shadow-sm">
          <button onClick={prevMonth} className="p-2 rounded-xl hover:bg-muted">
            <ChevronLeft className="w-5 h-5" />
          </button>
          <div className="text-center">
            <p className="font-bold text-base">{MONTHS[viewMonth]} {viewYear}</p>
            <p className="text-xs text-muted-foreground">{summary.count} transaction{summary.count !== 1 ? "s" : ""}</p>
          </div>
          <button onClick={nextMonth} disabled={isCurrentMonth}
            className="p-2 rounded-xl hover:bg-muted disabled:opacity-30">
            <ChevronRight className="w-5 h-5" />
          </button>
        </div>

        {/* ── Monthly Summary Cards ── */}
        <div className="grid grid-cols-3 gap-3">
          <div className="rounded-xl border border-border bg-card p-3 text-center">
            <div className="flex items-center justify-center gap-1 mb-1">
              <TrendingDown className="w-3.5 h-3.5 text-destructive" />
              <span className="text-micro font-semibold text-muted-foreground uppercase">Spent</span>
            </div>
            <p className="font-bold text-sm text-foreground">{fmt(summary.outflow)}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3 text-center">
            <div className="flex items-center justify-center gap-1 mb-1">
              <TrendingUp className="w-3.5 h-3.5 text-money-in" />
              <span className="text-micro font-semibold text-muted-foreground uppercase">Received</span>
            </div>
            <p className="font-bold text-sm text-foreground">{fmt(summary.inflow)}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3 text-center">
            <div className="flex items-center justify-center gap-1 mb-1">
              <BarChart3 className="w-3.5 h-3.5 text-primary" />
              <span className="text-micro font-semibold text-muted-foreground uppercase">Net</span>
            </div>
            <p className={"font-bold text-sm " + (summary.net >= 0 ? "text-money-in" : "text-destructive")}>{fmt(Math.abs(summary.net))}</p>
          </div>
        </div>

        {/* ── Search + Filter ── */}
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <input
              value={search} onChange={e => setSearch(e.target.value)}
              placeholder="Search transactions…"
              className="w-full h-10 pl-9 pr-4 rounded-xl border border-border bg-card text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
            />
          </div>
          <div className="relative">
            <select value={typeFilter} onChange={e => setTypeFilter(e.target.value)}
              className="h-10 pl-3 pr-8 rounded-xl border border-border bg-card text-sm focus:outline-none appearance-none">
              <option value="all">All types</option>
              <option value="transfer">Transfer</option>
              <option value="internal">PulsePay</option>
              <option value="external">Bank</option>
              <option value="topup">Top-up</option>
              <option value="airtime">Airtime</option>
              <option value="data">Data</option>
              <option value="electricity">Electricity</option>
              <option value="cable">Cable TV</option>
            </select>
            <Filter className="absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground pointer-events-none" />
          </div>
        </div>

        {/* ── Transaction List ── */}
        {isLoading ? (
          <div className="space-y-3">
            {[1,2,3,4,5].map(i => (
              <div key={i} className="h-16 rounded-xl bg-muted animate-pulse" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="text-center py-16">
            <div className="w-14 h-14 rounded-2xl bg-muted flex items-center justify-center mx-auto mb-3">
              <Calendar className="w-7 h-7 text-muted-foreground" />
            </div>
            <p className="font-semibold text-foreground">No transactions</p>
            <p className="text-sm text-muted-foreground mt-1">{MONTHS[viewMonth]} {viewYear} has no matching records.</p>
          </div>
        ) : (
          <div className="rounded-2xl border border-border bg-card overflow-hidden shadow-sm">
            {filtered.map((t, idx) => {
              const incoming = isIncoming(t);
              const amt = parseFloat(t.amount || "0");
              const date = t.createdAt ? new Date(t.createdAt) : null;
              // `displayTitle` before `note`: the server cleans cable/electricity machine text on
              // read and only sends it when it differs, so the existing chain is the normal path.
              const recipient = t.recipientName || t.displayTitle || t.note || typeLabel(t.type);
              const bank = t.recipientBank || "";
              return (
                <div key={t.id || idx}
                  className={"flex items-center gap-3 px-4 py-3.5 " + (idx < filtered.length - 1 ? "border-b border-border/50" : "")}>
                  {/* Icon */}
                  <div className={"w-10 h-10 rounded-xl flex items-center justify-center shrink-0 " + (incoming ? "bg-money-in-surface" : "bg-muted")}>
                    {typeIcon(t.type, incoming)}
                  </div>
                  {/* Info */}
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-sm truncate">{recipient}</p>
                    <div className="flex items-center gap-1.5 mt-0.5">
                      <span className="text-xs text-muted-foreground">{typeLabel(t.type)}</span>
                      {bank && <><span className="text-muted-foreground text-xs">·</span><span className="text-xs text-muted-foreground truncate max-w-[100px]">{bank}</span></>}
                    </div>
                    {date && <p className="text-micro text-muted-foreground/70 mt-0.5">{format(date, "d MMM, h:mm a")}</p>}
                  </div>
                  {/* Amount + status */}
                  <div className="text-right shrink-0">
                    <p className={"font-bold text-sm " + (incoming ? "text-money-in" : "text-foreground")}>
                      {incoming ? "+" : "-"}{fmt(amt)}
                    </p>
                    <span className={"text-micro font-semibold px-1.5 py-0.5 rounded-full " + (t.status === "completed" || t.status === "successful" ? "bg-success-surface text-success" : t.status === "pending" ? "bg-pending-surface text-pending" : "bg-destructive-surface text-destructive")}>
                      {t.status || "completed"}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* ── Bank Statement Modal ── */}
      {showStatement && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-4">
          <div className="w-full max-w-md bg-card rounded-2xl shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-4 border-b border-border">
              <div>
                <h3 className="font-bold text-base">Request Bank Statement</h3>
                <p className="text-xs text-muted-foreground mt-0.5">PDF will be sent to your email</p>
              </div>
              <button onClick={() => setShowStatement(false)} className="p-2 rounded-xl hover:bg-muted">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              {/* Shortcuts, then the dates they fill in. */}
              <div className="space-y-2">
                <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Period</label>
                <div className="flex flex-wrap gap-2">
                  {STATEMENT_PRESETS.map(p => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => applyPreset(p.id)}
                      data-testid={`stmt-preset-${p.id}`}
                      aria-pressed={preset === p.id}
                      className={`h-9 px-3 rounded-full border text-xs font-semibold transition-colors ${
                        preset === p.id
                          ? "border-primary bg-primary-surface text-primary"
                          : "border-border bg-background text-muted-foreground hover:bg-muted"
                      }`}>
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label htmlFor="stmt-start" className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
                    Start date
                  </label>
                  <input
                    id="stmt-start"
                    type="date"
                    value={startDate}
                    max={todayYmd}
                    onChange={e => editStart(e.target.value)}
                    data-testid="stmt-start-date"
                    className="w-full h-10 px-3 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="stmt-end" className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
                    End date
                  </label>
                  <input
                    id="stmt-end"
                    type="date"
                    value={endDate}
                    max={todayYmd}
                    onChange={e => editEnd(e.target.value)}
                    data-testid="stmt-end-date"
                    className="w-full h-10 px-3 rounded-xl border border-border bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30"
                  />
                </div>
              </div>

              {/*
                The reason a range is refused, in the server's own words — the check is
                the same function the API validates with, so the customer is not told
                one thing here and another by the response.
              */}
              {periodProblem && (
                <p data-testid="stmt-period-error" role="alert" className="text-xs font-medium text-destructive">
                  {periodProblem}
                </p>
              )}
              {/*
                The destination is the account's registered address, shown but not
                editable. It used to be a free-text field passed straight through to
                the mailer, so an authenticated session could have a full statement —
                balances, counterparties, account number — delivered anywhere.
              */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Delivered to</label>
                <div className="flex h-11 items-center gap-2 rounded-xl border border-border bg-muted/40 px-3">
                  <Mail className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="truncate text-sm text-foreground" data-testid="stmt-destination">
                    {user?.email ?? "No email on your account"}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground" data-testid="stmt-period-summary">
                  {periodLabel
                    ? `Statement for ${periodLabel}, attached as a PDF.`
                    : `A statement can cover up to ${MAX_STATEMENT_DAYS - 1} days.`}{" "}
                  To change this address, update your email in Settings.
                </p>
              </div>
              <button
                onClick={() => downloadStatement()}
                disabled={downloading || !period.ok}
                data-testid="btn-download-statement"
                className="w-full h-12 rounded-xl bg-primary-fill text-primary-foreground font-semibold text-sm disabled:opacity-50 flex items-center justify-center gap-2">
                {downloading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                Download PDF
              </button>
              <button
                onClick={() => stmtMutation.mutate()}
                disabled={!user?.email || stmtMutation.isPending || !period.ok}
                data-testid="btn-email-statement"
                className="w-full h-11 rounded-xl border border-border bg-background font-semibold text-sm disabled:opacity-50 flex items-center justify-center gap-2">
                {stmtMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Mail className="w-4 h-4" />}
                Email it to me instead
              </button>
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}
