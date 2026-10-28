import { useEffect, useState, useRef } from "react";
import { Link, useLocation } from "wouter";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { CurrencyInput } from "@/components/CurrencyInput";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, API_BASE, newIdempotencyKey } from "@/lib/queryClient";
import {
  isCardIssuanceProjection,
  isReviewIssuanceStatus,
  isTerminalIssuanceStatus,
  issuanceCustomerMessage,
  issuancePollInterval,
  loadActiveCardIssuance,
  saveActiveCardIssuance,
  clearActiveCardIssuance,
  type CardIssuanceStatus,
  type CardIssuanceProjection,
} from "@/lib/cardIssuance";
import { PinConfirmSheet } from "@/components/PinConfirmSheet";
import { WebauthnStepUpChrome } from "@/components/WebauthnStepUpChrome";
import { useAuth } from "@/hooks/use-auth";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { formatDate } from "@/lib/formatDate";
import { toUserMessage } from "@/lib/errors";
import {
  CreditCard, Plus, Loader2, Snowflake,
  Eye, EyeOff, ArrowDownLeft, ArrowUpRight,
  ChevronRight, Settings, Bell, BellOff, HelpCircle, Wifi,
  X, Lock, ShieldCheck, CheckCircle2, Link2, ShieldOff, Calendar, RefreshCw,
  History, Trash2, AlertTriangle, Globe, ShoppingBag, DollarSign, KeyRound, Smartphone, WifiOff,
  Archive, ArrowLeft, AlertCircle, Copy, Check, MapPin,
} from "lucide-react";
import { describePinWeakness } from "@workspace/pin-policy";
import { PulsePayMark } from "@/components/brand/PulsePayMark";

export interface VirtualCard {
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
  /**
   * The customer-facing state, derived by the server from status + freezeReason + nsfDay.
   *
   * ACTIVE | FROZEN_BY_CUSTOMER | MAINTENANCE_DUE | FROZEN_BY_PULSEPAY | TERMINATED.
   * Prefer this over `status` for anything a customer reads — see `StatusBadge`.
   */
  state?: "ACTIVE" | "FROZEN_BY_CUSTOMER" | "MAINTENANCE_DUE" | "FROZEN_BY_PULSEPAY" | "TERMINATED";
  /** Short label for the badge. One wording, shared with mobile. */
  stateLabel?: string;
  /** Whether the customer may lift this freeze themselves. False for a PulsePay hold. */
  canUnfreeze?: boolean;
  /** Why it is frozen and what clears it. Null unless PulsePay froze it. */
  freezeMessage?: string | null;
  alertsEnabled: boolean;
  createdAt?: string;
  // Card security controls
  /**
   * Whether a card PIN is set. Derived by `toSafeCard`, which deletes the hash.
   *
   * Was declared as `cardPinHash` — a field the server strips before responding —
   * so every screen asking "does this card have a PIN?" was told no, permanently.
   */
  hasCardPin?: boolean;
  /**
   * Whether the card's ISSUER holds a PIN — i.e. whether a terminal would ever ask for one.
   *
   * Derived by the server in `toSafeCard`. False for USD cards: Swerv have confirmed there is
   * no PIN-management API for USD Visa/Mastercard virtual cards and that they are intended
   * for online, card-not-present use.
   */
  issuerHoldsPin?: boolean;
  /**
   * Whether this card's issuer can list and revoke merchant billing access.
   *
   * False for a Swerv-issued card — Swerv has no merchant-token API — so the Connected
   * Subscriptions row is hidden rather than opening a screen that can only error. Read as
   * `=== false`, never truthily: an older server omits the field.
   */
  supportsMerchantTokens?: boolean;
  /**
   * Whether this card may be added to Apple Pay / Google Pay. Server-derived in `toSafeCard`:
   * true only for USD Visa/Mastercard, which the issuer has confirmed are network-tokenised;
   * NGN Verve is not. Adding a card to a phone wallet is a phone action, so on web this only
   * drives a pointer to the mobile app — the guidance itself lives in the app.
   */
  tapToPayEligible?: boolean;
  onlinePaymentsEnabled?: boolean;
  contactlessEnabled?: boolean;
  spendingLimitUsd?: string | null;
  cardPinAttempts?: number;
  issuanceId?: string;
  issuanceStatus?: CardIssuanceStatus;
  issuanceOperatorActionRequired?: boolean;
  issuanceMessage?: string | null;
}

function CurrencyBadge({ currency }: { currency: string }) {
  const isUsd = currency === "USD";
  return (
    <span className={`text-micro font-bold px-2 py-0.5 rounded-full ${isUsd ? "bg-info-surface text-info" : "bg-muted text-muted-foreground"}`}>
      {currency}
    </span>
  );
}

/**
 * The card's state badge.
 *
 * Reads the SERVER's derived `state` and `stateLabel`, not the raw `status`. `status` cannot
 * distinguish a freeze the customer applied from one PulsePay imposed for unpaid fees or
 * suspected fraud, and it renders storage vocabulary — a card mid-transition displayed the
 * literal string `freeze_pending`. The mapping lives in `api-server/src/cards/status.ts` so
 * that web and mobile cannot drift into disagreeing about what a frozen card means.
 *
 * `status` is still accepted as a fallback for a card cached before the fields existed.
 */
function StatusBadge({ card }: { card: { status: string; state?: string; stateLabel?: string } }) {
  const map: Record<string, string> = {
    ACTIVE: "bg-success-surface text-success",
    FROZEN_BY_CUSTOMER: "bg-muted text-muted-foreground",
    FROZEN_BY_PULSEPAY: "bg-warning-surface text-warning",
    MAINTENANCE_DUE: "bg-warning-surface text-warning",
    TERMINATED: "bg-destructive-surface text-destructive",
  };
  const state = card.state ?? "";
  const label = card.stateLabel ?? card.status.replace(/_/g, " ");
  return (
    <span className={`text-micro font-bold px-2.5 py-1 rounded-full uppercase tracking-wide ${map[state] || "bg-muted text-muted-foreground"}`}>
      {label}
    </span>
  );
}

/**
 * The Mastercard symbol: two interlocking circles.
 *
 * ## What was wrong, and it is the same defect the mobile card had
 *
 * The previous version drew both circles at 95% opacity and let them overlap, so the
 * intersection was a translucent blend whose colour depended on the gradient behind
 * it — and on a card whose background is a gradient, that means the mark changed
 * colour across its own width.
 *
 * In the real symbol the intersection is its OWN shape in a third colour, `#FF5F00`,
 * and the interlock is what makes the mark read as Mastercard rather than as two
 * coincidental discs. Both circles are now fully opaque with the lens drawn on top.
 *
 * The spacing was also wrong. Centres were `size - 0.28·size = 0.72·size` apart,
 * which gives a 1.72:1 mark and a lens only 28% of a diameter wide. Rendered side by
 * side in a browser against 0.62 and 0.55, only **0.55** — the official 1.55:1
 * proportion, 45% lens — reads as the real thing. Identical geometry to
 * `CardItem.tsx` on mobile, so the two apps cannot drift.
 */
function MastercardLogo({ size = 30 }: { size?: number }) {
  const r = size / 2;
  const gap = size * 0.55;
  const width = gap + size;
  const lensId = `mc-lens-${size}`;
  return (
    <div className="flex flex-col items-center">
      <svg width={width} height={size} viewBox={`0 0 ${width} ${size}`} aria-hidden="true">
        <defs>
          {/* The lens is the left circle clipped by the right one, so it is the exact
              intersection at any size rather than a hand-drawn approximation. */}
          <clipPath id={lensId}>
            <circle cx={r + gap} cy={r} r={r} />
          </clipPath>
        </defs>
        <circle cx={r} cy={r} r={r} fill="#EB001B" />
        <circle cx={r + gap} cy={r} r={r} fill="#F79E1B" />
        <circle cx={r} cy={r} r={r} fill="#FF5F00" clipPath={`url(#${lensId})`} />
      </svg>
      <span
        className="text-white/85 font-semibold"
        // Floored at 6px: at size·0.2 a 30px symbol gave a ~6px wordmark, and below
        // that it renders as a grey smudge rather than a word, which is worse than
        // omitting it.
        style={{ fontSize: Math.max(6, size * 0.22), letterSpacing: "0.01em", marginTop: 2 }}
      >
        mastercard
      </span>
    </div>
  );
}

/**
 * The Visa wordmark.
 *
 * ## Why this did not exist
 *
 * `NetworkLogo` handled exactly one network — Mastercard — and rendered everything
 * else as the literal string in `card_type`. Since `virtual_cards.card_type`
 * **defaults to `'VISA'`**, that was the common case: the majority of cards showed
 * the word "VISA" set in the app's UI font, in the corner where the network's mark
 * belongs.
 *
 * Vector paths on a 132×44 grid, obliqued the way the logotype is, with the two
 * features that make it read as Visa rather than as italic text: the `A` has **no
 * crossbar**, and terminals are cut square. `fillRule="evenodd"` on the `A` so its
 * counter is punched out — under the default nonzero rule the hole only appears if
 * the inner contour happens to wind the opposite way, which is a silent dependency
 * on the order the points were typed.
 *
 * The viewBox is cropped to `8 3 124 40` rather than left at `0 0 132 44`: the ink
 * starts at x=10 and ends at x=132, so the untrimmed box carries blank space on the
 * left and none on the right, which pushed the mark visibly off-centre in its slot.
 *
 * Byte-identical geometry to `CardItem.tsx`, and rendered in a browser to check the
 * letterforms rather than committed on faith.
 *
 * NOTE ON ARTWORK: a faithful vector reconstruction, not the licensed file. Visa
 * distribute approved SVGs through their brand portal and those should replace this
 * before a store release; the geometry is right, only provenance differs.
 */
/**
 * The Visa wordmark, as a single filled path.
 *
 * Source: `aaronfagan/svg-credit-card-payment-icons`, `flat/visa.svg`, Apache-2.0 — the
 * white wordmark path from its 780×500 plate, so the caller supplies the colour.
 *
 * This replaces four paths I plotted by hand on a 132×44 grid. Rendered next to the
 * Mastercard symbol that reconstruction was visibly the weaker mark — the `S` thinned
 * through its lower bowl and the `A`'s counter was the wrong shape — which is what
 * "look how clean Mastercard is" was pointing at. Real artwork instead of my beziers.
 *
 * Kept byte-identical to the mobile copy in `components/CardItem.tsx`; `cardParity`
 * exists precisely so the two apps cannot drift on the card face.
 */
const VISA_WORDMARK_PATH =
  "M489.823 143.111C442.988 143.111 401.134 167.393 401.134 212.256C401.134 263.706 " +
  "475.364 267.259 475.364 293.106C475.364 303.989 462.895 313.731 441.6 313.731C411.377 " +
  "313.731 388.789 300.119 388.789 300.119L379.123 345.391C379.123 345.391 405.145 " +
  "356.889 439.692 356.889C490.898 356.889 531.19 331.415 531.19 285.784C531.19 231.419 " +
  "456.652 227.971 456.652 203.981C456.652 195.455 466.887 186.114 488.122 186.114C512.081 " +
  "186.114 531.628 196.014 531.628 196.014L541.087 152.289C541.087 152.289 519.818 143.111 " +
  "489.823 143.111ZM61.3294 146.411L60.1953 153.011C60.1953 153.011 79.8988 156.618 " +
  "97.645 163.814C120.495 172.064 122.122 176.868 125.971 191.786L167.905 353.486H224.118" +
  "L310.719 146.411H254.635L198.989 287.202L176.282 167.861C174.199 154.203 163.651 " +
  "146.411 150.74 146.411H61.3294ZM333.271 146.411L289.275 353.486H342.756L386.598 " +
  "146.411H333.271ZM631.554 146.411C618.658 146.411 611.825 153.318 606.811 165.386L528.458 " +
  "353.486H584.542L595.393 322.136H663.72L670.318 353.486H719.805L676.633 146.411H631.554Z" +
  "M638.848 202.356L655.473 280.061H610.935L638.848 202.356Z";

function VisaLogo({ width = 48, color = "#FFFFFF" }: { width?: number; color?: string }) {
  /*
   * `color` because this mark appears on two opposite backgrounds. On a card face it sits on
   * graphite or coral, so white stays the default; on the create picker it sits on a dark
   * swatch. Visa's guidance permits a single-colour reversed or positive treatment.
   *
   * `viewBox="60 143 660 214"` crops the source plate to the ink — the wordmark occupies
   * x 60.2→719.8, y 143.1→356.9 — so the mark is not rendered tiny inside mostly-background.
   */
  const height = (width * 214) / 660;
  return (
    <svg width={width} height={height} viewBox="60 143 660 214" fill="none" aria-hidden="true">
      {/*
        evenodd: the `A`'s counter is a subpath of the same `d`, and under the default
        nonzero rule the hole only appears if it happens to wind the opposite way to the
        outer contour. That is a silent dependency on the source's point order.
      */}
      <path d={VISA_WORDMARK_PATH} fill={color} fillRule="evenodd" />
    </svg>
  );
}

