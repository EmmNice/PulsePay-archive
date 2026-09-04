import { useEffect, useRef, useState } from "react";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { apiRequest } from "@/lib/queryClient";
import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";

/**
 * Verify who owns a meter or a smartcard, BEFORE the money moves.
 *
 * ## Why this had to exist on web
 *
 * Mobile has verified electricity and cable customers since #275, whose title says the point:
 * "Verify the meter / smartcard holder BEFORE the money moves." Web never got it. A customer
 * paying from the browser could mistype one digit of a meter number and send their money to a
 * stranger's account, with no confirmation step and nothing to recover it — utility payments are
 * not reversible and the provider has no idea a mistake was made.
 *
 * That is a money-safety gap, not a cosmetic parity gap, which is why it is the first of the
 * bill-screen differences to be closed.
 *
 * ## Why the Pay button is NOT gated on a successful lookup
 *
 * Only `checking` and `not_found` block payment. `unavailable` and `unsupported` deliberately do
 * not.
 *
 * "This meter does not exist" is a reason to stop. "We cannot reach the biller right now" is not —
 * it is our problem, and treating them the same would mean a provider outage silently disables all
 * electricity and cable payments across the platform, at the exact moment customers are most
 * likely to need them. So an unavailable check shows a caution and lets the customer proceed on
 * their own judgement, which is the behaviour they had before verification existed at all.
 *
 * ## Why the server never returns an error status
 *
 * `POST /api/bills/verify-customer` answers 200 for every outcome, with a `status` this component
 * renders. That is deliberate on the server side too: "could not check" and "does not exist" need
 * different words, and only the second should give a customer pause.
 */

export type VerifyStateKind = "idle" | "checking" | "found" | "not_found" | "unavailable" | "unsupported";

interface Props {
  label: string;
  placeholder: string;
  value: string;
  onChange: (v: string) => void;
  kind: "electricity" | "cable";
  /** The biller, e.g. "ikeja-electric". Verification cannot run without one. */
  productKey: string | null;
  /** The specific package, where the biller needs it to resolve a name. */
  itemId?: string;
  /** The verified name, or null the moment the input changes. */
  onVerified?: (name: string | null) => void;
  /** So the page can gate its Pay button. See the note above on which states block. */
  onStateChange?: (state: VerifyStateKind) => void;
  /** Shortest input worth spending a lookup on. Meters vary; 10 is the NUBAN-ish floor. */
  minDigits?: number;
  disabled?: boolean;
}

interface State {
  kind: VerifyStateKind;
  name?: string;
  detail?: string;
}

