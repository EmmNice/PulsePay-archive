import { useState, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, API_BASE } from "@/lib/queryClient";
import { useAuth } from "@/hooks/use-auth";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { format } from "date-fns";
import {
  CreditCard, Plus, Loader2, Snowflake,
  Eye, EyeOff, ArrowDownLeft, ArrowUpRight,
  ChevronRight, Settings, Bell, BellOff, HelpCircle, Wifi,
  X, Lock, ShieldCheck, CheckCircle2, Link2, ShieldOff, Calendar, RefreshCw,
  History, Trash2, AlertTriangle, Globe, DollarSign, KeyRound, Smartphone, WifiOff,
} from "lucide-react";

interface VirtualCard {
  id: number;
  cardId: string;
  maskedNumber?: string;
  expiryMonth?: string;
  expiryYear?: string;
  cvv?: string;
  cardType: string;
  currency: string;
  balance: string;
  nameOnCard?: string;
  status: string;
  alertsEnabled: boolean;
  createdAt?: string;
  // Card security controls
  cardPinHash?: string | null;
  onlinePaymentsEnabled?: boolean;
  contactlessEnabled?: boolean;
  spendingLimitUsd?: string | null;
  cardPinAttempts?: number;
}

function CurrencyBadge({ currency }: { currency: string }) {
  const isUsd = currency === "USD";
  return (
    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${isUsd ? "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400" : "bg-slate-200 text-slate-800 dark:bg-slate-800 dark:text-slate-200"}`}>
      {currency}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    active: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
    frozen: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400",
    terminated: "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400",
    pending: "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400",
  };
  return (
    <span className={`text-[10px] font-bold px-2.5 py-1 rounded-full uppercase tracking-wide ${map[status] || "bg-muted text-muted-foreground"}`}>
      {status}
    </span>
  );
}

function MastercardLogo({ size = 36 }: { size?: number }) {
  const overlap = size * 0.28;
  return (
    <div className="flex flex-col items-center gap-0.5">
      <div className="flex items-center" style={{ width: size + overlap }}>
        <div
          className="rounded-full bg-[#EB001B] opacity-95"
          style={{ width: size, height: size, flexShrink: 0 }}
        />
        <div
          className="rounded-full bg-[#F79E1B] opacity-95"
          style={{ width: size, height: size, marginLeft: -overlap, flexShrink: 0 }}
        />
      </div>
      <span className="text-white/70 font-bold tracking-[0.08em] uppercase"
        style={{ fontSize: size * 0.19, letterSpacing: "0.06em" }}>
        mastercard
      </span>
    </div>
  );
}

function EMVChip() {
  return (
    <div
      className="relative rounded-[4px] overflow-hidden"
      style={{
        width: 42,
        height: 32,
        background: "linear-gradient(135deg, #d4af37 0%, #f5e47a 30%, #c8970a 55%, #e8c84a 75%, #b8860b 100%)",
        boxShadow: "inset 0 1px 2px rgba(255,255,255,0.4), 0 1px 3px rgba(0,0,0,0.5)",
      }}
    >
      {/* Horizontal lines */}
      <div className="absolute inset-0 flex flex-col justify-around py-[5px] px-[6px]">
        {[0,1,2].map(i => (
          <div key={i} className="w-full h-px bg-[#a07010]/50" />
        ))}
      </div>
      {/* Vertical divider */}
      <div className="absolute inset-y-0 left-1/2 w-px bg-[#a07010]/50" />
      {/* Center contact pad */}
      <div
        className="absolute"
        style={{
          top: "25%", left: "28%", right: "28%", bottom: "25%",
          background: "linear-gradient(135deg, #e8c84a, #c8970a)",
          borderRadius: 2,
          border: "0.5px solid rgba(160,112,16,0.4)",
        }}
      />
    </div>
  );
}

function NetworkLogo({ cardType: _ }: { cardType: string }) {
  return <MastercardLogo size={30} />;
}

function CardVisual({ card, showDetails, revealedCard }: {
  card: VirtualCard;
  showDetails: boolean;
  revealedCard?: { fullCardNumber: string; cvv: string } | null;
}) {
  const frozen = card.status === "frozen";
  const terminated = card.status === "terminated";
  const pending = card.status === "pending";

  const isUsd = card.currency === "USD";
  const pan = showDetails && revealedCard?.fullCardNumber
    ? revealedCard.fullCardNumber
    : showDetails && card.maskedNumber
    ? card.maskedNumber
    : "•••• •••• •••• ••••";
  const expiry = showDetails && card.expiryMonth && card.expiryYear
    ? `${card.expiryMonth}/${card.expiryYear}` : "MM/YY";
  const cvvDisplay = showDetails && revealedCard?.cvv ? revealedCard.cvv : "•••";

  // USD = royal-blue premium (PulsePay signature), NGN = premium obsidian black
  const activeBg = isUsd
    ? "linear-gradient(145deg, #0a1c47 0%, #133a86 22%, #0b1f4d 48%, #1c47a0 74%, #060f2e 100%)"
    : "linear-gradient(145deg, #1c1c1e 0%, #2b2b2f 22%, #101012 48%, #29292d 74%, #050506 100%)";

  const cardBg = terminated
    ? "linear-gradient(145deg, #4a4a4a 0%, #2d2d2d 40%, #3a3a3a 70%, #1a1a1a 100%)"
    : frozen
    ? "linear-gradient(145deg, #2a3040 0%, #1a2030 40%, #252f40 70%, #141c2e 100%)"
    : activeBg;

  return (
    <div
      className="relative rounded-2xl overflow-hidden aspect-[1.586/1] w-full select-none"
      style={{
        background: cardBg,
        boxShadow: "0 20px 60px rgba(0,0,0,0.55), 0 4px 16px rgba(0,0,0,0.4), inset 0 1px 0 rgba(255,255,255,0.08)",
      }}
    >
      {/* Brushed-metal texture overlay */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          backgroundImage: "repeating-linear-gradient(92deg, transparent 0px, transparent 2px, rgba(255,255,255,0.012) 2px, rgba(255,255,255,0.012) 3px)",
          mixBlendMode: "overlay",
        }}
      />
      {/* Subtle sheen */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          background: "radial-gradient(ellipse at 20% 20%, rgba(255,255,255,0.06) 0%, transparent 60%)",
        }}
      />

      {/* Large embossed brand watermark (premium depth) */}
      <div
        className="absolute pointer-events-none select-none"
        style={{
          right: "-6%",
          bottom: "-14%",
          fontSize: 200,
          fontWeight: 900,
          lineHeight: 1,
          fontStyle: "italic",
          color: isUsd ? "rgba(255,255,255,0.05)" : "rgba(255,255,255,0.035)",
          textShadow: "0 1px 1px rgba(0,0,0,0.25)",
          transform: "rotate(-4deg)",
        }}
      >
        P
      </div>
      {/* Diagonal light streak */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          background: "linear-gradient(115deg, transparent 40%, rgba(255,255,255,0.05) 50%, transparent 60%)",
        }}
      />

      {/* Frozen / pending overlay */}
      {(frozen || pending) && (
        <div className="absolute inset-0 bg-black/40 backdrop-blur-[2px] flex items-center justify-center z-10">
          <div className="flex flex-col items-center gap-2 text-white">
            {frozen ? (
              <>
                <Snowflake className="w-7 h-7 opacity-90" />
                <span className="text-xs font-bold tracking-[0.15em] uppercase opacity-90">Card Frozen</span>
              </>
            ) : (
              <>
                <Loader2 className="w-6 h-6 animate-spin opacity-80" />
                <span className="text-xs font-bold tracking-[0.12em] uppercase opacity-80">Activating…</span>
              </>
            )}
          </div>
        </div>
      )}

      <div className="absolute inset-0 p-5 flex flex-col justify-between">
        {/* Row 1: Brand name (left) + NFC icon (right) */}
        <div className="flex items-center justify-between">
          <div className="flex flex-col gap-0.5">
            <span
              className="text-white font-bold tracking-[0.18em] uppercase"
              style={{ fontSize: 11, letterSpacing: "0.22em", textShadow: "0 1px 3px rgba(0,0,0,0.5)" }}
            >
              PulsePay
            </span>
            <span className="text-white/40 text-[9px] font-medium tracking-widest uppercase">
              {card.currency} · Virtual
            </span>
          </div>
          {/* NFC / contactless icon */}
          <Wifi className="w-5 h-5 text-white/30 rotate-90" />
        </div>

        {/* Row 2: EMV Chip */}
        <div className="mt-1">
          <EMVChip />
        </div>

        {/* Row 3: PAN */}
        <div
          className="text-white font-mono font-semibold tracking-[0.22em] drop-shadow-sm"
          style={{ fontSize: 15, letterSpacing: "0.2em", textShadow: "0 1px 4px rgba(0,0,0,0.6)" }}
          data-testid="card-pan"
        >
          {pan}
        </div>

        {/* Row 4: Cardholder / Expiry / CVV (left) + Network logo (right) */}
        <div className="flex items-end justify-between">
          <div className="flex gap-5">
            <div>
              <p className="text-white/40 text-[8px] uppercase tracking-[0.14em] mb-0.5">Card Holder</p>
              <p className="text-white text-xs font-semibold tracking-wide truncate max-w-[90px]"
                style={{ textShadow: "0 1px 2px rgba(0,0,0,0.5)" }}>
                {card.nameOnCard || "—"}
              </p>
            </div>
            <div>
              <p className="text-white/40 text-[8px] uppercase tracking-[0.14em] mb-0.5">Expires</p>
              <p className="text-white text-xs font-mono font-semibold"
                style={{ textShadow: "0 1px 2px rgba(0,0,0,0.5)" }}>
                {expiry}
              </p>
            </div>
            <div>
              <p className="text-white/40 text-[8px] uppercase tracking-[0.14em] mb-0.5">CVV</p>
              <p className="text-white text-xs font-mono font-semibold"
                style={{ textShadow: "0 1px 2px rgba(0,0,0,0.5)" }}>
                {cvvDisplay}
              </p>
            </div>
          </div>
          <NetworkLogo cardType={card.cardType} />
        </div>
      </div>
    </div>
  );
}

interface MerchantToken {
  id: string;
  merchantName: string;
  merchantId: string;
  category: string;
  lastChargeDate: string;
  lastChargeAmount: number;
  currency: string;
  status: "active" | "paused" | "revoked";
  createdAt: string;
}

// Merchant brand colour map — shown as the left avatar background.
// `emoji` is a decorative character for known brands.
// Unknown merchants (not in this map) fall back to a generic icon avatar.
const MERCHANT_COLORS: Record<string, { bg: string; text: string; emoji: string }> = {
  "netflix.com":  { bg: "#E50914", text: "#fff", emoji: "▶" },
  "spotify.com":  { bg: "#1DB954", text: "#fff", emoji: "♫" },
  "openai.com":   { bg: "#10a37f", text: "#fff", emoji: "✦" },
  "apple.com":    { bg: "#1c1c1e", text: "#fff", emoji: "" },
  "canva.com":    { bg: "#7D2AE7", text: "#fff", emoji: "✏" },
};

// Returns brand data for known merchants, or a generic neutral style for unknowns.
// `isGeneric: true` signals the UI to render a Lucide icon instead of an emoji char.
function merchantBrand(token: MerchantToken): {
  bg: string; text: string; emoji: string; isGeneric?: boolean;
} {
  const known = MERCHANT_COLORS[token.merchantId];
  if (known) return known;
  // Generic fallback — slate avatar with a card/link icon
  return { bg: "#64748b", text: "#fff", emoji: "", isGeneric: true };
}

type ViewState =
  | { screen: "list" }
  | { screen: "detail"; card: VirtualCard }
  | { screen: "fund"; card: VirtualCard }
  | { screen: "withdraw"; card: VirtualCard }
  | { screen: "card-pin"; card: VirtualCard }
  | { screen: "card-controls"; card: VirtualCard }
  | { screen: "merchants"; card: VirtualCard }
  | { screen: "create" };

// ── PIN Gate ────────────────────────────────────────────────────────────────
function PinGate({ onUnlocked, userId }: { onUnlocked: () => void; userId: string }) {
  const [digits, setDigits] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [locked, setLocked] = useState(false);
  const [loading, setLoading] = useState(false);

  async function submit(pin: string) {
    setLoading(true);
    setError("");
    try {
      if (!userId) {
        setError("Session error. Please refresh the page and try again.");
        setLoading(false);
        return;
      }
      // Use fetch directly so we always get the response body even on non-2xx
      const res = await fetch(`${API_BASE}/api/pin/verify`, {
        method: "POST",
        headers: { 
          "Content-Type": "application/json",
          "X-User-ID": userId,
        },
        body: JSON.stringify({ pin, userId }),
        credentials: "include",
      });
      const data = await res.json();

      if (data.noPinSet || data.valid) {
        onUnlocked();
        return;
      }
      if (data.locked) {
        setLocked(true);
        setError("Too many wrong attempts. Your card access is locked for 24 hours. Please contact support.");
        setLoading(false);
        return;
      }
      if (data.error) {
        setError(data.error);
        setDigits([]);
        setLoading(false);
        return;
      }
      setError(data.attemptsLeft != null
        ? `Incorrect PIN. ${data.attemptsLeft} attempt${data.attemptsLeft !== 1 ? "s" : ""} remaining.`
        : "Incorrect PIN. Please try again.");
      setDigits([]);
    } catch (e: any) {
      setError("Connection error. Please check your internet and try again.");
      setDigits([]);
    }
    setLoading(false);
  }

  function pressDigit(d: string) {
    if (locked || loading) return;
    const next = [...digits, d];
    setDigits(next);
    if (next.length === 4) submit(next.join(""));
  }

  function backspace() {
    setDigits(d => d.slice(0, -1));
    setError("");
  }

  const pad = ["1","2","3","4","5","6","7","8","9","","0","⌫"];

  return (
    <div className="min-h-screen bg-background flex flex-col items-center justify-center px-6">
      <div className="w-full max-w-xs text-center">
        <div className="w-16 h-16 rounded-2xl bg-primary/10 flex items-center justify-center mx-auto mb-5">
          <CreditCard className="w-8 h-8 text-primary" />
        </div>
        <h1 className="text-xl font-bold text-foreground mb-1">Enter your PIN</h1>
        <p className="text-sm text-muted-foreground mb-8">Confirm your identity to access your cards</p>

        {/* Dot indicators */}
        <div className="flex justify-center gap-4 mb-8">
          {[0,1,2,3].map(i => (
            <div
              key={i}
              className={`w-3.5 h-3.5 rounded-full border-2 transition-all duration-150 ${
                i < digits.length
                  ? "bg-primary border-primary scale-110"
                  : "border-border bg-transparent"
              }`}
            />
          ))}
        </div>

        {/* Error message */}
        {error && (
          <p className="text-xs text-destructive font-medium mb-4 px-2">{error}</p>
        )}

        {loading && (
          <div className="flex justify-center mb-4">
            <Loader2 className="w-5 h-5 animate-spin text-primary" />
          </div>
        )}

        {/* Numeric keypad */}
        {!loading && !locked && (
          <div className="grid grid-cols-3 gap-3">
            {pad.map((key, i) => {
              if (key === "") return <div key={i} />;
              if (key === "⌫") return (
                <button
                  key={i}
                  onClick={backspace}
                  className="h-14 rounded-2xl flex items-center justify-center text-muted-foreground hover:bg-muted active:scale-95 transition-all"
                  data-testid="pin-backspace"
                >
                  <svg width="20" height="16" viewBox="0 0 20 16" fill="none">
                    <path d="M7 1L1 8l6 7h12V1H7z" stroke="currentColor" strokeWidth="1.5" fill="none"/>
                    <path d="M12 5l4 6M16 5l-4 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                  </svg>
                </button>
              );
              return (
                <button
                  key={i}
                  onClick={() => pressDigit(key)}
                  className="h-14 rounded-2xl bg-card border border-border/60 text-xl font-semibold text-foreground hover:bg-muted active:scale-95 transition-all shadow-sm"
                  data-testid={`pin-key-${key}`}
                >
                  {key}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function CardNotifications({ cardId }: { cardId: number }) {
  const { data: allNotifs = [] } = useQuery<any[]>({ queryKey: ["/api/notifications"], staleTime: 30_000 });
  const cardNotifs = (allNotifs as any[]).filter((n) =>
    n.title?.toLowerCase().includes("card") || n.body?.toLowerCase().includes("card")
  ).slice(0, 10);
  if (cardNotifs.length === 0) return null;
  return (
    <div className="rounded-2xl border border-border/60 bg-card overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-3 border-b border-border/50">
        <Bell className="w-4 h-4 text-primary" />
        <h3 className="font-bold text-sm">Card Notifications</h3>
        <span className="ml-auto text-[10px] text-muted-foreground">{cardNotifs.length} alert{cardNotifs.length !== 1 ? "s" : ""}</span>
      </div>
      <div className="divide-y divide-border/40 max-h-60 overflow-y-auto">
        {cardNotifs.map((n: any) => (
          <div key={n.id} className={`flex items-start gap-3 px-4 py-3 ${!n.isRead ? "bg-primary/5" : ""}`} data-testid={`card-notif-${n.id}`}>
            <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${n.type === "alert" ? "bg-red-100 dark:bg-red-900/30" : "bg-blue-100 dark:bg-blue-900/30"}`}>
              <Bell className={`w-4 h-4 ${n.type === "alert" ? "text-red-600 dark:text-red-400" : "text-blue-600 dark:text-blue-400"}`} />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-xs font-semibold text-foreground leading-snug">{n.title}</p>
              <p className="text-xs text-muted-foreground mt-0.5 leading-snug">{n.body}</p>
              <p className="text-[10px] text-muted-foreground/70 mt-1">{n.createdAt ? format(new Date(n.createdAt), "MMM d · h:mm a") : ""}</p>
            </div>
            {!n.isRead && <div className="w-2 h-2 rounded-full bg-primary shrink-0 mt-1.5" />}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function VirtualCards() {
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [pinUnlocked, setPinUnlocked] = useState(false);
  const [view, setView] = useState<ViewState>({ screen: "list" });
  const [showDetails, setShowDetails] = useState(false);
  const [revealedCard, setRevealedCard] = useState<{ fullCardNumber: string; cvv: string } | null>(null);
  const [revealLoading, setRevealLoading] = useState(false);
  const [fundAmt, setFundAmt] = useState("");
  const [withdrawAmt, setWithdrawAmt] = useState("");
  const [newCurrency, setNewCurrency] = useState<"USD" | "NGN">("USD");
  const [activeCardIdx, setActiveCardIdx] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<MerchantToken | null>(null);
  const carouselRef = useRef<HTMLDivElement>(null);

  const hasPin = (user as any)?.hasPin ?? false;

  // PIN gate is rendered inside JSX below (after all hooks)

  const handleCarouselScroll = () => {
    const el = carouselRef.current;
    if (!el) return;
    const idx = Math.round(el.scrollLeft / el.clientWidth);
    setActiveCardIdx(idx);
  };
  const scrollToCard = (idx: number) => {
    const el = carouselRef.current;
    if (!el) return;
    el.scrollTo({ left: idx * el.clientWidth, behavior: "smooth" });
  };

  const kycTier = (user as any)?.kycTier ?? 0;
  const canCreate = kycTier >= 1;

  const { data: cards = [], isLoading } = useQuery<VirtualCard[]>({ queryKey: ["/api/cards"] });
  const safeCards = Array.isArray(cards) ? cards : [];

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/cards"] });
    queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
    queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
  };

  const createMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/cards/create", { currency: newCurrency }).then((r) => r.json()),
    onSuccess: (card) => {
      invalidate();
      toast({ title: `${newCurrency} card created!` });
      setView({ screen: "detail", card });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const freezeMutation = useMutation({
    mutationFn: (cardId: string) =>
      apiRequest("POST", `/api/cards/${cardId}/${safeCards.find((c) => c.cardId === cardId)?.status === "frozen" ? "unfreeze" : "freeze"}`).then((r) => r.json()),
    onSuccess: (updated) => {
      invalidate();
      if (updated.alertsEnabled) toast({ title: updated.status === "frozen" ? "Card frozen" : "Card unfrozen" });
      if (view.screen === "detail") setView({ screen: "detail", card: updated });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const terminateMutation = useMutation({
    mutationFn: (cardId: string) => apiRequest("DELETE", `/api/cards/${cardId}`).then((r) => r.json()),
    onSuccess: () => { invalidate(); toast({ title: "Card terminated" }); setView({ screen: "list" }); },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const fundMutation = useMutation({
    mutationFn: ({ cardId, amount }: { cardId: string; amount: number }) =>
      apiRequest("POST", `/api/cards/${cardId}/fund`, { amountNgn: amount }).then((r) => r.json()),
    onSuccess: (updated) => {
      invalidate();
      if (updated.alertsEnabled) toast({ title: "Card funded!" });
      setFundAmt("");
      setView({ screen: "detail", card: updated });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const withdrawMutation = useMutation({
    mutationFn: ({ cardId, amount }: { cardId: string; amount: number }) =>
      apiRequest("POST", `/api/cards/${cardId}/withdraw`, { amountUsd: amount }).then((r) => r.json()),
    onSuccess: (updated) => {
      invalidate();
      if (updated.alertsEnabled !== false) toast({ title: "Withdrawn to wallet" });
      setWithdrawAmt("");
      setView({ screen: "detail", card: updated });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const alertsMutation = useMutation({
    mutationFn: (cardId: string) => apiRequest("PATCH", `/api/cards/${cardId}/alerts`).then((r) => r.json()),
    onSuccess: (data, cardId) => {
      invalidate();
      if (view.screen === "detail") setView({ screen: "detail", card: { ...view.card, alertsEnabled: data.alertsEnabled } });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const controlsMutation = useMutation({
    mutationFn: ({ cardId, updates }: { cardId: string; updates: Record<string, any> }) =>
      apiRequest("PATCH", `/api/cards/${cardId}/controls`, updates).then((r) => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/cards"] });
      toast({ title: "Card settings updated" });
    },
    onError: (e: any) => toast({ title: "Update failed", description: e.message, variant: "destructive" }),
  });

  // ── Card PIN state ────────────────────────────────────────────────────────
  const [cardPinStep, setCardPinStep] = useState<"enter" | "confirm" | "success">("enter");
  const [cardPinValue, setCardPinValue] = useState("");
  const [cardPinConfirm, setCardPinConfirm] = useState("");
  const [cardPinLoading, setCardPinLoading] = useState(false);
  const [cardPinError, setCardPinError] = useState("");
  const [spendLimitInput, setSpendLimitInput] = useState("");


  // ── Card Transaction History (card-specific, not shown on dashboard) ───────
  const detailCardId = view.screen === "detail" ? view.card.cardId : null;
  const { data: cardHistory = [], isLoading: cardHistoryLoading } = useQuery<any[]>({
    queryKey: ["/api/cards", detailCardId, "transactions"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/cards/${detailCardId}/transactions`, { credentials: "include" });
      if (!r.ok) return [];
      return r.json();
    },
    enabled: !!detailCardId,
    staleTime: 30_000,
  });

  // ── Merchant Token Management ──────────────────────────────────────────────
  const activeCardId = view.screen === "merchants" ? view.card.cardId : null;

  const { data: merchantTokens = [], isLoading: merchantsLoading, refetch: refetchMerchants } = useQuery<MerchantToken[]>({
    queryKey: ["/api/cards", activeCardId, "merchant-tokens"],
    queryFn: async () => {
      const r = await fetch(`${API_BASE}/api/cards/${activeCardId}/merchant-tokens`, { credentials: "include" });
      if (!r.ok) { const e = await r.json(); throw new Error(e.message || "Failed to load merchant tokens"); }
      return r.json();
    },
    enabled: !!activeCardId,
    staleTime: 30_000,
  });

  const revokeMutation = useMutation({
    mutationFn: async ({ cardId, tokenId }: { cardId: string; tokenId: string }) => {
      const r = await apiRequest("DELETE", `/api/cards/${cardId}/merchant-tokens/${tokenId}`);
      return r.json();
    },
    onSuccess: (data) => {
      setRevokeTarget(null);
      refetchMerchants();
      toast({ title: "Access revoked", description: `${data.merchantName} can no longer charge this card.` });
    },
    onError: (e: any) => toast({ title: "Failed to revoke", description: e.message, variant: "destructive" }),
  });

  // ── PIN GATE (after all hooks — Rules of Hooks compliant) ──────────────────
  if (hasPin && !pinUnlocked) {
    return <PinGate onUnlocked={() => setPinUnlocked(true)} userId={user?.id ?? ""} />;
  }

  /* ── CONNECTED SUBSCRIPTIONS / MERCHANT CONTROLS SCREEN ── */
  if (view.screen === "merchants") {
    const card = view.card;
    const activeTokens = merchantTokens.filter(t => t.status !== "revoked");

    return (
      <Layout>
        <div className="max-w-md mx-auto space-y-5">
          {/* Header */}
          <div className="flex items-center gap-2">
            <button
              onClick={() => { setView({ screen: "detail", card }); setSettingsOpen(false); }}
              className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
              data-testid="button-back-from-merchants"
            >
              <ChevronRight className="w-4 h-4 rotate-180" /> Card Settings
            </button>
          </div>

          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-xl font-bold">Connected Subscriptions</h2>
              <p className="text-sm text-muted-foreground mt-0.5">{card.maskedNumber} · {card.currency} card</p>
            </div>
            <button
              onClick={() => refetchMerchants()}
              className="w-9 h-9 rounded-xl bg-muted flex items-center justify-center hover:bg-muted/70 transition-colors"
              data-testid="button-refresh-merchants"
              title="Refresh"
            >
              <RefreshCw className="w-4 h-4 text-muted-foreground" />
            </button>
          </div>

          {/* Info banner */}
          <div className="flex gap-2.5 p-3.5 rounded-xl bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800">
            <ShieldCheck className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
            <p className="text-xs text-blue-800 dark:text-blue-300 leading-relaxed">
              These merchants have a saved billing authorisation on this card. Revoking access cancels their ability to charge you — but does <strong>not</strong> automatically cancel your subscription plan with them.
            </p>
          </div>

          {/* Token List */}
          {merchantsLoading ? (
            <div className="space-y-3">
              {[1, 2, 3].map(i => <Skeleton key={i} className="h-20 rounded-2xl" />)}
            </div>
          ) : activeTokens.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-border bg-card p-10 flex flex-col items-center text-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-muted flex items-center justify-center">
                <Link2 className="w-6 h-6 text-muted-foreground" />
              </div>
              <div>
                <p className="font-semibold text-sm">No connected merchants</p>
                <p className="text-xs text-muted-foreground mt-1">When you subscribe to a service using this card, it will appear here.</p>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {activeTokens.map(token => {
                const brand = merchantBrand(token);
                const daysSinceCharge = Math.floor((Date.now() - new Date(token.lastChargeDate).getTime()) / 86400000);
                return (
                  <div
                    key={token.id}
                    className="bg-card border border-border/60 rounded-2xl p-4 flex items-center gap-4"
                    data-testid={`merchant-token-${token.id}`}
                  >
                    {/* Brand avatar — known merchants get their branded emoji, unknowns get a generic link icon */}
                    <div
                      className="w-12 h-12 rounded-xl flex items-center justify-center text-lg font-bold shrink-0"
                      style={{ background: brand.bg, color: brand.text }}
                    >
                      {brand.isGeneric
                        ? <Link2 className="w-5 h-5" style={{ color: brand.text }} />
                        : brand.emoji || token.merchantName[0].toUpperCase()}
                    </div>

                    {/* Info */}
                    <div className="flex-1 min-w-0">
                      <p className="font-semibold text-sm">{token.merchantName}</p>
                      <p className="text-xs text-muted-foreground">{token.category}</p>
                      <div className="flex items-center gap-3 mt-1.5">
                        <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
                          <Calendar className="w-3 h-3" />
                          {daysSinceCharge === 0 ? "Today" : daysSinceCharge === 1 ? "Yesterday" : `${daysSinceCharge}d ago`}
                        </span>
                        <span className="text-[10px] font-semibold text-foreground">
                          ${token.lastChargeAmount.toFixed(2)} {token.currency}
                        </span>
                      </div>
                    </div>

                    {/* Revoke button */}
                    <button
                      onClick={() => setRevokeTarget(token)}
                      className="shrink-0 px-3 py-2 rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 text-xs font-semibold hover:bg-red-100 dark:hover:bg-red-900/40 active:scale-95 transition-all"
                      data-testid={`button-revoke-${token.id}`}
                    >
                      Revoke
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <p className="text-center text-[10px] text-muted-foreground px-4">
            Revoking a merchant token is logged to our secure audit system for your protection.
          </p>
        </div>

        {/* ── Revoke Confirm Dialog ── */}
        {revokeTarget && (
          <div
            className="fixed inset-0 bg-black/50 z-50 flex items-end justify-center p-0 sm:items-center sm:p-4"
            onClick={e => { if (e.target === e.currentTarget && !revokeMutation.isPending) setRevokeTarget(null); }}
          >
            <div className="bg-card border border-border rounded-t-2xl sm:rounded-2xl w-full sm:max-w-sm p-6 space-y-4 shadow-xl">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-xl flex items-center justify-center text-lg font-bold shrink-0"
                  style={{ background: merchantBrand(revokeTarget).bg, color: merchantBrand(revokeTarget).text }}>
                  {merchantBrand(revokeTarget).isGeneric
                    ? <Link2 className="w-5 h-5" style={{ color: merchantBrand(revokeTarget).text }} />
                    : merchantBrand(revokeTarget).emoji || revokeTarget.merchantName[0].toUpperCase()}
                </div>
                <div className="flex-1">
                  <p className="font-bold">Revoke {revokeTarget.merchantName}?</p>
                  <p className="text-xs text-muted-foreground">Last charged ${revokeTarget.lastChargeAmount.toFixed(2)}</p>
                </div>
                {!revokeMutation.isPending && (
                  <button onClick={() => setRevokeTarget(null)} className="text-muted-foreground hover:text-foreground"><X className="w-4 h-4" /></button>
                )}
              </div>

              <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl p-3 space-y-1">
                <div className="flex items-center gap-2">
                  <ShieldOff className="w-4 h-4 text-red-600 shrink-0" />
                  <p className="text-xs font-semibold text-red-700 dark:text-red-400">What happens when you revoke:</p>
                </div>
                <ul className="text-xs text-red-700 dark:text-red-300 space-y-0.5 pl-6 list-disc">
                  <li>{revokeTarget.merchantName} loses billing access to this card immediately</li>
                  <li>Any future scheduled charges will be declined</li>
                  <li>Your subscription plan is <strong>not</strong> automatically cancelled — do that in their app</li>
                </ul>
              </div>

              <div className="flex gap-2">
                <Button
                  variant="outline"
                  className="flex-1"
                  onClick={() => setRevokeTarget(null)}
                  disabled={revokeMutation.isPending}
                  data-testid="button-cancel-revoke"
                >
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  className="flex-1"
                  disabled={revokeMutation.isPending}
                  onClick={() => revokeMutation.mutate({ cardId: card.cardId, tokenId: revokeTarget.id })}
                  data-testid="button-confirm-revoke"
                >
                  {revokeMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ShieldOff className="w-4 h-4 mr-2" />}
                  Yes, Revoke Access
                </Button>
              </div>
            </div>
          </div>
        )}
      </Layout>
    );
  }

  /* ── FUND SCREEN ── */
  if (view.screen === "fund") {
    const card = view.card;
    const isUsd = card.currency === "USD";
    return (
      <Layout>
        <div className="max-w-md mx-auto">
          <button onClick={() => setView({ screen: "detail", card })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-6">
            <ChevronRight className="w-4 h-4 rotate-180" /> Back
          </button>
          <h2 className="text-xl font-bold mb-1">Fund Card</h2>
          <p className="text-sm text-muted-foreground mb-6">{card.maskedNumber}</p>
          <div className="space-y-4">
            <div className="space-y-1">
              <Label>{isUsd ? "Amount in ₦ (converted to $)" : "Amount in ₦"}</Label>
              <Input type="number" placeholder="e.g. 5,000" value={fundAmt} onChange={(e) => setFundAmt(e.target.value)} className="h-12 text-base" />
              {isUsd && (
                <p className="text-xs text-muted-foreground">FX spread applied. Final USD amount shown after confirmation.</p>
              )}
            </div>
            <div className="flex gap-2">
              {[2000, 5000, 10000, 20000].map((amt) => (
                <button key={amt} onClick={() => setFundAmt(String(amt))} className="flex-1 py-2 rounded-xl border border-border/60 text-xs font-semibold hover:bg-muted transition-colors">
                  ₦{(amt / 1000).toFixed(0)}k
                </button>
              ))}
            </div>
            <Button
              className="w-full h-11"
              disabled={!fundAmt || parseFloat(fundAmt) <= 0 || fundMutation.isPending}
              onClick={() => fundMutation.mutate({ cardId: card.cardId, amount: parseFloat(fundAmt) })}
              data-testid="button-confirm-fund"
            >
              {fundMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ArrowDownLeft className="w-4 h-4 mr-2" />}
              Fund ₦{fundAmt ? Number(fundAmt).toLocaleString() : "0"}
            </Button>
          </div>
        </div>
      </Layout>
    );
  }

  /* ── WITHDRAW SCREEN ── */
  if (view.screen === "withdraw") {
    const card = view.card;
    const isUsd = card.currency === "USD";
    const maxStr = isUsd ? `$${parseFloat(card.balance).toFixed(2)}` : `₦${parseFloat(card.balance).toLocaleString()}`;
    return (
      <Layout>
        <div className="max-w-md mx-auto">
          <button onClick={() => setView({ screen: "detail", card })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-6">
            <ChevronRight className="w-4 h-4 rotate-180" /> Back
          </button>
          <h2 className="text-xl font-bold mb-1">Withdraw to Wallet</h2>
          <p className="text-sm text-muted-foreground mb-6">Available: {maxStr}</p>
          <div className="space-y-4">
            <div className="space-y-1">
              <Label>Amount {isUsd ? "($)" : "(₦)"}</Label>
              <Input type="number" placeholder={`Max ${maxStr}`} max={parseFloat(card.balance)} value={withdrawAmt} onChange={(e) => setWithdrawAmt(e.target.value)} className="h-12 text-base" />
              {isUsd && <p className="text-xs text-muted-foreground">Converted to ₦ at the current spot rate.</p>}
            </div>
            <Button
              className="w-full h-11"
              variant="outline"
              disabled={!withdrawAmt || parseFloat(withdrawAmt) <= 0 || parseFloat(withdrawAmt) > parseFloat(card.balance) || withdrawMutation.isPending}
              onClick={() => withdrawMutation.mutate({ cardId: card.cardId, amount: parseFloat(withdrawAmt) })}
              data-testid="button-confirm-withdraw"
            >
              {withdrawMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ArrowUpRight className="w-4 h-4 mr-2" />}
              Withdraw to Wallet
            </Button>
          </div>
        </div>
      </Layout>
    );
  }

  /* ── CARD PIN SCREEN ── */
  if (view.screen === "card-pin") {
    const card = view.card;
    const hasCardPin = !!card.cardPinHash;

    const handleCardPinSubmit = async () => {
      if (cardPinStep === "enter") {
        if (cardPinValue.length !== 4) { setCardPinError("Enter all 4 digits"); return; }
        setCardPinError("");
        setCardPinStep("confirm");
        return;
      }
      if (cardPinConfirm !== cardPinValue) {
        setCardPinError("PINs do not match");
        setCardPinConfirm("");
        return;
      }
      setCardPinLoading(true);
      setCardPinError("");
      try {
        const res = await fetch(`${API_BASE}/api/cards/${card.cardId}/pin/set`, {
          method: "POST", credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pin: cardPinValue }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.message || "Failed to set card PIN");
        queryClient.invalidateQueries({ queryKey: ["/api/cards"] });
        setCardPinStep("success");
      } catch (e: any) {
        setCardPinError(e.message);
      } finally {
        setCardPinLoading(false);
      }
    };

    const numPad = [["1","2","3"],["4","5","6"],["7","8","9"],["","0","⌫"]];
    const activePin = cardPinStep === "confirm" ? cardPinConfirm : cardPinValue;
    const setActive = cardPinStep === "confirm" ? setCardPinConfirm : setCardPinValue;

    return (
      <Layout>
        <div className="max-w-sm mx-auto">
          <button onClick={() => setView({ screen: "detail", card })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-8">
            <ChevronRight className="w-4 h-4 rotate-180" /> Back
          </button>

          {cardPinStep === "success" ? (
            <div className="flex flex-col items-center gap-5 py-8">
              <div className="w-20 h-20 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center">
                <CheckCircle2 className="w-10 h-10 text-green-600" />
              </div>
              <div className="text-center">
                <h2 className="text-2xl font-bold mb-2">Card PIN {hasCardPin ? "Updated" : "Set"}!</h2>
                <p className="text-muted-foreground text-sm">Your card PIN is now active. Use it for POS, ATM and online payments.</p>
              </div>
              <Button className="w-full h-12 rounded-xl" onClick={() => setView({ screen: "detail", card })}>
                Done
              </Button>
            </div>
          ) : (
            <>
              <div className="text-center mb-8">
                <div className="w-16 h-16 bg-violet-100 dark:bg-violet-900/30 rounded-2xl flex items-center justify-center mx-auto mb-4">
                  <KeyRound className="w-8 h-8 text-violet-600 dark:text-violet-400" />
                </div>
                <h2 className="text-xl font-bold">
                  {cardPinStep === "confirm" ? "Confirm Card PIN" : hasCardPin ? "Change Card PIN" : "Set Card PIN"}
                </h2>
                <p className="text-sm text-muted-foreground mt-1">
                  {cardPinStep === "confirm" ? "Re-enter your PIN to confirm" : "Used for POS, ATM & online purchases"}
                </p>
              </div>

              {/* PIN dots */}
              <div className="flex justify-center gap-4 mb-6">
                {[0,1,2,3].map(i => (
                  <div key={i} className={`w-4 h-4 rounded-full border-2 transition-all ${
                    activePin.length > i ? "bg-primary border-primary" : "border-muted-foreground/40"
                  }`} />
                ))}
              </div>

              {cardPinError && (
                <p className="text-center text-sm text-destructive mb-4">{cardPinError}</p>
              )}

              {/* Numpad */}
              <div className="grid grid-cols-3 gap-3 mb-6">
                {numPad.flat().map((key, idx) => (
                  <button
                    key={idx}
                    disabled={!key || cardPinLoading}
                    onClick={() => {
                      if (!key) return;
                      if (key === "⌫") {
                        setActive(p => p.slice(0, -1));
                      } else if (activePin.length < 4) {
                        setActive(p => p + key);
                      }
                    }}
                    className={`h-14 rounded-2xl text-xl font-semibold transition-all ${
                      key ? "bg-card border border-border hover:bg-accent active:scale-95" : "invisible"
                    }`}
                  >
                    {key === "⌫" ? <span className="text-base">⌫</span> : key}
                  </button>
                ))}
              </div>

              <Button
                className="w-full h-12 rounded-xl"
                disabled={activePin.length !== 4 || cardPinLoading}
                onClick={handleCardPinSubmit}
              >
                {cardPinLoading ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
                {cardPinStep === "confirm" ? (cardPinLoading ? "Setting PIN…" : "Confirm PIN") : "Continue"}
              </Button>

              {cardPinStep === "confirm" && (
                <Button variant="ghost" className="w-full mt-2" onClick={() => { setCardPinStep("enter"); setCardPinConfirm(""); setCardPinError(""); }}>
                  Back
                </Button>
              )}
            </>
          )}
        </div>
      </Layout>
    );
  }

  /* ── CARD CONTROLS SCREEN ── */
  if (view.screen === "card-controls") {
    const card = view.card;
    const onlineEnabled = card.onlinePaymentsEnabled ?? true;
    const contactlessOn = card.contactlessEnabled ?? true;
    const spendLimit = card.spendingLimitUsd;

    const toggle = (field: string, current: boolean) => {
      controlsMutation.mutate({ cardId: card.cardId, updates: { [field]: !current } });
      queryClient.setQueryData(["/api/cards"], (old: any) =>
        old?.map((c: VirtualCard) => c.cardId === card.cardId ? { ...c, [field]: !current } : c)
      );
    };

    return (
      <Layout>
        <div className="max-w-sm mx-auto">
          <button onClick={() => setView({ screen: "detail", card })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-6">
            <ChevronRight className="w-4 h-4 rotate-180" /> Back
          </button>

          <div className="mb-6">
            <h2 className="text-xl font-bold">Card Controls</h2>
            <p className="text-sm text-muted-foreground mt-1">{card.maskedNumber || "Virtual Card"}</p>
          </div>

          <div className="space-y-3">
            {/* Online Payments */}
            <div className={`flex items-center gap-4 p-4 rounded-2xl border transition-all ${
              onlineEnabled ? "bg-card border-border" : "bg-muted/50 border-dashed border-border"
            }`}>
              <div className={`w-12 h-12 rounded-xl flex items-center justify-center shrink-0 ${
                onlineEnabled ? "bg-primary/10" : "bg-muted"
              }`}>
                <Globe className={`w-6 h-6 ${onlineEnabled ? "text-primary" : "text-muted-foreground"}`} />
              </div>
              <div className="flex-1">
                <p className="font-semibold text-sm">Online Payments</p>
                <p className="text-xs text-muted-foreground">E-commerce & web purchases</p>
                <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full uppercase mt-1 inline-block ${
                  onlineEnabled ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400" : "bg-red-100 text-red-600"
                }`}>{onlineEnabled ? "Enabled" : "Blocked"}</span>
              </div>
              <button
                onClick={() => toggle("onlinePaymentsEnabled", onlineEnabled)}
                disabled={controlsMutation.isPending}
                className={`relative w-12 h-6 rounded-full transition-colors ${onlineEnabled ? "bg-primary" : "bg-muted-foreground/30"}`}
              >
                <span className={`absolute top-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform ${onlineEnabled ? "translate-x-6" : "translate-x-0.5"}`} />
              </button>
            </div>

            {/* Contactless */}
            <div className={`flex items-center gap-4 p-4 rounded-2xl border transition-all ${
              contactlessOn ? "bg-card border-border" : "bg-muted/50 border-dashed border-border"
            }`}>
              <div className={`w-12 h-12 rounded-xl flex items-center justify-center shrink-0 ${
                contactlessOn ? "bg-primary/10" : "bg-muted"
              }`}>
                <Wifi className={`w-6 h-6 ${contactlessOn ? "text-primary" : "text-muted-foreground"}`} />
              </div>
              <div className="flex-1">
                <p className="font-semibold text-sm">Contactless / Tap-to-Pay</p>
                <p className="text-xs text-muted-foreground">NFC & tap payments at POS</p>
                <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full uppercase mt-1 inline-block ${
                  contactlessOn ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400" : "bg-red-100 text-red-600"
                }`}>{contactlessOn ? "Enabled" : "Blocked"}</span>
              </div>
              <button
                onClick={() => toggle("contactlessEnabled", contactlessOn)}
                disabled={controlsMutation.isPending}
                className={`relative w-12 h-6 rounded-full transition-colors ${contactlessOn ? "bg-primary" : "bg-muted-foreground/30"}`}
              >
                <span className={`absolute top-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform ${contactlessOn ? "translate-x-6" : "translate-x-0.5"}`} />
              </button>
            </div>

            {/* Spending Limit */}
            <div className="p-4 rounded-2xl border bg-card">
              <div className="flex items-center gap-3 mb-3">
                <div className="w-12 h-12 rounded-xl bg-orange-100 dark:bg-orange-900/30 flex items-center justify-center shrink-0">
                  <DollarSign className="w-6 h-6 text-orange-600 dark:text-orange-400" />
                </div>
                <div>
                  <p className="font-semibold text-sm">Per-Transaction Limit</p>
                  <p className="text-xs text-muted-foreground">Max spend per transaction (USD)</p>
                </div>
              </div>
              <div className="flex gap-2">
                <Input
                  type="number"
                  placeholder={spendLimit ? `Current: $${spendLimit}` : "No limit set"}
                  value={spendLimitInput}
                  onChange={e => setSpendLimitInput(e.target.value)}
                  className="h-10 text-sm"
                  min="1"
                />
                <Button
                  size="sm"
                  className="h-10 px-4"
                  disabled={controlsMutation.isPending}
                  onClick={() => controlsMutation.mutate({
                    cardId: card.cardId,
                    updates: { spendingLimitUsd: spendLimitInput ? parseFloat(spendLimitInput) : null }
                  })}
                >
                  {controlsMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : "Save"}
                </Button>
                {spendLimit && (
                  <Button size="sm" variant="outline" className="h-10 px-3" onClick={() => {
                    setSpendLimitInput("");
                    controlsMutation.mutate({ cardId: card.cardId, updates: { spendingLimitUsd: null } });
                  }}>Clear</Button>
                )}
              </div>
              {spendLimit && <p className="text-xs text-muted-foreground mt-2">Current limit: <strong>${spendLimit}</strong> per transaction</p>}
            </div>

            {/* Security notice */}
            <div className="flex items-start gap-3 p-4 rounded-2xl bg-amber-50 dark:bg-amber-900/10 border border-amber-200/60 dark:border-amber-800/40">
              <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Changes take effect immediately. Blocking online payments prevents all e-commerce purchases but does not affect ATM withdrawals.
              </p>
            </div>
          </div>
        </div>
      </Layout>
    );
  }

  /* ── CARD DETAIL SCREEN ── */
  if (view.screen === "detail") {
    const card = view.card;
    const frozen = card.status === "frozen";
    const terminated = card.status === "terminated";
    const isUsd = card.currency === "USD";
    const balanceStr = isUsd
      ? `$${parseFloat(card.balance).toFixed(2)}`
      : `₦${parseFloat(card.balance).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;

    return (
      <Layout>
        <div className="max-w-md mx-auto space-y-5">
          <button onClick={() => { setView({ screen: "list" }); setRevealedCard(null); setShowDetails(false); }} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ChevronRight className="w-4 h-4 rotate-180" /> All Cards
          </button>

          {/* Card visual */}
          <CardVisual card={card} showDetails={showDetails} revealedCard={revealedCard} />

          {/* Show/hide details */}
          <button
            onClick={async () => {
              if (showDetails) {
                setShowDetails(false);
                return;
              }
              if (revealedCard) {
                setShowDetails(true);
                return;
              }
              setRevealLoading(true);
              try {
                const r = await fetch(`${API_BASE}/api/cards/${card.cardId}/reveal`, { credentials: "include" });
                if (!r.ok) throw new Error((await r.json()).message || "Failed");
                const data = await r.json();
                setRevealedCard(data);
                setShowDetails(true);
              } catch (e: any) {
                toast({ title: "Could not reveal card details", description: e.message, variant: "destructive" });
              } finally {
                setRevealLoading(false);
              }
            }}
            disabled={revealLoading}
            className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground mx-auto disabled:opacity-50"
            data-testid="button-toggle-details"
          >
            {revealLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : showDetails ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            {revealLoading ? "Fetching details…" : showDetails ? "Hide Card Details" : "View Card Details"}
          </button>

          {/* Balance + status */}
          <div className="rounded-2xl border border-border/60 bg-card px-5 py-4 shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs text-muted-foreground mb-0.5">Card Balance</p>
                <p className="text-2xl font-bold text-foreground">{balanceStr}</p>
              </div>
              <StatusBadge status={card.status} />
            </div>
          </div>

          {/* Actions */}
          {!terminated && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="outline"
                  className="h-11"
                  disabled={frozen || card.status === "pending"}
                  onClick={() => setView({ screen: "fund", card })}
                  data-testid={`button-fund-${card.id}`}
                >
                  <ArrowDownLeft className="w-4 h-4 mr-2" /> Fund
                </Button>
                <Button
                  variant="outline"
                  className="h-11"
                  disabled={frozen || parseFloat(card.balance) <= 0 || card.status === "pending"}
                  onClick={() => setView({ screen: "withdraw", card })}
                  data-testid={`button-withdraw-${card.id}`}
                >
                  <ArrowUpRight className="w-4 h-4 mr-2" /> Withdraw
                </Button>
              </div>

              <Button
                variant={frozen ? "outline" : "secondary"}
                className="w-full h-11"
                onClick={() => freezeMutation.mutate(card.cardId)}
                disabled={freezeMutation.isPending || card.status === "pending"}
                data-testid={`button-freeze-${card.id}`}
              >
                {freezeMutation.isPending ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : (
                  <Snowflake className="w-4 h-4 mr-2" />
                )}
                {frozen ? "Unfreeze Card" : "Freeze Card"}
              </Button>

              <Button
                variant="ghost"
                className="w-full h-11 text-muted-foreground hover:text-foreground"
                onClick={() => { setDeleteConfirm(false); setSettingsOpen(true); }}
                data-testid={`button-card-settings-${card.id}`}
              >
                <Settings className="w-4 h-4 mr-2" />
                Card Settings
              </Button>
            </div>
          )}

          {/* ── Card Transaction History ── */}
          <div className="rounded-2xl border border-border/60 bg-card overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-3 border-b border-border/50">
              <History className="w-4 h-4 text-primary" />
              <h3 className="font-bold text-sm">Card History</h3>
              <span className="ml-auto text-[10px] text-muted-foreground">This card only</span>
            </div>
            {cardHistoryLoading ? (
              <div className="divide-y divide-border/40">
                {[1, 2, 3].map(i => <div key={i} className="flex items-center gap-3 px-4 py-3"><Skeleton className="w-8 h-8 rounded-xl" /><div className="flex-1 space-y-1.5"><Skeleton className="h-3 w-32" /><Skeleton className="h-2.5 w-20" /></div><Skeleton className="h-4 w-16" /></div>)}
              </div>
            ) : (cardHistory as any[]).length === 0 ? (
              <div className="px-4 py-8 text-center text-sm text-muted-foreground">
                <History className="w-8 h-8 mx-auto mb-2 opacity-30" />
                No transactions yet
              </div>
            ) : (
              <div className="divide-y divide-border/40 max-h-72 overflow-y-auto">
                {(cardHistory as any[]).map((tx: any) => {
                  const isCredit = tx.type === "CREDIT" || tx.type === "FUNDING";
                  const isFee = tx.type === "FEE";
                  const sign = isCredit ? "+" : "−";
                  const color = isCredit ? "text-green-600" : isFee ? "text-amber-600" : "text-red-600";
                  const bgColor = isCredit ? "bg-green-100 dark:bg-green-900/30" : isFee ? "bg-amber-100 dark:bg-amber-900/30" : "bg-red-100 dark:bg-red-900/30";
                  const iconColor = isCredit ? "text-green-600" : isFee ? "text-amber-600" : "text-red-600";
                  return (
                    <div key={tx.id} className="flex items-center gap-3 px-4 py-3" data-testid={`card-history-${tx.id}`}>
                      <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${bgColor}`}>
                        <span className={`text-sm font-bold ${iconColor}`}>{sign}</span>
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium truncate">{tx.description || tx.type}</p>
                        <p className="text-xs text-muted-foreground">{tx.createdAt ? format(new Date(tx.createdAt), "MMM d, yyyy · h:mm a") : ""}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className={`text-sm font-bold ${color}`}>
                          {sign}{tx.currency === "USD" ? "$" : "₦"}{Math.abs(parseFloat(tx.amount)).toFixed(2)}
                        </p>
                        <p className={`text-[10px] font-semibold ${tx.status === "SUCCESS" ? "text-green-600" : tx.status === "PENDING" ? "text-amber-600" : "text-red-600"}`}>
                          {tx.status}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* ── Card Notifications ── */}
          <CardNotifications cardId={card.id} />

          {/* ── Card Settings Sheet ── */}
          <Sheet open={settingsOpen} onOpenChange={setSettingsOpen}>
            <SheetContent side="bottom" className="rounded-t-2xl pb-8 [&>button.absolute]:hidden">
              <SheetHeader className="mb-4">
                <div className="flex items-center justify-between">
                  <div>
                    <SheetTitle className="text-base">Card Settings</SheetTitle>
                    <p className="text-xs text-muted-foreground">{card.maskedNumber} · {card.currency}</p>
                  </div>
                  <button
                    onClick={() => setSettingsOpen(false)}
                    className="w-8 h-8 rounded-full bg-muted flex items-center justify-center hover:bg-muted/70 transition-colors"
                    data-testid="settings-close"
                  >
                    <X className="w-4 h-4 text-muted-foreground" />
                  </button>
                </div>
              </SheetHeader>

              <div className="space-y-1">
                {/* Freeze / Unfreeze */}
                <button
                  className="w-full flex items-center gap-3 px-3 py-3.5 rounded-xl hover:bg-muted transition-colors text-left"
                  disabled={freezeMutation.isPending || card.status === "pending"}
                  onClick={() => { freezeMutation.mutate(card.cardId); setSettingsOpen(false); }}
                  data-testid="settings-freeze"
                >
                  <div className="w-10 h-10 rounded-xl bg-blue-100 dark:bg-blue-900/30 flex items-center justify-center shrink-0">
                    <Snowflake className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                  </div>
                  <div className="flex-1">
                    <p className="font-semibold text-sm">{frozen ? "Unfreeze Card" : "Freeze Card"}</p>
                    <p className="text-xs text-muted-foreground">{frozen ? "Re-enable your card for transactions" : "Temporarily block all transactions on this card"}</p>
                  </div>
                  <ChevronRight className="w-4 h-4 text-muted-foreground" />
                </button>

                {/* Transaction Alerts — real toggle, scoped to this card only */}
                <button
                  className={`w-full flex items-center gap-3 px-3 py-3.5 rounded-xl border transition-colors text-left ${
                    card.alertsEnabled
                      ? "bg-green-50 dark:bg-green-900/10 border-green-200/60 dark:border-green-800/40"
                      : "bg-muted/40 border-border/60"
                  }`}
                  data-testid="settings-alerts"
                  onClick={() => alertsMutation.mutate(card.cardId)}
                  disabled={alertsMutation.isPending}
                >
                  <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                    card.alertsEnabled ? "bg-green-100 dark:bg-green-900/30" : "bg-muted"
                  }`}>
                    <Bell className={`w-5 h-5 ${card.alertsEnabled ? "text-green-600 dark:text-green-400" : "text-muted-foreground"}`} />
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <p className="font-semibold text-sm">Transaction Alerts</p>
                      <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wide ${
                        card.alertsEnabled
                          ? "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-400"
                          : "bg-muted text-muted-foreground"
                      }`}>
                        {card.alertsEnabled ? "Active" : "Off"}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {card.alertsEnabled
                        ? "You'll see alerts for fund, withdrawal & status changes on this card"
                        : "Alerts are off — activity is still logged in your card history"}
                    </p>
                  </div>
                  {card.alertsEnabled
                    ? <CheckCircle2 className="w-4 h-4 text-green-600 dark:text-green-400 shrink-0" />
                    : <BellOff className="w-4 h-4 text-muted-foreground shrink-0" />}
                </button>

                
                {/* ── Card PIN ── */}
                <button
                  className="w-full flex items-center gap-3 px-3 py-3.5 rounded-xl hover:bg-accent transition-colors text-left"
                  onClick={() => { setView({ screen: "card-pin", card }); setSettingsOpen(false); setCardPinStep("enter"); setCardPinValue(""); setCardPinConfirm(""); setCardPinError(""); }}
                  data-testid="settings-card-pin"
                >
                  <div className="w-10 h-10 rounded-xl bg-violet-100 dark:bg-violet-900/30 flex items-center justify-center shrink-0">
                    <KeyRound className="w-5 h-5 text-violet-600 dark:text-violet-400" />
                  </div>
                  <div className="flex-1">
                    <p className="font-semibold text-sm">Card PIN</p>
                    <p className="text-xs text-muted-foreground">{card.cardPinHash ? "Change your card PIN for POS & ATM" : "Set a PIN to authorise card payments"}</p>
                  </div>
                  <ChevronRight className="w-4 h-4 text-muted-foreground" />
                </button>

                {/* ── Card Controls ── */}
                <button
                  className="w-full flex items-center gap-3 px-3 py-3.5 rounded-xl hover:bg-accent transition-colors text-left"
                  onClick={() => { setView({ screen: "card-controls", card }); setSettingsOpen(false); setSpendLimitInput(card.spendingLimitUsd ?? ""); }}
                  data-testid="settings-card-controls"
                >
                  <div className="w-10 h-10 rounded-xl bg-orange-100 dark:bg-orange-900/30 flex items-center justify-center shrink-0">
                    <Smartphone className="w-5 h-5 text-orange-600 dark:text-orange-400" />
                  </div>
                  <div className="flex-1">
                    <p className="font-semibold text-sm">Card Controls</p>
                    <p className="text-xs text-muted-foreground">Online payments, contactless & spending limits</p>
                  </div>
                  <ChevronRight className="w-4 h-4 text-muted-foreground" />
                </button>

                {/* Delete card */}
                <button
                  className="w-full flex items-center gap-3 px-3 py-3.5 rounded-xl hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors text-left"
                  onClick={() => setDeleteConfirm(true)}
                  data-testid="settings-delete-card"
                >
                  <div className="w-10 h-10 rounded-xl bg-red-100 dark:bg-red-900/30 flex items-center justify-center shrink-0">
                    <Trash2 className="w-5 h-5 text-red-600 dark:text-red-400" />
                  </div>
                  <div className="flex-1">
                    <p className="font-semibold text-sm text-destructive">Delete Card</p>
                    <p className="text-xs text-muted-foreground">Permanently remove this card — cannot be undone</p>
                  </div>
                  <ChevronRight className="w-4 h-4 text-muted-foreground" />
                </button>

                {/* Connected Subscriptions / Merchant Controls */}
                <button
                  className="w-full flex items-center gap-3 px-3 py-3.5 rounded-xl hover:bg-muted transition-colors text-left"
                  onClick={() => { setSettingsOpen(false); setView({ screen: "merchants", card }); }}
                  data-testid="settings-merchant-controls"
                >
                  <div className="w-10 h-10 rounded-xl bg-purple-100 dark:bg-purple-900/30 flex items-center justify-center shrink-0">
                    <Link2 className="w-5 h-5 text-purple-600 dark:text-purple-400" />
                  </div>
                  <div className="flex-1">
                    <p className="font-semibold text-sm">Connected Subscriptions</p>
                    <p className="text-xs text-muted-foreground">Manage & revoke merchant billing access</p>
                  </div>
                  <ChevronRight className="w-4 h-4 text-muted-foreground" />
                </button>

                {/* Support */}
                <button
                  className="w-full flex items-center gap-3 px-3 py-3.5 rounded-xl hover:bg-muted transition-colors text-left"
                  onClick={() => { setSettingsOpen(false); toast({ title: "Contact support", description: "Go to Support in the More tab to reach our team." }); }}
                  data-testid="settings-support"
                >
                  <div className="w-10 h-10 rounded-xl bg-muted flex items-center justify-center shrink-0">
                    <HelpCircle className="w-5 h-5 text-muted-foreground" />
                  </div>
                  <div className="flex-1">
                    <p className="font-semibold text-sm">Card Support</p>
                    <p className="text-xs text-muted-foreground">Get help with disputes, limits, and more</p>
                  </div>
                  <ChevronRight className="w-4 h-4 text-muted-foreground" />
                </button>
              </div>

              {/* Delete Card Confirm Dialog */}
              {deleteConfirm && (
                <div className="mt-4 rounded-xl border border-destructive/30 bg-destructive/5 p-4 space-y-3">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-5 h-5 text-destructive shrink-0 mt-0.5" />
                    <div>
                      <p className="text-sm font-bold text-destructive">Delete this card permanently?</p>
                      <p className="text-xs text-muted-foreground mt-1">This will immediately close the card and notify our card provider. Any remaining balance will be refunded to your wallet. <strong>This cannot be undone.</strong></p>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" className="flex-1" onClick={() => setDeleteConfirm(false)} data-testid="cancel-delete-card">Cancel</Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      className="flex-1"
                      disabled={terminateMutation.isPending}
                      onClick={() => { terminateMutation.mutate(card.cardId); setSettingsOpen(false); setDeleteConfirm(false); }}
                      data-testid="confirm-delete-card"
                    >
                      {terminateMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <><Trash2 className="w-4 h-4 mr-1.5" />Delete Card</>}
                    </Button>
                  </div>
                </div>
              )}
            </SheetContent>
          </Sheet>
        </div>
      </Layout>
    );
  }

  /* ── CREATE CARD SCREEN ── */
  if (view.screen === "create") {
    return (
      <Layout>
        <div className="max-w-md mx-auto space-y-5">
          <button onClick={() => setView({ screen: "list" })} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ChevronRight className="w-4 h-4 rotate-180" /> Back
          </button>
          <div>
            <h2 className="text-xl font-bold">Create Virtual Card</h2>
            <p className="text-sm text-muted-foreground mt-1">Choose your card currency type.</p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            {(["USD", "NGN"] as const).map((curr) => (
              <button
                key={curr}
                onClick={() => setNewCurrency(curr)}
                className={`rounded-2xl border p-4 text-left transition-all ${newCurrency === curr ? "border-primary bg-primary/5 shadow-sm" : "border-border/60 bg-card hover:border-border"}`}
              >
                <CurrencyBadge currency={curr} />
                <p className="font-semibold text-sm text-foreground mt-2">
                  {curr === "USD" ? "USD Card" : "NGN Card"}
                </p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {curr === "USD" ? "For global online payments" : "For local Nigerian payments"}
                </p>
              </button>
            ))}
          </div>

          <div className="rounded-xl border border-border/60 bg-muted/30 p-4 text-xs text-muted-foreground leading-relaxed">
            {newCurrency === "USD"
              ? "USD cards are powered by Allawee and funded from your wallet at the current NGN/USD rate plus our FX spread."
              : "NGN cards are funded directly from your wallet in Naira with no FX conversion."}
          </div>

          <Button
            className="w-full h-11"
            onClick={() => createMutation.mutate()}
            disabled={createMutation.isPending}
            data-testid="button-confirm-create"
          >
            {createMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Plus className="w-4 h-4 mr-2" />}
            Create {newCurrency} Card
          </Button>
        </div>
      </Layout>
    );
  }

  /* ── CARD LIST (HOME) ── */

  // PIN gate — shown after all hooks are called (Rules of Hooks compliant)
  if (hasPin && !pinUnlocked) {
    return <PinGate onUnlocked={() => setPinUnlocked(true)} userId={user?.id ?? ""} />;
  }

  return (
    <Layout>
      <div className="max-w-md mx-auto space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Virtual Cards</h1>
            <p className="text-muted-foreground text-sm mt-0.5">NGN & USD cards for online payments.</p>
          </div>
          {canCreate ? (
            <Button onClick={() => setView({ screen: "create" })} className="rounded-xl shadow-sm" data-testid="button-create-card">
              <Plus className="w-4 h-4 mr-1" /> New
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground flex items-center gap-1">
              <Lock className="w-3 h-3" /> KYC needed
            </span>
          )}
        </div>

        {/* Premium balance summary — combined balances across all cards */}
        {!isLoading && safeCards.length > 0 && (() => {
          const ngnTotal = safeCards.filter((c) => c.currency === "NGN").reduce((s, c) => s + parseFloat(c.balance || "0"), 0);
          const usdTotal = safeCards.filter((c) => c.currency === "USD").reduce((s, c) => s + parseFloat(c.balance || "0"), 0);
          return (
            <div className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 p-5 text-white shadow-lg">
              <div className="absolute -right-8 -top-10 w-36 h-36 rounded-full bg-white/5" />
              <div className="absolute -right-4 top-8 w-24 h-24 rounded-full bg-white/[0.04]" />
              <div className="relative flex items-center gap-2 text-white/60 text-xs font-medium">
                <CreditCard className="w-3.5 h-3.5" /> Total across {safeCards.length} card{safeCards.length > 1 ? "s" : ""}
              </div>
              <div className="relative mt-3 flex items-end gap-8">
                <div>
                  <p className="text-[11px] uppercase tracking-wider text-white/50 mb-0.5">Naira</p>
                  <p className="text-2xl font-bold leading-none">₦{ngnTotal.toLocaleString()}</p>
                </div>
                <div>
                  <p className="text-[11px] uppercase tracking-wider text-white/50 mb-0.5">Dollar</p>
                  <p className="text-2xl font-bold leading-none">${usdTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
                </div>
              </div>
            </div>
          );
        })()}

        {!canCreate && (
          <div className="flex gap-2.5 p-3.5 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800">
            <ShieldCheck className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <p className="text-xs text-amber-800 dark:text-amber-300">
              Complete your BVN verification to create virtual cards. <a href="/kyc" className="underline font-semibold">Verify now →</a>
            </p>
          </div>
        )}

        {isLoading ? (
          <div className="space-y-4">
            {[1, 2].map((i) => <Skeleton key={i} className="rounded-2xl aspect-[1.586/1] w-full" />)}
          </div>
        ) : safeCards.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border bg-gradient-to-b from-card to-muted/30 p-10 flex flex-col items-center text-center gap-4">
            <div className="w-14 h-14 rounded-2xl bg-primary/10 flex items-center justify-center">
              <CreditCard className="w-7 h-7 text-primary" />
            </div>
            <div>
              <p className="font-semibold text-base">No cards yet</p>
              <p className="text-xs text-muted-foreground mt-1 max-w-[16rem]">Create a premium USD or NGN virtual card to shop and pay online securely.</p>
            </div>
            {canCreate && (
              <Button onClick={() => setView({ screen: "create" })} className="rounded-xl mt-1" data-testid="button-create-first-card">
                <Plus className="w-4 h-4 mr-1" /> Create your first card
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            {/* Swipeable card carousel */}
            <div
              ref={carouselRef}
              className="flex overflow-x-auto snap-x snap-mandatory scrollbar-hide"
              style={{ scrollbarWidth: "none" } as any}
              onScroll={handleCarouselScroll}
            >
              {safeCards.map((card) => (
                <div
                  key={card.id}
                  className="snap-start shrink-0 w-full"
                  data-testid={`card-slide-${card.id}`}
                >
                  <div
                    className="cursor-pointer"
                    onClick={() => setView({ screen: "detail", card })}
                  >
                    <CardVisual card={card} showDetails={false} />
                    <div className="mt-3 flex items-center justify-between px-1">
                      <div>
                        <div className="flex items-center gap-2">
                          <p className="font-semibold text-sm">{card.cardType} Card</p>
                          <CurrencyBadge currency={card.currency} />
                        </div>
                        <p className="text-xs text-muted-foreground font-mono mt-0.5">{card.maskedNumber || "•••• •••• •••• ••••"}</p>
                      </div>
                      <div className="text-right">
                        <p className="font-bold text-base">
                          {card.currency === "USD" ? "$" : "₦"}{parseFloat(card.balance).toLocaleString()}
                        </p>
                        <StatusBadge status={card.status} />
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Dot indicators */}
            {safeCards.length > 1 && (
              <div className="flex justify-center gap-1.5 pt-1">
                {safeCards.map((_, i) => (
                  <button
                    key={i}
                    onClick={() => scrollToCard(i)}
                    className={`rounded-full transition-all duration-200 ${i === activeCardIdx ? "w-5 h-1.5 bg-primary" : "w-1.5 h-1.5 bg-muted-foreground/30"}`}
                    data-testid={`card-dot-${i}`}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </Layout>
  );
}
