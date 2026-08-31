import { Link, useLocation } from "wouter";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, ShieldCheck, AlertTriangle, Sparkles, RefreshCw, Check, Copy } from "lucide-react";
import { useState } from "react";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { copyText } from "@/lib/clipboard";

/**
 * The customer's financial-account state, on the dashboard.
 *
 * ## What this replaces
 *
 * `{virtualAccount ? <chip/> : <div className="mb-5" />}` — an empty spacer. With
 * no account the customer was told nothing: no explanation, no call to action, no
 * retry. Worse, the dashboard's query did `if (!r.ok) return null`, throwing away a
 * 404 body that already contained `code: "PROVISIONING_FAILED"` and the actual
 * provider reason. And the KYC banner above it hides once `kycTier >= 1`, so a
 * customer whose provisioning had failed saw no account number, no error, and no
 * banner — three separate silences at once.
 *
 * Every state now says what it is and what to do about it. The four states come
 * from `/api/onboarding/status`'s single `nextAction`, resolved server-side, so the
 * client cannot disagree with the server about what is needed.
 */
export function AccountState({ compact = false }: { compact?: boolean }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const [copied, setCopied] = useState(false);

  const { data: status, isLoading } = useQuery<any>({
    queryKey: ["/api/onboarding/status"],
    queryFn: () => apiRequest("GET", "/api/onboarding/status").then((r) => r.json()),
    staleTime: 60_000,
  });

  const { data: account } = useQuery<any>({
    queryKey: ["/api/virtual-account"],
    queryFn: async () => {
      const r = await apiRequest("GET", "/api/virtual-account");
      // Deliberately do not swallow the body: the 404 carries the reason.
      return r.json().catch(() => null);
    },
    retry: false,
    enabled: !!status?.account?.provisioned,
    staleTime: 10 * 60_000,
  });

  /**
   * Generate the 9PSB account.
   *
   * Posts to the endpoint that already existed, `/api/virtual-account/create`,
   * rather than adding another provisioning path — the comments on that route
   * record that every call site which re-implemented the request broke, because
   * each one omitted a field the provider requires.
   */
  const generate = useMutation({
    mutationFn: () => apiRequest("POST", "/api/virtual-account/create", {}).then((r) => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/onboarding/status"] });
      queryClient.invalidateQueries({ queryKey: ["/api/virtual-account"] });
      toast({ title: "Account ready", description: "Your PulsePay account number has been generated." });
    },
    onError: (e: any) => {
      const code = e?.body?.code ?? e?.code;
      /*
       * Route on the code, do not just echo the message.
       *
       * The client previously showed the server's sentence in a toast and left the
       * customer on the same screen with nothing to press — for every one of
       * KYC_TIER_REQUIRED, ONBOARDING_INCOMPLETE, BVN_MISSING, GENDER_REQUIRED and
       * PROVIDER_UNAVAILABLE, which need five different actions.
       */
      if (code === "KYC_TIER_REQUIRED" || code === "BVN_MISSING") {
        toast({ title: "Verify your identity first", description: "We need your BVN to open your account." });
        navigate("/kyc");
        return;
      }
      if (code === "ONBOARDING_INCOMPLETE") {
        toast({
          title: "Finish your profile",
          description: (e?.body?.missing ?? []).join(" · ") || "A few details are still needed.",
        });
        navigate("/onboarding");
        return;
      }
      if (code === "GENDER_REQUIRED") {
        toast({ title: "One more detail", description: e?.body?.message });
        navigate("/onboarding");
        return;
      }
      toast({
        title: "Could not generate your account",
        description: e?.body?.message ?? e.message,
        variant: "destructive",
      });
    },
  });

  if (isLoading || !status) {
    return <div className="mb-5 h-8" aria-hidden="true" />;
  }

  const next = status.account?.nextAction as string;
  const accountNumber = account?.accountNumber;
  /*
   * The real bank name when the provider gives one — that IS the customer's bank,
   * it appears on their statement and on anything they use to receive money, so it
   * has to be shown. Only the fallback is generic: naming our provider on a record
   * that has not come back yet tells the customer nothing and puts a third party's
   * brand in front of them.
   */
  const bankName = account?.bankName || "PulsePay";

  // ── Account exists: show it ────────────────────────────────────────────────
  if (status.account?.provisioned && accountNumber) {
    return (
      <button
        onClick={() => {
          /*
           * The tick used to appear whether or not anything was copied: `navigator.clipboard`
           * is undefined outside a secure context, the optional chain quietly evaluated to
           * undefined, and `setCopied(true)` ran regardless. So the UI confirmed a copy that
           * had not happened and the customer pasted whatever was there before.
           *
           * `copyText` also adds a fallback path for those browsers, so on most of them the
           * copy now genuinely succeeds rather than merely claiming to.
           */
          copyText(accountNumber)
            .then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1800);
            })
            .catch(() => {});
        }}
        className="mb-5 inline-flex items-center gap-1.5 rounded-lg border border-foreground/20 bg-foreground/10 px-3 py-1.5 font-mono text-xs text-foreground/70 transition-colors hover:bg-foreground/15"
        data-testid="button-copy-account"
        aria-label={`Copy account number ${accountNumber}`}
      >
        <span aria-hidden="true">{bankName} | {accountNumber}</span>
        {copied
          ? <Check className="ml-0.5 h-3 w-3 text-success" aria-hidden="true" />
          : <Copy className="ml-0.5 h-2.5 w-2.5 opacity-60" aria-hidden="true" />}
      </button>
    );
  }

  const shell = "mb-5 w-full rounded-xl border px-3.5 py-3 text-left transition-colors";

  // ── Onboarding unfinished ──────────────────────────────────────────────────
  if (next === "COMPLETE_ONBOARDING") {
    return (
      <Link href="/onboarding">
        <button className={`${shell} border-warning/30 bg-warning-surface/60 hover:bg-warning-surface`} data-testid="account-finish-onboarding">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            <span className="text-caption font-bold text-warning">Finish setting up your profile</span>
          </div>
          {status.missing?.length ? (
            <p className="mt-0.5 text-micro text-warning/80">{status.missing[0]}</p>
          ) : null}
        </button>
      </Link>
    );
  }

  // ── Needs identity verification ────────────────────────────────────────────
  if (next === "VERIFY_IDENTITY") {
    return (
      <Link href="/kyc">
        <button className={`${shell} border-primary/30 bg-primary-surface hover:brightness-[0.98]`} data-testid="account-verify-identity">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="text-caption font-bold text-foreground">Verify your identity to generate your account</span>
          </div>
          <p className="mt-0.5 text-micro text-muted-foreground">
            Add your BVN — it takes about a minute.
          </p>
        </button>
      </Link>
    );
  }

  // ── Provisioning failed: say why, and offer a retry ────────────────────────
  if (next === "RETRY_PROVISIONING") {
    return (
      <div className={`${shell} border-destructive/30 bg-destructive-surface`} data-testid="account-provisioning-failed">
        <div className="flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
          <span className="text-caption font-bold text-destructive">Your account could not be created</span>
        </div>
        {/*
          The actual provider reason. The API has always returned this; the
          dashboard discarded it and showed an empty space instead.
        */}
        <p className="mt-0.5 break-words text-micro text-destructive/80">
          {status.account.provisioningError}
        </p>
        <button
          onClick={() => generate.mutate()}
          disabled={generate.isPending}
          className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-destructive px-3 py-1.5 text-micro font-bold text-destructive-foreground disabled:opacity-60"
          data-testid="button-retry-provisioning"
        >
          {generate.isPending
            ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            : <RefreshCw className="h-3 w-3" aria-hidden="true" />}
          Try again
        </button>
      </div>
    );
  }

  // ── Ready to generate ──────────────────────────────────────────────────────
  return (
    <div className={`${shell} border-primary/30 bg-primary-surface`} data-testid="account-generate">
      <div className="flex items-center gap-2">
        <Sparkles className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <span className="text-caption font-bold text-foreground">You don't have an account number yet</span>
      </div>
      <p className="mt-0.5 text-micro text-muted-foreground">
        Generate it to receive money from any Nigerian bank.
      </p>
      <button
        onClick={() => generate.mutate()}
        disabled={generate.isPending}
        className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-primary-fill px-3 py-1.5 text-micro font-bold text-primary-foreground disabled:opacity-60"
        data-testid="button-generate-account"
      >
        {generate.isPending ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : null}
        {generate.isPending ? "Generating…" : "Generate Account"}
      </button>
    </div>
  );
}
