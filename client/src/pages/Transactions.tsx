import { Layout } from "@/components/Layout";
import { useTransactions, useWallet } from "@/hooks/use-wallet";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { format, isWithinInterval, startOfDay, endOfDay } from "date-fns";
import { ArrowUpRight, ArrowDownLeft, Filter, Download, X, PieChart as PieChartIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useState, useMemo } from "react";
import { TransactionReceipt } from "@/components/TransactionReceipt";
import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer, Legend } from "recharts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// ── Spending breakdown ────────────────────────────────────────────────────────
const SPEND_CATEGORIES = [
  { label: "Transfers",      color: "#6366f1", types: ["transfer_out", "external_transfer", "bank_transfer"] },
  { label: "Airtime",        color: "#f59e0b", types: ["airtime"] },
  { label: "Data",           color: "#3b82f6", types: ["data"] },
  { label: "Electricity",    color: "#10b981", types: ["electricity"] },
  { label: "Cable TV",       color: "#ec4899", types: ["cable"] },
  { label: "Card Funding",   color: "#8b5cf6", types: ["card_funding"] },
  { label: "Vault",          color: "#14b8a6", types: ["vault_deposit", "vault", "vault_break_penalty"] },
  { label: "Subscriptions",  color: "#f97316", types: ["subscription"] },
];

const CREDIT_TYPES = new Set(["credit", "funding", "transfer_in", "topup", "vault_withdrawal", "card_withdrawal"]);

function buildSpendingData(txs: any[]) {
  const totals: Record<string, number> = {};
  for (const t of txs) {
    if (CREDIT_TYPES.has(t.type)) continue; // skip credits
    const cat = SPEND_CATEGORIES.find(c => c.types.includes(t.type));
    const label = cat?.label ?? "Other";
    totals[label] = (totals[label] || 0) + parseFloat(t.amount || "0");
  }
  return Object.entries(totals)
    .filter(([, v]) => v > 0)
    .sort(([, a], [, b]) => b - a)
    .map(([name, value]) => ({
      name,
      value: Math.round(value),
      color: SPEND_CATEGORIES.find(c => c.label === name)?.color ?? "#94a3b8",
    }));
}

// ── Label helpers (kept in sync with Dashboard.tsx) ──────────────────────────
function isCredit(type: string) {
  return CREDIT_TYPES.has(type);
}

function getTxLabel(note: string, type: string): string {
  if (!note) return type.replace(/_/g, " ");
  const n = note.toLowerCase();
  // Strip legacy "admin credit" / "admin debit" prefixes (with or without colon)
  if (/^admin credit/i.test(n)) return note.replace(/^admin credit:?\s*/i, "").trim() || "System Adjustment";
  if (/^admin debit/i.test(n))  return note.replace(/^admin debit:?\s*/i, "").trim() || "Balance Adjustment";
  if (n.includes("vault matured")) return note.replace(/admin credit:?\s*/i, "").trim();
  return note.length > 48 ? note.slice(0, 48) + "…" : note;
}

