import { ShieldCheck, Lock, Fingerprint } from "lucide-react";

/*
 * The row of badges under the sign-in and sign-up forms.
 *
 * Defined once here because it was previously two byte-identical `TrustBadges`
 * functions, one in `Login.tsx` and one in `Signup.tsx`. Two hand-typed copies of a
 * claim about security is how the pair drifts — one gets corrected and the other keeps
 * telling the customer something the product no longer does. Same reasoning as
 * `RECEIPT_TAGLINE` being a single named constant.
 *
 * Each badge has to be something the code actually does, because this row sits directly
 * above a password field and is doing the work of reassurance:
 *
 *   - "Licensed financial institution" — customer balances are held with a licensed
 *     Payment Service Bank and PulsePay runs on its rails. This replaces "Powered by
 *     Licensed Banks", which was wrong twice: there is one institution, not several, and
 *     it is a Payment Service Bank rather than a commercial bank. The wording here
 *     matches `Services.tsx`, which is the disclosure page for exactly this claim.
 *   - "256-bit encryption" — AES-256-GCM for identity details and card numbers
 *     (`piiCrypto.ts`), and TLS on the wire.
 *   - "PIN on every payment" — `requirePinForDebit` / `checkPinForDebit` gate every
 *     money-moving route, enforced server-side. This replaces "Bank-grade Security",
 *     which said nothing checkable.
 *
 * A badge that cannot be traced to code does not belong in this list.
 */
const BADGES = [
  { icon: ShieldCheck, label: "Licensed financial institution" },
  { icon: Lock, label: "256-bit encryption" },
  { icon: Fingerprint, label: "PIN on every payment" },
];

/** Trust badges shown below the form on the auth pages. */
export function TrustBadges() {
  return (
    <div className="flex items-center justify-center gap-4 flex-wrap mt-6">
      {BADGES.map((b) => (
        <div key={b.label} className="flex items-center gap-1.5 text-muted-foreground">
          <b.icon className="w-3.5 h-3.5 opacity-60" />
          <span className="text-xs font-medium">{b.label}</span>
        </div>
      ))}
    </div>
  );
}
