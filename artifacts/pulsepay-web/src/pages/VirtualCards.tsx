import { useState, useRef } from "react";
import { Link, useLocation } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, API_BASE, newIdempotencyKey } from "@/lib/queryClient";
import { useAuth } from "@/hooks/use-auth";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { format } from "date-fns";
import { toUserMessage } from "@/lib/errors";
import {
  CreditCard, Plus, Loader2, Snowflake,
  Eye, EyeOff, ArrowDownLeft, ArrowUpRight,
  ChevronRight, Settings, Bell, BellOff, HelpCircle, Wifi,
  X, Lock, ShieldCheck, CheckCircle2, Link2, ShieldOff, Calendar, RefreshCw,
  History, Trash2, AlertTriangle, Globe, DollarSign, KeyRound, Smartphone, WifiOff,
  Archive, ArrowLeft,
} from "lucide-react";
import { PulsePayMark } from "@/components/brand/PulsePayMark";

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
    <span className={`text-micro font-bold px-2 py-0.5 rounded-full ${isUsd ? "bg-info-surface text-info" : "bg-muted text-muted-foreground"}`}>
      {currency}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    active: "bg-success-surface text-success",
    frozen: "bg-muted text-muted-foreground",
    terminated: "bg-destructive-surface text-destructive",
    pending: "bg-pending-surface text-pending",
  };
  return (
    <span className={`text-micro font-bold px-2.5 py-1 rounded-full uppercase tracking-wide ${map[status] || "bg-muted text-muted-foreground"}`}>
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

/**
 * EMV chip — deepened for the premium redesign.
 *
 * The previous version was a single flat gradient with two contact lines. A
 * physical chip catches light from more than one angle, so this adds a highlight
 * stop on both ends of the sweep (light → mid → deep → light → mid), an inset
 * shadow on both the light AND dark side (real metal has both), a third contact
 * line, and a shadowed centre pad so it reads as a die seated in a socket rather
 * than a flat rounded rectangle.
 */
function EMVChip({ variant = "gold" }: { variant?: "gold" | "silver" }) {
  const isGold = variant === "gold";
  const chipBg = isGold
    ? "linear-gradient(150deg, #f0d78a 0%, #d9b654 22%, #c8970a 42%, #f5e47a 58%, #b8860b 78%, #e8c84a 100%)"
    : "linear-gradient(150deg, #fafafa 0%, #dcdcdc 22%, #b8b8b8 42%, #f0f0f0 58%, #a8a8a8 78%, #e0e0e0 100%)";
  const lineColor = isGold ? "rgba(0,0,0,0.28)" : "rgba(0,0,0,0.28)";
  const padBg = "rgba(0,0,0,0.12)";

  return (
    <div
      className="relative rounded-[7px] overflow-hidden"
      style={{
        width: 48,
        height: 37,
        background: chipBg,
        boxShadow:
          "inset 0 1px 2px rgba(255,255,255,0.55), inset 0 -1px 2px rgba(0,0,0,0.25), 0 2px 4px rgba(0,0,0,0.5)",
      }}
    >
      {/* Horizontal contact lines */}
      <div className="absolute inset-0 flex flex-col justify-around py-[6px] px-[8px]">
        {[0, 1, 2].map((i) => (
          <div key={i} className="w-full h-px" style={{ backgroundColor: lineColor }} />
        ))}
      </div>
      {/* Vertical divider */}
      <div
        className="absolute"
        style={{ top: "15%", bottom: "15%", left: "50%", width: 1, backgroundColor: lineColor }}
      />
      {/* Center contact pad, shadowed rather than a flat fill — reads as recessed */}
      <div
        className="absolute rounded-[2px]"
        style={{ top: "26%", left: "30%", right: "30%", bottom: "26%", background: padBg }}
      />
    </div>
  );
}

/**
 * Card network mark.
 *
 * This previously ignored `cardType` entirely and stamped Mastercard on every
 * card — including Verve NGN cards. Network branding is factual information about
 * the instrument, so it must follow what the issuer actually returned. Unknown
 * networks render the provider's own string rather than a guessed logo.
 */
function NetworkLogo({ cardType }: { cardType: string }) {
  const network = (cardType || "").trim().toUpperCase();
  if (network === "MASTERCARD") return <MastercardLogo size={30} />;
  return (
    <span
      className="text-white/85 font-bold tracking-[0.1em]"
      style={{ fontSize: 10, textShadow: "0 1px 3px rgba(0,0,0,0.5)" }}
    >
      {network || "CARD"}
    </span>
  );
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
    : "\u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022";
  const expiry = showDetails && card.expiryMonth && card.expiryYear
    ? `${card.expiryMonth}/${card.expiryYear}` : "MM/YY";
  const cvvDisplay = showDetails && revealedCard?.cvv ? revealedCard.cvv : "\u2022\u2022\u2022";

  /*
   * CARD ARTWORK — "premium physical card" redesign.
   *
   * Previous version: a shallow single-direction gradient at low contrast, a thin
   * sheen, and a flat EMV chip — closer to a UI card component than a bank card.
   * The customer's own reference (a black card and a red card, both with a
   * genuine metal-and-light read) is the bar this now aims for.
   *
   * There are two colourways, GRAPHITE (brushed graphite black) and CORAL
   * (deep coral-to-espresso). Which currency gets which is deliberately a
   * separate decision from the colourway definitions themselves — see
   * `coralTheme` below — because 9PSB is expected to add a PHYSICAL card in
   * future, and NGN/USD may need to swap palettes again (as they already have
   * once) without touching the actual gradient art.
   *
   * GRAPHITE = a near-black gradient with a highlight at the top-left as if lit
   *       from one source, a repeating diagonal hairline texture standing in
   *       for a brushed-metal finish, and the brand coral held to a quiet
   *       ember at the bottom-left fold and along the right edge — visible,
   *       not decorative.
   * CORAL = the brand colour taken all the way to a dark espresso corner
   *       rather than staying one flat hue, so it reads as a lacquered or
   *       anodised surface rather than a solid fill. This is the stronger,
   *       "premium" colourway.
   *
   * Three light layers per card rather than one: a diagonal sheen (mix-blend
   * screen, so it lightens rather than muddies), a corner-to-corner accent
   * wedge, and a bottom-left glow. Frozen and terminated states still desaturate
   * to the previous flatter treatment rather than gaining this depth, so a
   * disabled card visibly recedes instead of competing with an active one.
   */
  const coralBg =
    "radial-gradient(circle at 85% 92%, rgba(0,0,0,0.28), transparent 45%), " +
    "linear-gradient(150deg, #F0563A 0%, #DA4A2E 26%, #B5371F 52%, #7E2417 78%, #5C180F 100%)";
  const graphiteBg =
    "radial-gradient(circle at 15% 8%, rgba(255,255,255,0.05), transparent 40%), " +
    "linear-gradient(160deg, #1A1A1C 0%, #0C0C0D 30%, #050505 55%, #0A0A0B 78%, #141416 100%)";

  /*
   * Currency → colourway assignment: NGN carries the coral/espresso colourway,
   * USD carries the brushed graphite black — the original pairing. (This flag
   * was swapped both ways in earlier revisions before settling back here; the
   * fix for the coral-card-on-coral-dashboard clash lives on the dashboard's
   * OWN hero banner, in the "Premium Hero / Header Section" block further
   * down in this file, not in which currency gets which card colour.)
   *
   * Every visual decision below reads `coralTheme`, not the currency directly,
   * so a future re-pairing (e.g. once a physical card exists) only needs this
   * one line changed.
   */
  const coralTheme = !isUsd;

  const activeBg = coralTheme ? coralBg : graphiteBg;

  const cardBg = terminated
    ? "linear-gradient(135deg, #2E2A29 0%, #262322 45%, #1F1D1C 100%)"
    : frozen
    ? "linear-gradient(135deg, #241A1B 0%, #2E2124 45%, #1D1617 100%)"
    : activeBg;

  // Pulse Coral #E85D4A — the one accent channel shared by both card designs.
  // Named `aqua` historically; kept so the diff against the prior version stays
  // legible rather than renaming a variable threaded through the whole file.
  const aqua = "232,93,74";
  const labelColor = coralTheme ? "rgba(255,255,255,0.75)" : "rgba(255,255,255,0.42)";
  const borderAccent = terminated
    ? "rgba(255,255,255,0.06)"
    : coralTheme
      ? "rgba(255,255,255,0.14)"
      : "rgba(255,255,255,0.07)";

  return (
    <div
      className="relative rounded-2xl overflow-hidden aspect-[1.586/1] w-full select-none"
      style={{
        background: cardBg,
        boxShadow: terminated
          ? "0 10px 24px rgba(0,0,0,0.35)"
          : coralTheme
            ? "0 32px 56px -18px rgba(122,32,21,0.75), 0 8px 20px rgba(0,0,0,0.45), inset 0 1.5px 0 rgba(255,255,255,0.22), inset 0 -1px 0 rgba(0,0,0,0.25)"
            : "0 32px 56px -18px rgba(0,0,0,0.95), 0 8px 20px rgba(0,0,0,0.55), inset 0 1.5px 0 rgba(255,255,255,0.09), inset 0 -1px 0 rgba(0,0,0,0.4)",
        border: `1px solid ${borderAccent}`,
      }}
    >
      {/*
        Brushed-metal texture — a repeating diagonal hairline at near-zero
        opacity. On its own it is barely visible; combined with the sheen below
        it is what stops the surface reading as a flat CSS gradient.
      */}
      {!terminated && (
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            backgroundImage: `repeating-linear-gradient(100deg, rgba(255,255,255,${coralTheme ? 0.02 : 0.012}) 0px, rgba(255,255,255,${coralTheme ? 0.02 : 0.012}) 1px, transparent 1px, transparent 3px)`,
          }}
        />
      )}

      {/* Diagonal sheen — screen blend so it lightens the surface it crosses
          rather than desaturating it, which is what made the old sheen look
          like a low-opacity white rectangle instead of light on metal. */}
      {!terminated && (
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            mixBlendMode: "screen",
            background: coralTheme
              ? `linear-gradient(115deg, transparent 22%, rgba(255,255,255,0.10) 40%, rgba(255,255,255,0.20) 48%, rgba(255,255,255,0.06) 56%, transparent 70%)`
              : "linear-gradient(115deg, transparent 22%, rgba(255,255,255,0.045) 40%, rgba(255,255,255,0.09) 48%, rgba(255,255,255,0.03) 56%, transparent 70%)",
          }}
        />
      )}

      {/*
        BRAND WATERMARK — oversized symbol bled off the trailing edge.
        This is how an issuer brands a physical card: large, low-contrast, behind
        the data. It sits at z-0 under the content grid and is clipped by the card
        radius, and it is anchored to the right so it can never collide with the
        PAN, holder name, expiry or CVV on the left/bottom.
      */}
      <div
        className="absolute pointer-events-none"
        style={{
          right: "-14%",
          top: "6%",
          opacity: terminated ? 0.05 : coralTheme ? 0.11 : 0.075,
          filter: "saturate(0.2)",
        }}
        aria-hidden="true"
      >
        <PulsePayMark size={168} variant="white" />
      </div>

      {/* Minimal geometric accent - single angular line */}
      {!terminated && (
        <div
          className="absolute pointer-events-none"
          style={{
            top: 0,
            right: 0,
            width: "40%",
            height: "100%",
            background: coralTheme
              ? "linear-gradient(155deg, transparent 42%, rgba(20,8,6,0.22) 49%, rgba(20,8,6,0.06) 54%, transparent 60%)"
              : `linear-gradient(155deg, transparent 42%, rgba(${aqua},0.16) 49%, rgba(${aqua},0.04) 54%, transparent 60%)`,
          }}
        />
      )}

      {/* Aqua edge glow, bottom-left — the brand accent, kept off the data area. */}
      {!terminated && (
        <div
          className="absolute pointer-events-none"
          style={{
            bottom: 0,
            left: 0,
            width: "34%",
            height: "34%",
            background: coralTheme
              ? "radial-gradient(ellipse at 0% 100%, rgba(20,8,6,0.3), transparent 68%)"
              : `radial-gradient(ellipse at 0% 100%, rgba(${aqua},0.22), transparent 68%)`,
          }}
        />
      )}

      {/* Frozen / pending overlay */}
      {(frozen || pending) && (
        <div className="absolute inset-0 bg-black/40 flex items-center justify-center z-10">
          <div className="flex flex-col items-center gap-2 text-white">
            {frozen ? (
              <>
                <Snowflake className="w-7 h-7 opacity-90" />
                <span className="text-xs font-bold tracking-[0.15em] uppercase opacity-90">Card Frozen</span>
              </>
            ) : (
              <>
                <Loader2 className="w-6 h-6 animate-spin opacity-80" />
                <span className="text-xs font-bold tracking-[0.12em] uppercase opacity-80">Activating\u2026</span>
              </>
            )}
          </div>
        </div>
      )}

      <div className="absolute inset-0 p-5 flex flex-col justify-between z-[1]">
        {/* Row 1: Brand name (left) + NFC icon (right) */}
        <div className="flex items-center justify-between">
          {/*
            Primary brand lock-up, top-left: the real symbol plus the wordmark, the
            position an issuer uses. This was previously the word "PulsePay" typed
            out in letter-spaced caps — the actual mark never appeared on the card.
            The white variant is the brand-approved treatment for dark surfaces.
          */}
          <div className="flex items-center gap-2">
            <PulsePayMark size={22} variant="white" />
            <div className="flex flex-col gap-0.5">
              <span
                className="text-white font-bold tracking-[0.12em]"
                style={{ fontSize: 11, textShadow: "0 1px 3px rgba(0,0,0,0.5)" }}
              >
                PulsePay
              </span>
              <span style={{ color: labelColor }} className="text-micro font-medium tracking-widest uppercase">
                {card.currency} {"\u00b7"} Virtual
              </span>
            </div>
          </div>
          {/* NFC / contactless icon */}
          <Wifi
            className="w-5 h-5 rotate-90"
            style={{ color: coralTheme ? "rgba(255,255,255,0.55)" : `rgba(${aqua},0.5)` }}
          />
        </div>

        {/* Row 2: EMV Chip */}
        <div className="mt-1">
          <EMVChip variant={coralTheme ? "silver" : "gold"} />
        </div>
        {/* z-index note: the content grid sits above the watermark, so card data
            is always fully legible over the brand mark. */}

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
              <p style={{ color: labelColor }} className="text-micro uppercase tracking-[0.14em] mb-0.5">Card Holder</p>
              <p className="text-white text-xs font-semibold tracking-wide truncate max-w-[90px]"
                style={{ textShadow: "0 1px 2px rgba(0,0,0,0.5)" }}>
                {card.nameOnCard || "\u2014"}
              </p>
            </div>
            <div>
              <p style={{ color: labelColor }} className="text-micro uppercase tracking-[0.14em] mb-0.5">Expires</p>
              <p className="text-white text-xs font-mono font-semibold"
                style={{ textShadow: "0 1px 2px rgba(0,0,0,0.5)" }}>
                {expiry}
              </p>
            </div>
            <div>
              <p style={{ color: labelColor }} className="text-micro uppercase tracking-[0.14em] mb-0.5">CVV</p>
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
/**
 * The card-access PIN gate.
 *
 * `onCancel` is not optional, and that is the point. This screen had no way out:
 * it renders instead of the whole Cards page, outside `<Layout>`, so neither the
 * app header nor the bottom tab bar was on screen. Tapping the Cards tab by
 * accident meant entering your transfer PIN to get back to anything else — a
 * confirmation dialog you can only dismiss by authenticating.
 *
 * The back affordance matches `features/security/PinScreen.tsx`, which is the
 * app's established pattern for a full-screen gate: an ArrowLeft ghost button in
 * a header row, with the title beside it.
 */