/**
 * The Verve lockup: navy panel, red disc, white "Verve".
 *
 * Every naira card is a Verve card, and until now every one of them showed the word
 * VERVE set in the app's UI font where a customer looks for a scheme mark — the text
 * fallback in `NetworkLogo`, which was described as a fallback but was in practice the
 * branch the default product always took.
 *
 * Proportions and colours were measured off the reference artwork on Verve
 * International's Wikipedia article by decoding the PNG and reading the actual pixel
 * bounds: panel 2038×795 (2.564:1), navy `#00425F`, disc `#EE312A` centred at 22.8% of
 * the width and 47.8% of the height with radius 36.7% of the height, wordmark starting
 * at 11.5% of the width. Expressed as fractions of `height` so one number scales it.
 *
 * The wordmark is TYPE rather than paths, for the reason the Visa mark above just
 * learned: hand-plotting glyphs gets the silhouette and misses the fit. The distinctive
 * part of this lockup is the navy-panel-and-red-disc construction, not the shape of the
 * `e`.
 *
 * NOTE ON ARTWORK: a faithful reconstruction with exact brand colours, not Interswitch's
 * licensed file — swap that in before a store release. The reference is CC BY-SA and is
 * deliberately not bundled; it was a ruler, not an asset.
 */
function VerveLogo({ height = 26 }: { height?: number }) {
  const width = height * 2.564;
  const discR = height * 0.3673;
  return (
    <div
      className="relative overflow-hidden shrink-0"
      style={{ width, height, backgroundColor: "#00425F", borderRadius: height * 0.06 }}
      aria-hidden="true"
    >
      <div
        className="absolute rounded-full"
        style={{
          left: width * 0.2282 - discR,
          top: height * 0.478 - discR,
          width: discR * 2,
          height: discR * 2,
          backgroundColor: "#EE312A",
        }}
      />
      <div
        className="absolute inset-0 flex items-center"
        style={{
          paddingLeft: width * 0.115,
          fontWeight: 800,
          color: "#FFFFFF",
          fontSize: height * 0.7,
          letterSpacing: -height * 0.02,
          lineHeight: 1,
        }}
      >
        Verve
      </div>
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
/**
 * A merchant's mark in the card ledger.
 *
 * The coloured tile with initials is ALWAYS painted and the logo composites over it —
 * the same contract `MerchantMark` uses on mobile and `ProviderMark` uses for billers.
 * Rendering the initials only after a failure would leave an empty square for the
 * duration of every image decode.
 *
 * No `Referer` header is needed here, unlike React Native: a browser sends one, and
 * the logo CDN requires it. That difference is why the mobile component has to set it
 * explicitly and this one does not.
 */
function MerchantLogo({
  merchant,
  title,
}: {
  merchant: { label: string; logoUrl?: string | null; mark?: string | null; bg?: string | null; fg?: string | null };
  title: string;
}) {
  const [failed, setFailed] = useState(false);
  const bg = merchant.bg && merchant.bg.startsWith("#") ? merchant.bg : "#44506B";
  const fg = merchant.fg && merchant.fg.startsWith("#") ? merchant.fg : "#FFFFFF";
  const mark =
    merchant.mark?.trim() ||
    title
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w.replace(/[^a-z0-9]/gi, "").charAt(0))
      .join("")
      .toUpperCase() ||
    "?";
  // https only: an http:// image is blocked as mixed content on an https page, which
  // would render as a broken square rather than falling back cleanly.
  const url = merchant.logoUrl && merchant.logoUrl.startsWith("https://") ? merchant.logoUrl : null;

  return (
    <div
      className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0 relative overflow-hidden"
      style={{ backgroundColor: bg }}
    >
      <span className="text-micro font-bold" style={{ color: fg }}>
        {mark}
      </span>
      {url && !failed && (
        <img
          src={url}
          alt=""
          aria-hidden="true"
          className="absolute inset-0 w-full h-full object-contain p-[3px]"
          onError={() => setFailed(true)}
          loading="lazy"
        />
      )}
    </div>
  );
}

function NetworkLogo({ cardType }: { cardType: string }) {
  const network = (cardType || "").trim().toUpperCase();
  /*
   * Sized so all three marks carry comparable visual weight — the substance of the
   * report, not a detail of it. Three cards in one list must not read as one finished
   * product and two drafts.
   *
   *   Mastercard  1.55 × 24         ≈ 37 × 24, plus the wordmark beneath  ≈ 37 × 32
   *   Visa        48 wide, 660:214  ≈ 48 × 16
   *   Verve       26 tall, 2.564:1  ≈ 67 × 26
   *
   * Visa went from 38 to 48: the marks had been WIDTH-matched, and width is the wrong
   * axis when one is a two-line stack and the other a single line of type. A 12px-tall
   * wordmark next to a 32px symbol reads as half the brand.
   */
  if (network === "MASTERCARD") return <MastercardLogo size={24} />;
  if (network === "VISA") return <VisaLogo width={48} />;
  if (network === "VERVE") return <VerveLogo height={26} />;
  return (
    <span
      className="text-white/85 font-bold tracking-[0.1em]"
      style={{ fontSize: 10, textShadow: "0 1px 3px rgba(0,0,0,0.5)" }}
    >
      {network || "CARD"}
    </span>
  );
}

/**
 * The billing address registered to the card, with copy buttons.
 *
 * The postal code is repeated on its own row deliberately: a great many checkouts
 * (Apple, Google, Netflix) ask for the ZIP alone, and picking it out of a one-line
 * address by hand is where customers make the mistake that gets them declined.
 *
 * `navigator.clipboard` is absent on insecure origins and in older browsers, so the
 * copy button degrades to a no-op and the text stays selectable — the address is
 * rendered as real text, never only as a clipboard payload.
 */
function CopyableRow({ label, value, testId }: { label: string; value: string; testId: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard access. The value is on screen and selectable.
    }
  };

  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="text-xs text-muted-foreground mb-0.5">{label}</p>
        <p className="text-sm text-foreground break-words" data-testid={testId}>
          {value}
        </p>
      </div>
      <button
        onClick={copy}
        className="shrink-0 text-muted-foreground hover:text-foreground p-1"
        aria-label={copied ? `${label} copied` : `Copy ${label}`}
        data-testid={`${testId}-copy`}
      >
        {copied ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
      </button>
    </div>
  );
}

function BillingAddressPanel({ line, postalCode }: { line: string; postalCode: string }) {
  return (
    <div
      className="rounded-2xl border border-border/60 bg-card px-5 py-4 shadow-sm space-y-3"
      data-testid="card-billing-address"
    >
      <div className="flex items-center gap-2">
        <MapPin className="w-4 h-4 text-muted-foreground" />
        <p className="text-sm font-medium text-foreground">Billing address for dollar payments</p>
      </div>
      <CopyableRow label="Address" value={line} testId="billing-address-line" />
      <CopyableRow label="Postal Code (ZIP)" value={postalCode} testId="billing-address-zip" />
    </div>
  );
}