export function CustomerVerifyField({
  label,
  placeholder,
  value,
  onChange,
  kind,
  productKey,
  itemId,
  onVerified,
  onStateChange,
  minDigits = 10,
  disabled,
}: Props) {
  const [state, setState] = useState<State>({ kind: "idle" });
  /*
   * Monotonic token, so a slow reply for an old number cannot overwrite the result for the one
   * currently on screen. Without it, typing 1234567890 then correcting to 1234567891 can leave the
   * FIRST meter's name displayed next to the second meter's number — the customer would then
   * confirm a payment against a name that does not belong to the account being paid, which is
   * worse than showing no name at all.
   */
  const token = useRef(0);

  /** One place to set state and notify, so the two can never disagree. */
  const apply = (next: State) => {
    setState(next);
    onStateChange?.(next.kind);
  };

  useEffect(() => {
    const digits = value.replace(/\D/g, "");
    token.current += 1;
    const current = token.current;

    if (!productKey || digits.length < minDigits) {
      apply({ kind: "idle" });
      onVerified?.(null);
      return;
    }

    apply({ kind: "checking" });
    // Cleared immediately: a name from the previous number must not survive a keystroke.
    onVerified?.(null);

    // Debounced, so typing a meter number is one lookup rather than eleven.
    const timer = setTimeout(async () => {
      try {
        const res = await apiRequest("POST", "/api/bills/verify-customer", {
          kind,
          productKey,
          customerId: digits,
          ...(itemId ? { itemId } : {}),
        });
        const result = (await res.json()) as {
          status: "ok" | "not_found" | "unsupported" | "unavailable";
          customerName?: string;
          detail?: string;
        };
        if (token.current !== current) return; // superseded by a newer number

        if (result.status === "ok" && result.customerName) {
          apply({ kind: "found", name: result.customerName, detail: result.detail });
          onVerified?.(result.customerName);
          return;
        }
        /*
         * `ok` with no name falls through to here, and is treated as "could not verify" rather
         * than as "not found". The distinction matters: an empty name is our problem or the
         * biller's, not evidence that the customer's meter is invalid — so it must not block the
         * payment or tell them their number is wrong.
         */
        apply({
          kind:
            result.status === "not_found" ? "not_found"
            : result.status === "unsupported" ? "unsupported"
            : "unavailable",
        });
        onVerified?.(null);
      } catch {
        /*
         * A network failure is "we could not check", never "this does not exist". Mapping it to
         * `not_found` would block a legitimate payment and tell the customer their meter is
         * invalid, which is both wrong and alarming.
         */
        if (token.current !== current) return;
        apply({ kind: "unavailable" });
        onVerified?.(null);
      }
    }, 600);

    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, productKey, itemId, kind, minDigits]);

  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/[^0-9]/g, ""))}
        placeholder={placeholder}
        inputMode="numeric"
        disabled={disabled}
        className="h-12 text-base tracking-wide font-semibold"
        data-testid={`input-verify-${kind}`}
      />

      {/*
        A skeleton row rather than a spinner, so the block does not change height when the answer
        arrives — a card that grows by 56px under the cursor moves the Pay button just as somebody
        reaches for it.
      */}
      {state.kind === "checking" && (
        <div className="flex items-center gap-2 rounded-xl border border-border/50 bg-muted/30 px-3.5 py-3" data-testid="verify-checking">
          <Loader2 className="w-4 h-4 animate-spin text-muted-foreground shrink-0" />
          <div className="flex-1 space-y-1.5">
            <div className="h-2.5 w-24 rounded bg-muted animate-pulse" />
            <div className="h-2 w-40 rounded bg-muted/70 animate-pulse" />
          </div>
        </div>
      )}

      {state.kind === "found" && (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-success/30 bg-success-surface px-3.5 py-3"
          data-testid="verify-found"
        >
          <CheckCircle2 className="w-4 h-4 text-success shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-micro font-bold uppercase tracking-wider text-success">Verified</p>
            {/* The name is the whole point of the component, so it is the largest thing in it. */}
            <p className="font-bold text-base text-foreground truncate">{state.name}</p>
            {state.detail && <p className="text-xs text-muted-foreground mt-0.5">{state.detail}</p>}
          </div>
        </div>
      )}

      {state.kind === "not_found" && (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-3"
          data-testid="verify-not-found"
        >
          <AlertTriangle className="w-4 h-4 text-destructive shrink-0 mt-0.5" />
          <p className="text-xs text-destructive leading-relaxed">
            We couldn't find that {kind === "electricity" ? "meter" : "smartcard"} number. Check it
            against the {kind === "electricity" ? "meter" : "decoder"} before paying — utility
            payments cannot be reversed.
          </p>
        </div>
      )}

      {(state.kind === "unavailable" || state.kind === "unsupported") && (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-warning/30 bg-warning-surface px-3.5 py-3"
          data-testid="verify-unavailable"
        >
          <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
          <p className="text-xs text-muted-foreground leading-relaxed">
            {state.kind === "unsupported"
              ? "This biller doesn't support name checks."
              : "We couldn't check the name right now."}{" "}
            You can still pay — please double-check the number first, because utility payments
            cannot be reversed.
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * Whether a verification state should stop a payment.
 *
 * Exported and pure so the pages share one rule and it can be tested. `checking` blocks because
 * the answer is seconds away and paying into an unverified number when the check is in flight is
 * needless. `not_found` blocks because it is evidence of a mistake. The other two do not block —
 * see the note at the top of this file.
 */
export function verifyBlocksPayment(state: VerifyStateKind): boolean {
  return state === "checking" || state === "not_found";
}