export default function Transactions() {
  const { data: wallet } = useWallet();
  const { data: transactions, isLoading } = useTransactions();

  const [selectedTx, setSelectedTx] = useState<any | null>(null);
  const [showBreakdown, setShowBreakdown] = useState(false);

  // Spending breakdown — computed from ALL transactions (not filtered)
  const spendingData = useMemo(() => buildSpendingData(transactions ?? []), [transactions]);
  const totalSpent = spendingData.reduce((s, d) => s + d.value, 0);

  // Filter States
  const [filterType, setFilterType] = useState<string>("all");
  const [minAmount, setMinAmount] = useState<string>("");
  const [maxAmount, setMaxAmount] = useState<string>("");
  const [startDate, setStartDate] = useState<string>("");
  const [endDate, setEndDate] = useState<string>("");

  const filteredTransactions = useMemo(() => {
    if (!transactions) return [];

    return transactions.filter((t) => {
      const amount = parseFloat(t.amount);
      const date = new Date(t.createdAt!);

      // Type Filter
      if (filterType !== "all" && t.type !== filterType) return false;

      // Amount Filter
      if (minAmount && amount < parseFloat(minAmount)) return false;
      if (maxAmount && amount > parseFloat(maxAmount)) return false;

      // Date Filter
      if (startDate && date < startOfDay(new Date(startDate))) return false;
      if (endDate && date > endOfDay(new Date(endDate))) return false;

      return true;
    });
  }, [transactions, filterType, minAmount, maxAmount, startDate, endDate]);

  const exportToCSV = () => {
    if (!filteredTransactions.length) return;

    const headers = ["Date", "Type", "From/To", "Amount", "Status", "Note"];
    const rows = filteredTransactions.map((t) => {
      const isIncoming = t.type === "topup" || t.type === "credit";
      return [
        format(new Date(t.createdAt!), "yyyy-MM-dd HH:mm:ss"),
        t.type,
        isIncoming ? "Received" : "Sent",
        `${isIncoming ? "+" : "-"}${t.amount}`,
        t.status,
        t.note || "",
      ];
    });

    const csvContent = [headers, ...rows].map((e) => e.join(",")).join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.setAttribute("href", url);
    link.setAttribute("download", `pulsepay_transactions_${format(new Date(), "yyyyMMdd")}.csv`);
    link.style.visibility = "hidden";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const resetFilters = () => {
    setFilterType("all");
    setMinAmount("");
    setMaxAmount("");
    setStartDate("");
    setEndDate("");
  };

  const hasActiveFilters = filterType !== "all" || minAmount || maxAmount || startDate || endDate;

  return (
    <Layout>
      <div className="space-y-8">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-display font-bold">Transaction History</h1>
            <p className="text-muted-foreground">View details of all your past activity.</p>
          </div>
          <div className="flex gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant={hasActiveFilters ? "default" : "outline"} className="gap-2 rounded-xl">
                  <Filter className="w-4 h-4" />
                  Filter {hasActiveFilters && "•"}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent className="w-80 p-4 rounded-2xl shadow-xl" align="end">
                <div className="flex items-center justify-between mb-4">
                  <DropdownMenuLabel className="p-0">Filter Transactions</DropdownMenuLabel>
                  {hasActiveFilters && (
                    <Button variant="ghost" size="sm" onClick={resetFilters} className="h-8 px-2 text-xs">
                      Reset
                    </Button>
                  )}
                </div>
                <div className="space-y-4">
                  <div className="space-y-2">
                    <Label>Transaction Type</Label>
                    <Select value={filterType} onValueChange={setFilterType}>
                      <SelectTrigger className="rounded-xl">
                        <SelectValue placeholder="All types" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Types</SelectItem>
                        <SelectItem value="topup">Wallet Funding</SelectItem>
                        <SelectItem value="funding">Bank Transfer In</SelectItem>
                        <SelectItem value="credit">System Adjustment</SelectItem>
                        <SelectItem value="debit">Balance Adjustment</SelectItem>
                        <SelectItem value="transfer_out">Transfer Sent</SelectItem>
                        <SelectItem value="transfer_in">Transfer Received</SelectItem>
                        <SelectItem value="airtime">Airtime</SelectItem>
                        <SelectItem value="data">Data Bundles</SelectItem>
                        <SelectItem value="electricity">Electricity</SelectItem>
                        <SelectItem value="cable">Cable TV</SelectItem>
                        <SelectItem value="subscription">Subscriptions</SelectItem>
                        <SelectItem value="card_funding">Card Funding</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-2">
                      <Label>Min Amount</Label>
                      <Input
                        type="number"
                        placeholder="0"
                        value={minAmount}
                        onChange={(e) => setMinAmount(e.target.value)}
                        className="rounded-xl"
                      />
                    </div>
                    <div className="space-y-2">
                      <Label>Max Amount</Label>
                      <Input
                        type="number"
                        placeholder="Any"
                        value={maxAmount}
                        onChange={(e) => setMaxAmount(e.target.value)}
                        className="rounded-xl"
                      />
                    </div>
                  </div>
                  <div className="space-y-2">
                    <Label>Date Range</Label>
                    <div className="grid grid-cols-2 gap-2">
                      <Input
                        type="date"
                        value={startDate}
                        onChange={(e) => setStartDate(e.target.value)}
                        className="rounded-xl"
                      />
                      <Input
                        type="date"
                        value={endDate}
                        onChange={(e) => setEndDate(e.target.value)}
                        className="rounded-xl"
                      />
                    </div>
                  </div>
                </div>
              </DropdownMenuContent>
            </DropdownMenu>

            <Button variant="outline" className="gap-2 rounded-xl" onClick={exportToCSV}>
              <Download className="w-4 h-4" />
              Export
            </Button>
          </div>
        </div>

        {/* Spending Breakdown Chart */}
        {!isLoading && spendingData.length > 0 && (
          <Card className="border-border/50 shadow-sm rounded-2xl overflow-hidden">
            <button
              className="w-full flex items-center justify-between px-5 py-4 hover:bg-muted/30 transition-colors"
              onClick={() => setShowBreakdown(v => !v)}
              data-testid="toggle-spending-breakdown"
            >
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
                  <PieChartIcon className="w-4 h-4 text-primary" />
                </div>
                <div className="text-left">
                  <p className="font-semibold text-sm text-foreground">Spending Breakdown</p>
                  <p className="text-xs text-muted-foreground">Total spent: ₦{totalSpent.toLocaleString("en-NG")}</p>
                </div>
              </div>
              <span className="text-xs text-muted-foreground font-medium">{showBreakdown ? "Hide ▲" : "Show ▼"}</span>
            </button>

            {showBreakdown && (
              <div className="border-t border-border/50 px-4 pb-5 pt-4">
                <div className="flex flex-col md:flex-row items-center gap-6">
                  {/* Donut chart */}
                  <div className="w-full md:w-48 h-48 shrink-0">
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={spendingData}
                          cx="50%"
                          cy="50%"
                          innerRadius="55%"
                          outerRadius="80%"
                          paddingAngle={2}
                          dataKey="value"
                        >
                          {spendingData.map((entry, i) => (
                            <Cell key={i} fill={entry.color} />
                          ))}
                        </Pie>
                        <Tooltip
                          formatter={(value: number) => [`₦${value.toLocaleString("en-NG")}`, ""]}
                          contentStyle={{ borderRadius: "12px", fontSize: "12px", border: "1px solid hsl(var(--border))", background: "hsl(var(--background))" }}
                        />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>

                  {/* Legend with amounts */}
                  <div className="flex-1 w-full grid grid-cols-1 gap-2">
                    {spendingData.map((d, i) => {
                      const pct = totalSpent > 0 ? ((d.value / totalSpent) * 100).toFixed(1) : "0";
                      return (
                        <div key={i} className="flex items-center justify-between gap-3">
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: d.color }} />
                            <span className="text-sm text-foreground truncate">{d.name}</span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="text-xs text-muted-foreground">{pct}%</span>
                            <span className="text-sm font-semibold font-mono text-foreground">₦{d.value.toLocaleString("en-NG")}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </Card>
        )}

        <Card className="border-border/50 shadow-sm rounded-2xl overflow-hidden">
          <CardHeader className="bg-muted/30 border-b border-border/50">
            <div className="grid grid-cols-12 text-sm font-medium text-muted-foreground px-4">
              <div className="col-span-6 md:col-span-4">Transaction</div>
              <div className="col-span-3 md:col-span-3 hidden md:block">Date</div>
              <div className="col-span-3 md:col-span-3 hidden md:block">Status</div>
              <div className="col-span-6 md:col-span-2 text-right">Amount</div>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            <div className="divide-y divide-border/50">
              {isLoading ? (
                [1, 2, 3, 4, 5].map((i) => (
                  <div key={i} className="p-4 flex flex-col gap-2">
                    <Skeleton className="h-6 w-full" />
                    <Skeleton className="h-4 w-2/3" />
                  </div>
                ))
              ) : filteredTransactions.length === 0 ? (
                <div className="p-12 text-center text-muted-foreground">
                  No transactions found matching your filters.
                </div>
              ) : (
                filteredTransactions.map((t) => {
                  const incoming = isCredit(t.type);
                  
                  return (
                    <div key={t.id} className="grid grid-cols-12 items-center p-4 hover:bg-muted/30 transition-colors group cursor-pointer" onClick={() => setSelectedTx(t)} data-testid={`tx-row-${t.id}`}>
                      <div className="col-span-6 md:col-span-4 flex items-center gap-4">
                        <div className={`
                          w-10 h-10 rounded-full flex items-center justify-center shrink-0
                          ${incoming 
                            ? "bg-green-100 text-green-600 dark:bg-green-900/30 dark:text-green-400" 
                            : "bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400"
                          }
                        `}>
                          {incoming ? <ArrowDownLeft className="w-5 h-5" /> : <ArrowUpRight className="w-5 h-5" />}
                        </div>
                        <div className="min-w-0">
                          <p className="font-semibold text-foreground truncate">
                            {getTxLabel(t.note ?? "", t.type)}
                          </p>
                          <p className="text-xs text-muted-foreground capitalize md:hidden">
                             {format(new Date(t.createdAt!), "MMM d")} • {t.status}
                          </p>
                        </div>
                      </div>
                      
                      <div className="col-span-3 hidden md:block text-sm text-muted-foreground">
                        {format(new Date(t.createdAt!), "MMM d, yyyy • h:mm a")}
                      </div>
                      
                      <div className="col-span-3 hidden md:block">
                        <span className={`
                          text-xs font-medium px-2 py-1 rounded-full
                          ${t.status === 'completed' 
                            ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400" 
                            : "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400"
                          }
                        `}>
                          {t.status}
                        </span>
                      </div>
                      
                      <div className="col-span-6 md:col-span-2 text-right">
                        <span className={`font-bold font-mono ${incoming ? "text-green-600" : "text-foreground"}`}>
                          {incoming ? "+" : "−"}₦{Number(t.amount).toLocaleString("en-NG")}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </CardContent>
        </Card>
      </div>

      <TransactionReceipt
        tx={selectedTx}
        open={!!selectedTx}
        onOpenChange={(o) => { if (!o) setSelectedTx(null); }}
      />
    </Layout>
  );
}
