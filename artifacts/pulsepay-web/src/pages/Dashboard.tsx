import { useWallet, useTransactions } from "@/hooks/use-wallet";
import { API_BASE } from "@/lib/queryClient";
import { Layout } from "@/components/Layout";
import { TransactionReceipt } from "@/components/TransactionReceipt";
import { Link, useLocation } from "wouter";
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
  Bell,
  ShieldCheck,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { format } from "date-fns";
import { motion, AnimatePresence } from "framer-motion";
import { useAuth } from "@/hooks/use-auth";
import { useState, useEffect, useRef, useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";

// ── Animated balance counter ──────────────────────────────────────────────────
// Counts from `from` to `to` over ~600 ms using requestAnimationFrame.
// Re-mounts (and re-runs) whenever `to` changes via the `key` prop trick.
function AnimatedNumber({ from, to, prefix = "", suffix = "", decimals = 2 }: {
  from: number; to: number; prefix?: string; suffix?: string; decimals?: number;
}) {
  const [display, setDisplay] = useState(from);
  useEffect(() => {
    if (from === to) { setDisplay(to); return; }
    const duration = 600;
    const start = performance.now();
    let raf: number;
    function tick(now: number) {
      const progress = Math.min((now - start) / duration, 1);
      // ease-out cubic
      const eased = 1 - Math.pow(1 - progress, 3);
      setDisplay(from + (to - from) * eased);
      if (progress < 1) raf = requestAnimationFrame(tick);
      else setDisplay(to);
    }
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [from, to]);
  const formatted = display.toLocaleString("en-NG", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return <>{prefix}{formatted}{suffix}</>;
}

const quickActions = [
  { href: "/airtime",    label: "Airtime",     icon: Smartphone,   bg: "bg-warning-surface",   color: "text-warning" },
  { href: "/data",       label: "Data",        icon: Wifi,         bg: "bg-info-surface",       color: "text-info" },
  { href: "/transfer",   label: "Transfer",    icon: ArrowLeftRight, bg: "bg-primary-surface", color: "text-primary" },
  { href: "/add-funds",  label: "Add Funds",   icon: Wallet,       bg: "bg-success-surface",    color: "text-success" },
  { href: "/electricity",label: "Electricity", icon: Zap,          bg: "bg-pending-surface",  color: "text-pending" },
  { href: "/cable",      label: "Cable TV",    icon: Tv,           bg: "bg-primary-surface",  color: "text-primary" },
  { href: "/vault",      label: "Vault",       icon: PiggyBank,    bg: "bg-success-surface",      color: "text-success" },
  { href: "/cards",      label: "Cards",       icon: CreditCard,   bg: "bg-destructive-surface",      color: "text-destructive" },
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
  // Strip legacy "admin credit" / "admin debit" prefixes (with or without colon)
  if (/^admin credit/i.test(n)) return note.replace(/^admin credit:?\s*/i, "").trim().slice(0, 42) || "System Adjustment";
  if (/^admin debit/i.test(n))  return note.replace(/^admin debit:?\s*/i, "").trim().slice(0, 42) || "Balance Adjustment";
  if (n.includes("vault matured")) return note.replace(/admin credit:?\s*/i, "").trim();
  return note.length > 42 ? note.slice(0, 42) + "…" : note;
}

function getGreeting() {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 17) return "Good afternoon";
  return "Good evening";
}

// ── Banner Carousel ──────────────────────────────────────────────────────────
function BannerCarousel({ banners }: { banners: any[] }) {
  const [current, setCurrent] = useState(0);
  const touchX = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const startTimer = (count: number) => {
    if (timerRef.current) clearInterval(timerRef.current);
    if (count > 1) {
      timerRef.current = setInterval(() => setCurrent(c => (c + 1) % count), 4000);
    }
  };

  useEffect(() => {
    startTimer(banners.length);
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [banners.length]);

  const goTo = (i: number) => {
    setCurrent(i);
    startTimer(banners.length);
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    touchX.current = e.touches[0].clientX;
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchX.current === null) return;
    const delta = touchX.current - e.changedTouches[0].clientX;
    if (Math.abs(delta) > 40) {
      const next = delta > 0
        ? (current + 1) % banners.length
        : (current - 1 + banners.length) % banners.length;
      goTo(next);
    }
    touchX.current = null;
  };

  const b = banners[current];
  if (!b) return null;

  return (
    <div className="relative rounded-2xl overflow-hidden shadow-md select-none" data-testid="active-banner">
      <div onTouchStart={handleTouchStart} onTouchEnd={handleTouchEnd}>
        {b.imageUrl ? (
          <div className="relative">
            <img
              src={b.imageUrl}
              alt={b.title || "Promo"}
              className="w-full object-cover"
              style={{ maxHeight: 180, minHeight: 100 }}
              draggable={false}
            />
            {(b.title || b.ctaText) && (
              <div className="absolute inset-0 bg-black/60 flex flex-col justify-end p-4">
                {b.title && <p className="text-white font-bold text-sm drop-shadow">{b.title}</p>}
                {b.message && <p className="text-white/80 text-xs mt-0.5 drop-shadow">{b.message}</p>}
                {b.ctaText && b.ctaUrl && (
                  <a href={b.ctaUrl} target="_blank" rel="noopener noreferrer"
                    className="inline-block mt-2 text-xs font-bold text-white bg-white/20 px-3 py-1 rounded-full hover:bg-white/30 transition-colors self-start">
                    {b.ctaText} →
                  </a>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="p-4 min-h-[80px] flex flex-col justify-center"
            style={{ backgroundColor: b.bgColor || "#6366f1", color: b.textColor || "#fff" }}>
            <p className="font-bold text-sm">{b.title}</p>
            <p className="text-xs mt-0.5 opacity-90">{b.message}</p>
            {b.ctaText && b.ctaUrl && (
              <a href={b.ctaUrl} target="_blank" rel="noopener noreferrer"
                className="inline-block mt-2 text-xs font-bold px-3 py-1 rounded-full bg-white/20 hover:bg-white/30 transition-colors self-start">
                {b.ctaText} →
              </a>
            )}
          </div>
        )}
      </div>

      {/* Dot indicators — only shown when multiple banners */}
      {banners.length > 1 && (
        <div className="absolute bottom-2 left-0 right-0 flex justify-center gap-1.5 pointer-events-none">
          {banners.map((_, i) => (
            <span key={i} className={`h-1.5 rounded-full transition-all duration-300 ${i === current ? "w-4 bg-white" : "w-1.5 bg-white/50"}`} />
          ))}
        </div>
      )}
    </div>
  );
}

export default function Dashboard() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const { data: walletData, isLoading: walletLoading } = useWallet();

  // Force PIN setup gate — if admin cleared the user's PIN they must set a new one
  useEffect(() => {
    if (user && (user as any).forcesPinReset) {
      navigate("/settings");
    }
  }, [(user as any)?.forcesPinReset]);
  const { data: transactions, isLoading: txLoading } = useTransactions();
  const { data: activeBanners = [] } = useQuery<any[]>({ queryKey: ["/api/marketing/active-banners"], staleTime: 60_000 });
  const [showBalance, setShowBalance] = useState(true);
  const [copied, setCopied] = useState(false);
  const [showAllActions, setShowAllActions] = useState(false);
  const [selectedTx, setSelectedTx] = useState<any | null>(null);

  const { data: virtualAccount } = useQuery<any>({
    queryKey: ["/api/virtual-account"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/virtual-account`, { credentials: "include" });
      if (!r.ok) return null;
      return r.json();
    },
    retry: false,
    staleTime: 1000 * 60 * 10,
  });

  const balance = Number((walletData as any)?.balance ?? 0);
  // Track previous balance so the animated counter knows where to count FROM
  const prevBalanceRef = useRef<number>(balance);
  const prevBalance = prevBalanceRef.current;
  useEffect(() => { prevBalanceRef.current = balance; }, [balance]);

  // Card-specific transactions (funding, withdrawal, fees) are shown only in Card Details, not here
  const CARD_TX_TYPES = ["card_funding", "card_withdrawal", "card_maintenance_fee"];
  const recentTxs = (transactions as any[])?.filter((t: any) => !CARD_TX_TYPES.includes(t.type)).slice(0, 6) ?? [];

  const balanceStr = showBalance
    ? `₦${balance.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : "₦ •••••";

  // Fit-to-width ladder using the design-system display roles so the balance
  // never overflows its container regardless of magnitude.
  const balanceFontClass = !showBalance
    ? "text-title"
    : balanceStr.length <= 9  ? "text-display"
    : balanceStr.length <= 12 ? "text-title"
    : balanceStr.length <= 15 ? "text-heading"
    : "text-subheading";

  const accountNumber = virtualAccount?.accountNumber;
  // Never guess the bank. 9PSB is the sole issuing bank and the API returns
  // its name on the account record; showing a different bank here would send
  // customers to the wrong institution when funding from another app.
  const bankName = virtualAccount?.bankName || "9 Payment Service Bank";
  const firstName = (user as any)?.firstName || (user as any)?.username || "there";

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
      <div className="max-w-md mx-auto space-y-5">

        {/* ── Mandatory KYC banner (blocks all spending until BVN verified) ── */}
        {!((user as any)?.bvnVerified || ((user as any)?.kycTier ?? 0) >= 1) && (
          <Link href="/kyc">
            <div
              className="flex items-center gap-3 rounded-2xl border border-warning/20 bg-warning-surface p-4 cursor-pointer hover:bg-warning-surface/80 transition-colors"
              data-testid="banner-kyc-verify"
              role="alert"
            >
              <div className="w-10 h-10 rounded-full bg-warning-surface flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5 text-warning" aria-hidden="true" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold text-warning">Verify your identity to start transacting</p>
                <p className="text-xs text-warning/80 mt-0.5">Add your BVN to send money, buy airtime and pay bills. Takes about a minute.</p>
              </div>
              <ChevronRight className="w-5 h-5 text-warning shrink-0" aria-hidden="true" />
            </div>
          </Link>
        )}

        {/* ── 1. Wallet Balance Card ── */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.06 }}
        >
          <div className="relative overflow-hidden rounded-3xl p-6 text-white shadow-e3
            bg-primary 
            dark:bg-card dark:shadow-black/40 dark:border dark:border-border">

            <div className="absolute -top-12 -right-12 w-48 h-48 bg-primary-foreground/5 rounded-full pointer-events-none" />
            <div className="absolute -bottom-10 -left-10 w-36 h-36 bg-primary-foreground/5 rounded-full pointer-events-none" />

            <div className="relative z-10">
              <div className="flex items-start justify-between mb-5">
                <div>
                  <p className="text-white/60 text-micro font-bold uppercase tracking-[.1em]">Total Balance</p>
                  <p className="text-white/40 text-micro mt-0.5">NGN Wallet</p>
                </div>
                <button
                  onClick={() => setShowBalance(!showBalance)}
                  className="p-2 rounded-full bg-white/15 hover:bg-white/25 transition-colors shrink-0"
                  data-testid="button-toggle-balance"
                  aria-label={showBalance ? "Hide balance" : "Show balance"}
                  aria-pressed={showBalance}
                >
                  {showBalance ? <EyeOff className="w-[15px] h-[15px]" aria-hidden="true" /> : <Eye className="w-[15px] h-[15px]" aria-hidden="true" />}
                </button>
              </div>

              {walletLoading ? (
                <Skeleton className="h-12 w-44 bg-white/20 mb-1" />
              ) : (
                <div
                  className={`${balanceFontClass} font-extrabold tracking-tight leading-none mb-2 transition-all tabular-nums`}
                  data-testid="text-balance"
                  aria-label={showBalance ? `${balance.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Naira` : "Balance hidden"}
                  aria-live="polite"
                >
                  {showBalance ? (
                    <AnimatedNumber from={prevBalance} to={balance} prefix="₦" decimals={2} />
                  ) : (
                    "₦ •••••"
                  )}
                </div>
              )}

              {/* Bank account chip */}
              {virtualAccount ? (
                <button
                  onClick={copyAccount}
                  className="inline-flex items-center gap-1.5 bg-white/[0.12] hover:bg-white/20 border border-white/20 rounded-full px-3 py-1 text-caption text-white/70 font-mono transition-colors mb-5"
                  data-testid="button-copy-account"
                  aria-label={`Copy account number ${accountNumber}`}
                >
                  <span aria-hidden="true">{bankName} · {accountNumber}</span>
                  {copied
                    ? <Check className="w-3 h-3 text-success ml-0.5" aria-hidden="true" />
                    : <Copy className="w-2.5 h-2.5 opacity-60 ml-0.5" aria-hidden="true" />}
                </button>
              ) : (
                <div className="mb-5" />
              )}

              <div className="flex gap-3">
                <Link href="/add-funds" className="flex-1">
                  <button
                    className="w-full flex items-center justify-center gap-2 bg-white/[0.14] hover:bg-white/[0.22] border border-white/25 rounded-2xl px-4 py-3 text-sm font-semibold transition-all active:scale-95"
                    data-testid="button-add-money"
                  >
                    <PlusCircle className="w-4 h-4" />
                    Add Money
                  </button>
                </Link>
                <Link href="/transfer" className="flex-1">
                  <button
                    className="w-full flex items-center justify-center gap-2 bg-white dark:bg-white/[0.12] text-primary dark:text-white rounded-2xl px-4 py-3 text-sm font-bold transition-all active:scale-95 hover:bg-white/95 dark:hover:bg-white/[0.18] shadow-e2 shadow-black/15 dark:border dark:border-white/20"
                    data-testid="button-send"
                  >
                    <ArrowUpRight className="w-4 h-4" />
                    Send Money
                  </button>
                </Link>
              </div>
            </div>
          </div>
        </motion.div>

        {/* ── 2. Promo Banner Carousel ── */}
        {activeBanners.length > 0 && (
          <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3 }}>
            <BannerCarousel banners={activeBanners} />
          </motion.div>
        )}

        {/* ── 3. Quick Actions ── */}
        <motion.div
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.13 }}
        >
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-bold text-foreground">Quick Actions</h2>
            <button
              className="text-xs font-semibold text-primary flex items-center gap-0.5 active:opacity-70 transition-opacity"
              onClick={() => setShowAllActions((v) => !v)}
              data-testid="button-see-all-actions"
              aria-expanded={showAllActions}
              aria-label={showAllActions ? "Show fewer quick actions" : "Show all quick actions"}
            >
              {showAllActions ? "See less" : "See more"} <ChevronRight className={`w-3.5 h-3.5 transition-transform ${showAllActions ? "rotate-90" : ""}`} aria-hidden="true" />
            </button>
          </div>
          <div className="grid grid-cols-4 gap-2.5">
            {(showAllActions ? quickActions : quickActions.slice(0, 4)).map((action, i) => (
              <motion.div
                key={action.href}
                initial={{ opacity: 0, scale: 0.88 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={{ duration: 0.2, delay: 0.15 + i * 0.025 }}
              >
                <Link href={action.href}>
                  <div
                    className="flex flex-col items-center gap-2 p-3 rounded-2xl bg-card border border-border/60 hover:border-primary/20 hover:shadow-sm transition-all active:scale-95 cursor-pointer"
                    data-testid={`action-${action.label.toLowerCase().replace(/\s/g, "-")}`}
                  >
                    <div className={`w-11 h-11 rounded-lg ${action.bg} flex items-center justify-center`}>
                      <action.icon className={`w-[19px] h-[19px] ${action.color}`} strokeWidth={1.8} aria-hidden="true" />
                    </div>
                    <span className="text-micro font-semibold text-foreground text-center leading-tight">{action.label}</span>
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
            <h2 className="text-sm font-bold text-foreground">Recent Activity</h2>
            <Link href="/transactions">
              <button
                className="text-xs font-semibold text-primary flex items-center gap-0.5 hover:underline"
                data-testid="link-view-history"
              >
                View all <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </Link>
          </div>

          <div className="rounded-2xl border border-border/60 bg-card overflow-hidden shadow-sm">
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
                  const txLabel = getTxLabel(t.note, t.type);
                  const txAmount = Number(t.amount).toLocaleString("en-NG", { minimumFractionDigits: 2 });
                  return (
                    <div
                      key={t.id}
                      className="flex items-center gap-3 px-4 py-3.5 hover:bg-muted/30 transition-colors cursor-pointer active:bg-muted/50"
                      data-testid={`tx-row-${t.id}`}
                      onClick={() => setSelectedTx(t)}
                      role="button"
                      tabIndex={0}
                      aria-label={`${txLabel}, ${incoming ? "credit" : "debit"} ${txAmount} Naira, ${t.status || "completed"}`}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelectedTx(t); } }}
                    >
                      <div className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 ${
                        incoming
                          ? "bg-money-in-surface text-money-in"
                          : "bg-muted/60 text-muted-foreground"
                      }`}>
                        <TxIcon className="w-[18px] h-[18px]" strokeWidth={1.8} aria-hidden="true" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-semibold text-sm text-foreground truncate">
                          {txLabel}
                        </p>
                        <div className="flex items-center gap-1.5 mt-0.5">
                          <span className="text-micro text-muted-foreground capitalize">{t.type?.replace(/_/g, " ")}</span>
                          {t.status && t.status !== "completed" && (
                            <span
                              className={`text-micro font-bold px-1.5 py-0.5 rounded-full ${t.status === "pending" ? "bg-pending-surface text-pending" : "bg-destructive-surface text-destructive"}`}
                              role="status"
                              aria-label={`Status: ${t.status}`}
                            >
                              {t.status}
                            </span>
                          )}
                        </div>
                        <p className="text-micro text-muted-foreground/60 mt-0.5">
                          {format(new Date(t.createdAt), "d MMM · h:mm a")}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className={`font-bold text-sm ${incoming ? "text-money-in" : "text-foreground"}`}>
                          {incoming ? "+" : "−"}₦{Number(t.amount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                        </p>
                        <p className={`text-micro font-semibold mt-0.5 ${incoming ? "text-money-in/70" : "text-muted-foreground"}`}>
                          {incoming ? "Credit" : "Debit"}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </motion.div>

      </div>

      <TransactionReceipt
        tx={selectedTx}
        open={!!selectedTx}
        onOpenChange={(o) => { if (!o) setSelectedTx(null); }}
      />
    </Layout>
  );
}
