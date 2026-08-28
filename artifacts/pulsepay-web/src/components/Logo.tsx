import { Link } from "wouter";
import { useAuth } from "@/hooks/use-auth";
import { PulsePayLockup } from "@/components/brand/PulsePayMark";

/**
 * The clickable PulsePay lock-up used in headers and on auth/marketing pages.
 *
 * Deliberately thin: it owns the LINK behaviour and nothing about how the brand
 * looks. It previously hand-rolled its own copy of the wordmark —
 * `Pulse<span className="text-primary">Pay</span>` — duplicating
 * `PulsePayLockup` exactly. Two copies of a two-tone wordmark is how "Pay" ends
 * up a different colour from "Pay" on the next screen, or disappears on one of
 * them when a background changes and only one copy gets the fix.
 *
 * `tone` is forwarded so a caller placing the logo on a dark or coral surface can
 * say so. Anything other than the default gets a solid-white wordmark, which is
 * the only treatment that keeps both halves of the name readable on a fill.
 */
export function Logo({
  className = "",
  tone = "auto",
  size = 36,
}: {
  className?: string;
  tone?: "auto" | "onDark" | "onLight" | "onPrimary";
  size?: number;
}) {
  const { isAuthenticated } = useAuth();
  const dest = isAuthenticated ? "/dashboard" : "/";

  return (
    <Link href={dest} aria-label="PulsePay home">
      {/*
        `min-w-0` on the link target and no truncation anywhere inside: the whole
        point is that this element is never the thing that gets clipped. If a
        header runs out of room, the neighbouring text truncates instead.
      */}
      <div
        className={`inline-flex shrink-0 cursor-pointer items-center transition-transform hover:scale-[1.02] ${className}`}
      >
        <PulsePayLockup size={size} tone={tone} />
      </div>
    </Link>
  );
}
