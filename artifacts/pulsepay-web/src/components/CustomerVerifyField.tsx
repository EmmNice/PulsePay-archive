import { useEffect, useRef, useState } from "react";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { apiRequest } from "@/lib/queryClient";
import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";

export type VerifyStateKind = "idle" | "checking" | "found" | "not_found" | "unavailable" | "unsupported";

interface Props {
  label: string;
  placeholder: string;
  value: string;
  onChange: (v: string) => void;
  kind: "electricity" | "cable";
  productKey: string | null;
  itemId?: string;
  onVerified?: (name: string | null) => void;
  onStateChange?: (state: VerifyStateKind) => void;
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
  const token = useRef(0);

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
    onVerified?.(null);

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
        if (token.current !== current) return;

        if (result.status === "ok" && result.customerName) {
          apply({ kind: "found", name: result.customerName, detail: result.detail });
          onVerified?.(result.customerName);
          return;
        }
        apply({
          kind:
            result.status === "not_found" ? "not_found"
            : result.status === "unsupported" ? "unsupported"
            : "unavailable",
        });
        onVerified?.(null);
      } catch {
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

      {}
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
            {}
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

export function verifyBlocksPayment(state: VerifyStateKind): boolean {
  return state === "checking" || state === "not_found";
}