function PinGate({ onUnlocked, onCancel, userId }: { onUnlocked: () => void; onCancel: () => void; userId: string }) {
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
    <div className="min-h-screen bg-background flex flex-col px-6">
      {/*
        The way out. Positioned in a header row rather than floating, so it is in
        the place a back button is on every other screen in the app.
      */}
      <div className="pt-5 pb-2">
        <button
          onClick={onCancel}
          className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-muted active:scale-95 transition-all"
          aria-label="Go back"
          data-testid="pin-gate-back"
        >
          <ArrowLeft className="w-5 h-5 text-foreground" />
        </button>
      </div>

      <div className="flex-1 flex flex-col items-center justify-center pb-16">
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

        {/*
          A locked-out customer has no PIN to enter, so the keypad is hidden and
          the only useful actions are leaving and getting help. Previously this
          state showed an error above an invisible keypad with no way forward at
          all — a dead end inside a dead end.
        */}
        {locked && (
          <div className="space-y-2">
            <button
              onClick={onCancel}
              className="w-full h-11 rounded-xl bg-primary-fill text-primary-foreground font-semibold text-sm active:scale-[0.98] transition-all"
              data-testid="pin-locked-leave"
            >
              Go back
            </button>
            <Link href="/support">
              <button className="w-full h-11 rounded-xl border border-border/60 font-semibold text-sm hover:bg-muted active:scale-[0.98] transition-all">
                Contact support
              </button>
            </Link>
          </div>
        )}
      </div>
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
        <span className="ml-auto text-micro text-muted-foreground">{cardNotifs.length} alert{cardNotifs.length !== 1 ? "s" : ""}</span>
      </div>
      <div className="divide-y divide-border/40 max-h-60 overflow-y-auto">
        {cardNotifs.map((n: any) => (
          <div key={n.id} className={`flex items-start gap-3 px-4 py-3 ${!n.isRead ? "bg-primary/5" : ""}`} data-testid={`card-notif-${n.id}`}>
            <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${n.type === "alert" ? "bg-destructive-surface" : "bg-info-surface"}`}>
              <Bell className={`w-4 h-4 ${n.type === "alert" ? "text-destructive" : "text-info"}`} />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-xs font-semibold text-foreground leading-snug">{n.title}</p>
              <p className="text-xs text-muted-foreground mt-0.5 leading-snug">{n.body}</p>
              <p className="text-micro text-muted-foreground/70 mt-1">{n.createdAt ? format(new Date(n.createdAt), "MMM d · h:mm a") : ""}</p>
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
  const [terminatePin, setTerminatePin] = useState("");
  const [revokeTarget, setRevokeTarget] = useState<MerchantToken | null>(null);
  const carouselRef = useRef<HTMLDivElement>(null);

  const hasPin = (user as any)?.hasPin ?? false;
  const [, navigate] = useLocation();

  /**
   * Leaving the Cards section without unlocking it.
   *
   * Navigates rather than calling `history.back()`: the gate is reachable from a
   * notification deep link, a direct URL and a hard refresh, in which case there
   * is no in-app history entry to go back to and `back()` would leave the browser
   * or do nothing. `/dashboard` is the tab bar's default and the app's own
   * fallback destination elsewhere.
   */
  const leaveCards = () => navigate("/dashboard");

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
  const allCards = Array.isArray(cards) ? cards : [];

  /*
   * CARD LIFECYCLE SPLIT.
   *
   * A terminated card is DEAD — the issuer has DELETEd it and it can never
   * transact again. Previously every card, terminated ones included, sat in the
   * same swipeable carousel looking like a usable payment instrument.
   *
   * `liveCards` (active + frozen) are the customer's real cards and drive the
   * carousel, totals and quick actions. Terminated cards move to a separate
   * "Previous cards" section, from which they can be archived out of sight — the
   * record is retained server-side for reconciliation either way.
   */
  const liveCards = allCards.filter((c) => c.status !== "terminated");
  const terminatedCards = allCards.filter((c) => c.status === "terminated");
  // The carousel indexes into liveCards, so keep the old name pointing at it to
  // avoid resurrecting terminated cards in the swipe/quick-action paths.
  const safeCards = liveCards;

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/cards"] });
    queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
    queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
  };

  /**
   * Server-quoted card pricing. The USD issuance price is converted at an FX rate
   * only the server knows, so the client must not compute or assume it.
   */
  const { data: pricing, isLoading: pricingLoading, isError: pricingError } = useQuery<{
    ngnPerUsd: number;
    issuance: Record<"USD" | "NGN", { amountNgn: number; priced: string }>;
    maintenance: Record<"USD" | "NGN", { amountNgn: number; priced: string; everyDays: number | null; freeForFirstDays: number | null }>;
    nonPayment: { warningAfterDays: number; terminatedAfterDays: number };
  }>({
    queryKey: ["/api/cards/pricing"],
    queryFn: () => apiRequest("GET", "/api/cards/pricing").then((r) => r.json()),
  });

  /**
   * The live NGN→USD rate, from the server.
   *
   * The rate is NEVER hardcoded here. The client is told `effectiveRate` at full
   * precision and reproduces the server's arithmetic locally so the preview
   * updates on every keystroke without a request per character — but the server
   * recalculates from its own configuration when funding is confirmed, and
   * rejects a preview built on a stale rate with FX_RATE_CHANGED.
   *
   * `staleTime: 0` with a refetch on mount: an operator can change the rate at
   * any time, and showing a cached rate from an earlier visit is how a customer
   * ends up confirming a number that is no longer true.
   */
  const { data: fx, isLoading: fxLoading, isError: fxError } = useQuery<{
    baseRate: number;
    effectiveRate: number;
    markupRate: number;
    spreadIncluded: boolean;
    isActive: boolean;
    minFundNgn: number | null;
    maxFundNgn: number | null;
    display: string;
  }>({
    queryKey: ["/api/cards/fx"],
    queryFn: () => apiRequest("GET", "/api/cards/fx").then((r) => r.json()),
    staleTime: 0,
  });

  /**
   * The conversion preview.
   *
   * Mirrors `quoteNgnToUsd` on the server exactly, including the 2dp rounding —
   * if these two ever diverge the customer is shown one figure and charged
   * another, so the rounding is deliberate and must stay in step with
   * cards/fx.ts.
   */
  const fundNgn = parseFloat(fundAmt);
  const fundPreview = (() => {
    if (!fx || !Number.isFinite(fundNgn) || fundNgn <= 0) return null;
    const amountUsd = parseFloat((fundNgn / fx.effectiveRate).toFixed(2));
    const belowMin = fx.minFundNgn !== null && fundNgn < fx.minFundNgn;
    const aboveMax = fx.maxFundNgn !== null && fundNgn > fx.maxFundNgn;
    return {
      amountUsd,
      belowMin,
      aboveMax,
      tooSmall: amountUsd <= 0,
      acceptable: !belowMin && !aboveMax && amountUsd > 0 && fx.isActive,
    };
  })();

  const issuanceFeeNgn = pricing ? pricing.issuance[newCurrency].amountNgn : null;
  const issuancePriced = pricing ? pricing.issuance[newCurrency].priced : null;
  const maintenanceFeeNgn = pricing ? pricing.maintenance[newCurrency].amountNgn : null;
  const maintenancePriced = pricing ? pricing.maintenance[newCurrency].priced : null;
  const maintenanceEveryDays = pricing ? pricing.maintenance[newCurrency].everyDays : null;

  const createMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/cards/create", { currency: newCurrency }).then((r) => r.json()),
    onSuccess: (card) => {
      invalidate();
      const charged = Number(card?.issuanceFeeNgn ?? 0);
      toast({
        title: `${newCurrency} card created!`,
        description: charged > 0
          ? `₦${charged.toLocaleString("en-NG", { minimumFractionDigits: 2 })} issuance fee debited from your wallet.`
          : undefined,
      });
      setView({ screen: "detail", card });
    },
    onError: (e: any) => toast({ title: "Failed", description: toUserMessage(e, "card"), variant: "destructive" }),
  });

  const freezeMutation = useMutation({
    mutationFn: (cardId: string) =>
      apiRequest("POST", `/api/cards/${cardId}/${safeCards.find((c) => c.cardId === cardId)?.status === "frozen" ? "unfreeze" : "freeze"}`).then((r) => r.json()),
    onSuccess: (updated) => {
      invalidate();
      if (updated.alertsEnabled) toast({ title: updated.status === "frozen" ? "Card frozen" : "Card unfrozen" });
      if (view.screen === "detail") setView({ screen: "detail", card: updated });
    },
    onError: (e: any) => toast({ title: "Failed", description: toUserMessage(e, "card"), variant: "destructive" }),
  });

  /*
   * Termination is irreversible at the issuer, so it carries a transaction-PIN
   * step-up (the server requires it whenever the customer has a PIN set) and a
   * two-stage confirmation in the UI. It is never a one-tap action.
   */
  const terminateMutation = useMutation({
    mutationFn: ({ cardId, transferPin }: { cardId: string; transferPin?: string }) =>
      apiRequest("DELETE", `/api/cards/${cardId}`, transferPin ? { transferPin } : {}).then((r) => r.json()),
    onSuccess: () => {
      invalidate();
      toast({
        title: "Card terminated",
        description: "The card was permanently cancelled with the issuer and can no longer be used.",
      });
      setDeleteConfirm(false);
      setTerminatePin("");
      setSettingsOpen(false);
      setView({ screen: "list" });
    },
    onError: (e: any) => toast({ title: "Could not terminate card", description: toUserMessage(e, "card"), variant: "destructive" }),
  });

  /*
   * Archive is a PRESENTATION action on an already-terminated card: it hides it
   * from this list. It is deliberately separate from termination and never
   * described as deleting the card, because the issuer record and our own
   * transaction history both remain.
   */
  const archiveMutation = useMutation({
    mutationFn: (cardId: string) => apiRequest("POST", `/api/cards/${cardId}/archive`).then((r) => r.json()),
    onSuccess: () => {
      invalidate();
      toast({ title: "Card removed from your list", description: "Its transaction history is still available to support." });
    },
    onError: (e: any) => toast({ title: "Failed", description: toUserMessage(e, "card"), variant: "destructive" }),
  });

  const fundMutation = useMutation({
    mutationFn: ({ cardId, amount, expectedUsd }: { cardId: string; amount: number; expectedUsd?: number }) =>
      apiRequest("POST", `/api/cards/${cardId}/fund`, {
        amountNgn: amount,
        /*
         * What we showed the customer.
         *
         * The server recalculates independently and refuses if it disagrees, so
         * the customer can never be charged against a rate they did not see. This
         * is a check, not an instruction — the server does not use this value for
         * anything except comparison.
         */
        ...(expectedUsd === undefined ? {} : { expectedUsd }),
      }, {
        // One key per funding action, so a double-tap tops the card up once.
        idempotencyKey: newIdempotencyKey(),
      }).then((r) => r.json()),
    onSuccess: (updated) => {
      invalidate();
      // Re-read the rate: this conversion may have been the last one at it.
      queryClient.invalidateQueries({ queryKey: ["/api/cards/fx"] });
      if (updated.alertsEnabled) {
        toast({
          title: "Card funded",
          description: updated.conversion
            ? `$${updated.conversion.amountUsd.toFixed(2)} added at ₦${updated.conversion.effectiveRate.toFixed(2)}/$`
            : undefined,
        });
      }
      setFundAmt("");
      setView({ screen: "detail", card: updated });
    },
    onError: (e: any) => {
      /*
       * The rate moved between preview and confirmation.
       *
       * Handled distinctly because the fix is "look at the new number", not "try
       * again" — the generic retry copy would have the customer re-submitting
       * against a rate that will keep being rejected.
       */
      const code = e?.body?.code ?? e?.code;
      if (code === "FX_RATE_CHANGED") {
        queryClient.invalidateQueries({ queryKey: ["/api/cards/fx"] });
        toast({
          title: "The rate changed",
          description: "Please check the new amount and confirm again.",
          variant: "destructive",
        });
        return;
      }
      toast({ title: "Failed", description: toUserMessage(e, "card"), variant: "destructive" });
    },
  });

  const withdrawMutation = useMutation({
    mutationFn: ({ cardId, amount }: { cardId: string; amount: number }) =>
      apiRequest("POST", `/api/cards/${cardId}/withdraw`, { amountUsd: amount }, {
        idempotencyKey: newIdempotencyKey(),
      }).then((r) => r.json()),
    onSuccess: (updated) => {
      invalidate();
      if (updated.alertsEnabled !== false) toast({ title: "Withdrawn to wallet" });
      setWithdrawAmt("");
      setView({ screen: "detail", card: updated });
    },
    onError: (e: any) => toast({ title: "Failed", description: toUserMessage(e, "card"), variant: "destructive" }),
  });

  const alertsMutation = useMutation({
    mutationFn: (cardId: string) => apiRequest("PATCH", `/api/cards/${cardId}/alerts`).then((r) => r.json()),
    onSuccess: (data, cardId) => {
      invalidate();
      if (view.screen === "detail") setView({ screen: "detail", card: { ...view.card, alertsEnabled: data.alertsEnabled } });
    },
    onError: (e: any) => toast({ title: "Failed", description: toUserMessage(e, "card"), variant: "destructive" }),
  });

  const controlsMutation = useMutation({
    mutationFn: ({ cardId, updates }: { cardId: string; updates: Record<string, any> }) =>
      apiRequest("PATCH", `/api/cards/${cardId}/controls`, updates).then((r) => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/cards"] });
      toast({ title: "Card settings updated" });
    },
    onError: (e: any) => toast({ title: "Update failed", description: toUserMessage(e, "card"), variant: "destructive" }),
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
    onError: (e: any) => toast({ title: "Failed to revoke", description: toUserMessage(e, "card"), variant: "destructive" }),
  });

  // ── PIN GATE (after all hooks — Rules of Hooks compliant) ──────────────────
  if (hasPin && !pinUnlocked) {
    return <PinGate onUnlocked={() => setPinUnlocked(true)} onCancel={leaveCards} userId={user?.id ?? ""} />;
  }

  /* ── CONNECTED SUBSCRIPTIONS / MERCHANT CONTROLS SCREEN ── */
  if (view.screen === "merchants") {
    const card = view.card;
    const activeTokens = merchantTokens.filter(t => t.status !== "revoked");

    return (
      <Layout>
        <div className="max-w-md mx-auto space-y-5">
          {/* Header */}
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
          <div className="flex gap-2.5 p-3.5 rounded-xl bg-info-surface border border-info/20">
            <ShieldCheck className="w-4 h-4 text-info shrink-0 mt-0.5" />
            <p className="text-xs text-info leading-relaxed">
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
                        <span className="flex items-center gap-1 text-micro text-muted-foreground">
                          <Calendar className="w-3 h-3" />
                          {daysSinceCharge === 0 ? "Today" : daysSinceCharge === 1 ? "Yesterday" : `${daysSinceCharge}d ago`}
                        </span>
                        <span className="text-micro font-semibold text-foreground">
                          ${token.lastChargeAmount.toFixed(2)} {token.currency}
                        </span>
                      </div>
                    </div>

                    {/* Revoke button */}
                    <button
                      onClick={() => setRevokeTarget(token)}
                      className="shrink-0 px-3 py-2 rounded-xl border border-destructive/20 bg-destructive-surface text-destructive text-xs font-semibold hover:bg-destructive-surface/80 active:scale-95 transition-all"
                      data-testid={`button-revoke-${token.id}`}
                    >
                      Revoke
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <p className="text-center text-micro text-muted-foreground px-4">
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

              <div className="bg-destructive-surface border border-destructive/20 rounded-xl p-3 space-y-1">
                <div className="flex items-center gap-2">
                  <ShieldOff className="w-4 h-4 text-destructive shrink-0" />
                  <p className="text-xs font-semibold text-destructive">What happens when you revoke:</p>
                </div>
                <ul className="text-xs text-destructive space-y-0.5 pl-6 list-disc">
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
      <Layout title="Fund Card" onBack={() => setView({ screen: "detail", card })}>
        <div className="max-w-md mx-auto">
          <h2 className="text-xl font-bold mb-1">Fund Card</h2>
          <p className="text-sm text-muted-foreground mb-6">{card.maskedNumber}</p>
          <div className="space-y-4">
            <div className="space-y-1">
              <Label>Amount</Label>
              <Input
                type="number"
                inputMode="decimal"
                placeholder="e.g. 5,000"
                value={fundAmt}
                onChange={(e) => setFundAmt(e.target.value)}
                className="h-12 text-base"
                data-testid="input-fund-amount"
              />
            </div>

            <div className="flex gap-2">
              {[2000, 5000, 10000, 20000].map((amt) => (
                <button
                  key={amt}
                  onClick={() => setFundAmt(String(amt))}
                  className="flex-1 py-2 rounded-xl border border-border/60 text-xs font-semibold hover:bg-muted transition-colors"
                  data-testid={`preset-${amt}`}
                >
                  ₦{(amt / 1000).toFixed(0)}k
                </button>
              ))}
            </div>

            {/*
              CONVERSION PREVIEW.

              The screen used to say "FX spread applied. Final USD amount shown
              after confirmation." — i.e. it asked the customer to convert an
              unknown amount of money at an undisclosed rate and find out
              afterwards. The rate and the dollars now appear as soon as an amount
              is typed, and the same numbers are repeated on the button, so there
              is no point in the flow where the customer does not know what they
              are buying.

              The preset buttons write into the same `fundAmt` state, so they get
              the preview for free rather than through a second code path.
            */}
            {isUsd && (
              <div className="rounded-2xl border border-border/60 bg-card px-4 py-3.5" data-testid="fx-preview">
                {fxLoading ? (
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Fetching today's rate…
                  </div>
                ) : fxError || !fx ? (
                  /* Never guess a rate on the client. If the server cannot quote
                     one, say so and refuse rather than showing a plausible
                     number. */
                  <p className="text-sm text-destructive">
                    Could not load the exchange rate. Please try again in a moment.
                  </p>
                ) : !fx.isActive ? (
                  <p className="text-sm text-destructive">
                    USD funding is temporarily unavailable.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="text-xs text-muted-foreground">Rate</span>
                      <span className="text-sm font-medium tabular-nums" data-testid="fx-rate">
                        ₦{fx.effectiveRate.toLocaleString("en-NG", { maximumFractionDigits: 2 })} / $1
                      </span>
                    </div>
                    <div className="h-px bg-border/60" />
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="text-xs text-muted-foreground">You'll receive</span>
                      <span className="text-lg font-bold tabular-nums" data-testid="fx-receive">
                        {fundPreview ? `$${fundPreview.amountUsd.toFixed(2)}` : "$0.00"}
                      </span>
                    </div>
                    {fx.spreadIncluded && (
                      <p className="text-micro text-muted-foreground">Rate includes FX spread</p>
                    )}
                    {fundPreview?.belowMin && fx.minFundNgn !== null && (
                      <p className="text-xs text-destructive font-medium">
                        Minimum is ₦{fx.minFundNgn.toLocaleString("en-NG")}
                      </p>
                    )}
                    {fundPreview?.aboveMax && fx.maxFundNgn !== null && (
                      <p className="text-xs text-destructive font-medium">
                        Maximum is ₦{fx.maxFundNgn.toLocaleString("en-NG")}
                      </p>
                    )}
                    {fundPreview?.tooSmall && (
                      <p className="text-xs text-destructive font-medium">
                        That's less than $0.01 at today's rate.
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            <Button
              className="w-full h-11"
              disabled={
                !fundAmt ||
                !Number.isFinite(fundNgn) ||
                fundNgn <= 0 ||
                fundMutation.isPending ||
                // A USD card cannot be funded without a rate to fund it at.
                (isUsd && (!fx || !fundPreview?.acceptable))
              }
              onClick={() =>
                fundMutation.mutate({
                  cardId: card.cardId,
                  amount: fundNgn,
                  // Only sent for USD, where a rate exists to disagree about.
                  ...(isUsd && fundPreview ? { expectedUsd: fundPreview.amountUsd } : {}),
                })
              }
              data-testid="button-confirm-fund"
            >
              {fundMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ArrowDownLeft className="w-4 h-4 mr-2" />}
              {/*
                The button names what the customer GETS, not what they pay.
                "Fund ₦5,000" describes the debit; the point of this screen is
                the dollars arriving on the card.
              */}
              {isUsd
                ? fundPreview
                  ? `Fund Card — $${fundPreview.amountUsd.toFixed(2)}`
                  : "Fund Card"
                : `Fund ₦${fundAmt ? Number(fundAmt).toLocaleString() : "0"}`}
            </Button>

            {/* Final summary, repeated immediately above the action so the three
                facts are on screen together at the moment of commitment. */}
            {isUsd && fundPreview?.acceptable && fx && (
              <div className="rounded-xl bg-muted/50 px-3.5 py-3 space-y-1.5" data-testid="fund-summary">
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">NGN amount</span>
                  <span className="font-medium tabular-nums">₦{fundNgn.toLocaleString("en-NG")}</span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">FX rate</span>
                  <span className="font-medium tabular-nums">
                    ₦{fx.effectiveRate.toLocaleString("en-NG", { maximumFractionDigits: 2 })}/$1
                  </span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">USD credited</span>
                  <span className="font-semibold tabular-nums">${fundPreview.amountUsd.toFixed(2)}</span>
                </div>
              </div>
            )}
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
      <Layout title="Withdraw to Wallet" onBack={() => setView({ screen: "detail", card })}>
        <div className="max-w-md mx-auto">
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
      <Layout title="Card PIN" onBack={() => setView({ screen: "detail", card })}>
        <div className="max-w-sm mx-auto">

          {cardPinStep === "success" ? (
            <div className="flex flex-col items-center gap-5 py-8">
              <div className="w-20 h-20 rounded-full bg-success-surface flex items-center justify-center">
                <CheckCircle2 className="w-10 h-10 text-success" />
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
                <div className="w-16 h-16 bg-processing-surface rounded-2xl flex items-center justify-center mx-auto mb-4">
                  <KeyRound className="w-8 h-8 text-processing" />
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
      <Layout title="Card Settings" onBack={() => setView({ screen: "detail", card })}>
        <div className="max-w-sm mx-auto">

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
                <span className={`text-micro font-bold px-2 py-0.5 rounded-full uppercase mt-1 inline-block ${
                  onlineEnabled ? "bg-success-surface text-success" : "bg-destructive-surface text-destructive"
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
                <span className={`text-micro font-bold px-2 py-0.5 rounded-full uppercase mt-1 inline-block ${
                  contactlessOn ? "bg-success-surface text-success" : "bg-destructive-surface text-destructive"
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
                <div className="w-12 h-12 rounded-xl bg-warning-surface flex items-center justify-center shrink-0">
                  <DollarSign className="w-6 h-6 text-warning" />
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
            <div className="flex items-start gap-3 p-4 rounded-2xl bg-warning-surface border border-warning/20">
              <AlertTriangle className="w-5 h-5 text-warning shrink-0 mt-0.5" />
              <p className="text-xs text-warning">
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

    /*
     * One back button, wired to the view state.
     *
     * The detail view is component state, not a route, so the header's default
     * `history.back()` left the Cards page altogether — which is why a second
     * "All Cards" link sat directly beneath it. Two back controls a few pixels
     * apart, doing different things. The header arrow now returns to the card
     * list, and the duplicate is gone.
     */
    return (
      <Layout
        title="Cards"
        onBack={() => {
          setView({ screen: "list" });
          setRevealedCard(null);
          setShowDetails(false);
        }}
      >
        <div className="max-w-md mx-auto space-y-5">
          {/* Card visual */}
          <CardVisual card={card} showDetails={showDetails} revealedCard={revealedCard} />

          {/* Show/hide details */}
          <button
            onClick={async () => {
              if (showDetails) {
                /*
                 * Hiding DISCARDS the credentials rather than parking them in
                 * component state. Previously the PAN stayed in memory for the
                 * rest of the visit and re-showing it skipped the server
                 * entirely — so a single authorisation revealed the card
                 * indefinitely. Every reveal now goes back through the
                 * owner-checked, rate-limited endpoint.
                 */
                setShowDetails(false);
                setRevealedCard(null);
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
                toast({ title: "Could not reveal card details", description: toUserMessage(e, "card"), variant: "destructive" });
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
              <span className="ml-auto text-micro text-muted-foreground">This card only</span>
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
                  const color = isCredit ? "text-money-in" : isFee ? "text-warning" : "text-money-out";
                  const bgColor = isCredit ? "bg-money-in-surface" : isFee ? "bg-warning-surface" : "bg-money-out-surface";
                  const iconColor = isCredit ? "text-money-in" : isFee ? "text-warning" : "text-money-out";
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
                        <p className={`text-micro font-semibold ${tx.status === "SUCCESS" ? "text-success" : tx.status === "PENDING" ? "text-pending" : "text-destructive"}`}>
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
                  <div className="w-10 h-10 rounded-xl bg-info-surface flex items-center justify-center shrink-0">
                    <Snowflake className="w-5 h-5 text-info" />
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
                      ? "bg-success-surface border-success/20"
                      : "bg-muted/40 border-border/60"
                  }`}
                  data-testid="settings-alerts"
                  onClick={() => alertsMutation.mutate(card.cardId)}
                  disabled={alertsMutation.isPending}
                >
                  <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                    card.alertsEnabled ? "bg-success-surface" : "bg-muted"
                  }`}>
                    <Bell className={`w-5 h-5 ${card.alertsEnabled ? "text-success" : "text-muted-foreground"}`} />
                  </div>
                  <div className="flex-1">
                    <div className="flex items-center gap-2">
                      <p className="font-semibold text-sm">Transaction Alerts</p>
                      <span className={`text-micro font-bold px-2 py-0.5 rounded-full uppercase tracking-wide ${
                        card.alertsEnabled
                          ? "bg-success-surface text-success"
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
                    ? <CheckCircle2 className="w-4 h-4 text-success shrink-0" />
                    : <BellOff className="w-4 h-4 text-muted-foreground shrink-0" />}
                </button>

                
                {/* ── Card PIN ── */}
                <button
                  className="w-full flex items-center gap-3 px-3 py-3.5 rounded-xl hover:bg-accent transition-colors text-left"
                  onClick={() => { setView({ screen: "card-pin", card }); setSettingsOpen(false); setCardPinStep("enter"); setCardPinValue(""); setCardPinConfirm(""); setCardPinError(""); }}
                  data-testid="settings-card-pin"
                >
                  <div className="w-10 h-10 rounded-xl bg-processing-surface flex items-center justify-center shrink-0">
                    <KeyRound className="w-5 h-5 text-processing" />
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
                  <div className="w-10 h-10 rounded-xl bg-warning-surface flex items-center justify-center shrink-0">
                    <Smartphone className="w-5 h-5 text-warning" />
                  </div>
                  <div className="flex-1">
                    <p className="font-semibold text-sm">Card Controls</p>
                    <p className="text-xs text-muted-foreground">Online payments, contactless & spending limits</p>
                  </div>
                  <ChevronRight className="w-4 h-4 text-muted-foreground" />
                </button>

                {/* Delete card */}
                <button
                  className="w-full flex items-center gap-3 px-3 py-3.5 rounded-xl hover:bg-destructive-surface transition-colors text-left"
                  onClick={() => setDeleteConfirm(true)}
                  data-testid="settings-delete-card"
                >
                  <div className="w-10 h-10 rounded-xl bg-destructive-surface flex items-center justify-center shrink-0">
                    <Trash2 className="w-5 h-5 text-destructive" />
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
                  <div className="w-10 h-10 rounded-xl bg-processing-surface flex items-center justify-center shrink-0">
                    <Link2 className="w-5 h-5 text-processing" />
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

              {/*
                Terminate confirmation.
                Wording matters here: this cancels the card WITH THE ISSUER and is
                irreversible, so it must not be called "delete" (which implies the
                record simply disappears) and it must not promise a refund the
                backend does not perform. A transaction PIN is required when the
                customer has one — the server enforces the same rule.
              */}
              {deleteConfirm && (
                <div className="mt-4 rounded-xl border border-destructive/30 bg-destructive/5 p-4 space-y-3">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-5 h-5 text-destructive shrink-0 mt-0.5" />
                    <div>
                      <p className="text-sm font-bold text-destructive">Terminate this card?</p>
                      <ul className="text-xs text-muted-foreground mt-1.5 space-y-1 list-disc pl-4">
                        <li>The card will be cancelled with our card issuer and will stop working immediately.</li>
                        <li><strong>This cannot be undone.</strong> A terminated card can never be reactivated.</li>
                        <li>You will need to create a new card if you want another one.</li>
                        <li>Withdraw any remaining balance first — terminate does not move funds for you.</li>
                      </ul>
                    </div>
                  </div>

                  {hasPin && (
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-foreground">Transaction PIN</label>
                      <input
                        type="password"
                        inputMode="numeric"
                        maxLength={4}
                        value={terminatePin}
                        onChange={(e) => setTerminatePin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                        placeholder="••••"
                        className="w-full h-11 rounded-xl border border-border bg-background px-4 text-center tracking-[0.5em] font-mono text-sm focus:outline-none focus:ring-2 focus:ring-destructive/40"
                        data-testid="input-terminate-pin"
                      />
                    </div>
                  )}

                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" className="flex-1" onClick={() => { setDeleteConfirm(false); setTerminatePin(""); }} data-testid="cancel-delete-card">Cancel</Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      className="flex-1"
                      disabled={terminateMutation.isPending || (hasPin && terminatePin.length !== 4)}
                      onClick={() => terminateMutation.mutate({
                        cardId: card.cardId,
                        ...(hasPin ? { transferPin: terminatePin } : {}),
                      })}
                      data-testid="confirm-delete-card"
                    >
                      {terminateMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <><Trash2 className="w-4 h-4 mr-1.5" />Terminate card</>}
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
      <Layout title="New Card" onBack={() => setView({ screen: "list" })}>
        <div className="max-w-md mx-auto space-y-5">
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

          {/*
            Creating a card is a real, immediate wallet debit. The price is quoted
            by the server (which owns the FX rate the USD price converts at) and
            shown before the customer commits — the button is disabled until it
            has loaded, so nobody is ever charged a figure they were not shown.
          */}
          <div className="rounded-2xl border border-border/60 bg-card divide-y divide-border/50">
            <div className="flex items-center justify-between px-4 py-3.5">
              <span className="text-sm text-muted-foreground">One-off issuance fee</span>
              <span className="font-semibold text-sm" data-testid="text-issuance-fee">
                {pricingLoading
                  ? "…"
                  : issuanceFeeNgn === null
                    ? "Unavailable"
                    : newCurrency === "USD"
                      ? <>{issuancePriced} <span className="text-xs font-normal text-muted-foreground">(≈ ₦{issuanceFeeNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })})</span></>
                      : `₦${issuanceFeeNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`}
              </span>
            </div>
            <div className="flex items-center justify-between px-4 py-3.5">
              <span className="text-sm text-muted-foreground">
                Maintenance{maintenanceEveryDays ? ` (every ${maintenanceEveryDays} days)` : ""}
              </span>
              <span className="font-semibold text-sm">
                {pricingLoading
                  ? "…"
                  : maintenanceFeeNgn === null
                    ? "Unavailable"
                    : maintenanceFeeNgn === 0
                      ? "Free"
                      : newCurrency === "USD"
                        ? <>{maintenancePriced} <span className="text-xs font-normal text-muted-foreground">(≈ ₦{maintenanceFeeNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })})</span></>
                        : `₦${maintenanceFeeNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`}
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-border/60 bg-muted/30 p-4 text-xs text-muted-foreground leading-relaxed">
            {newCurrency === "USD"
              /* Issuer not named: which licensed partner issues the card is our
                 arrangement, and the customer's relationship is with PulsePay. */
              ? `USD cards are issued by our licensed card partner and funded from your wallet at the current NGN/USD rate${pricing?.ngnPerUsd ? ` (₦${pricing.ngnPerUsd.toLocaleString("en-NG")}/$1)` : ""} plus our FX spread.${
                  pricing ? ` The first ${pricing.maintenance.USD.freeForFirstDays} days are free; after that, an unpaid maintenance fee suspends the card after ${pricing.nonPayment.warningAfterDays} days and terminates it after ${pricing.nonPayment.terminatedAfterDays}.` : ""
                }`
              : "NGN cards are funded directly from your wallet in Naira with no FX conversion, and carry no recurring maintenance fee."}
          </div>

          {pricingError && (
            <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive leading-relaxed">
              We couldn't load the current card pricing. We won't create a card until
              we can show you exactly what it costs — please try again in a moment.
            </div>
          )}

          <Button
            className="w-full h-11"
            onClick={() => createMutation.mutate()}
            disabled={createMutation.isPending || pricingLoading || !pricing}
            data-testid="button-confirm-create"
          >
            {createMutation.isPending || pricingLoading ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Plus className="w-4 h-4 mr-2" />}
            {pricingLoading
              ? "Checking price…"
              : !pricing
                ? "Pricing unavailable"
                : issuanceFeeNgn === 0
                  ? `Create ${newCurrency} Card`
                  : newCurrency === "USD"
                    ? `Create ${newCurrency} Card — ${issuancePriced}`
                    : `Create ${newCurrency} Card — ₦${issuanceFeeNgn!.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`}
          </Button>
        </div>
      </Layout>
    );
  }

  /* ── CARD LIST (HOME) ── */

  // PIN gate — shown after all hooks are called (Rules of Hooks compliant)
  if (hasPin && !pinUnlocked) {
    return <PinGate onUnlocked={() => setPinUnlocked(true)} onCancel={leaveCards} userId={user?.id ?? ""} />;
  }

  const activeCount = safeCards.filter((c) => c.status === "active").length;
  const frozenCount = safeCards.filter((c) => c.status === "frozen").length;

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-8">
        {/*
          ── Premium Hero / Header Section ──
          Previously `bg-primary` (Pulse Coral) — the SAME colour as the NGN
          card rendered a few rows below it, so a Naira-card customer saw the
          card visually vanish into its own dashboard header. This surface and
          the cards below it need to look like DIFFERENT objects, so the hero
          gets its own colourway: a deep slate-navy, distinct in hue from both
          the coral card (warm red-orange) and the graphite card (neutral
          near-black) — it reads as premium banking chrome rather than either
          card's colour. See the matching swap made and then reverted in the
          card gradients themselves; this is the actual fix for that clash.
        */}
        <div
          className="relative overflow-hidden rounded-b-3xl px-5 pt-6 pb-8 -mx-4 mb-6 shadow-2xl"
          style={{ background: "linear-gradient(150deg, #232E42 0%, #161D2B 55%, #0E121C 100%)" }}
        >
          {/* Decorative orbs — white-on-navy highlights, not a competing brand hue */}
          <div className="absolute -right-12 -top-12 w-48 h-48 rounded-full bg-white/[0.05] blur-3xl" />
          <div className="absolute -left-8 bottom-0 w-32 h-32 rounded-full bg-primary/10 blur-2xl" />
          <div className="absolute right-4 top-4 w-20 h-20 rounded-full bg-white/[0.03]" />

          {/* Header row */}
          <div className="relative flex items-center justify-between mb-5">
            <div>
              <h1 className="text-xl font-bold text-white tracking-tight">Your Cards</h1>
              <p className="text-white/50 text-xs mt-0.5">Premium virtual cards</p>
            </div>
            {canCreate ? (
              <Button
                onClick={() => setView({ screen: "create" })}
                className="rounded-full bg-white/10 hover:bg-white/20 border border-white/10 text-white shadow-lg text-xs px-4 h-9"
                data-testid="button-create-card"
              >
                <Plus className="w-3.5 h-3.5 mr-1.5" /> New Card
              </Button>
            ) : (
              <span className="text-xs text-white/40 flex items-center gap-1.5 bg-white/5 px-3 py-1.5 rounded-full">
                <Lock className="w-3 h-3" /> KYC needed
              </span>
            )}
          </div>

          {/* Balance display */}
          {!isLoading && safeCards.length > 0 && (() => {
            const ngnTotal = safeCards.filter((c) => c.currency === "NGN").reduce((s, c) => s + parseFloat(c.balance || "0"), 0);
            const usdTotal = safeCards.filter((c) => c.currency === "USD").reduce((s, c) => s + parseFloat(c.balance || "0"), 0);
            return (
              <div className="relative">
                <p className="text-white/40 text-micro uppercase tracking-[0.15em] font-medium mb-1.5">Portfolio Value</p>
                <div className="flex items-end gap-6">
                  <div>
                    <p className="text-3xl font-bold text-white leading-none">₦{ngnTotal.toLocaleString()}</p>
                    <p className="text-white/30 text-micro mt-1 uppercase tracking-wide">Nigerian Naira</p>
                  </div>
                  <div className="border-l border-white/10 pl-6">
                    <p className="text-xl font-semibold text-white/90 leading-none">${usdTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
                    <p className="text-white/30 text-micro mt-1 uppercase tracking-wide">US Dollar</p>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Card stats pills */}
          {!isLoading && safeCards.length > 0 && (
            <div className="relative flex items-center gap-2 mt-5">
              <div className="flex items-center gap-1.5 bg-white/[0.07] border border-white/10 rounded-full px-3 py-1.5">
                <CreditCard className="w-3 h-3 text-white/50" />
                <span className="text-caption text-white/70 font-medium">{safeCards.length} card{safeCards.length > 1 ? "s" : ""}</span>
              </div>
              {activeCount > 0 && (
                <div className="flex items-center gap-1.5 bg-success/10 border border-success/20 rounded-full px-3 py-1.5">
                  <CheckCircle2 className="w-3 h-3 text-success" />
                  <span className="text-caption text-success font-medium">{activeCount} active</span>
                </div>
              )}
              {frozenCount > 0 && (
                <div className="flex items-center gap-1.5 bg-info/10 border border-info/20 rounded-full px-3 py-1.5">
                  <Snowflake className="w-3 h-3 text-info" />
                  <span className="text-caption text-info font-medium">{frozenCount} frozen</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* ── Quick Actions ── */}
        {!isLoading && safeCards.length > 0 && canCreate && (
          <div className="flex items-center gap-3 mb-6 px-1">
            <button
              onClick={() => setView({ screen: "create" })}
              className="flex flex-col items-center gap-1.5 flex-1 py-3 rounded-2xl bg-card border border-border/60 hover:border-primary/30 hover:bg-primary/5 transition-all duration-200"
            >
              <div className="w-9 h-9 rounded-xl bg-primary/10 flex items-center justify-center">
                <Plus className="w-4 h-4 text-primary" />
              </div>
              <span className="text-caption font-medium text-muted-foreground">Create</span>
            </button>
            <button
              onClick={() => {
                if (safeCards[activeCardIdx]) setView({ screen: "detail", card: safeCards[activeCardIdx] });
              }}
              className="flex flex-col items-center gap-1.5 flex-1 py-3 rounded-2xl bg-card border border-border/60 hover:border-primary/30 hover:bg-primary/5 transition-all duration-200"
            >
              <div className="w-9 h-9 rounded-xl bg-success/10 flex items-center justify-center">
                <ArrowDownLeft className="w-4 h-4 text-success" />
              </div>
              <span className="text-caption font-medium text-muted-foreground">Fund</span>
            </button>
            <button
              onClick={() => {
                if (safeCards[activeCardIdx]) setView({ screen: "detail", card: safeCards[activeCardIdx] });
              }}
              className="flex flex-col items-center gap-1.5 flex-1 py-3 rounded-2xl bg-card border border-border/60 hover:border-primary/30 hover:bg-primary/5 transition-all duration-200"
            >
              <div className="w-9 h-9 rounded-xl bg-info/10 flex items-center justify-center">
                <Snowflake className="w-4 h-4 text-info" />
              </div>
              <span className="text-caption font-medium text-muted-foreground">Freeze</span>
            </button>
            <button
              onClick={() => {
                if (safeCards[activeCardIdx]) setView({ screen: "detail", card: safeCards[activeCardIdx] });
              }}
              className="flex flex-col items-center gap-1.5 flex-1 py-3 rounded-2xl bg-card border border-border/60 hover:border-primary/30 hover:bg-primary/5 transition-all duration-200"
            >
              <div className="w-9 h-9 rounded-xl bg-warning/10 flex items-center justify-center">
                <Settings className="w-4 h-4 text-warning" />
              </div>
              <span className="text-caption font-medium text-muted-foreground">Manage</span>
            </button>
          </div>
        )}

        {/* ── KYC Warning ── */}
        {!canCreate && (
          <div className="flex gap-2.5 p-4 rounded-2xl bg-warning-surface border border-warning/20 mb-6 mx-1">
            <ShieldCheck className="w-4 h-4 text-warning shrink-0 mt-0.5" />
            <p className="text-xs text-warning leading-relaxed">
              Complete your BVN verification to create virtual cards.{" "}
              {/* wouter Link, not a raw anchor: a bare href reloaded the whole
                  SPA and threw away the customer's session state. */}
              <Link href="/kyc" className="underline font-semibold">Verify now →</Link>
            </p>
          </div>
        )}

        {/* ── Card Content ── */}
        {isLoading ? (
          <div className="space-y-4 px-1">
            <Skeleton className="rounded-2xl h-12 w-full" />
            <Skeleton className="rounded-2xl aspect-[1.586/1] w-full" />
            <Skeleton className="rounded-2xl h-20 w-full" />
          </div>
        ) : safeCards.length === 0 ? (
          /* ── Premium Empty State ── */
          <div className="mx-1 rounded-3xl border border-dashed border-border/80 bg-card p-10 flex flex-col items-center text-center gap-5">
            <div className="relative">
              <div className="w-20 h-20 rounded-3xl bg-primary-surface flex items-center justify-center shadow-lg">
                <CreditCard className="w-9 h-9 text-primary" />
              </div>
              <div className="absolute -right-1 -bottom-1 w-6 h-6 rounded-full bg-success/20 flex items-center justify-center">
                <Plus className="w-3 h-3 text-success" />
              </div>
            </div>
            <div>
              <p className="font-bold text-lg">Get your first card</p>
              <p className="text-xs text-muted-foreground mt-2 max-w-[18rem] leading-relaxed">
                Create a premium USD or NGN virtual card for secure online shopping, subscriptions, and international payments.
              </p>
            </div>
            <div className="flex items-center gap-4 text-micro text-muted-foreground/70 mt-1">
              <span className="flex items-center gap-1"><Globe className="w-3 h-3" /> International</span>
              <span className="flex items-center gap-1"><ShieldCheck className="w-3 h-3" /> Secure</span>
              <span className="flex items-center gap-1"><Wifi className="w-3 h-3" /> Instant</span>
            </div>
            {canCreate && (
              <Button
                onClick={() => setView({ screen: "create" })}
                className="rounded-full mt-2 px-6 h-11 shadow-lg"
                data-testid="button-create-first-card"
              >
                <Plus className="w-4 h-4 mr-2" /> Create your first card
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-5 px-1">
            {/* ── Enhanced Card Carousel ── */}
            <div>
              <div
                ref={carouselRef}
                className="flex overflow-x-auto snap-x snap-mandatory scrollbar-hide gap-0"
                style={{ scrollbarWidth: "none" } as React.CSSProperties}
                onScroll={handleCarouselScroll}
              >
                {safeCards.map((card) => (
                  <div
                    key={card.id}
                    className="snap-start shrink-0 w-full"
                    data-testid={`card-slide-${card.id}`}
                  >
                    <div
                      className="cursor-pointer group transition-transform duration-200 hover:scale-[1.01]"
                      onClick={() => setView({ screen: "detail", card })}
                    >
                      <div className="rounded-2xl shadow-xl shadow-black/10 dark:shadow-black/40 dark:ring-1 dark:ring-white/[0.06] overflow-hidden">
                        <CardVisual card={card} showDetails={false} />
                      </div>
                      {/* Card info row below */}
                      <div className="mt-4 flex items-center justify-between px-0.5">
                        <div>
                          <div className="flex items-center gap-2">
                            <p className="font-semibold text-sm">{card.cardType} Card</p>
                            <CurrencyBadge currency={card.currency} />
                          </div>
                          <p className="text-xs text-muted-foreground font-mono mt-0.5">{card.maskedNumber || "\u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022"}</p>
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

              {/*
                Carousel dot indicators.
                Previously `bg-primary` (Pulse Coral) for the active dot — the
                exact hue one of the two card colourways now uses, so the active
                dot visually merged into a coral card sitting right above it and
                nearly vanished. These indicators are page chrome, not brand
                identity, so they deliberately step outside the one-hue rule:
                a warm gold that exists nowhere in either card colourway
                (graphite black or coral/espresso) and reads clearly against
                both the dark and light page canvas.
              */}
              {safeCards.length > 1 && (
                <div className="flex justify-center gap-1.5 pt-3">
                  {safeCards.map((_, i) => (
                    <button
                      key={i}
                      onClick={() => scrollToCard(i)}
                      className={`rounded-full transition-all duration-300 ${i === activeCardIdx ? "w-6 h-2 shadow-sm" : "w-2 h-2 hover:opacity-70"}`}
                      style={{
                        backgroundColor: i === activeCardIdx ? "#F0B429" : "rgba(150,150,150,0.35)",
                      }}
                      data-testid={`card-dot-${i}`}
                    />
                  ))}
                </div>
              )}
            </div>

            {/*
              ── Previous cards ──
              Terminated cards, kept out of the active carousel. They are shown as
              flat rows, never as usable card art, and offer no payment actions —
              only history and "remove from list" (archive). The record itself is
              retained server-side for reconciliation and disputes.
            */}
            {terminatedCards.length > 0 && (
              <section className="space-y-2" data-testid="section-previous-cards">
                <div className="flex items-center justify-between px-1">
                  <h2 className="text-overline text-muted-foreground">Previous cards</h2>
                  <span className="text-caption text-muted-foreground">{terminatedCards.length}</span>
                </div>
                <div className="rounded-2xl border border-border bg-card divide-y divide-border overflow-hidden">
                  {terminatedCards.map((card) => (
                    <div
                      key={card.id}
                      className="flex items-center gap-3 px-4 py-3.5"
                      data-testid={`terminated-card-${card.id}`}
                    >
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                        <CreditCard className="h-4 w-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <p className="text-body-strong text-foreground truncate">
                            {card.cardType} {card.currency}
                          </p>
                          <StatusBadge status={card.status} />
                        </div>
                        <p className="mt-0.5 font-mono text-caption text-muted-foreground truncate">
                          {card.maskedNumber || "•••• •••• •••• ••••"}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setView({ screen: "detail", card })}
                          data-testid={`button-view-terminated-${card.id}`}
                        >
                          <History className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={archiveMutation.isPending}
                          onClick={() => archiveMutation.mutate(card.cardId)}
                          data-testid={`button-archive-${card.id}`}
                        >
                          <Archive className="mr-1.5 h-4 w-4" />
                          Remove
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
                <p className="px-1 text-caption text-muted-foreground">
                  Removing a card only hides it here. Its transactions stay on record for disputes and statements.
                </p>
              </section>
            )}

            {/* ── Security Badge ── */}
            <div className="flex items-center gap-3 p-3.5 rounded-2xl bg-success/5 border border-success/10">
              <div className="w-8 h-8 rounded-xl bg-success/10 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-4 h-4 text-success" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-xs font-semibold text-foreground">Cards Protected</p>
                <p className="text-micro text-muted-foreground mt-0.5">Your cards are secured with PIN, 3D Secure, and real-time fraud monitoring.</p>
              </div>
              <CheckCircle2 className="w-4 h-4 text-success shrink-0" />
            </div>

            {/* ── Tap to manage hint ── */}
            <div className="text-center pt-1">
              <p className="text-caption text-muted-foreground/60 flex items-center justify-center gap-1.5">
                <ChevronRight className="w-3 h-3" /> Tap a card to fund, manage, or view details
              </p>
            </div>
          </div>
        )}
      </div>
    </Layout>
  );
}
