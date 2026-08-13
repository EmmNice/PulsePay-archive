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
  if (/^admin credit/i.test(n)) return note.replace(/^admin credit:?\s*/i, "").trim().slice(0, 42) || "System Adjustment";
  if (/^admin debit/i.test(n))  return note.replace(/^admin debit:?\s*/i, "").trim().slice(0, 42) || "Balance Adjustment";
  if (n.includes("vault matured")) return note.replace(/admin credit:?\s*/i, "").trim();
  return note.length > 42 ? note.slice(0, 42) + "..." : note;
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
    <div className="relative rounded-2xl overflow-hidden shadow-e1 select-none" data-testid="active-banner">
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
              <div className="absolute inset-0 bg-foreground/60 flex flex-col justify-end p-4">
                {b.title && <p className="text-primary-foreground font-bold text-sm">{b.title}</p>}
                {b.message && <p className="text-primary-foreground/80 text-xs mt-0.5">{b.message}</p>}
                {b.ctaText && b.ctaUrl && (
                  <a href={b.ctaUrl} target="_blank" rel="noopener noreferrer"
                    className="inline-block mt-2 text-xs font-bold text-primary-foreground bg-primary-foreground/20 px-3 py-1 rounded-full hover:bg-primary-foreground/30 transition-colors self-start">
                    {b.ctaText}
                  </a>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="p-4 min-h-[80px] flex flex-col justify-center bg-primary text-primary-foreground">
            <p className="font-bold text-sm">{b.title}</p>
            <p className="text-xs mt-0.5 opacity-90">{b.message}</p>
            {b.ctaText && b.ctaUrl && (
              <a href={b.ctaUrl} target="_blank" rel="noopener noreferrer"
                className="inline-block mt-2 text-xs font-bold px-3 py-1 rounded-full bg-primary-foreground/20 hover:bg-primary-foreground/30 transition-colors self-start">
                {b.ctaText}
              </a>
            )}
          </div>
        )}
      </div>

      {banners.length > 1 && (
        <div className="absolute bottom-2 left-0 right-0 flex justify-center gap-1.5 pointer-events-none">
          {banners.map((_, i) => (
            <span key={i} className={`h-1.5 rounded-full transition-all duration-300 ${i === current ? "w-4 bg-primary-foreground" : "w-1.5 bg-primary-foreground/50"}`} />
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

  // Force PIN setup gate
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
  const prevBalanceRef = useRef<number>(balance);
  const prevBalance = prevBalanceRef.current;
  useEffect(() => { prevBalanceRef.current = balance; }, [balance]);

  const CARD_TX_TYPES = ["card_funding", "card_withdrawal", "card_maintenance_fee"];
  const recentTxs = (transactions as any[])?.filter((t: any) => !CARD_TX_TYPES.includes(t.type)).slice(0, 6) ?? [];

  const balanceStr = showBalance
    ? `₦${balance.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : "₦ *****";

  const balanceFontClass = !showBalance
    ? "text-title"
    : balanceStr.length <= 9  ? "text-display"
    : balanceStr.length <= 12 ? "text-title"
    : balanceStr.length <= 15 ? "text-heading"
    : "text-subheading";

  const accountNumber = virtualAccount?.accountNumber;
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

        {/* ── Greeting section ── */}
        <motion.div
          initial={{ opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3 }}
          className="flex items-center justify-between"
        >
          <div>
            <p className="text-sm text-muted-foreground font-medium">{getGreeting()},</p>
            <h1 className="text-xl font-display font-bold text-foreground">{firstName}</h1>
          </div>
          <Link href="/notifications">
            <button
              className="w-10 h-10 rounded-full bg-card border border-border/60 flex items-center justify-center hover:bg-muted/50 transition-colors shadow-e1"
              aria-label="View notifications"
            >
              <Bell className="w-4.5 h-4.5 text-muted-foreground" />
            </button>
          </Link>
        </motion.div>

        {/* ── Mandatory KYC banner ── */}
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

        {/* ── 1. Premium Wallet Balance Card ── */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, delay: 0.06 }}
        >
          <div className="relative overflow-hidden rounded-2xl p-6 text-primary-foreground shadow-e3
            bg-primary
            dark:bg-primary-surface dark:shadow-e3 dark:border dark:border-primary-border dark:text-foreground">

            {/* Institutional pattern overlay */}
            <div className="absolute inset-0 pointer-events-none overflow-hidden">
              <div className="absolute -top-16 -right-16 w-56 h-56 bg-primary-foreground/5 dark:bg-foreground/5 rounded-full" />
              <div className="absolute -bottom-12 -left-12 w-44 h-44 bg-primary-foreground/5 dark:bg-foreground/5 rounded-full" />
              <div className="absolute top-1/2 right-1/4 w-20 h-20 bg-primary-foreground/3 dark:bg-foreground/3 rounded-full" />
            </div>

            <div className="relative z-10">
              {/* Header row */}
              <div className="flex items-start justify-between mb-5">
                <div>
                  <p className="text-primary-foreground/60 dark:text-foreground/60 text-xs font-bold uppercase tracking-wider">Total Balance</p>
                  <p className="text-primary-foreground/40 dark:text-foreground/40 text-xs mt-0.5">NGN Wallet</p>
                </div>
                <button
                  onClick={() => setShowBalance(!showBalance)}
                  className="p-2 rounded-full bg-primary-foreground/10 hover:bg-primary-foreground/20 dark:bg-foreground/10 dark:hover:bg-foreground/20 transition-colors shrink-0"
                  data-testid="button-toggle-balance"
                  aria-label={showBalance ? "Hide balance" : "Show balance"}
                  aria-pressed={showBalance}
                >
                  {showBalance ? <EyeOff className="w-4 h-4" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
                </button>
              </div>

              {/* Balance */}
              {walletLoading ? (
                <Skeleton className="h-12 w-44 bg-primary-foreground/20 dark:bg-foreground/20 mb-1" />
              ) : (
                <div
                  className={`${balanceFontClass} font-extrabold tracking-tight leading-none mb-3 transition-all tabular-nums`}
                  data-testid="text-balance"
                  aria-label={showBalance ? `${balance.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Naira` : "Balance hidden"}
                  aria-live="polite"
                >
                  {showBalance ? (
                    <AnimatedNumber from={prevBalance} to={balance} prefix="₦" decimals={2} />
                  ) : (
                    "₦ *****"
                  )}
                </div>
              )}

              {/* Bank account chip */}
              {virtualAccount ? (
                <button
                  onClick={copyAccount}
                  className="inline-flex items-center gap-1.5 bg-primary-foreground/10 hover:bg-primary-foreground/15 border border-primary-foreground/20 dark:bg-foreground/10 dark:hover:bg-foreground/15 dark:border-foreground/20 rounded-lg px-3 py-1.5 text-xs text-primary-foreground/70 dark:text-foreground/70 font-mono transition-colors mb-5"
                  data-testid="button-copy-account"
                  aria-label={`Copy account number ${accountNumber}`}
                >
                  <span aria-hidden="true">{bankName} | {accountNumber}</span>
                  {copied
                    ? <Check className="w-3 h-3 text-success ml-0.5" aria-hidden="true" />
                    : <Copy className="w-2.5 h-2.5 opacity-60 ml-0.5" aria-hidden="true" />}
                </button>
              ) : (
                <div className="mb-5" />
              )}

              {/* Action buttons */}
              <div className="flex gap-3">
                <Link href="/add-funds" className="flex-1">
                  <button
                    className="w-full flex items-center justify-center gap-2 bg-primary-foreground/10 hover:bg-primary-foreground/18 border border-primary-foreground/20 dark:bg-foreground/10 dark:hover:bg-foreground/18 dark:border-foreground/20 rounded-lg px-4 py-3 text-sm font-semibold transition-all active:scale-95"
                    data-testid="button-add-money"
                  >
                    <PlusCircle className="w-4 h-4" />
                    Add Money
                  </button>
                </Link>
                <Link href="/transfer" className="flex-1">
                  <button
                    className="w-full flex items-center justify-center gap-2 bg-primary-foreground text-primary rounded-lg px-4 py-3 text-sm font-bold transition-all active:scale-95 hover:bg-primary-foreground/95 shadow-e2 dark:bg-foreground/10 dark:text-foreground dark:border dark:border-foreground/20"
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
            <h2 className="text-sm font-display font-bold text-foreground">Quick Actions</h2>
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
                    className="flex flex-col items-center gap-2 p-3 rounded-2xl bg-card border border-border/50 hover:border-primary/30 hover:shadow-e1 transition-all active:scale-95 cursor-pointer group"
                    data-testid={`action-${action.label.toLowerCase().replace(/\s/g, "-")}`}
                  >
                    <div className={`w-11 h-11 rounded-lg ${action.bg} flex items-center justify-center group-hover:scale-105 transition-transform`}>
                      <action.icon className={`w-[19px] h-[19px] ${action.color}`} strokeWidth={1.8} aria-hidden="true" />
                    </div>
                    <span className="text-xs font-semibold text-foreground text-center leading-tight">{action.label}</span>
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
            <h2 className="text-sm font-display font-bold text-foreground">Recent Activity</h2>
            <Link href="/transactions">
              <button
                className="text-xs font-semibold text-primary flex items-center gap-0.5 hover:underline"
                data-testid="link-view-history"
              >
                View all <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </Link>
          </div>

          <div className="rounded-2xl border border-border/50 bg-card overflow-hidden shadow-e1">
            {txLoading ? (
              <div className="divide-y divide-border/40">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="flex items-center gap-3 p-4">
                    <Skeleton className="w-10 h-10 rounded-lg shrink-0" />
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
              <div className="divide-y divide-border/30">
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
                      <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${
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
                          <span className="text-xs text-muted-foreground capitalize">{t.type?.replace(/_/g, " ")}</span>
                          {t.status && t.status !== "completed" && (
                            <span
                              className={`text-xs font-bold px-1.5 py-0.5 rounded-sm ${t.status === "pending" ? "bg-pending-surface text-pending" : "bg-destructive-surface text-destructive"}`}
                              role="status"
                              aria-label={`Status: ${t.status}`}
                            >
                              {t.status}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground/60 mt-0.5">
                          {format(new Date(t.createdAt), "d MMM | h:mm a")}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className={`font-bold text-sm tabular-nums ${incoming ? "text-money-in" : "text-foreground"}`}>
                          {incoming ? "+" : "-"}₦{Number(t.amount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                        </p>
                        <p className={`text-xs font-medium mt-0.5 ${incoming ? "text-money-in/70" : "text-muted-foreground"}`}>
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