export function CardVisual({ card, showDetails, revealedCard }: {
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
  /*
   * ── THE TWO FINISHES, kept identical to mobile's CardItem.tsx ────────────────
   *
   * Both are the SAME five-stop recipe, one tinted, which is what makes the pair read
   * as one product in two metals rather than two different cards.
   *
   * `coralBg` was the brand's UI accent at full saturation (#F0563A) used as a card
   * finish: it read flat and printed rather than premium, and it fought the coral app
   * chrome around it. It is now a deep oxblood — dark enough that white type and the
   * metallic chip carry the contrast, saturated enough to still be unmistakably red.
   *
   * `graphiteBg` is warmed slightly off neutral for the same reason: a pure grey ramp
   * reads as plastic, a hint of blue-black reads as anodised metal.
   *
   * These hexes MUST match `GRAPHITE_STOPS` / `BURGUNDY_STOPS` in
   * pulsepay-mobile/components/CardItem.tsx — the same account's card should not look
   * like two products depending on which app it is opened in.
   */
  const coralBg =
    "radial-gradient(circle at 85% 92%, rgba(0,0,0,0.28), transparent 45%), " +
    "linear-gradient(150deg, #7E1F2A 0%, #5E1520 28%, #3D0C15 56%, #4A1019 80%, #651822 100%)";
  const graphiteBg =
    "radial-gradient(circle at 15% 8%, rgba(255,255,255,0.05), transparent 40%), " +
    "linear-gradient(160deg, #26262B 0%, #131316 28%, #08080A 56%, #101013 80%, #1C1C21 100%)";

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
  /*
   * NGN takes the tinted (burgundy) face, USD takes the graphite. Settled: the dollar
   * card is the dark metal one, the naira card is the oxblood one. Mirrors
   * `getCardTheme` in mobile's CardItem.tsx, which carries the same note.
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
            ) : card.issuanceOperatorActionRequired ? (
              <>
                <AlertTriangle className="w-6 h-6 opacity-90" />
                <span className="text-xs font-bold tracking-[0.08em] uppercase opacity-90">Support review</span>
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
                {/*
                  "USD CARD" / "NGN CARD", not "USD · Virtual".
                  The section this card lives in is already called Virtual Cards, so
                  the word spent characters restating context instead of naming the
                  thing that actually distinguishes one card from another — its
                  currency. The mobile app prints the identical string.
                */}
                {card.currency} Card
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
/*
 * The blanket card-access PIN gate has been DELETED.
 *
 * It rendered instead of the whole Cards page whenever the customer had a PIN,
 * demanding one before anything was on screen. That was both too strict and worth
 * nothing:
 *
 *   • Too strict — somebody who only wanted to check a card balance had to
 *     authorise "access to your cards", which is not an action. A PIN prompt that
 *     names no action is how people learn to type their PIN whenever a screen asks,
 *     which is precisely the habit phishing relies on.
 *   • Worth nothing — it was a branch in JavaScript shipped to the browser.
 *     Anyone who actually wanted the card credentials could call
 *     `/api/cards/:cardId/reveal` directly with a session cookie and never meet it.
 *
 * Both endpoints that warrant a PIN — fund (a debit) and reveal (which hands out a
 * spendable PAN and CVV) — now enforce it on the SERVER, and `PinConfirmSheet`
 * collects it at the moment of the action while naming what it authorises.
 */

/**
 * The card-section PIN screen.
 *
 * Names what it is protecting rather than demanding authorisation for "access" — see the long
 * note at the call site for why that distinction is the whole design.
 *
 * The PIN is checked by the server, so a wrong entry costs one of four attempts. That is why
 * the server's own message is shown verbatim: it carries the remaining count and, on the
 * fourth failure, the 24-hour money-out lock.
 */
function CardSectionPinGate({ onUnlock }: { onUnlock: () => void }) {
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    if (pin.length !== 4) return;
    setBusy(true);
    setError("");
    try {
      const res = await apiRequest("POST", "/api/pin/verify", { pin });
      const data = await res.json().catch(() => ({}));
      if (data?.valid) {
        onUnlock();
        return;
      }
      /*
       * `noPinSet` means the profile said there was a PIN and the server says there is not —
       * a stale cache, usually after it was cleared elsewhere. Open the section: there is
       * nothing to ask for, and this screen is not what protects the card data.
       */
      if (data?.noPinSet) {
        onUnlock();
        return;
      }
      if (data?.locked) {
        setError(
          "Too many incorrect attempts. Your PIN is locked for 24 hours — card details stay hidden until then.",
        );
      } else if (typeof data?.attemptsLeft === "number") {
        setError(`Incorrect PIN. ${data.attemptsLeft} attempt${data.attemptsLeft === 1 ? "" : "s"} left.`);
      } else {
        setError(data?.error || "Incorrect transaction PIN.");
      }
      setPin("");
    } catch (e) {
      setError(toUserMessage(e, "card"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="max-w-sm mx-auto pt-10 space-y-5" data-testid="card-section-pin-gate">
      <div className="flex flex-col items-center text-center space-y-2">
        <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center">
          <Lock className="w-5 h-5 text-primary" />
        </div>
        <h2 className="text-lg font-bold">Your cards are protected</h2>
        <p className="text-sm text-muted-foreground leading-relaxed">
          Enter your transaction PIN to see your card numbers, balances and spending controls.
        </p>
      </div>
      <input
        type="password"
        inputMode="numeric"
        maxLength={4}
        autoFocus
        value={pin}
        onChange={(e) => {
          setPin(e.target.value.replace(/\D/g, "").slice(0, 4));
          setError("");
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") void submit();
        }}
        placeholder="••••"
        className="w-full h-12 rounded-xl border border-border bg-background px-4 text-center tracking-[0.6em] font-mono focus:outline-none focus:ring-2 focus:ring-primary/40"
        data-testid="input-card-gate-pin"
      />
      {error && (
        <p className="text-xs text-destructive text-center" data-testid="text-card-gate-error">
          {error}
        </p>
      )}
      <Button
        className="w-full h-11"
        disabled={busy || pin.length !== 4}
        onClick={() => void submit()}
        data-testid="button-card-gate-unlock"
      >
        {busy && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
        Open my cards
      </Button>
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
              <p className="text-micro text-muted-foreground/70 mt-1">{n.createdAt ? formatDate(n.createdAt, "MMM d · h:mm a") : ""}</p>
            </div>
            {!n.isRead && <div className="w-2 h-2 rounded-full bg-primary shrink-0 mt-1.5" />}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * `GET /api/cards/issuance-quote` — what creating a card costs right now, with the rate.
 *
 * `amountUsd`, `baseRate` and `rateSource` are null for an NGN card, which is priced directly in
 * naira and therefore has no conversion and no rate. The UI must not invent one.
 */
interface IssuanceQuote {
  currency: "USD" | "NGN";
  amountNgn: number;
  priced: string;
  amountUsd: number | null;
  baseRate: number | null;
  rateSource: "operator" | "env" | "fallback" | null;
  quotedAt: string;
  expiresAt: string;
  expiresInSeconds: number;
}

export default function VirtualCards() {
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [view, setView] = useState<ViewState>({ screen: "list" });
  /**
   * The pending action awaiting a transaction PIN.
   *
   * ## Why a blanket gate was the wrong shape
   *
   * The whole cards section used to sit behind a PIN prompt, shown before anything
   * was on screen. That was simultaneously too strict and worth nothing:
   *
   *   • Too strict — a customer who only wanted to look at a balance had to
   *     authorise "access to your cards", which is not an action, so the PIN meant
   *     nothing at the moment they typed it. That is exactly how people learn to
   *     enter a PIN whenever a screen asks.
   *   • Worth nothing — it was a branch in JavaScript we hand to the browser.
   *     Anyone who actually wanted the card credentials could call
   *     `/api/cards/:id/reveal` directly with a session cookie and never meet it.
   *
   * The gate now lives on the SERVER, on the two endpoints that warrant it —
   * funding (a debit) and reveal (which hands out a spendable PAN and CVV). This
   * state holds whichever of those the customer has just asked for, so the prompt
   * can name the specific thing it is authorising and pass the PIN into the request
   * itself rather than into a separate check that proved nothing.
   */
  const [pinAction, setPinAction] = useState<
    | null
    | { kind: "fund"; card: VirtualCard; amountNgn: number; expectedUsd?: number; summary: string }
    | { kind: "reveal"; card: VirtualCard; summary: string }
    /*
     * Setting a card PIN needs the TRANSACTION PIN as authorisation — the server's
     * `checkPinForDebit(userId, transferPin)` on `/api/cards/:id/pin/set` is
     * unconditional. Web used to post only `{ pin }`, so setting a card PIN from
     * the browser failed every time with PIN_REQUIRED while the same action
     * succeeded on mobile, which sends both. `newPin` is the card PIN the customer
     * just chose and confirmed; the sheet collects the transaction PIN.
     */
    | { kind: "set-card-pin"; card: VirtualCard; newPin: string; summary: string }
    /*
     * Draining a card back to the wallet. `/api/cards/:id/withdraw` is now gated with
     * `requirePinForDebit(getUserId, "card_withdraw")`; it used to take the money on the
     * session cookie alone. A card withdrawal is a money movement with an FX leg and a
     * fee, and it is the action that produced reversal debt when an issuer clawed one
     * back — "it only goes to their own wallet" was never the whole story.
     */
    /*
     * `amount` + `currency`, not `amountUsd`.
     *
     * It was `amountUsd` for every card, including naira ones. The withdraw route derives the
     * unit from WHICH FIELD arrives (`amountUsd ?? amountNgn ?? amount`) and refuses a
     * mismatch, so a naira withdrawal from the web app declared dollars and came back
     * `CURRENCY_MISMATCH` — which this page does not special-case, so it surfaced as a bare
     * "Failed". Web NGN withdrawal could not succeed at all.
     */
    | { kind: "withdraw"; card: VirtualCard; amount: number; currency: "USD" | "NGN"; summary: string }
  >(null);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  /*
   * `billingAddress` is the US address our issuer holds for the DOLLAR card programme — one
   * address for the whole programme, not one per card, and not the customer's own. Foreign
   * merchants AVS-check the checkout form against it, so a customer who is never shown it
   * enters their home address and is declined.
   *
   * Absent whenever the issuer supplied no usable one, and now also absent for every naira
   * card: the reveal route withholds it for NGN because a domestic card meets no AVS check,
   * and this panel was previously telling Verve holders their payments depended on a Wyoming
   * address. Never partially filled.
   */
  const [revealedCard, setRevealedCard] = useState<{
    fullCardNumber: string;
    cvv: string;
    billingAddress?: {
      street: string;
      postalCode: string;
      city?: string;
      state?: string;
      country?: string;
    };
    billingAddressLine?: string;
  } | null>(null);
  const [revealLoading, setRevealLoading] = useState(false);
  const [fundAmt, setFundAmt] = useState("");
  const [withdrawAmt, setWithdrawAmt] = useState("");
  const [newCurrency, setNewCurrency] = useState<"USD" | "NGN">("USD");
  /*
   * The card scheme, USD only. A customer-visible property of what they are paying for — some
   * merchants take one network and not the other, and the logo is on the card face. It used to be a
   * deployment environment variable, which made it an operator setting rather than the cardholder's.
   *
   * Naira has no choice to offer: Verve is the only naira scheme the issuer supports.
   */
  const [newNetwork, setNewNetwork] = useState<"MASTERCARD" | "VISA">("MASTERCARD");
  const [createIdempotencyKey, setCreateIdempotencyKey] = useState<string | null>(null);
  const [activeIssuance, setActiveIssuance] = useState<CardIssuanceProjection<VirtualCard> | null>(null);
  const handledTerminalIssuance = useRef<string | null>(null);

  useEffect(() => {
    const userId = (user as any)?.id;
    if (!userId || activeIssuance) return;
    const saved = loadActiveCardIssuance(String(userId));
    if (!saved) return;
    setActiveIssuance({
      code: "CARD_ISSUANCE_QUEUED",
      issuanceId: saved.issuanceId,
      currency: saved.currency,
      status: "QUEUED",
      issuanceFeeNgn: 0,
      retryAfterMs: 1_000,
      card: { id: 0, cardId: `ISSUANCE-${saved.issuanceId}`, cardType: "VISA", currency: saved.currency, balance: "0", status: "pending", alertsEnabled: false },
    });
  }, [(user as any)?.id]);

  useEffect(() => {
    const userId = (user as any)?.id;
    if (!userId || !activeIssuance || isTerminalIssuanceStatus(activeIssuance.status)) return;
    saveActiveCardIssuance(String(userId), { issuanceId: activeIssuance.issuanceId, currency: activeIssuance.currency });
  }, [(user as any)?.id, activeIssuance?.issuanceId, activeIssuance?.currency, activeIssuance?.status]);

  // A key belongs to one confirmed set of card details. Keep it for unchanged retries, but never
  // carry it across a currency/network change (including a price-change re-confirmation below).
  useEffect(() => {
    setCreateIdempotencyKey(null);
  }, [newCurrency, newNetwork]);
  const [activeCardIdx, setActiveCardIdx] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [terminatePin, setTerminatePin] = useState("");
  const [revokeTarget, setRevokeTarget] = useState<MerchantToken | null>(null);
  const carouselRef = useRef<HTMLDivElement>(null);

  const hasPin = (user as any)?.hasPin ?? false;
  const [, navigate] = useLocation();

  const closePinPrompt = () => {
    setPinAction(null);
    setPinError(null);
    setPinAttemptsLeft(null);
  };


  /**
   * Interpret a PIN-gate rejection, keeping the customer on the prompt.
   *
   * Returns true when the error was a PIN problem and has been shown in place.
   * These four codes come from `pinGate.ts` and each needs different handling:
   * a wrong PIN is retryable and carries a budget, a missing PIN is a bug on our
   * side, no PIN configured needs a setup trip, and a lockout is not retryable at
   * all — showing a keypad to a locked-out customer is a dead end.
   */
  const handlePinError = (e: any, code?: string): boolean => {
    const body = e?.body ?? {};
    if (code === "WRONG_PIN") {
      setPinAttemptsLeft(typeof body.attemptsLeft === "number" ? body.attemptsLeft : null);
      setPinError(body.message ?? "Incorrect transaction PIN.");
      return true;
    }
    if (code === "PIN_REQUIRED") {
      setPinError("Your transaction PIN is required.");
      return true;
    }
    if (code === "PIN_SETUP_REQUIRED") {
      closePinPrompt();
      toast({
        title: "Set your transaction PIN",
        description: body.message ?? "Set your 4-digit transaction PIN first. Your funds are safe — this is a one-time setup.",
      });
      navigate("/settings");
      return true;
    }
    if (code === "ACCOUNT_LOCKED") {
      closePinPrompt();
      toast({
        title: "Money-out is paused",
        description: body.message ?? "Too many incorrect PIN attempts. Money-out is paused for 24 hours.",
        variant: "destructive",
      });
      return true;
    }
    return false;
  };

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

  /*
   * The withdrawal quote, from the server.
   *
   * Quoted server-side rather than mirrored here (unlike the funding preview): a withdrawal
   * deducts the conversion fee from the proceeds and the server locks that quote onto the
   * withdrawal row, so its figure is the one the customer is actually paid. A second
   * calculation on the client could only ever disagree with it.
   *
   * `staleTime: 0` because an operator can change the rate at any moment, and a cached quote
   * would show a figure the server will not honour.
   */
  const withdrawCard = view.screen === "withdraw" ? view.card : null;
  const withdrawAmountNum = parseFloat(withdrawAmt);
  const { data: withdrawPreview } = useQuery<any>({
    queryKey: ["/api/cards/withdraw-preview", withdrawCard?.cardId, withdrawAmt],
    queryFn: async () => {
      const res = await fetch(
        `${API_BASE}/api/cards/${withdrawCard!.cardId}/withdraw/preview?amount=${encodeURIComponent(withdrawAmt)}`,
        { credentials: "include" },
      );
      if (!res.ok) return null;
      return res.json();
    },
    enabled: Boolean(withdrawCard) && Number.isFinite(withdrawAmountNum) && withdrawAmountNum > 0,
    staleTime: 0,
    retry: false,
  });

  /*
   * What the customer owes on a reversed card withdrawal, if anything.
   *
   * Shown at the top of the cards page because the restriction it describes blocks
   * transfers, card funding and further withdrawals — and without it the only signal was a
   * 403 on an action that worked yesterday. Available while restricted, deliberately.
   */
  const { data: recovery } = useQuery<any>({
    queryKey: ["/api/cards/recovery"],
    staleTime: 15_000,
  });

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
  /**
   * Tier 2, matching what the SERVER actually requires.
   *
   * This was `kycTier >= 1`, while `POST /api/cards/create` refuses anything below
   * Tier 2 with `KYC_TIER_REQUIRED`. So a Tier 1 customer was shown the "New Card"
   * button, allowed all the way through the create screen — currency chosen, fees
   * read, price on the button — and only then told they could not do it. That is
   * the reported "trying to add card but getting error": the client was inviting an
   * action the server was always going to refuse.
   *
   * A client-side gate that disagrees with the server is worse than no gate, so
   * this now mirrors the server's threshold exactly.
   */
  const MIN_CARD_TIER = 2;
  const canCreate = kycTier >= MIN_CARD_TIER;

  const eligibilityQ = useQuery<{ code: string; message?: string; missingDetails?: string[] }>({
    queryKey: ["/api/cards/eligibility", newCurrency],
    queryFn: async () =>
      (await apiRequest("GET", `/api/cards/eligibility?currency=${newCurrency}`)).json(),
    enabled: canCreate && view.screen === "create",
    staleTime: 30_000,
    refetchInterval: (query) => {
      const code = query.state.data?.code;
      return code === "ISSUER_KYC_PENDING" || code === "ISSUER_CUSTOMER_MISSING" ? 5_000 : false;
    },
  });
  const eligibilityPending = eligibilityQ.data?.code === "ISSUER_KYC_PENDING"
    || eligibilityQ.data?.code === "ISSUER_CUSTOMER_MISSING";
  const eligibilityReady = eligibilityQ.data?.code === "ELIGIBLE";

  const { data: cards = [], isLoading } = useQuery<VirtualCard[]>({ queryKey: ["/api/cards"] });

  /*
   * Is the "Add to Apple/Google Pay" guidance switched on? The operational kill-switch, separate
   * from the per-card `tapToPayEligible` fact. On web this only decides whether to POINT the
   * customer at the phone app — a card is added to a phone wallet on the phone, never here.
   */
  const { data: walletProvisioning } = useQuery<{ enabled: boolean }>({
    queryKey: ["/api/cards/wallet-provisioning"],
    staleTime: 5 * 60_000,
  });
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
    maintenance: Record<"USD" | "NGN", { amountNgn: number; priced: string; everyDays: number | null }>;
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

  /*
   * The live issuance quote for the currency on screen.
   *
   * Separate from `["/api/cards/pricing"]`, which is a cached price list. This is the figure the
   * customer is about to be charged, so it is re-fetched rather than cached: `staleTime: 0` and a
   * refresh inside the server's TTL, so the number on screen and the number in the wallet debit
   * cannot drift apart while a confirmation dialog sits open.
   *
   * Keyed on the selected currency, so switching NGN↔USD re-quotes rather than briefly showing
   * the other card's price.
   */
  const { data: issuanceQuote, isLoading: quoteLoading } = useQuery<IssuanceQuote>({
    queryKey: ["/api/cards/issuance-quote", newCurrency],
    queryFn: async () =>
      (await apiRequest("GET", `/api/cards/issuance-quote?currency=${newCurrency}`)).json(),
    staleTime: 0,
    refetchInterval: 60_000,
  });

  const issuanceQ = useQuery<CardIssuanceProjection<VirtualCard>>({
    queryKey: ["/api/cards/issuances", activeIssuance?.issuanceId],
    queryFn: async () =>
      (await apiRequest(
        "GET",
        `/api/cards/issuances/${encodeURIComponent(activeIssuance!.issuanceId)}`,
      )).json(),
    enabled: !!activeIssuance?.issuanceId,
    staleTime: 0,
    refetchInterval: (query) => issuancePollInterval(query.state.data),
  });
  const issuanceProjection = issuanceQ.data ?? activeIssuance;
  const issuanceInProgress = !!issuanceProjection
    && !isTerminalIssuanceStatus(issuanceProjection.status);

  useEffect(() => {
    if (!issuanceQ.data
      || (!isTerminalIssuanceStatus(issuanceQ.data.status) && !isReviewIssuanceStatus(issuanceQ.data.status))) return;
    const projection = issuanceQ.data;
    const terminalKey = `${projection.issuanceId}:${projection.status}`;
    if (handledTerminalIssuance.current === terminalKey) return;
    handledTerminalIssuance.current = terminalKey;
    setActiveIssuance(projection);
    invalidate();

    if (isTerminalIssuanceStatus(projection.status)) {
      setCreateIdempotencyKey(null);
      const userId = (user as any)?.id;
      if (userId) clearActiveCardIssuance(String(userId));
    }

    if (projection.status === "SUCCEEDED") {
      toast({
        title: `${projection.currency} card created`,
        description: issuanceCustomerMessage(projection),
      });
      // The durable envelope is not a card. Only its nested terminal card enters detail state.
      setView({ screen: "detail", card: projection.card });
      return;
    }
    toast({
      title: projection.status === "REFUNDED" ? "Card fee refunded" : "Card request needs attention",
      description: issuanceCustomerMessage(projection),
      variant: "destructive",
    });
  }, [issuanceQ.data]);

  /*
   * The transaction PIN for card creation.
   *
   * `POST /api/cards/create` now carries `requirePinForDebit`, because issuing a card debits a
   * non-refundable fee and — for a dollar card — starts a recurring monthly charge. It was the
   * last money-out route in the product with no PIN on it.
   *
   * The field is `pin`, NOT `transferPin`. Termination reads `transferPin` because it calls
   * `checkPinForDebit` directly; the `requirePinForDebit` middleware reads `req.body.pin`.
   * Sending the wrong key here would produce `PIN_REQUIRED` on a screen where the customer had
   * plainly just typed one, which is close to unbisectable from the outside.
   */
  /*
   * Whether the card section has been opened with the transaction PIN this visit.
   *
   * Component state, not storage, and that is the point: navigating away unmounts the page, so
   * coming back asks again. Persisting it would turn "on entry" into "once, ever".
   */
  const [cardsUnlocked, setCardsUnlocked] = useState(false);

  const [createPin, setCreatePin] = useState("");

  const createMutation = useMutation<VirtualCard | CardIssuanceProjection<VirtualCard>, any, { pin?: string; webauthnAuthorization?: string } | undefined>({
    mutationFn: ({ pin, webauthnAuthorization }: { pin?: string; webauthnAuthorization?: string } = {}) => {
      // Confirmation normally mints this before submission. The fallback covers an assistive or
      // programmatic submit without weakening the rule that retries retain one logical key.
      const requestKey = createIdempotencyKey ?? newIdempotencyKey();
      if (!createIdempotencyKey) setCreateIdempotencyKey(requestKey);
      return apiRequest("POST", "/api/cards/create", {
        currency: newCurrency,
        ...(pin ? { pin } : {}),
        ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
        // USD only. The server ignores it for naira rather than refusing, so an older client keeps working.
        ...(newCurrency === "USD" ? { network: newNetwork } : {}),
        /*
         * What we showed the customer, in naira.
         *
         * The server recomputes independently and refuses with 409 CARD_PRICE_CHANGED if it
         * disagrees, so a rate change between preview and confirmation cannot charge a price
         * nobody saw. A check, not an instruction — the server never uses this value as the
         * amount. Same contract as `expectedUsd` on the funding path.
         */
        ...(issuanceQuote ? { expectedNgn: issuanceQuote.amountNgn } : {}),
      }, { idempotencyKey: requestKey }).then((r) => r.json());
    },
    onSuccess: (response) => {
      invalidate();
      setConfirmCreate(false);
      setCreatePin("");
      setCreateIdempotencyKey(null);

      if (isCardIssuanceProjection<VirtualCard>(response)) {
        setActiveIssuance(response);
        queryClient.setQueryData(["/api/cards/issuances", response.issuanceId], response);
        toast({
          title: "Card request accepted",
          description: issuanceCustomerMessage(response),
        });
        return;
      }

      // Legacy servers can still return an immediate VirtualCard instead of the 202 envelope.
      const charged = Number((response as VirtualCard & { issuanceFeeNgn?: number }).issuanceFeeNgn ?? 0);
      toast({
        title: `${newCurrency} card created!`,
        description: charged > 0
          ? `₦${charged.toLocaleString("en-NG", { minimumFractionDigits: 2 })} issuance fee debited from your wallet.`
          : undefined,
      });
      setView({ screen: "detail", card: response });
    },
    onError: (e: any) => {
      /*
       * The price moved between preview and confirmation.
       *
       * Handled distinctly because the fix is "look at the new number", not "try again" — the
       * generic retry copy would have the customer re-submitting against a price that will keep
       * being rejected. Mirrors the FX_RATE_CHANGED branch on the funding mutation.
       */
      if (e?.code === "CARD_PRICE_CHANGED") {
        setConfirmCreate(false);
        setCreateIdempotencyKey(null);
        queryClient.invalidateQueries({ queryKey: ["/api/cards/issuance-quote"] });
        queryClient.invalidateQueries({ queryKey: ["/api/cards/pricing"] });
        toast({
          title: "The price changed",
          description: "Please check the new amount and confirm again.",
          variant: "destructive",
        });
        return;
      }
      toast({ title: "Failed", description: toUserMessage(e, "card"), variant: "destructive" });
    },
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
    mutationFn: ({
      cardId,
      transferPin,
      webauthnAuthorization,
    }: {
      cardId: string;
      transferPin?: string;
      webauthnAuthorization?: string;
    }) =>
      apiRequest("DELETE", `/api/cards/${cardId}`, {
        ...(transferPin ? { transferPin } : {}),
        ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
      }).then((r) => r.json()),
    onSuccess: () => {
      invalidate();
      toast({
        title: "Card terminated",
        description: "The card was permanently cancelled and can no longer be used.",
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
    mutationFn: ({
      cardId,
      amount,
      expectedUsd,
      pin,
      webauthnAuthorization,
    }: {
      cardId: string;
      amount: number;
      expectedUsd?: number;
      pin?: string;
      webauthnAuthorization?: string;
    }) =>
      apiRequest("POST", `/api/cards/${cardId}/fund`, {
        amountNgn: amount,
        /*
         * The transaction PIN, sent WITH the debit — or a passkey grant nonce
         * as an alternative (see PinConfirmSheet's `webauthnScope`). The
         * server's `requirePinForDebit` accepts either through
         * `checkPinForDebit`.
         *
         * This was missing entirely, and its absence broke funding for every
         * customer who had a PIN: the route is wrapped in `requirePinForDebit`,
         * which reads `req.body.pin`, so every attempt was refused with
         * `PIN_REQUIRED` and surfaced as a generic failure. The old code verified
         * a PIN through `/api/pin/verify` and then posted without it — a check the
         * server never saw, and a gate the client never satisfied.
         *
         * Sending it here means the server verifies it exactly once, as part of
         * the operation it authorises, so one attempt is spent per real attempt.
         */
        ...(pin ? { pin } : {}),
        ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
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
      setFundAmt("");
      closePinPrompt();

      /*
       * ── A 202 is not a card ─────────────────────────────────────────────────
       *
       * The server answers `202 FUNDING_CONFIRMING` when the issuer did not state an outcome:
       * the wallet debit is KEPT, the card is deliberately NOT credited, and a reconciliation
       * row is queued. The body is `{ code, message }` — not a card.
       *
       * `throwIfResNotOk` only throws for `!res.ok`, and 202 is ok, so that envelope used to
       * flow straight into `setView({ card: updated })`. The detail screen then read
       * `parseFloat(undefined)` for the balance and `undefined` for the currency, and rendered
       * the customer's card as **"₦NaN"** — on a card that may well be USD — with no toast,
       * because `updated.alertsEnabled` was undefined too. Correct debit, no explanation, NaN.
       *
       * And this is the ORDINARY path, not an edge case: every funding observed against the
       * issuer's sandbox answers PROCESSING for both currencies. So it is handled first, the
       * open card is left exactly as it was, and the customer is told plainly.
       */
      if (updated?.code === "FUNDING_CONFIRMING") {
        toast({
          title: "Funding in progress",
          // PulsePay's voice, not a middleman's. See the same dialog in the mobile card screen.
          description:
            updated.message ??
            "Your funding is being processed. Your card balance will update shortly — " +
              "please do not repeat this funding.",
        });
        /*
         * Back to the card the customer was funding — read from `view`, not from the
         * response, because the response is not a card. The balance shown is the one the
         * server still holds, which is the truthful answer: nothing has been credited yet.
         */
        if (view.screen === "fund") setView({ screen: "detail", card: view.card });
        return;
      }

      if (updated.alertsEnabled) {
        /*
         * The conversion line is USD-ONLY.
         *
         * `conversion` is returned for NGN fundings too, built from `passThroughNgnQuote`
         * where `amountUsd` is the naira figure and `effectiveRate` is 1. Printed through the
         * old unconditional template, funding an NGN card with ₦5,000 toasted
         * "$5000.00 added at ₦1.00/$" — a dollar sign on naira, and a 1:1 "rate" for a
         * conversion the customer never made.
         */
        const convertedUsd =
          updated.currency === "USD" && updated.conversion
            ? `$${updated.conversion.amountUsd.toFixed(2)} added at ₦${updated.conversion.effectiveRate.toFixed(2)}/$`
            : undefined;
        toast({ title: "Card funded", description: convertedUsd });
      }
      setView({ screen: "detail", card: updated });
    },
    onError: (e: any) => {
      const code = e?.body?.code ?? e?.code;

      /*
       * PIN failures stay ON the PIN prompt.
       *
       * Dismissing the sheet and showing a toast would lose the amount the
       * customer already entered and give them nowhere to retype the PIN, so a
       * single mistyped digit would mean starting the whole flow again.
       */
      if (handlePinError(e, code)) return;

      /*
       * The rate moved between preview and confirmation.
       *
       * Handled distinctly because the fix is "look at the new number", not "try
       * again" — the generic retry copy would have the customer re-submitting
       * against a rate that will keep being rejected.
       */
      if (code === "FX_RATE_CHANGED") {
        closePinPrompt();
        queryClient.invalidateQueries({ queryKey: ["/api/cards/fx"] });
        toast({
          title: "The rate changed",
          description: "Please check the new amount and confirm again.",
          variant: "destructive",
        });
        return;
      }
      closePinPrompt();
      toast({ title: "Failed", description: toUserMessage(e, "card"), variant: "destructive" });
    },
  });

  const withdrawMutation = useMutation({
    /*
     * The PIN travels WITH the withdrawal, never verified separately first — the server
     * checks it once as part of the debit. `pin` and `webauthnAuthorization` are optional
     * in the signature because exactly one of them is present: a customer who authorised
     * with a passkey sends a grant instead of digits.
     */
    mutationFn: ({
      cardId,
      amount,
      currency,
      pin,
      webauthnAuthorization,
    }: {
      cardId: string;
      amount: number;
      currency: "USD" | "NGN";
      pin?: string;
      webauthnAuthorization?: string;
    }) =>
      apiRequest(
        "POST",
        `/api/cards/${cardId}/withdraw`,
        {
          /*
           * The amount is declared in the CARD's currency, by field name.
           *
           * This sent `amountUsd` unconditionally. The route reads
           * `amountUsd ?? amountNgn ?? amount` to decide the unit and then has
           * `withdrawFromCard` refuse a currency it was not expecting, so every naira
           * withdrawal attempted from the web app was rejected as `CURRENCY_MISMATCH`.
           * The mobile app already sends the correct field; this brings web into line.
           */
          ...(currency === "NGN" ? { amountNgn: amount } : { amountUsd: amount }),
          ...(pin ? { pin } : {}),
          ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
        },
        { idempotencyKey: newIdempotencyKey() },
      ).then((r) => r.json()),
    onSuccess: (result) => {
      invalidate();
      setWithdrawAmt("");
      closePinPrompt();
      /*
       * The withdraw route nests the card under `card` — unlike freeze/unfreeze/fund, which
       * spread it. This previously did `setView({ card: updated })` with the whole envelope,
       * so the detail screen was handed an object whose `.status` and `.balance` were
       * undefined.
       */
      if (result?.card) setView({ screen: "detail", card: result.card });

      /*
       * And say whether the money has actually arrived. `pending` means the issuer has
       * ACCEPTED the withdrawal, not settled it — for a Swerv USD card that is every
       * withdrawal, since settlement arrives later on a webhook. Reporting it as done sends
       * the customer to look for money that is not there yet.
       */
      const naira =
        typeof result?.amountNgn === "number"
          ? `₦${result.amountNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`
          : null;
      toast(
        result?.pending
          ? {
              title: "Withdrawal on its way",
              /*
               * "once your card issuer confirms" — twice — made the customer wait on a third
               * party's decision for money they had already asked PulsePay to move. The mobile
               * equivalent was corrected months ago; this copy is the same sentence and was
               * missed because the voice test only ever walked the mobile app. It walks both now.
               */
              description: naira
                ? `${naira} will be credited to your wallet shortly.`
                : "Your wallet will be credited shortly.",
            }
          : {
              title: "Withdrawn to wallet",
              description: naira ? `${naira} has been added to your wallet.` : undefined,
            },
      );
    },
    onError: (e: any) => {
      /*
       * Two codes deserve their own words. A 409 means a withdrawal is still settling and
       * this one will be possible shortly — the customer has done nothing wrong. And
       * `WITHDRAWAL_UNDER_REVIEW` carries `retryable: false`: the issuer may already have
       * moved the money, so "try again" is the one instruction that could cost them twice.
       */
      const code = e?.code ?? e?.body?.code;
      /*
       * A PIN rejection keeps the customer on the keypad with the attempt budget shown,
       * rather than closing the sheet and reporting it as a failed withdrawal. Same
       * handling the fund path already had — the route is PIN-gated now, so this path
       * needs it too.
       */
      if (handlePinError(e, code)) return;
      closePinPrompt();
      toast({
        title:
          code === "WITHDRAWAL_ALREADY_PENDING"
            ? "A withdrawal is still settling"
            : code === "WITHDRAWAL_UNDER_REVIEW"
              ? "Withdrawal under review"
              : "Failed",
        description: toUserMessage(e, "card"),
        variant: code === "WITHDRAWAL_ALREADY_PENDING" ? "default" : "destructive",
      });
    },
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
  /**
   * Whether the ISSUER accepted the card PIN, as opposed to PulsePay storing it alone.
   *
   * Confirms the success copy. The card itself now carries `issuerHoldsPin`, so the customer
   * is told before choosing a PIN rather than after — this state only records what the set
   * response actually reported, which is the stronger evidence of the two.
   *
   * Defaults true so an older server that sends neither field behaves as it used to rather
   * than telling everyone their PIN is PulsePay-only.
   */
  const [issuerHoldsPin, setIssuerHoldsPin] = useState(true);
  /**
   * The pre-payment confirmation on the create screen.
   *
   * Creating a card is an immediate, non-refundable wallet debit AND it starts a recurring
   * charge. The maintenance fee used to sit in a grey paragraph above the button competing
   * with four other sentences; a recurring commitment belongs beside the tap that begins it,
   * and this is the last point at which cancelling costs nothing.
   */
  const [confirmCreate, setConfirmCreate] = useState(false);
  /** Weak-PIN advisory for the chosen card PIN. Warns, never blocks — see below. */
  const [cardPinWarning, setCardPinWarning] = useState("");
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

  /**
   * The customer entered four digits. Send them WITH the action they authorise.
   *
   * Both branches post the PIN to the endpoint doing the work, so the server
   * verifies it once as part of that work. Nothing here checks the PIN itself —
   * a client-side check would prove nothing and, as the old flow showed, silently
   * diverge from what the server actually requires.
   */
  /**
   * Authorised by EITHER a typed PIN or a passkey grant nonce — mirroring
   * mobile's `card-detail.tsx` handlers, which accept the identical either/or
   * from `PinStepUp`.
   */
  const submitPin = async (pin?: string, webauthnAuthorization?: string) => {
    if (!pinAction) return;
    setPinError(null);

    if (pinAction.kind === "fund") {
      fundMutation.mutate({
        cardId: pinAction.card.cardId,
        amount: pinAction.amountNgn,
        expectedUsd: pinAction.expectedUsd,
        ...(pin ? { pin } : {}),
        ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
      });
      return;
    }

    if (pinAction.kind === "withdraw") {
      withdrawMutation.mutate({
        cardId: pinAction.card.cardId,
        amount: pinAction.amount,
        currency: pinAction.currency,
        ...(pin ? { pin } : {}),
        ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
      });
      return;
    }

    if (pinAction.kind === "set-card-pin") {
      // `pin` here is the TRANSACTION PIN (authorisation); `newPin` is the card PIN.
      const { card: targetCard, newPin } = pinAction;
      setCardPinLoading(true);
      try {
        const res = await fetch(`${API_BASE}/api/cards/${targetCard.cardId}/pin/set`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pin: newPin,
            ...(pin ? { transferPin: pin } : {}),
            ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          // Keep a wrong/locked transaction PIN inside the sheet so the customer
          // can retry without retyping the card PIN they already chose twice.
          if (handlePinError({ body: data, message: data?.message }, data?.code)) return;
          closePinPrompt();
          setCardPinError(data?.message ?? "Failed to set card PIN");
          return;
        }
        queryClient.invalidateQueries({ queryKey: ["/api/cards"] });
        closePinPrompt();
        setCardPinError("");
        /*
         * Remember whether the ISSUER took the PIN. Swerv documents its PIN endpoint for NGN
         * Verve cards only, so a USD card comes back `NOT_SUPPORTED` and the PIN governs
         * PulsePay's own checks alone. Promising ATM and POS use in that case is a promise
         * the customer discovers is false at a cash machine.
         */
        setIssuerHoldsPin(data?.issuerPin !== "NOT_SUPPORTED");
        setCardPinStep("success");
      } catch {
        closePinPrompt();
        setCardPinError("Please check your connection and try again.");
      } finally {
        setCardPinLoading(false);
      }
      return;
    }

    // Reveal. POST, not GET: it carries a PIN and must never be cached.
    setRevealLoading(true);
    try {
      const r = await fetch(`${API_BASE}/api/cards/${pinAction.card.cardId}/reveal`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(pin ? { pin } : {}),
          ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
        }),
        credentials: "include",
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        const err = { body: data, message: data?.message };
        if (handlePinError(err, data?.code)) return;
        closePinPrompt();
        toast({
          title: "Could not reveal card details",
          description: data?.message ?? "Please try again in a moment.",
          variant: "destructive",
        });
        return;
      }
      setRevealedCard(data);
      setShowDetails(true);
      closePinPrompt();
    } catch {
      closePinPrompt();
      toast({
        title: "Could not reveal card details",
        description: "Please check your connection and try again.",
        variant: "destructive",
      });
    } finally {
      setRevealLoading(false);
    }
  };

  /*
   * Rendered into the two screens that can raise it (fund and detail).
   *
   * Declared once rather than duplicated: the sheet is `position: fixed`, so where
   * in the tree it mounts makes no visual difference, but two copies of the props
   * would be two places to keep the wiring correct.
   */
  const pinSheet = (
    <PinConfirmSheet
      open={!!pinAction}
      summary={pinAction?.summary ?? ""}
      title={
        pinAction?.kind === "set-card-pin"
          ? "Now confirm with your transaction PIN"
          : "Confirm with your transaction PIN"
      }
      note={
        pinAction?.kind === "reveal"
          ? "Your card details are shown once and are not stored on this device."
          : pinAction?.kind === "set-card-pin"
            ? "Your transaction PIN authorises the change. The card PIN you just chose is what you'll use at ATMs and POS."
            : "The money moves from your PulsePay wallet to this card."
      }
      confirming={
        pinAction?.kind === "fund"
          ? fundMutation.isPending
          : pinAction?.kind === "withdraw"
            ? withdrawMutation.isPending
            : pinAction?.kind === "set-card-pin"
              ? cardPinLoading
              : revealLoading
      }
      error={pinError}
      attemptsLeft={pinAttemptsLeft}
      onConfirm={(pin) => submitPin(pin)}
      onCancel={closePinPrompt}
      /*
       * No passkey shortcut for setting a card PIN. The server issues WebAuthn
       * grants against specific scopes (`card_fund`, `card_reveal`, …); there is no
       * scope for this action, and borrowing one would be asking the server to
       * accept a credential issued for a different purpose.
       */
      webauthnScope={
        pinAction?.kind === "fund"
          ? "card_fund"
          : pinAction?.kind === "withdraw"
            ? "card_withdraw"
            : pinAction?.kind === "reveal"
              ? "card_reveal"
              : undefined
      }
      onWebauthnAuthorized={(nonce) => submitPin(undefined, nonce)}
    />
  );

  /*
   * The blanket PIN gate that used to live here has been removed.
   *
   * It asked for a PIN before the customer had chosen to do anything, so the PIN
   * authorised nothing specific — and being client-side, it protected nothing
   * either: `/api/cards/:id/reveal` was reachable with a session cookie alone.
   * Both endpoints that warrant a PIN now enforce it server-side, and
   * `PinConfirmSheet` collects it at the point of the action. See `pinAction`.
   */

  /*
   * ── AND IT IS BACK, BY REQUEST, BUILT TO ANSWER BOTH OBJECTIONS ─────────────────
   *
   * Asked for twice, explicitly: entering the card section must ask for the transaction PIN,
   * for customers who already have one. The objections above were fair and are not a reason
   * to refuse — they are the specification.
   *
   *   • "A prompt that names no action teaches people to type their PIN whenever a screen
   *     asks." Answered by naming what is behind it — card numbers, balances, spending
   *     controls — rather than asking to authorise "access".
   *   • "Worth nothing, it is a branch in JavaScript." True as a SECURITY boundary, which is
   *     why every endpoint that matters stays gated on the server; `/reveal`, `/fund`,
   *     `/withdraw` and terminate are untouched by this and remain the real controls. But the
   *     threat this answers is a person holding an unlocked laptop or reading over a
   *     shoulder, and against them a screen that will not open is the whole defence.
   *
   * So it is a privacy screen over sensitive financial information, and it is documented as
   * one so nobody later mistakes it for the thing protecting the card data.
   *
   * Only for customers who have a PIN — otherwise it would lock somebody out of their own
   * cards with nothing to type.
   */
  if (hasPin && !cardsUnlocked) {
    return (
      <Layout>
        <CardSectionPinGate onUnlock={() => setCardsUnlocked(true)} />
      </Layout>
    );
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
              {/*
                The shared amount field — see components/CurrencyInput.tsx. Funding is debited
                from the naira wallet even for a USD card (the FX preview below converts), so
                this one is NGN regardless of the card's currency.
              */}
              <CurrencyInput
                placeholder="e.g. 5,000"
                value={fundAmt}
                onChangeValue={setFundAmt}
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
              /*
                Open the PIN prompt — the amount and the rate are already validated
                by the `disabled` guard above, so the PIN is only ever asked for
                once there is a real, valid debit to authorise. Asking earlier meant
                an amount mistake surfaced as a PIN error and spent a real attempt
                against the 24-hour money-out lockout.
              */
              onClick={() =>
                setPinAction({
                  kind: "fund",
                  card,
                  amountNgn: fundNgn,
                  // Only sent for USD, where a rate exists to disagree about.
                  ...(isUsd && fundPreview ? { expectedUsd: fundPreview.amountUsd } : {}),
                  /*
                   * The exact thing the PIN authorises, in the customer's terms.
                   * Built here because this is the only place that knows both the
                   * naira debit and the dollars it becomes.
                   */
                  summary: isUsd && fundPreview
                    ? `Fund your card with ₦${fundNgn.toLocaleString("en-NG")} — $${fundPreview.amountUsd.toFixed(2)} at ₦${fx?.effectiveRate.toFixed(2)}/$1.`
                    : `Fund your card with ₦${fundNgn.toLocaleString("en-NG")} from your PulsePay wallet.`,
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
        {/* The PIN prompt, raised by the Fund button once the amount and rate
            are already valid. See `pinAction`. */}
        {pinSheet}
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
              {/*
                The shared amount field, in the CARD's currency — so a USD card gets a `$`
                prefix and no words preview, because `amountToWords` spells naira.

                `max` goes with `type="number"`, and like the `min` it replaced it was enforcing
                nothing: `max` only participates in native form validation and this field is not
                in a submitting form. The over-balance guard that does the work is on the button
                below (`parseFloat(withdrawAmt) > parseFloat(card.balance)`), and it is unchanged.
              */}
              <CurrencyInput
                placeholder={`Max ${maxStr}`}
                value={withdrawAmt}
                onChangeValue={setWithdrawAmt}
                currency={isUsd ? "USD" : "NGN"}
                data-testid="input-withdraw-amount"
              />
              {/*
                The real quote. This said "Converted to ₦ at the current spot rate" — no
                rate, no fee, no naira figure — so the customer committed a dollar amount
                with no idea what they would receive, and "spot rate" was not even accurate
                because a conversion fee comes off the proceeds.
              */}
              {isUsd && withdrawPreview?.conversion ? (
                <div className="rounded-xl border border-border/60 bg-muted/30 p-3 space-y-1.5" data-testid="withdraw-fx-preview">
                  <div className="flex justify-between text-xs">
                    <span className="text-muted-foreground">Rate</span>
                    <span className="font-semibold tabular-nums">₦{withdrawPreview.conversion.baseRate.toLocaleString("en-NG")}/$</span>
                  </div>
                  <div className="flex justify-between text-xs">
                    <span className="text-muted-foreground">Conversion fee</span>
                    <span className="font-semibold tabular-nums">−₦{withdrawPreview.conversion.feeNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
                  </div>
                  <div className="h-px bg-border/60" />
                  <div className="flex justify-between items-baseline">
                    <span className="text-xs text-muted-foreground">You'll receive</span>
                    <span className="text-lg font-bold tabular-nums">₦{withdrawPreview.conversion.amountNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
                  </div>
                </div>
              ) : isUsd ? (
                <p className="text-xs text-muted-foreground">Enter an amount to see what you'll receive in naira.</p>
              ) : null}

              {/* A withdrawal already settling means this one is refused with a 409. */}
              {withdrawPreview?.withdrawalPending ? (
                <div className="rounded-xl border border-warning/30 bg-warning-surface px-3 py-2.5 flex items-start gap-2">
                  <AlertCircle className="w-3.5 h-3.5 text-warning shrink-0 mt-0.5" />
                  <p className="text-xs text-warning">A withdrawal from this card is still being confirmed. You can start another once it completes.</p>
                </div>
              ) : null}
            </div>
            <Button
              className="w-full h-11"
              variant="outline"
              disabled={!withdrawAmt || parseFloat(withdrawAmt) <= 0 || parseFloat(withdrawAmt) > parseFloat(card.balance) || withdrawMutation.isPending}
              /*
                Opens the PIN sheet rather than withdrawing. The route is gated with
                `requirePinForDebit(getUserId, "card_withdraw")`, so the money moves from
                `submitPin`, not from here — see the `withdraw` variant on `pinAction`.
              */
              onClick={() =>
                setPinAction({
                  kind: "withdraw",
                  card,
                  amount: parseFloat(withdrawAmt),
                  currency: isUsd ? "USD" : "NGN",
                  /*
                   * The summary is the sentence the customer authorises with their PIN, so its
                   * currency has to be the card's. It read `Move $X` for every card, which put a
                   * dollar sign on a naira amount on the one screen where the figure being
                   * approved must be unambiguous.
                   */
                  summary: `Move ${
                    isUsd
                      ? `$${parseFloat(withdrawAmt).toFixed(2)}`
                      : `₦${parseFloat(withdrawAmt).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`
                  } from your card ending ${card.maskedNumber?.slice(-4) ?? "••••"} to your PulsePay wallet.`,
                })
              }
              data-testid="button-confirm-withdraw"
            >
              {withdrawMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ArrowUpRight className="w-4 h-4 mr-2" />}
              Continue
            </Button>
          </div>
        </div>
      </Layout>
    );
  }

  /* ── CARD PIN SCREEN ── */
  if (view.screen === "card-pin") {
    const card = view.card;
    // `hasCardPin`, not `cardPinHash`: `toSafeCard` strips the hash and derives
    // this flag, so the old read was permanently false and this screen always
    // offered to "set" a PIN even immediately after one had been set.
    const hasCardPin = !!card.hasCardPin;
    /*
     * Whether a terminal would ever ask for this PIN, known BEFORE the customer chooses one.
     *
     * `!== false` rather than a truthy check, deliberately: an older server that does not send
     * the field leaves it `undefined`, and the right behaviour there is the previous one —
     * assume the issuer holds a PIN — rather than telling every customer their PIN is
     * PulsePay-only because a field is missing.
     */
    const issuerPinOnCard = card.issuerHoldsPin !== false;

    const handleCardPinSubmit = async () => {
      if (cardPinStep === "enter") {
        if (cardPinValue.length !== 4) { setCardPinError("Enter all 4 digits"); return; }
        setCardPinError("");
        /*
         * Advisory only, from the shared policy module so it says exactly what
         * mobile and the server say. The card PIN — the one typed into ATMs and
         * shop terminals — had no weakness check at all, while the transaction PIN
         * has warned about 0000 / 1234 / 1212 / birth years for a long time.
         *
         * Warns, never blocks: the server does not refuse a weak PIN either, and a
         * web-only rule would mean a PIN settable on mobile but not here.
         */
        setCardPinWarning(describePinWeakness(cardPinValue) ?? "");
        setCardPinStep("confirm");
        return;
      }
      if (cardPinConfirm !== cardPinValue) {
        setCardPinError("PINs do not match");
        setCardPinConfirm("");
        setCardPinWarning("");
        return;
      }
      setCardPinError("");
      /*
       * Both entries match, so the card PIN is chosen. Now ask for the transaction
       * PIN, which is what actually authorises the change server-side.
       *
       * This step did not exist: the request went straight out with `{ pin }` only
       * and came back PIN_REQUIRED every single time, so a card PIN could never be
       * set from the web at all. Mobile's equivalent is the `'authorise'` step in
       * card-detail.tsx, and the wording here deliberately matches it.
       */
      setPinAction({
        kind: "set-card-pin",
        card,
        newPin: cardPinValue,
        summary: `Set the card PIN for your card ending ${card.maskedNumber?.slice(-4) ?? ""}.`,
      });
    };

    const numPad = [["1","2","3"],["4","5","6"],["7","8","9"],["","0","⌫"]];
    const activePin = cardPinStep === "confirm" ? cardPinConfirm : cardPinValue;
    const setActive = cardPinStep === "confirm" ? setCardPinConfirm : setCardPinValue;

    return (
      <Layout title="Card PIN" onBack={() => setView({ screen: "detail", card })}>
        {/* The transaction-PIN sheet that authorises the change. This screen
            returns early, so it needs its own mount point. */}
        {pinSheet}
        <div className="max-w-sm mx-auto">

          {cardPinStep === "success" ? (
            <div className="flex flex-col items-center gap-5 py-8">
              <div className="w-20 h-20 rounded-full bg-success-surface flex items-center justify-center">
                <CheckCircle2 className="w-10 h-10 text-success" />
              </div>
              <div className="text-center">
                <h2 className="text-2xl font-bold mb-2">Card PIN {hasCardPin ? "Updated" : "Set"}!</h2>
                {/*
                  Only promise terminal use when the issuer actually took the PIN. Swerv
                  documents its PIN endpoint for NGN Verve cards only, so a USD card is
                  PulsePay-side — and a customer told otherwise finds out at a cash machine.
                */}
                <p className="text-muted-foreground text-sm">
                  {issuerHoldsPin
                    ? "Your card PIN is now active. Use it for POS, ATM and online payments."
                    : "Your card PIN is now active for card actions inside PulsePay. This card type has no PIN at a cash machine or terminal, so one will never be asked for."}
                </p>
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
                  {/*
                    The promise is made BEFORE the PIN is chosen, and only when it is true.
                    This said "Used for POS, ATM & online purchases" unconditionally, which
                    for a USD card is wrong: Swerv hold no PIN for those products, so no
                    terminal will ever ask for it. The customer used to find that out on the
                    success screen, having already chosen and confirmed a PIN.
                  */}
                  {cardPinStep === "confirm"
                    ? "Re-enter your PIN to confirm"
                    : issuerPinOnCard
                      ? "Used for POS, ATM & online purchases"
                      : "Secures card actions inside PulsePay"}
                </p>
                {cardPinStep === "enter" && !issuerPinOnCard && (
                  /*
                    Stated plainly rather than hinted at. A customer setting a PIN on a
                    card-not-present product should know it is not a terminal PIN before they
                    invent one they expect to type into an ATM.
                  */
                  <div
                    className="mt-4 rounded-2xl border border-border bg-muted/40 px-4 py-3 text-left"
                    data-testid="text-card-pin-issuer-notice"
                  >
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      This card type has no PIN at a cash machine or terminal, so one will never
                      be asked for. This PIN protects card actions inside PulsePay.
                    </p>
                  </div>
                )}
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

              {/* Weak-PIN advisory for the card PIN just chosen. Warns, never blocks. */}
              {cardPinWarning && cardPinStep !== "enter" && (
                <div
                  className="mb-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2"
                  role="status"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                  <p className="text-xs text-foreground">{cardPinWarning}</p>
                </div>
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
                {/*
                  A dollar limit, so `currency="USD"`: `$` prefix, no naira words. The wrapper
                  takes `flex-1` so the field still shares the row with the Save button.
                */}
                <CurrencyInput
                  placeholder={spendLimit ? `Current: $${spendLimit}` : "No limit set"}
                  value={spendLimitInput}
                  onChangeValue={setSpendLimitInput}
                  currency="USD"
                  wrapperClassName="flex-1"
                  className="text-sm"
                  aria-label="Per-transaction limit in dollars"
                  data-testid="input-spend-limit"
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
              /*
               * Revealing now requires the transaction PIN, enforced server-side.
               *
               * A full PAN plus CVV is spendable anywhere on the internet, which
               * makes this strictly more dangerous than the wallet transfers that
               * were already PIN-gated — and until now it was reachable with a
               * session cookie alone. The prompt names what it is for, so this is
               * the customer authorising the export of a card credential rather
               * than clearing an unexplained gate on the way into the section.
               */
              setPinAction({
                kind: "reveal",
                card,
                summary: `Show the full number, expiry and CVV for your card ending ${(card.maskedNumber ?? "").replace(/\D/g, "").slice(-4) || "••••"}.`,
              });
            }}
            disabled={revealLoading}
            className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground mx-auto disabled:opacity-50"
            data-testid="button-toggle-details"
          >
            {revealLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : showDetails ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            {revealLoading ? "Fetching details…" : showDetails ? "Hide Card Details" : "View Card Details"}
          </button>

          {/*
            The card's billing address. Not a credential, but it is only shown with the
            rest of the details because that is the moment the customer is filling in a
            checkout form. It is the ISSUER's US address — using a home address instead
            fails the merchant's AVS check and the payment is declined.
          */}
          {showDetails && revealedCard?.billingAddress && (
            <BillingAddressPanel
              line={revealedCard.billingAddressLine ?? ""}
              postalCode={revealedCard.billingAddress.postalCode}
            />
          )}

          {/*
            Tap to pay — a phone action, so web only POINTS at the app.

            The card can go into Apple Pay / Google Pay, but that happens in the phone's wallet app,
            not in a desktop browser. Rather than a button that cannot work here, this tells the
            customer where to do it. Same gate as the mobile guide: the card is eligible (USD) AND
            the wallet_provisioning control is on.
          */}
          {card.tapToPayEligible && walletProvisioning?.enabled === true && (
            <div
              className="rounded-2xl border border-info/30 bg-info-surface px-4 py-3 flex items-start gap-2.5"
              data-testid="card-tap-to-pay-note"
            >
              <Smartphone className="w-4 h-4 text-info shrink-0 mt-0.5" />
              <p className="text-sm text-info">
                Tap to pay: open the PulsePay app on your phone to add this card to Apple Pay or Google Pay.
              </p>
            </div>
          )}

          {/* Balance + status */}
          <div className="rounded-2xl border border-border/60 bg-card px-5 py-4 shadow-sm">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs text-muted-foreground mb-0.5">Card Balance</p>
                <p className="text-2xl font-bold text-foreground">{balanceStr}</p>
              </div>
              <StatusBadge card={card} />
            </div>
          </div>

          {/*
            Why the card is frozen, and what clears it.

            The server already computes this text; the only way to see it before was to tap
            Unfreeze and read the 403, which reads like a fault rather than a policy. For a
            repeated-declines or unpaid-fee freeze it says the balance comes back on its own
            after a top-up, which is a thing the customer can act on.
          */}
          {card.freezeMessage ? (
            <div
              className="rounded-2xl border border-warning/30 bg-warning-surface px-4 py-3 flex items-start gap-2.5"
              data-testid="card-freeze-reason"
            >
              <AlertCircle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
              <p className="text-sm text-warning">{card.freezeMessage}</p>
            </div>
          ) : null}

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

              {/*
                Hidden when the freeze is not the customer's to lift — `canUnfreeze` is false
                for a PulsePay or issuer hold (unpaid fees, repeated declines, suspected
                fraud). Offering the button anyway meant tapping it, waiting, and getting a
                403; the reason is shown above instead.
              */}
              <Button
                variant={frozen ? "outline" : "secondary"}
                className={`w-full h-11 ${frozen && card.canUnfreeze === false ? "hidden" : ""}`}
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
                  /*
                   * `displayLabel` before `description`.
                   *
                   * The server has been sending a cleaned merchant name and a `merchant`
                   * object with logo URLs on every row since the card-merchant work landed,
                   * and this list ignored both — so web still showed the raw acquirer
                   * descriptor, `POS-NETFLIX-US`, while mobile showed "Netflix" with a logo.
                   * The data was already in the response; nothing here read it.
                   *
                   * The fallback chain is the server's own: curated brand label →
                   * server-parsed descriptor → raw description → type.
                   */
                  const title = tx.merchant?.label || tx.displayLabel || tx.description || tx.type;
                  const location = [tx.merchantCity, tx.merchantCountry]
                    .filter(Boolean)
                    .map((p: string) =>
                      p === p.toUpperCase() && p.length > 3 ? p.charAt(0) + p.slice(1).toLowerCase() : p,
                    )
                    .join(", ");
                  return (
                    <div key={tx.id} className="flex items-center gap-3 px-4 py-3" data-testid={`card-history-${tx.id}`}>
                      {/*
                        The merchant's mark where one resolved, the +/- badge otherwise.
                        Same contract the mobile list uses: the coloured tile is always
                        painted and the logo composites over it, so there is no state in
                        which the row has a blank square while an image loads.
                      */}
                      {tx.merchant ? (
                        <MerchantLogo merchant={tx.merchant} title={title} />
                      ) : (
                        <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${bgColor}`}>
                          <span className={`text-sm font-bold ${iconColor}`}>{sign}</span>
                        </div>
                      )}
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium truncate" data-testid={`card-history-title-${tx.id}`}>{title}</p>
                        <p className="text-xs text-muted-foreground truncate">
                          {[
                            tx.createdAt ? formatDate(tx.createdAt, "MMM d, yyyy · h:mm a") : null,
                            location || null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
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

                
                {/*
                  ── Card PIN: not offered when the issuer holds none ──────────────
                  Swerv have confirmed there is no PIN-management API for USD Visa or Mastercard
                  virtual cards. The capability was already known here and was spent on wording,
                  while the row still walked a customer through choosing and confirming four digits
                  that nothing they will ever touch can validate. `=== false` so a response from an
                  older server does not hide a working feature on a naira card.
                */}
                {card.issuerHoldsPin === false ? null : (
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
                    {/*
                      No `issuerHoldsPin` branch left: the row only renders when the issuer holds the
                      PIN, so "for POS & ATM" is true wherever this is read.
                    */}
                    <p className="text-xs text-muted-foreground">
                      {card.hasCardPin
                        ? "Change your card PIN for POS & ATM"
                        : "Set a PIN for POS & ATM payments"}
                    </p>
                  </div>
                  <ChevronRight className="w-4 h-4 text-muted-foreground" />
                </button>

                )}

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

                {/*
                  ── Connected Subscriptions: only where the issuer can answer ─────
                  Swerv has no merchant-token API, so this opened a screen whose only possible
                  outcome was "Something went wrong on our side. Please try again" — a retry prompt
                  for the impossible, and an invitation to raise a support ticket about a feature the
                  card does not have. Freezing the card stops every charge on it and is a real
                  provider call.
                */}
                {card.supportsMerchantTokens === false ? null : (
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

                )}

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
                        <li>The card will be cancelled and will stop working immediately.</li>
                        <li><strong>This cannot be undone.</strong> A terminated card can never be reactivated.</li>
                        <li>You will need to create a new card if you want another one.</li>
                        <li>Withdraw any remaining balance first — terminate does not move funds for you.</li>
                      </ul>
                    </div>
                  </div>

                  {hasPin && (
                    <>
                      {/*
                        Passkey step-up, attempted automatically once this
                        confirmation is actually open — `enabled` is gated on
                        `deleteConfirm` for the identical reason
                        PinConfirmSheet gates on `open`: this whole card
                        detail sheet mounts well before the customer taps
                        "Terminate", and without the gate the OS prompt would
                        fire on mount, not on intent.
                      */}
                      <WebauthnStepUpChrome
                        scope="card_terminate"
                        enabled={deleteConfirm}
                        onAuthorized={(nonce) =>
                          terminateMutation.mutate({ cardId: card.cardId, webauthnAuthorization: nonce })
                        }
                      />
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
                    </>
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
        {/* The PIN prompt, raised by "View Card Details". Revealing a full PAN and
            CVV is now PIN-gated server-side. See `pinAction`. */}
        {pinSheet}
      </Layout>
    );
  }

  /* ── CREATE CARD SCREEN ── */
  if (view.screen === "create") {
    // One live card per currency, matching the server's own limit.
    const selectedCurrencyHeld = liveCards.some(
      (c) => (c.currency ?? "").toUpperCase() === newCurrency,
    );
    return (
      <Layout title="New Card" onBack={() => setView({ screen: "list" })}>
        <div className="max-w-md mx-auto space-y-5">
          <div>
            <h2 className="text-xl font-bold">Create Virtual Card</h2>
            <p className="text-sm text-muted-foreground mt-1">Choose your card currency type.</p>
          </div>

          {issuanceProjection && (
            <div
              className={`rounded-2xl border p-4 flex items-start gap-3 ${
                issuanceProjection.status === "SUCCEEDED"
                  ? "border-success/30 bg-success-surface"
                  : isTerminalIssuanceStatus(issuanceProjection.status)
                    ? "border-warning/30 bg-warning-surface"
                    : "border-info/30 bg-info-surface"
              }`}
              data-testid="card-issuance-progress"
            >
              {issuanceInProgress
                ? <Loader2 className="w-5 h-5 text-info animate-spin shrink-0" />
                : issuanceProjection.status === "SUCCEEDED"
                  ? <CheckCircle2 className="w-5 h-5 text-success shrink-0" />
                  : <AlertCircle className="w-5 h-5 text-warning shrink-0" />}
              <div>
                <p className="text-sm font-bold">
                  {issuanceInProgress ? "Card creation in progress" : "Card request updated"}
                </p>
                <p className="text-xs mt-1 leading-relaxed">{issuanceCustomerMessage(issuanceProjection)}</p>
                <p className="text-micro text-muted-foreground mt-1">
                  Request {issuanceProjection.issuanceId.slice(0, 8)} · Leaving this page does not cancel it.
                </p>
              </div>
            </div>
          )}

          {canCreate && view.screen === "create" && !eligibilityReady && (
            <div
              className={`rounded-xl border p-4 text-xs leading-relaxed ${
                eligibilityQ.isError
                  ? "border-destructive/30 bg-destructive/10 text-destructive"
                  : "border-info/30 bg-info-surface text-info"
              }`}
              data-testid="card-eligibility-status"
            >
              {eligibilityQ.isLoading
                ? "Checking card eligibility…"
                : eligibilityPending
                  ? (eligibilityQ.data?.message ?? "We are setting up your card profile. This page will update automatically.")
                  : (eligibilityQ.data?.message ?? "Card creation is unavailable until your profile is ready.")}
            </div>
          )}

          {/*
            Currencies the customer ALREADY holds a live card in are shown as
            taken rather than offered.

            The server permits one live card per currency and answers
            `CARD_LIMIT_REACHED`. Nothing here knew that, so somebody with a USD
            card was invited to create a second one, read the fee, tapped a button
            priced "$3", and got an error — which is the other half of the reported
            "trying to add card but getting error". Terminated cards do not count,
            matching the server, so replacing a card still works.
          */}
          <div className="grid grid-cols-2 gap-3">
            {(["USD", "NGN"] as const).map((curr) => {
              const alreadyHeld = liveCards.some((c) => (c.currency ?? "").toUpperCase() === curr);
              const selected = newCurrency === curr;
              return (
                <button
                  key={curr}
                  onClick={() => !alreadyHeld && setNewCurrency(curr)}
                  disabled={alreadyHeld}
                  aria-disabled={alreadyHeld}
                  className={`rounded-2xl border p-4 text-left transition-all ${
                    alreadyHeld
                      ? "border-border/40 bg-muted/40 opacity-60 cursor-not-allowed"
                      : selected
                        ? "border-primary bg-primary/5 shadow-sm"
                        : "border-border/60 bg-card hover:border-border"
                  }`}
                  data-testid={`button-currency-${curr}`}
                >
                  <CurrencyBadge currency={curr} />
                  <p className="font-semibold text-sm text-foreground mt-2">
                    {curr === "USD" ? "USD Card" : "NGN Card"}
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {alreadyHeld
                      ? "You already have one — terminate it to create another"
                      : curr === "USD"
                        ? "For global online payments"
                        : "For local Nigerian payments"}
                  </p>
                </button>
              );
            })}
          </div>

          {/*
            Creating a card is a real, immediate wallet debit. The price is quoted
            by the server (which owns the FX rate the USD price converts at) and
            shown before the customer commits — the button is disabled until it
            has loaded, so nobody is ever charged a figure they were not shown.
          */}
          {/*
            ── The card scheme, USD only ──────────────────────────────────────────
            On a dark swatch rather than a plain tile, for two reasons that agree: both marks are
            reversed artwork drawn for a dark card face, and somebody choosing between two networks is
            better served by seeing what the card will look like than by reading two words.

            No picker for naira — Verve is the only naira scheme the issuer supports, and a control
            with one option is worse than none.
          */}
          {newCurrency === "USD" && (
            <div className="space-y-2">
              <p className="text-micro font-bold tracking-wider text-muted-foreground">CARD NETWORK</p>
              <div className="grid grid-cols-2 gap-3">
                {(["MASTERCARD", "VISA"] as const).map((n) => {
                  const selected = newNetwork === n;
                  return (
                    <button
                      key={n}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setNewNetwork(n)}
                      data-testid={`button-network-${n}`}
                      className={`rounded-2xl border p-4 text-left transition-all ${
                        selected
                          ? "border-primary bg-primary/5 shadow-sm"
                          : "border-border/60 bg-card hover:border-border"
                      }`}
                    >
                      <div className="h-10 rounded-lg bg-[#1C1C1E] flex items-center justify-center">
                        {n === "MASTERCARD" ? <MastercardLogo size={22} /> : <VisaLogo width={36} />}
                      </div>
                      <p className="font-semibold text-sm text-foreground mt-2">
                        {n === "MASTERCARD" ? "Mastercard" : "Visa"}
                      </p>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {n === "MASTERCARD"
                          ? "Widely accepted for international payments"
                          : "Accepted by some merchants that decline Mastercard"}
                      </p>
                    </button>
                  );
                })}
              </div>
              <p className="text-xs text-muted-foreground">
                Same price either way. You cannot change the network after the card is created.
              </p>
            </div>
          )}

          <div className="rounded-2xl border border-border/60 bg-card divide-y divide-border/50 overflow-hidden">
            <div className="px-4 pt-3 pb-2.5">
              <p className="text-micro font-bold tracking-wider text-muted-foreground">
                PRICING · {newCurrency}
              </p>
            </div>
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-foreground">Card creation</p>
                <p className="text-xs text-muted-foreground">One-off</p>
              </div>
              <span className="text-lg font-bold tabular-nums whitespace-nowrap" data-testid="text-issuance-fee">
                {pricingLoading
                  ? "…"
                  : issuanceFeeNgn === null
                    ? "Unavailable"
                    : newCurrency === "USD"
                      ? issuancePriced
                      : `₦${issuanceFeeNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`}
              </span>
            </div>

            {/*
              ── The naira cost and the rate it converts at ───────────────────────
              
              A USD card is PRICED in dollars but PAID in naira, and the naira figure was
              deliberately removed from this row once because "it moves with the rate, so it
              dates the moment it is rendered". That objection was right about a static number
              and is answered by a live one: this re-quotes on an interval, and the create
              request refuses a price the customer did not see, so the figure cannot go stale
              without either refreshing or being rejected.
              
              Its own rows rather than appended to the price, which is what made that row wrap
              onto three lines.
            */}
            {newCurrency === "USD" && (
              <>
                <div className="flex items-center justify-between gap-4 px-4 py-3">
                  <p className="text-xs text-muted-foreground">You pay</p>
                  <span
                    className="text-sm font-bold tabular-nums whitespace-nowrap text-foreground"
                    data-testid="text-issuance-ngn"
                  >
                    {quoteLoading || !issuanceQuote
                      ? "…"
                      : `₦${issuanceQuote.amountNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-4 px-4 py-3">
                  <p className="text-xs text-muted-foreground">Rate applied</p>
                  <span
                    className="text-xs tabular-nums whitespace-nowrap text-muted-foreground"
                    data-testid="text-issuance-rate"
                  >
                    {quoteLoading || !issuanceQuote || issuanceQuote.baseRate === null
                      ? "…"
                      : `₦${issuanceQuote.baseRate.toLocaleString("en-NG", { minimumFractionDigits: 2 })} = $1`}
                  </span>
                </div>
              </>
            )}
          </div>

          {/*
            THE FEATURE BANNER, in place of the explainer paragraph.

            The paragraph it replaced was four sentences of grey text doing three jobs at
            once — selling the product, quoting an FX rate and listing a suspension schedule
            — and reading like terms and conditions on the screen where somebody decides to
            buy. The maintenance fee moved to the confirmation dialog, which is where a
            recurring charge belongs: beside the button that starts it, not above it.
          */}
          <div className="rounded-2xl border border-primary/15 bg-primary/5 p-4 flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
              {newCurrency === "USD"
                ? <Globe className="w-5 h-5 text-primary" />
                : <ShoppingBag className="w-5 h-5 text-primary" />}
            </div>
            <div className="min-w-0">
              <p className="text-sm font-bold text-foreground">
                {newCurrency === "USD" ? "Unlock Global Payments" : "Shop Anywhere in Nigeria"}
              </p>
              <p className="text-xs text-muted-foreground leading-relaxed mt-0.5">
                {newCurrency === "USD"
                  ? "Spend limitlessly on international subscriptions and stores—funded instantly from Naira."
                  : "Pay in Naira with no conversion and no recurring fee—straight from your wallet."}
              </p>
            </div>
          </div>

          {pricingError && (
            <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive leading-relaxed">
              We couldn't load the current card pricing. We won't create a card until
              we can show you exactly what it costs — please try again in a moment.
            </div>
          )}

          {/*
            Both blocking conditions are stated here rather than left to the server
            to reject. A disabled button with a reason beside it is a better answer
            than an enabled button and an error toast.
          */}
          {selectedCurrencyHeld && (
            <div className="rounded-xl border border-border/60 bg-muted/40 p-4 text-xs text-muted-foreground leading-relaxed">
              You already have a live {newCurrency} card. PulsePay allows one card per
              currency — terminate the existing one from its Card Settings first, and
              withdraw any balance before you do.
            </div>
          )}

          <Button
            className="w-full h-11"
            onClick={() => {
              if (!createIdempotencyKey) setCreateIdempotencyKey(newIdempotencyKey());
              setConfirmCreate(true);
            }}
            disabled={
              createMutation.isPending ||
              issuanceInProgress ||
              pricingLoading ||
              quoteLoading ||
              !pricing ||
              !issuanceQuote ||
              // Mirrors the server: below Tier 2, eligibility, and one live card per currency.
              !canCreate ||
              !eligibilityReady ||
              selectedCurrencyHeld
            }
            data-testid="button-confirm-create"
          >
            {issuanceInProgress || createMutation.isPending || pricingLoading ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Plus className="w-4 h-4 mr-2" />}
            {issuanceInProgress
              ? `Creating your ${issuanceProjection?.currency ?? newCurrency} card…`
              : pricingLoading
              ? "Checking price…"
              : !pricing
                ? "Pricing unavailable"
                : !canCreate
                  ? "Tier 2 verification needed"
                  : !eligibilityReady
                    ? eligibilityPending ? "Setting up your card profile…" : "Card profile not ready"
                  : selectedCurrencyHeld
                    ? `You already have a ${newCurrency} card`
                    : issuanceFeeNgn === 0
                      ? `Create ${newCurrency} Card`
                      : newCurrency === "USD"
                        ? `Create ${newCurrency} Card — ${issuancePriced}`
                        : `Create ${newCurrency} Card — ₦${issuanceFeeNgn!.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`}
          </Button>
        </div>

        {/*
          The confirmation. Two actions: Cancel reads as the safe default, and the paying
          action carries the amount so nobody confirms a figure they would have to scroll up
          to check.
        */}
        {confirmCreate && (
          <div
            className="fixed inset-0 bg-black/50 z-50 flex items-end justify-center p-0 sm:items-center sm:p-4"
            onClick={(e) => {
              if (e.target === e.currentTarget && !createMutation.isPending) {
                setConfirmCreate(false);
                setCreateIdempotencyKey(null);
              }
            }}
          >
            <div className="bg-card border border-border rounded-t-2xl sm:rounded-2xl w-full sm:max-w-sm p-6 space-y-4 shadow-xl" data-testid="dialog-confirm-create">
              <div className="flex items-start gap-3">
                <div className="w-11 h-11 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
                  <CreditCard className="w-5 h-5 text-primary" />
                </div>
                <div className="min-w-0">
                  <p className="font-bold">
                    Create your {newCurrency} card?
                  </p>
                  {/*
                    The naira figure, because naira is what leaves the wallet.
                    
                    "$3 will be debited" was true about the price and silent about the amount —
                    the customer confirmed a dollar figure and a different-looking number left
                    their account. The dollar price is still named, because that is what they are
                    buying and what an admin edit changes.
                  */}
                  <p className="text-xs text-muted-foreground mt-0.5" data-testid="text-confirm-amount">
                    {newCurrency === "USD"
                      ? issuanceQuote
                        ? `₦${issuanceQuote.amountNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })} will be debited from your wallet now (${issuancePriced}).`
                        : `${issuancePriced} will be debited from your wallet now.`
                      : `₦${issuanceFeeNgn!.toLocaleString("en-NG", { minimumFractionDigits: 2 })} will be debited from your wallet now.`}
                  </p>
                </div>
              </div>

              {/*
                The recurring charge, stated plainly and only for the card that has one.
                This is the disclosure that used to be a clause in a paragraph nobody reads.
              */}
              {newCurrency === "USD" && maintenancePriced && maintenanceEveryDays && (
                <div className="rounded-xl border border-warning/25 bg-warning-surface p-3 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
                  <p className="text-xs text-warning leading-relaxed">
                    USD Virtual Cards incur a {maintenancePriced} monthly maintenance fee charged
                    every {maintenanceEveryDays} days starting from creation.
                  </p>
                </div>
              )}

              {/*
                Authorisation. The server requires the transaction PIN for this debit, so the
                dialog that takes the money has to collect it — a "Confirm & Pay" button with
                nothing behind it would simply fail with PIN_REQUIRED.

                `enabled={confirmCreate}` on the passkey chrome for the same reason it is gated on
                the terminate flow: this dialog's contents mount before the customer has expressed
                any intent, and an ungated prompt would fire the OS dialog on mount.
              */}
              {hasPin && (
                <>
                  <WebauthnStepUpChrome
                    scope="card_create"
                    enabled={confirmCreate}
                    onAuthorized={(nonce) => {
                      setConfirmCreate(false);
                      createMutation.mutate({ webauthnAuthorization: nonce });
                    }}
                  />
                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-foreground">Transaction PIN</label>
                    <input
                      type="password"
                      inputMode="numeric"
                      maxLength={4}
                      value={createPin}
                      onChange={(e) => setCreatePin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                      placeholder="••••"
                      className="w-full h-11 rounded-xl border border-border bg-background px-4 text-center tracking-[0.5em] font-mono text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
                      data-testid="input-create-pin"
                    />
                  </div>
                </>
              )}

              <div className="flex gap-2">
                <Button
                  variant="outline"
                  className="flex-1 h-11"
                  disabled={createMutation.isPending}
                  onClick={() => {
                    setConfirmCreate(false);
                    setCreatePin("");
                    setCreateIdempotencyKey(null);
                  }}
                  data-testid="button-cancel-create"
                >
                  Cancel
                </Button>
                <Button
                  className="flex-1 h-11"
                  /*
                   * Held until four digits are in. The server would refuse a short PIN anyway, but
                   * spending one of only four attempts on a value the client can see is incomplete
                   * is how a customer gets locked out of money-out for 24 hours by a typo.
                   */
                  disabled={createMutation.isPending || (hasPin && createPin.length !== 4)}
                  onClick={() => {
                    setConfirmCreate(false);
                    createMutation.mutate({ ...(hasPin ? { pin: createPin } : {}) });
                    setCreatePin("");
                  }}
                  data-testid="button-pay-create"
                >
                  {createMutation.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                  {newCurrency === "USD"
                    ? issuanceQuote
                      ? `Confirm & Pay ₦${issuanceQuote.amountNgn.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`
                      : `Confirm & Pay ${issuancePriced}`
                    : `Confirm & Pay ₦${issuanceFeeNgn!.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`}
                </Button>
              </div>
            </div>
          </div>
        )}
      </Layout>
    );
  }

  /* ── CARD LIST (HOME) ── */

  /*
   * The second copy of the blanket PIN gate lived here and is gone too.
   *
   * It was unreachable — the first copy returned before this line — so it was dead
   * code that still looked like a control. Both are replaced by the server-side
   * gate on the two endpoints that need one; see `pinAction`.
   */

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
                disabled={issuanceInProgress}
                className="rounded-full bg-white/10 hover:bg-white/20 border border-white/10 text-white shadow-lg text-xs px-4 h-9 disabled:opacity-60"
                data-testid="button-create-card"
              >
                {issuanceInProgress
                  ? <><Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" /> Issuing</>
                  : <><Plus className="w-3.5 h-3.5 mr-1.5" /> New Card</>}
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

        {issuanceProjection && (
          <button
            type="button"
            onClick={() => setView({ screen: "create" })}
            className="mb-6 w-full text-left rounded-2xl border border-info/30 bg-info-surface px-4 py-3.5 flex items-start gap-3"
            data-testid="card-issuance-banner"
          >
            {issuanceInProgress
              ? <Loader2 className="w-5 h-5 text-info animate-spin shrink-0 mt-0.5" />
              : <AlertCircle className="w-5 h-5 text-warning shrink-0 mt-0.5" />}
            <span>
              <span className="block font-bold text-sm">
                {issuanceInProgress ? `${issuanceProjection.currency} card is being created` : "Card request updated"}
              </span>
              <span className="block text-sm mt-0.5">{issuanceCustomerMessage(issuanceProjection)}</span>
            </span>
          </button>
        )}

        {/*
          ── An outstanding reversed withdrawal ──
          Above the quick actions, because two of them are the things it blocks. Shown even
          with no cards: the debt outlives a terminated card, and the restriction on
          transfers does not care whether a card still exists.
        */}
        {recovery?.restricted ? (
          <div
            className="mb-6 rounded-2xl border border-warning/30 bg-warning-surface px-4 py-3.5 flex items-start gap-3"
            data-testid="card-recovery-banner"
          >
            <AlertCircle className="w-5 h-5 text-warning shrink-0 mt-0.5" />
            <div className="min-w-0">
              <p className="font-bold text-sm text-warning">
                ₦{Number(recovery.outstandingNgn).toLocaleString("en-NG", { minimumFractionDigits: 2 })} to settle
              </p>
              <p className="text-sm text-warning/90 mt-0.5">
                A card withdrawal was reversed after it had been paid to your wallet. Outgoing
                payments are paused until it is settled — add money and we'll recover it
                automatically, then everything returns to normal.
              </p>
            </div>
          </div>
        ) : null}

        {/* ── Quick Actions ── */}
        {!isLoading && safeCards.length > 0 && canCreate && (
          <div className="flex items-center gap-3 mb-6 px-1">
            <button
              onClick={() => setView({ screen: "create" })}
              disabled={issuanceInProgress}
              className="flex flex-col items-center gap-1.5 flex-1 py-3 rounded-2xl bg-card border border-border/60 hover:border-primary/30 hover:bg-primary/5 transition-all duration-200 disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <div className="w-9 h-9 rounded-xl bg-primary/10 flex items-center justify-center">
                {issuanceInProgress
                  ? <Loader2 className="w-4 h-4 text-primary animate-spin" />
                  : <Plus className="w-4 h-4 text-primary" />}
              </div>
              <span className="text-caption font-medium text-muted-foreground">
                {issuanceInProgress ? "Issuing" : "Create"}
              </span>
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
            {/*
              Names the tier the server actually requires. This said "Complete your
              BVN verification", which is Tier 1 — so a customer who had done
              exactly that came back, found the message still showing, and had no
              way to know that what was really wanted was the Tier 2 NIN check.
            */}
            <p className="text-xs text-warning leading-relaxed">
              {kycTier >= 1
                ? "Virtual cards need Tier 2 verification (your NIN). Your BVN is already verified."
                : "Virtual cards need Tier 2 verification. Start with your BVN, then your NIN."}{" "}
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
                          <StatusBadge card={card} />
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
                          <StatusBadge card={card} />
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
