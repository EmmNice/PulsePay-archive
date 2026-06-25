import { useWallet, useTransactions } from "@/hooks/use-wallet";
import { Layout } from "@/components/Layout";
import { Link } from "wouter";
import {
  Smartphone,
  Wifi,
  Zap,
  Tv,
  PlusCircle,
  CreditCard,
  Receipt,
  ArrowDownLeft,
  ChevronRight,
  Eye,
  EyeOff,
  ArrowUpRight,
  ArrowLeftRight,
  PiggyBank,
  Wallet,
  Copy,
  Check,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { format } from "date-fns";
import { motion } from "framer-motion";
import { useAuth } from "@/hooks/use-auth";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";

const quickActions = [
  { href: "/airtime", label: "Airtime", icon: Smartphone, color: "bg-orange-500", shadow: "shadow-orange-200 dark:shadow-orange-900/40" },
  { href: "/data", label: "Data", icon: Wifi, color: "bg-blue-500", shadow: "shadow-blue-200 dark:shadow-blue-900/40" },
  { href: "/transfer", label: "Transfer", icon: ArrowLeftRight, color: "bg-indigo-500", shadow: "shadow-indigo-200 dark:shadow-indigo-900/40" },
  { href: "/add-funds", label: "Add Funds", icon: Wallet, color: "bg-green-500", shadow: "shadow-green-200 dark:shadow-green-900/40" },
  { href: "/electricity", label: "Electricity", icon: Zap, color: "bg-yellow-500", shadow: "shadow-yellow-200 dark:shadow-yellow-900/40" },
  { href: "/cable", label: "Cable TV", icon: Tv, color: "bg-purple-500", shadow: "shadow-purple-200 dark:shadow-purple-900/40" },
  { href: "/vault", label: "Vault", icon: PiggyBank, color: "bg-teal-500", shadow: "shadow-teal-200 dark:shadow-teal-900/40" },
  { href: "/cards", label: "Cards", icon: CreditCard, color: "bg-pink-500", shadow: "shadow-pink-200 dark:shadow-pink-900/40" },
];

function getTxIcon(type: string) {
  if (type === "airtime") return Smartphone;
  if (type === "data") return Wifi;
  if (type === "electricity") return Zap;
  if (type === "cable") return Tv;
  if (["subscription", "card_funding"].includes(type)) return CreditCard;
  if (["credit", "funding", "transfer_in", "topup", "vault_withdrawal", "card_withdrawal"].includes(type)) return ArrowDownLeft;
  return Receipt;
}

function isCredit(type: string) {
  return ["credit", "funding", "transfer_in", "topup", "vault_withdrawal", "card_withdrawal"].includes(type);
}

function getTxLabel(note: string, type: string): string {
  if (!note) return type.replace(/_/g, " ");
  const n = note.toLowerCase();
  if (n.includes("admin credit")) return "Account Adjustment";
  if (n.includes("admin debit")) return "Account Adjustment";
  if (n.includes("vault matured")) return note.replace("Admin credit:", "").trim();
  return note.length > 42 ? note.slice(0, 42) + "…" : note;
}

export default function Dashboard() {
  const { user } = useAuth();
  const { toast } = useToast();
  const { data: walletData, isLoading: walletLoading } = useWallet();
  const { data: transactions, isLoading: txLoading } = useTransactions();
  const { data: activeBanner } = useQuery<any>({ queryKey: ["/api/marketing/active-banner"], staleTime: 60_000 });
  const [showBalance, setShowBalance] = useState(true);
  const [copied, setCopied] = useState(false);

  const { data: virtualAccount } = useQuery<any>({
    queryKey: ["/api/virtual-account"],
    queryFn: async () => {
      const r = await fetch("/api/virtual-account", { credentials: "include" });
      if (!r.ok) return null;
      return r.json();
    },
    retry: false,
    staleTime: 1000 * 60 * 10,
  });

  const balance = Number((walletData as any)?.balance ?? 0);
  const recentTxs = (transactions as any[])?.slice(0, 6) ?? [];

  const balanceStr = showBalance
    ? `₦${balance.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : "₦ •••••";
  // Scale font size by formatted string length so long numbers never overflow
  const balanceFontClass = !showBalance
    ? "text-2xl"
    : balanceStr.length <= 9  ? "text-[1.75rem]"  // up to ₦9,999.99
    : balanceStr.length <= 12 ? "text-2xl"         // ₦10k – ₦999k  (most users)
    : balanceStr.length <= 15 ? "text-xl"          // ₦1M – ₦9.9M
    : "text-lg";                                   // ₦10M+

  const accountNumber = virtualAccount?.accountNumber;
  const bankName = virtualAccount?.bankName || "Wema Bank";

  function copyAccount() {
    if (!accountNumber) return;
    navigator.clipboard.writeText(accountNumber).then(() => {
      setCopied(true);
      toast({ title: "Copied!", description: "Account number copied to clipboard." });
      setTimeout(() => setCopied(false), 2000);
    });
  }

  return (
    <Layout>
      <div className="max-w-md mx-auto space-y-5 -mt-2">

        {/* ── 1. Wallet Balance Card ── */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.06 }}
        >
          <div className="relative overflow-hidden rounded-3xl p-6 text-white shadow-2xl
            bg-gradient-to-br from-primary via-primary to-accent shadow-primary/25
            dark:from-[#111827] dark:via-[#1a2236] dark:to-[#111827] dark:shadow-black/40 dark:border dark:border-white/[0.06]">

            <div className="absolute -top-14 -right-14 w-44 h-44 bg-white/10 rounded-full blur-xl pointer-events-none" />
            <div className="absolute -bottom-10 -left-10 w-36 h-36 bg-white/8 rounded-full blur-lg pointer-events-none" />

            <div className="relative z-10">
              <div className="flex items-start justify-between mb-4">
                <div>
                  <p className="text-white/70 text-xs font-semibold uppercase tracking-widest">Main Balance</p>
                  <p className="text-white/45 text-xs mt-0.5">NGN Wallet</p>
                </div>
                <button
                  onClick={() => setShowBalance(!showBalance)}
                  className="p-2 rounded-full bg-white/15 hover:bg-white/25 transition-colors shrink-0"
                  data-testid="button-toggle-balance"
                  aria-label="Toggle balance visibility"
                >
                  {showBalance ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>

              {walletLoading ? (
                <Skeleton className="h-12 w-44 bg-white/20 mb-1" />
              ) : (
                <div
                  className={`${balanceFontClass} font-bold tracking-tight leading-none mb-1 transition-all`}
                  data-testid="text-balance"
                >
                  {balanceStr}
                </div>
              )}

              {/* Bank account row with copy */}
              {virtualAccount ? (
                <button
                  onClick={copyAccount}
                  className="flex items-center gap-1.5 text-white/50 hover:text-white/80 text-xs mt-1.5 mb-5 font-mono transition-colors group"
                  data-testid="button-copy-account"
                  title="Tap to copy account number"
                >
                  <span>{bankName} • {accountNumber}</span>
                  {copied
                    ? <Check className="w-3 h-3 text-green-300" />
                    : <Copy className="w-3 h-3 opacity-0 group-hover:opacity-100 transition-opacity" />}
                </button>
              ) : (
                <div className="mb-5 mt-1" />
              )}

              <div className="flex gap-3">
                <Link href="/add-funds" className="flex-1">
                  <button
                    className="w-full flex items-center justify-center gap-2 bg-white/15 hover:bg-white/25 border border-white/20 rounded-2xl px-4 py-2.5 text-sm font-semibold transition-all active:scale-95"
                    data-testid="button-add-money"
                  >
                    <PlusCircle className="w-4 h-4" />
                    Add Money
                  </button>
                </Link>
                <Link href="/transfer" className="flex-1">
                  <button
                    className="w-full flex items-center justify-center gap-2 bg-white text-primary rounded-2xl px-4 py-2.5 text-sm font-bold transition-all active:scale-95 hover:bg-white/90 shadow-lg shadow-black/10"
                    data-testid="button-send"
                  >
                    <ArrowUpRight className="w-4 h-4" />
                    Send
                  </button>
                </Link>
              </div>
            </div>
          </div>
        </motion.div>

        {/* ── 2. Promo Banner ── */}
        {activeBanner && (
          <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3 }}>
            {activeBanner.imageUrl ? (
              <div className="rounded-2xl overflow-hidden shadow-md" data-testid="active-banner">
                <div className="relative">
                  <img
                    src={activeBanner.imageUrl}
                    alt={activeBanner.title || "Promo"}
                    className="w-full object-cover"
                    style={{ maxHeight: 180, minHeight: 100 }}
                    onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
                  />
                  {(activeBanner.title || activeBanner.ctaText) && (
                    <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent flex flex-col justify-end p-4">
                      {activeBanner.title && <p className="text-white font-bold text-sm drop-shadow">{activeBanner.title}</p>}
                      {activeBanner.message && <p className="text-white/80 text-xs mt-0.5 drop-shadow">{activeBanner.message}</p>}
                      {activeBanner.ctaText && activeBanner.ctaUrl && (
                        <a href={activeBanner.ctaUrl} target="_blank" rel="noopener noreferrer"
                          className="inline-block mt-2 text-xs font-bold text-white bg-white/20 backdrop-blur-sm px-3 py-1 rounded-full hover:bg-white/30 transition-colors self-start">
                          {activeBanner.ctaText} →
                        </a>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div
                className="rounded-2xl p-4 shadow-sm"
                style={{ backgroundColor: activeBanner.bgColor || "#6366f1", color: activeBanner.textColor || "#fff" }}
                data-testid="active-banner"
              >
                <p className="font-bold text-sm">{activeBanner.title}</p>
                <p className="text-xs mt-0.5 opacity-90">{activeBanner.message}</p>
                {activeBanner.ctaText && activeBanner.ctaUrl && (
                  <a href={activeBanner.ctaUrl} target="_blank" rel="noopener noreferrer"
                    className="inline-block mt-2 text-xs font-bold px-3 py-1 rounded-full bg-white/20 hover:bg-white/30 transition-colors">
                    {activeBanner.ctaText} →
                  </a>
                )}
              </div>
            )}
          </motion.div>
        )}

        {/* ── 3. Quick Services ── */}
        <motion.div
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.13 }}
        >
          <h2 className="text-[11px] font-bold text-muted-foreground uppercase tracking-widest mb-3">Services</h2>
          <div className="grid grid-cols-4 gap-3">
            {quickActions.map((action, i) => (
              <motion.div
                key={action.href}
                initial={{ opacity: 0, scale: 0.88 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={{ duration: 0.2, delay: 0.15 + i * 0.025 }}
              >
                <Link href={action.href}>
                  <div
                    className="flex flex-col items-center gap-2 p-3 rounded-2xl bg-card border border-border/50 hover:border-primary/20 hover:shadow-sm transition-all active:scale-95 cursor-pointer"
                    data-testid={`action-${action.label.toLowerCase().replace(/\s/g, "-")}`}
                  >
                    <div className={`w-10 h-10 rounded-xl ${action.color} flex items-center justify-center shadow-md ${action.shadow}`}>
                      <action.icon className="w-[18px] h-[18px] text-white" />
                    </div>
                    <span className="text-[10px] font-semibold text-foreground text-center leading-tight">{action.label}</span>
                  </div>
                </Link>
              </motion.div>
            ))}
          </div>
        </motion.div>

        {/* ── 4. Recent Activity ── */}
        <motion.div
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.24 }}
        >
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-[11px] font-bold text-muted-foreground uppercase tracking-widest">Recent Activity</h2>
            <Link href="/transactions">
              <button
                className="text-xs font-semibold text-primary flex items-center gap-0.5 hover:underline"
                data-testid="link-view-history"
              >
                See all <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </Link>
          </div>

          <div className="rounded-2xl border border-border/50 bg-card overflow-hidden">
            {txLoading ? (
              <div className="divide-y divide-border/40">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="flex items-center gap-3 p-4">
                    <Skeleton className="w-10 h-10 rounded-xl shrink-0" />
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-3.5 w-32" />
                      <Skeleton className="h-3 w-20" />
                    </div>
                    <Skeleton className="h-3.5 w-16" />
                  </div>
                ))}
              </div>
            ) : recentTxs.length === 0 ? (
              <div className="py-12 text-center text-muted-foreground">
                <div className="w-12 h-12 rounded-2xl bg-muted flex items-center justify-center mx-auto mb-3">
                  <Receipt className="w-6 h-6 opacity-40" />
                </div>
                <p className="font-semibold text-sm mb-1">No transactions yet</p>
                <p className="text-xs opacity-60">Fund your wallet to get started</p>
              </div>
            ) : (
              <div className="divide-y divide-border/40">
                {recentTxs.map((t: any) => {
                  const incoming = isCredit(t.type);
                  const TxIcon = getTxIcon(t.type);
                  return (
                    <div
                      key={t.id}
                      className="flex items-center gap-3 p-4 hover:bg-muted/20 transition-colors"
                      data-testid={`tx-row-${t.id}`}
                    >
                      <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                        incoming
                          ? "bg-green-100 text-green-600 dark:bg-green-900/30 dark:text-green-400"
                          : "bg-muted text-muted-foreground"
                      }`}>
                        <TxIcon className="w-[18px] h-[18px]" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-semibold text-sm text-foreground truncate">
                          {getTxLabel(t.note, t.type)}
                        </p>
                        <p className="text-xs text-muted-foreground mt-0.5">
                          {format(new Date(t.createdAt), "MMM d, h:mm a")}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <span className={`font-bold text-sm ${incoming ? "text-green-600 dark:text-green-400" : "text-foreground"}`}>
                          {incoming ? "+" : "−"}₦{Number(t.amount).toLocaleString("en-NG")}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </motion.div>

      </div>
    </Layout>
  );
}
