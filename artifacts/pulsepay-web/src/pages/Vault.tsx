import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CurrencyInput } from "@/components/CurrencyInput";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, newIdempotencyKey } from "@/lib/queryClient";
import { useWallet } from "@/hooks/use-wallet";
import {
  PiggyBank, Plus, Lock, AlertTriangle, Loader2,
  CheckCircle2, ChevronRight, Calendar, X, ChevronDown, Check, Wallet, Clock, ShieldCheck, Undo2,
  Trash2
} from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { formatDate } from "@/lib/formatDate";
import { toUserMessage } from "@/lib/errors";
import { ApiError } from "@/lib/queryClient";
import { PinVerifyModal } from "@/components/PinVerifyModal";
import { PinSetupModal } from "@/components/PinSetupModal";

interface VaultSaving {
  id: number;
  name: string;
  targetAmount: string;
  savedAmount: string;
  interestRate: string;
  lockUntil?: string;
  isLocked: boolean;
  isBroken: boolean;
  isCompleted: boolean;
  createdAt: string;
}

/**
 * A vault withdrawal in flight, as `GET /api/vault/payouts` sends it.
 *
 * A withdrawal is no longer instant: the money leaves the vault, waits thirty minutes, and is
 * then credited — and until it settles the customer can cancel and get the principal back. That
 * window is the whole anti-fraud point of the delay, so this list is not decoration. Without it
 * a withdrawn vault reads ₦0.00 with nothing in the wallet accounting for the difference, which
 * is indistinguishable from money having gone missing.
 *
 * `cancellable` and `minutesRemaining` are computed SERVER-SIDE, on purpose. Deriving them here
 * from `availableAt` against the browser clock would show a Cancel button the server refuses
 * (clock behind) or hide one that would have worked (clock ahead) — and the second costs the
 * customer their savings in the exact case this exists for.
 */
interface VaultPayout {
  id: number;
  vaultId: number;
  vaultName: string | null;
  gross: number;
  penalty: number;
  net: number;
  status: "pending" | "credited" | "cancelled" | "failed";
  requestedAt: string;
  availableAt: string;
  holdMinutes: number;
  minutesRemaining: number;
  cancellable: boolean;
}

type ViewState =
  | { screen: "home" }
  | { screen: "card"; vault: VaultSaving }
  | { screen: "withdraw"; vault: VaultSaving }
  | { screen: "deposit"; vault: VaultSaving };

/**
 * `withdrawing` is passed in rather than derived, because it CANNOT be derived from the row.
 *
 * A vault mid-withdrawal has `is_broken = true` and `saved_amount = 0` — byte-for-byte identical
 * to one paid out weeks ago. One is finished; the other is minutes from finishing and can still
 * be stopped. Only the payout list knows which.
 */
function statusLabel(v: VaultSaving, withdrawing = false): { label: string; color: string } {
  if (withdrawing) return { label: "Withdrawing", color: "bg-warning-surface text-warning" };
  if (v.isCompleted) return { label: "Matured", color: "bg-success-surface text-success" };
  if (v.isBroken) return { label: "Closed", color: "bg-muted text-muted-foreground" };
  const locked = v.isLocked && v.lockUntil && new Date() < new Date(v.lockUntil);
  if (locked) return { label: "Locked", color: "bg-info-surface text-info" };
  return { label: "Active", color: "bg-primary/10 text-primary" };
}

function isLockActive(v: VaultSaving): boolean {
  return !!(v.isLocked && v.lockUntil && new Date() < new Date(v.lockUntil));
}

/**
 * Early-break rate for STATIC PRODUCT COPY only — a button label and the
 * create-vault explainer, neither of which has a vault to quote against yet.
 *
 * The server is authoritative. Every figure the customer actually confirms comes
 * from GET /api/vault/:id/withdraw-preview, which is computed by the same
 * function that performs the charge. This constant exists so the two remaining
 * pieces of prose are not two more independent copies of the number; it must
 * never be used to compute a payout.
 *
 * Mirrors VAULT_EARLY_BREAK_PENALTY_LABEL in api-server/src/vault/policy.ts.
 */
export const EARLY_BREAK_RATE_COPY = "2.5%";

export default function Vault() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: walletData } = useWallet();
  const walletBalance = parseFloat(walletData?.balance ?? "0");
  const [view, setView] = useState<ViewState>({ screen: "home" });
  const [depositAmt, setDepositAmt] = useState("");
  const [newName, setNewName] = useState("");
  const [newTarget, setNewTarget] = useState("");
  const [lockOption, setLockOption] = useState<"flexible" | "7" | "14" | "21" | "30" | "90" | "180" | "custom">("flexible");
  const [customDate, setCustomDate] = useState("");
  const [showLockDropdown, setShowLockDropdown] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  /*
   * ── The PIN step, which was MISSING ─────────────────────────────────────────
   *
   * `POST /api/vault/:id/withdraw` sits behind `requirePinForDebit`, which reads
   * `req.body.pin`. This page sent `undefined` as the body, so every withdrawal from the web app
   * was refused with `PIN_REQUIRED` — surfaced as a generic "Withdrawal failed" toast, which
   * reads as a server problem rather than as a missing security step the customer could satisfy.
   *
   * The gate itself is right and recent: the withdraw route used to accept a session token alone,
   * so anyone holding one could empty every vault on the account. Hardening the server without
   * giving the client a way to pass is the same asymmetry `bills-pin-step-up.test.ts` was written
   * about — four bill screens were hardened server-side and left unable to pay.
   *
   * Passkey step-up is offered on the same `transfer` scope the bill flows use, so a customer with
   * a registered passkey never types a PIN to retrieve their own savings.
   */
  const [withdrawPinOpen, setWithdrawPinOpen] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);
  const [showPinSetup, setShowPinSetup] = useState(false);

  /*
   * The short periods were missing here as well as on mobile. A vault pays no interest and costs
   * 2.5% to break, so the useful commitment is often a fortnight — "leave this alone until payday".
   * Without them a customer saving for something three weeks out had to pick a month and plan to
   * pay the penalty, or pick Flexible and get no commitment at all.
   *
   * Kept in step with `LOCK_OPTIONS` in pulsepay-mobile/lib/vaultLogic.ts. Two clients offering
   * different lock periods is the same defect as the two offering different DISCOs.
   */
  const LOCK_OPTIONS = [
    { id: "flexible" as const, label: "Flexible (No Lock)" },
    { id: "7" as const, label: "7 Days (1 Week)" },
    { id: "14" as const, label: "14 Days (2 Weeks)" },
    { id: "21" as const, label: "21 Days (3 Weeks)" },
    { id: "30" as const, label: "30 Days (1 Month)" },
    { id: "90" as const, label: "90 Days (3 Months)" },
    { id: "180" as const, label: "180 Days (6 Months)" },
    { id: "custom" as const, label: "Custom Duration (Calendar Picker)" },
  ];

  const getLockDays = () => {
    if (lockOption === "flexible") return 0;
    if (lockOption === "custom") {
      if (!customDate) return 0;
      const diff = Math.ceil((new Date(customDate).getTime() - Date.now()) / 86400000);
      return Math.max(1, diff);
    }
    return parseInt(lockOption);
  };

  const { data: vaults = [], isLoading } = useQuery<VaultSaving[]>({ queryKey: ["/api/vault"] });
  const safeVaults = Array.isArray(vaults) ? vaults : [];
  const activeVaults = safeVaults.filter((v) => !v.isBroken);
  const totalLocked = activeVaults.reduce((s, v) => s + parseFloat(v.savedAmount), 0);


  const createMutation = useMutation({
    mutationFn: (data: any) => apiRequest("POST", "/api/vault/create", data).then((r) => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      toast({ title: "Vault created!" });
      setShowCreate(false);
      setNewName(""); setNewTarget(""); setLockOption("flexible"); setCustomDate("");
    },
    onError: (e: any) => toast({ title: "Failed", description: toUserMessage(e, "transfer"), variant: "destructive" }),
  });

  const depositMutation = useMutation({
    mutationFn: ({ id, amount }: { id: number; amount: number }) =>
      apiRequest("POST", `/api/vault/${id}/deposit`, { amount }).then((r) => r.json()),
    onSuccess: (_data: any, vars: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      toast({ title: "₦" + Number(vars.amount).toLocaleString("en-NG") + " saved to vault", description: "Your wallet has been debited successfully." });
      setDepositAmt("");
      setView({ screen: "home" });
    },
    onError: (e: any) => {
      const msg = e?.message || "";
      const friendly = msg.toLowerCase().includes("fetch") || msg.toLowerCase().includes("network")
        ? "Connection error — please check your internet and try again."
        : msg || "Deposit failed. Please try again.";
      toast({ title: "Deposit failed", description: friendly, variant: "destructive" });
    },
  });

  /**
   * Authoritative penalty quote for the vault being withdrawn.
   *
   * Withdrawal is irreversible, so the customer must be shown the real cost
   * before confirming — and it must be the server's figure, not a number the
   * client derived for itself.
   */
  const withdrawVaultId = view.screen === "withdraw" ? view.vault.id : null;
  const { data: quote, isLoading: quoteLoading, isError: quoteError } = useQuery<{
    saved: number; penalty: number; payout: number; isEarlyBreak: boolean;
    penaltyRate: number; penaltyRateLabel: string; lockUntil: string | null; message: string;
    holdMinutes?: number; settlementNote?: string;
  }>({
    queryKey: ["/api/vault", withdrawVaultId, "withdraw-preview"],
    queryFn: () => apiRequest("GET", `/api/vault/${withdrawVaultId}/withdraw-preview`).then((r) => r.json()),
    enabled: withdrawVaultId !== null,
    staleTime: 0,
  });

  /**
   * Withdrawals in flight.
   *
   * Polled every 30s so the countdown moves and the panel clears itself when the money lands,
   * without the customer reloading to find out whether their savings still exist.
   */
  const { data: payouts = [] } = useQuery<VaultPayout[]>({
    queryKey: ["/api/vault/payouts"],
    refetchInterval: 30_000,
  });
  const safePayouts = Array.isArray(payouts) ? payouts : [];
  const inFlight = safePayouts.filter((p) => p.status === "pending");
  const pendingFor = (vaultId: number) => inFlight.find((p) => p.vaultId === vaultId);

  /**
   * Call back a withdrawal before it settles.
   *
   * No PIN and no confirmation dialog, deliberately. Cancelling moves no money outward — it puts
   * the customer's own principal back in their own vault — so the worst outcome of an accidental
   * tap is a withdrawal that did not happen, and they can simply withdraw again. An extra
   * confirmation step here would slow down the one person who most needs this button: somebody
   * who has just been emailed about a withdrawal they did not make.
   */
  const cancelMutation = useMutation({
    mutationFn: (payoutId: number) =>
      apiRequest("POST", `/api/vault/payouts/${payoutId}/cancel`).then((r) => r.json()),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      queryClient.invalidateQueries({ queryKey: ["/api/vault/payouts"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      toast({
        title: "Withdrawal cancelled",
        description: data?.message ?? "The money is back in your vault. No penalty was charged.",
      });
    },
    onError: (e: any) => {
      /*
       * A closed window is a state, not a retryable error. The customer needs telling that the
       * money is arriving whether they wanted it to or not — and the list is refetched so the
       * button disappears rather than inviting another attempt.
       */
      queryClient.invalidateQueries({ queryKey: ["/api/vault/payouts"] });
      toast({
        title: "Could not cancel",
        description: toUserMessage(e, "transfer"),
        variant: "destructive",
      });
    },
  });

  /** The in-flight panel. Rendered on the home list and on a vault's own card. */
  const PayoutPanel = ({ payout }: { payout: VaultPayout }) => (
    <div
      className="rounded-2xl border border-warning/30 bg-warning-surface p-4 space-y-3"
      data-testid={`vault-payout-${payout.id}`}
    >
      <div className="flex items-center gap-2 text-warning">
        <Clock className="w-4 h-4 shrink-0" />
        <span className="text-xs font-semibold">
          {payout.minutesRemaining <= 0
            ? "Arriving now"
            : `Arriving in about ${payout.minutesRemaining} minute${payout.minutesRemaining === 1 ? "" : "s"}`}
        </span>
      </div>
      <div>
        <p className="text-2xl font-bold text-foreground leading-tight">
          ₦{payout.net.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
        </p>
        <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
          {payout.penalty > 0
            ? `₦${payout.gross.toLocaleString("en-NG")} left ${payout.vaultName ?? "your vault"}, less a ₦${payout.penalty.toLocaleString("en-NG")} early-break penalty. We've emailed you the details.`
            : `₦${payout.gross.toLocaleString("en-NG")} left ${payout.vaultName ?? "your vault"} and is on its way to your wallet. We've emailed you the details.`}
        </p>
      </div>
      {payout.cancellable ? (
        <>
          <Button
            variant="outline"
            className="w-full h-10"
            onClick={() => cancelMutation.mutate(payout.id)}
            disabled={cancelMutation.isPending}
            data-testid={`button-cancel-payout-${payout.id}`}
          >
            {cancelMutation.isPending ? (
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
            ) : (
              <Undo2 className="w-4 h-4 mr-2" />
            )}
            Cancel withdrawal
          </Button>
          <p className="text-micro text-muted-foreground leading-relaxed">
            Cancelling puts the full ₦{payout.gross.toLocaleString("en-NG")} straight back into
            this vault. No penalty is charged.
          </p>
        </>
      ) : (
        <p className="text-micro text-muted-foreground leading-relaxed">
          This withdrawal can no longer be cancelled — it is being paid into your wallet now.
        </p>
      )}
    </div>
  );

  /**
   * Close an empty vault.
   *
   * Reported as *"I created a vault by mistake and now I can't see where to cancel it"* — and there
   * was nowhere: no close endpoint, no delete control, and the only exit was to withdraw ₦0.00,
   * which is now correctly refused. Without this, that fix would leave the customer with a vault
   * they could neither use nor remove.
   *
   * No PIN, unlike `withdrawMutation` above, and that is not an inconsistency: the server enforces
   * emptiness as a compare-and-set, so nothing here can move money. Demanding a PIN to delete
   * nothing teaches customers to type it on request.
   */
  const closeMutation = useMutation({
    mutationFn: (id: number) =>
      apiRequest("POST", `/api/vault/${id}/close`, undefined, {
        // A double click on a slow connection must not become a second attempt whose answer is a
        // confusing "not found" on an action that had in fact just worked.
        idempotencyKey: newIdempotencyKey(),
      }).then((r) => r.json()),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      /*
       * Closing cancels the vault's auto-fund schedule server-side, in the same transaction. Left
       * stale, this page would show a next funding date on a vault that no longer exists.
       */
      queryClient.invalidateQueries({ queryKey: ["/api/vault/auto-fund"] });
      // Back to the list: the vault this view is about has just ceased to exist.
      setView({ screen: "home" });
      toast({ title: "Vault closed", description: data?.message ?? "The vault has been removed." });
    },
    onError: (e: any) => {
      // Refetched, because "still holds money" and "withdrawal in progress" both mean this page is
      // out of date — and the control should disappear rather than invite another attempt.
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      toast({
        title: "Could not close this vault",
        description: toUserMessage(e, "transfer"),
        variant: "destructive",
      });
    },
  });

  /**
   * Confirm, then close. Irreversible — there is no reopen — so it is not a one-tap action.
   */
  const closeVault = (v: { id: number; name: string }) => {
    if (
      !window.confirm(
        `Close "${v.name}"?\n\nThis vault is empty, so nothing will be moved. ` +
          `It will be removed from your vaults and this cannot be undone.`,
      )
    ) {
      return;
    }
    closeMutation.mutate(v.id);
  };

  const withdrawMutation = useMutation({
    mutationFn: ({ id, auth }: { id: number; auth: { pin?: string; webauthnAuthorization?: string } }) =>
      apiRequest(
        "POST",
        `/api/vault/${id}/withdraw`,
        {
          // Sent WITH the withdrawal, never verified separately, so one attempt is spent per real
          // attempt. See the note on `withdrawPinOpen` for why this was absent.
          ...(auth.pin ? { pin: auth.pin } : {}),
          ...(auth.webauthnAuthorization ? { webauthnAuthorization: auth.webauthnAuthorization } : {}),
        },
        { idempotencyKey: newIdempotencyKey() },
      ).then((r) => r.json()),
    onSuccess: (data: any) => {
      setWithdrawPinOpen(false);
      setPinError(null);
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      queryClient.invalidateQueries({ queryKey: ["/api/vault/payouts"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      /*
       * "On its way", not "credited". Nothing has been credited — the money is held for thirty
       * minutes and this toast used to promise a wallet balance that will not change for another
       * half hour. The server's own `settlement.message` is preferred so the number of minutes in
       * this toast, in the email and in the job that settles cannot be three different numbers.
       */
      const payout = Number(data.payout || 0);
      const holdMinutes = Number(data?.settlement?.holdMinutes ?? 30);
      toast({
        title: "Withdrawal on its way",
        description:
          data?.settlement?.message ??
          `₦${payout.toLocaleString("en-NG")} will reach your wallet in about ${holdMinutes} minutes. You can cancel before then.`,
      });
      setView({ screen: "home" });
    },
    onError: (e: any) => {
      /*
       * A PIN problem is not a failed withdrawal — nothing was claimed, nothing moved — so the
       * customer stays on the keypad with the reason on it rather than being told the withdrawal
       * failed. Reporting a mistyped PIN as a failure is both wrong and alarming when the subject
       * is somebody's savings.
       */
      const code = e instanceof ApiError ? e.code : undefined;
      if (code === "WRONG_PIN" || code === "PIN_REQUIRED") {
        setPinError(toUserMessage(e, "transfer"));
        const left = (e as any)?.body?.attemptsLeft ?? (e as any)?.data?.attemptsLeft;
        setPinAttemptsLeft(typeof left === "number" ? left : null);
        setWithdrawPinOpen(true);
        return;
      }
      if (code === "PIN_SETUP_REQUIRED") {
        setWithdrawPinOpen(false);
        setShowPinSetup(true);
        return;
      }
      if (code === "ACCOUNT_LOCKED") {
        // The keypad is worse than useless while locked — every entry is refused before it is
        // compared.
        setWithdrawPinOpen(false);
        toast({ title: "Account locked", description: toUserMessage(e, "transfer"), variant: "destructive" });
        return;
      }
      setWithdrawPinOpen(false);
      const msg = e?.message || "";
      const friendly = msg.toLowerCase().includes("fetch") || msg.toLowerCase().includes("network")
        ? "Connection error — please check your internet and try again."
        : msg || "Withdrawal failed. Please try again.";
      toast({ title: "Withdrawal failed", description: friendly, variant: "destructive" });
    },
  });

  /* ── WITHDRAWAL SCREEN ── */
  if (view.screen === "withdraw") {
    const v = view.vault;

    // The figures shown here are QUOTED BY THE SERVER, from the same function
    // that performs the charge. They used to be recalculated in this component
    // from its own hardcoded rate, which made the client a second, independent
    // definition of the fee. If the two ever disagreed, the customer would
    // confirm one number and be charged another — and the client's copy is the
    // one they actually read before deciding.
    const saved = quote ? quote.saved : parseFloat(v.savedAmount);
    const locked = quote ? quote.isEarlyBreak : isLockActive(v);
    const penalty = quote ? quote.penalty : 0;
    const payout = quote ? quote.payout : saved;
    const penaltyRateLabel = quote?.penaltyRateLabel ?? "";

    return (
      <Layout title="Withdraw Funds" onBack={() => setView({ screen: "card", vault: v })}>
        <div className="max-w-md mx-auto">
          <h2 className="text-xl font-bold mb-1">Withdraw Funds</h2>
          <p className="text-sm text-muted-foreground mb-6">{v.name}</p>

          {/* Summary card */}
          <div className="rounded-2xl border border-border/60 bg-card divide-y divide-border/50 mb-5">
            <div className="flex items-center justify-between px-4 py-3.5">
              <span className="text-sm text-muted-foreground">Original Principal</span>
              <span className="font-semibold text-sm">₦{saved.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
            </div>
            {locked && penalty > 0 && (
              <div className="flex items-center justify-between px-4 py-3.5">
                <span className="text-sm text-destructive">Early Break Penalty ({penaltyRateLabel})</span>
                <span className="font-semibold text-sm text-destructive">− ₦{penalty.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
              </div>
            )}
            <div className="flex items-center justify-between px-4 py-3.5 bg-muted/30">
              <span className="text-sm font-bold">Net Payout</span>
              <span className="font-bold text-base">₦{payout.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
            </div>
          </div>

          {locked && penalty > 0 && (
            <div className="flex gap-2.5 p-3.5 rounded-xl bg-warning-surface border border-warning/30 mb-5">
              <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
              <div className="text-xs text-warning leading-relaxed">
                <strong>Early withdrawal warning.</strong> This vault is locked until{" "}
                {formatDate(v.lockUntil!, "dd MMM yyyy")}. Breaking it early incurs a{" "}
                <strong>{penaltyRateLabel} penalty</strong> on your saved principal.
              </div>
            </div>
          )}

          {/*
            The hold, stated BEFORE they confirm. Confirming a withdrawal is agreeing to both the
            amount and when it arrives, and the second used to be "immediately" without anybody
            having to say so.
          */}
          <div className="flex gap-2.5 p-3.5 rounded-xl bg-warning-surface border border-warning/30 mb-5">
            <ShieldCheck className="w-4 h-4 text-warning shrink-0 mt-0.5" />
            <div className="text-xs text-muted-foreground leading-relaxed">
              <strong className="text-warning">
                Arrives in about {quote?.holdMinutes ?? 30} minutes.
              </strong>{" "}
              {quote?.settlementNote ??
                `For your security, vault withdrawals arrive about ${quote?.holdMinutes ?? 30} minutes after you confirm. We'll email you straight away, and you can cancel any time before it lands.`}
            </div>
          </div>

          {quoteError && (
            <div className="flex gap-2.5 p-3.5 rounded-xl bg-destructive/10 border border-destructive/30 mb-5">
              <AlertTriangle className="w-4 h-4 text-destructive shrink-0 mt-0.5" />
              <div className="text-xs text-destructive leading-relaxed">
                We couldn't work out what this withdrawal would cost. Please try again in a moment
                — we won't withdraw anything until we can show you the exact figure.
              </div>
            </div>
          )}

          {/*
            Confirmation is blocked until the server has quoted the cost. Letting
            the customer confirm against a placeholder would be agreeing to a
            charge they were never shown.

            ── And blocked when there is nothing to withdraw ────────────────────
            This tested `!quote` — whether a quote ARRIVED — and never its value. An empty vault is
            quoted honestly as `payout: 0`, so both apps offered a live "Withdraw ₦0.00" button, and
            it went through: the vault was retired, its auto-funding cancelled and a receipt emailed
            for nothing. `storage.withdrawFromVault` now refuses it outright; this stops the option
            being offered. The deposit control on this page has always been gated on a positive
            amount — only withdraw was missing it.
          */}
          <Button
            variant="destructive"
            className="w-full h-11 font-semibold"
            onClick={() => { setPinError(null); setWithdrawPinOpen(true); }}
            disabled={withdrawMutation.isPending || quoteLoading || !quote || payout <= 0}
            data-testid={`button-confirm-withdraw-${v.id}`}
          >
            {withdrawMutation.isPending || quoteLoading ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
            {quoteLoading
              ? "Working out your payout…"
              : !quote
                ? "Payout unavailable"
                : payout <= 0
                  ? "Nothing to withdraw"
                  : `Withdraw ₦${payout.toLocaleString("en-NG", { minimumFractionDigits: 2 })}`}
          </Button>
          {quote && payout <= 0 ? (
            <p className="text-xs text-muted-foreground mt-2 text-center">
              This vault is empty. Add money to it, or close it from the vault list.
            </p>
          ) : null}

          {/*
            The step-up. Closing it returns to the confirmation with the quote intact — nothing has
            been sent, so nothing is half-done and the vault is untouched.
          */}
          {withdrawPinOpen && (
            <PinVerifyModal
              open={true}
              onClose={() => { setWithdrawPinOpen(false); setPinError(null); }}
              pinError={pinError}
              attemptsLeft={pinAttemptsLeft}
              title="Confirm withdrawal"
              description={`Enter your transaction PIN to withdraw ₦${payout.toLocaleString("en-NG", { minimumFractionDigits: 2 })} from ${v.name}.`}
              onVerified={(pin) => withdrawMutation.mutate({ id: v.id, auth: { pin } })}
              webauthnScope="transfer"
              onWebauthnAuthorized={(nonce) =>
                withdrawMutation.mutate({ id: v.id, auth: { webauthnAuthorization: nonce } })
              }
              loading={withdrawMutation.isPending}
            />
          )}

          <PinSetupModal open={showPinSetup} onClose={() => setShowPinSetup(false)} />
        </div>
      </Layout>
    );
  }

  /* ── DEPOSIT SCREEN ── */
  if (view.screen === "deposit") {
    const v = view.vault;
    const depositParsed = parseFloat(depositAmt) || 0;
    const balanceAfter = walletBalance - depositParsed;
    const insufficient = depositParsed > 0 && depositParsed > walletBalance;

    return (
      <Layout title="Add to Vault" onBack={() => setView({ screen: "card", vault: v })}>
        <div className="max-w-md mx-auto">
          <h2 className="text-xl font-bold mb-1">Add to Vault</h2>
          <p className="text-sm text-muted-foreground mb-6">{v.name}</p>

          {/* Live wallet balance card */}
          <div className="rounded-2xl border border-border/60 bg-card divide-y divide-border/40 mb-5">
            <div className="flex items-center justify-between px-4 py-3.5">
              <div className="flex items-center gap-2">
                <Wallet className="w-4 h-4 text-muted-foreground" />
                <span className="text-sm text-muted-foreground">Available Balance</span>
              </div>
              <span className="font-bold text-sm">
                ₦{walletBalance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
              </span>
            </div>
            {depositParsed > 0 && (
              <div className="flex items-center justify-between px-4 py-3.5 bg-muted/30">
                <span className="text-sm text-muted-foreground">Balance after deposit</span>
                <span className={`font-bold text-sm ${insufficient ? "text-destructive" : "text-foreground"}`}>
                  ₦{Math.max(0, balanceAfter).toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                </span>
              </div>
            )}
          </div>

          <div className="space-y-4">
            <div className="space-y-1">
              <Label>Amount (₦)</Label>
              {/*
                The shared amount field — see components/CurrencyInput.tsx.

                `min="100"` is dropped along with `type="number"`, and it was enforcing nothing:
                `min` only participates in native form validation, and this field is not inside a
                form that submits — the button reads the state directly.

                Worth recording that the ₦100 floor it implied does not exist anywhere. The
                button guards `depositParsed <= 0`, and `POST /api/vault/:id/deposit` guards
                `!parsed || parsed <= 0`. So a ₦1 deposit was always accepted, and the attribute
                was advertising a rule the product does not have. Not inventing one here — a
                minimum is a business decision, not a formatting one — but it should be either
                enforced on the server or dropped from the UI on purpose.
              */}
              <CurrencyInput
                placeholder="0.00"
                value={depositAmt}
                onChangeValue={setDepositAmt}
                data-testid="input-deposit-amount"
              />
              {insufficient && (
                <p className="text-xs text-destructive font-medium flex items-center gap-1.5 mt-1">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  Amount exceeds your available balance
                </p>
              )}
            </div>
            <div className="flex gap-2">
              {[500, 1000, 5000, 10000].map((amt) => (
                <button
                  key={amt}
                  onClick={() => setDepositAmt(String(amt))}
                  className="flex-1 py-2 rounded-xl border border-border/60 text-xs font-semibold hover:bg-muted transition-colors"
                >
                  ₦{amt.toLocaleString()}
                </button>
              ))}
            </div>
            <Button
              className="w-full h-11"
              disabled={!depositAmt || depositParsed <= 0 || insufficient || depositMutation.isPending}
              onClick={() => depositMutation.mutate({ id: v.id, amount: depositParsed })}
              data-testid="button-confirm-deposit"
            >
              {depositMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
              Add ₦{depositAmt ? Number(depositAmt).toLocaleString() : "0"} to Vault
            </Button>
          </div>
        </div>
      </Layout>
    );
  }

  /* ── VAULT CARD DETAIL SCREEN ── */
  if (view.screen === "card") {
    const v = view.vault;
    const locked = isLockActive(v);
    const progress = Math.min(100, (parseFloat(v.savedAmount) / parseFloat(v.targetAmount)) * 100);
    const pending = pendingFor(v.id);
    const { label, color } = statusLabel(v, !!pending);

    return (
      <Layout title="Vault" onBack={() => setView({ screen: "home" })}>
        <div className="max-w-md mx-auto">

          {/* Clean vault card */}
          <div className="rounded-2xl border border-border/60 bg-card shadow-sm overflow-hidden mb-5" data-testid={`vault-detail-${v.id}`}>
            <div className="px-5 pt-5 pb-4">
              <div className="flex items-start justify-between mb-4">
                <div>
                  <p className="text-xs text-muted-foreground uppercase tracking-wider font-medium mb-0.5">Vault Name</p>
                  <h3 className="font-bold text-lg text-foreground">{v.name}</h3>
                </div>
                <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${color}`}>{label}</span>
              </div>

              {/* Balance */}
              <div className="mb-4">
                <p className="text-xs text-muted-foreground mb-0.5">Saved</p>
                <p className="text-3xl font-bold text-foreground">
                  ₦{parseFloat(v.savedAmount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                </p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Target: ₦{parseFloat(v.targetAmount).toLocaleString("en-NG", { minimumFractionDigits: 2 })}
                </p>
              </div>

              {/* Progress bar */}
              <div className="mb-4">
                <div className="flex justify-between text-xs text-muted-foreground mb-1.5">
                  <span>{progress.toFixed(0)}% of goal</span>
                  <span>{v.isLocked ? "Locked vault" : "Flexible vault"}</span>
                </div>
                <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                  <div
                    className="h-full rounded-full bg-primary transition-all"
                    style={{ width: `${progress}%` }}
                  />
                </div>
              </div>

              {/* Maturity date */}
              {v.isLocked && v.lockUntil && (
                <div className="flex items-center gap-2 py-3 px-3.5 rounded-xl bg-muted/40 border border-border/40">
                  <Calendar className="w-4 h-4 text-muted-foreground shrink-0" />
                  <div>
                    <p className="text-xs text-muted-foreground">Maturity Date</p>
                    <p className="text-sm font-semibold text-foreground">
                      {formatDate(v.lockUntil, "dd MMM yyyy")}
                      {locked && (
                        <span className="ml-2 text-xs text-muted-foreground font-normal">
                          ({formatDistanceToNow(new Date(v.lockUntil), { addSuffix: true })})
                        </span>
                      )}
                    </p>
                  </div>
                </div>
              )}
            </div>

            {v.isCompleted && !pending && (
              <div className="px-5 pb-4">
                <div className="flex items-center gap-2 text-sm text-success font-semibold">
                  <CheckCircle2 className="w-4 h-4" />
                  Vault matured! Your funds are ready.
                </div>
              </div>
            )}
          </div>

          {/*
            WHERE THE MONEY IS.

            While a withdrawal is in flight this vault legitimately reads ₦0.00 and the wallet has
            not moved. Without this panel that is indistinguishable from savings having vanished —
            which is the complaint the hold was built to answer, arrived at from the other side.
          */}
          {pending && <div className="mb-5"><PayoutPanel payout={pending} /></div>}

          {/*
            Actions are suppressed while a payout is in flight. Offering "Withdraw" on a vault
            that is already being withdrawn produces nothing but a "already withdrawn" error, and
            "Add Funds" would be refused too — the deposit path requires an unbroken vault.
          */}
          {!v.isBroken && !pending && (
            <div className="space-y-2">
              {!v.isCompleted && (
                <Button
                  variant="outline"
                  className="w-full h-11"
                  onClick={() => setView({ screen: "deposit", vault: v })}
                  data-testid={`button-deposit-${v.id}`}
                >
                  <Plus className="w-4 h-4 mr-2" /> Add Funds
                </Button>
              )}
              {/*
                ── AN EMPTY VAULT GETS "CLOSE", NOT "WITHDRAW" ───────────────────
                
                Withdraw is hidden at a zero balance for the same reason it is hidden on a broken
                vault two lines up: it could only ever answer "there is nothing to withdraw". It
                used to be offered and it used to WORK — retiring the vault, cancelling its
                auto-funding and emailing a ₦0.00 receipt.
                
                In its place, the exit that did not exist. A vault created by mistake could not be
                removed by any means: no close endpoint, no delete control, and the only way out was
                that ₦0.00 withdrawal. Offered ONLY at a zero balance, so closing can never become a
                second way to move money out of a vault and bypass the thirty-minute hold.
              */}
              {parseFloat(v.savedAmount) <= 0 ? (
                <Button
                  variant="ghost"
                  className="w-full h-11 text-muted-foreground hover:text-foreground"
                  onClick={() => closeVault(v)}
                  disabled={closeMutation.isPending}
                  data-testid={`button-close-vault-${v.id}`}
                >
                  <Trash2 className="w-4 h-4 mr-2" />
                  {closeMutation.isPending ? "Closing…" : "Close this vault"}
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  className="w-full h-11 text-destructive hover:text-destructive hover:bg-destructive/10"
                  onClick={() => setView({ screen: "withdraw", vault: v })}
                  data-testid={`button-withdraw-${v.id}`}
                >
                  {locked ? (
                    <><Lock className="w-4 h-4 mr-2" />Break Vault ({EARLY_BREAK_RATE_COPY} penalty)</>
                  ) : (
                    "Withdraw All Funds"
                  )}
                </Button>
              )}
            </div>
          )}
          {v.isBroken && !pending && (
            <p className="text-center text-sm text-muted-foreground">This vault has been closed.</p>
          )}
        </div>
      </Layout>
    );
  }

  /* ── HOME SCREEN ── */
  return (
    <Layout>
      <div className="max-w-md mx-auto space-y-5">

        {/* Hero — Total Locked Balance */}
        <div className="rounded-2xl bg-card border border-border/60 px-5 py-5 shadow-sm">
          <p className="text-xs text-muted-foreground uppercase tracking-wider font-medium mb-1">Total Saved</p>
          <p className="text-4xl font-bold text-foreground leading-tight">
            ₦{totalLocked.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
          </p>
          <div className="flex items-center gap-4 mt-3">
            <span className="text-xs text-muted-foreground">
              {activeVaults.filter((v) => !v.isCompleted && !v.isBroken).length} active vault{activeVaults.length !== 1 ? "s" : ""}
            </span>
            <span className="text-xs text-muted-foreground">
              {activeVaults.filter((v) => v.isCompleted).length} matured
            </span>
          </div>
        </div>

        {/*
          Withdrawals in flight, above everything else.

          Deliberately at the top and not buried in the list: this is money that has left a vault
          and not yet arrived, and for those minutes it is the only thing on this page a customer
          might need to act on.
        */}
        {inFlight.length > 0 && (
          <div className="space-y-2">
            {inFlight.map((p) => (
              <PayoutPanel key={p.id} payout={p} />
            ))}
          </div>
        )}

        {/* Create vault */}
        {!showCreate ? (
          <Button
            onClick={() => setShowCreate(true)}
            className="w-full h-11"
            data-testid="button-new-vault"
          >
            <Plus className="w-4 h-4 mr-2" /> Create New Vault
          </Button>
        ) : (
          <div className="rounded-2xl border border-border/60 bg-card p-5 space-y-4 shadow-sm">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-base">New Vault</h3>
              <button onClick={() => setShowCreate(false)} className="p-1.5 rounded-lg hover:bg-muted transition-colors">
                <X className="w-4 h-4 text-muted-foreground" />
              </button>
            </div>
            <div className="space-y-1">
              <Label>Vault Name</Label>
              <Input placeholder="e.g. Emergency Fund, iPhone" value={newName} onChange={(e) => setNewName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>Target Amount (₦)</Label>
              {/*
                The shared amount field. The placeholder here already read "100,000" WITH the
                separator that `type="number"` made it impossible for the field to produce — so
                the hint showed a format the input would reject.
              */}
              <CurrencyInput
                placeholder="100,000"
                value={newTarget}
                onChangeValue={setNewTarget}
                data-testid="input-vault-target"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Lock Period</Label>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowLockDropdown(!showLockDropdown)}
                  className="w-full flex items-center justify-between h-10 px-3 rounded-md border border-input bg-background text-sm hover:border-primary/40 transition-colors"
                  data-testid="button-lock-period"
                >
                  <span className={lockOption === "flexible" ? "text-foreground" : "text-foreground font-medium"}>
                    {LOCK_OPTIONS.find(o => o.id === lockOption)?.label}
                  </span>
                  <ChevronDown className={`w-4 h-4 text-muted-foreground transition-transform duration-200 ${showLockDropdown ? "rotate-180" : ""}`} />
                </button>

                {showLockDropdown && (
                  <div className="absolute top-full left-0 right-0 z-50 mt-1 rounded-xl border border-border bg-card shadow-xl overflow-hidden">
                    {LOCK_OPTIONS.map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => { setLockOption(opt.id); setShowLockDropdown(false); }}
                        className={`w-full flex items-center justify-between px-4 py-3 text-sm transition-colors text-left ${lockOption === opt.id ? "bg-primary/8 text-primary font-semibold" : "hover:bg-muted/60"}`}
                        data-testid={`option-lock-${opt.id}`}
                      >
                        <span>{opt.label}</span>
                        {lockOption === opt.id && <Check className="w-4 h-4 text-primary shrink-0" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {lockOption === "custom" && (
                <Input
                  type="date"
                  min={new Date(Date.now() + 86400000).toISOString().split("T")[0]}
                  /*
                   * There was no `max`, so this field would accept the year 3000 and
                   * `getLockDays()` would return around 356,000. The server now refuses anything
                   * over a year with a message, but being refused after choosing a date is a
                   * worse experience than not being offered it — and until that validation existed,
                   * such a vault was created, with the money behind a 2.5% break penalty.
                   *
                   * Mirrors VAULT_MAX_LOCK_DAYS in api-server/src/vault/policy.ts.
                   */
                  max={new Date(Date.now() + 365 * 86400000).toISOString().split("T")[0]}
                  value={customDate}
                  onChange={(e) => setCustomDate(e.target.value)}
                  className="mt-1.5"
                  data-testid="input-custom-date"
                />
              )}

              <p className={`text-xs leading-relaxed ${lockOption === "flexible" ? "text-muted-foreground" : "text-warning"}`}>
                {lockOption === "flexible"
                  ? "Flexible vault. Stash or withdraw your money anytime for free."
                  : `Locked vault. Breaking this vault before the maturity date will incur a ${EARLY_BREAK_RATE_COPY} early break penalty.`}
              </p>
            </div>
            <Button
              className="w-full"
              disabled={!newName || !newTarget || (lockOption === "custom" && !customDate) || createMutation.isPending}
              onClick={() => createMutation.mutate({ name: newName, targetAmount: parseFloat(newTarget), lockDays: getLockDays() })}
              data-testid="button-create-vault"
            >
              {createMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
              Create Vault
            </Button>
          </div>
        )}

        {/* Vault list */}
        {isLoading ? (
          <div className="space-y-3">
            {[1, 2].map((i) => <Skeleton key={i} className="h-24 rounded-2xl" />)}
          </div>
        ) : safeVaults.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border bg-card p-10 flex flex-col items-center text-center gap-3">
            <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center">
              <PiggyBank className="w-6 h-6 text-primary" />
            </div>
            <div>
              <p className="font-semibold text-sm">No vaults yet</p>
              <p className="text-xs text-muted-foreground mt-1">Create your first vault to start saving towards your goals.</p>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {safeVaults.map((v) => {
              const pending = pendingFor(v.id);
              const { label, color } = statusLabel(v, !!pending);
              const locked = isLockActive(v);
              const progress = Math.min(100, (parseFloat(v.savedAmount) / parseFloat(v.targetAmount)) * 100);
              return (
                <button
                  key={v.id}
                  /*
                    A vault with a payout in flight STAYS tappable, even though `is_broken` is
                    true. That flag is what dims and disables a closed vault, and a withdrawal in
                    progress sets it — so without this exception the one row a customer urgently
                    needs to open, to cancel a withdrawal they did not make, was greyed out and
                    inert.
                  */
                  onClick={() => (!v.isBroken || pending) && setView({ screen: "card", vault: v })}
                  className={`w-full rounded-2xl border border-border/60 bg-card px-4 py-4 text-left shadow-sm hover:shadow-md transition-shadow ${v.isBroken && !pending ? "opacity-50 cursor-default" : "cursor-pointer"}`}
                  data-testid={`vault-row-${v.id}`}
                >
                  <div className="flex items-center justify-between mb-2.5">
                    <div className="flex items-center gap-2">
                      <div className="w-8 h-8 rounded-xl bg-primary/10 flex items-center justify-center shrink-0">
                        <PiggyBank className="w-4 h-4 text-primary" />
                      </div>
                      <div>
                        <p className="font-semibold text-sm text-foreground">{v.name}</p>
                        {pending ? (
                          <p className="text-xs text-warning flex items-center gap-1 font-medium">
                            <Clock className="w-3 h-3" />
                            {pending.minutesRemaining <= 0
                              ? "Arriving now — tap to view"
                              : `Arriving in ~${pending.minutesRemaining} min — tap to cancel`}
                          </p>
                        ) : locked && v.lockUntil ? (
                          <p className="text-xs text-muted-foreground flex items-center gap-1">
                            <Lock className="w-3 h-3" />
                            Matures {formatDate(v.lockUntil, "dd MMM yyyy")}
                          </p>
                        ) : null}
                      </div>
                    </div>
                    <div className="text-right">
                      <p className="font-bold text-sm text-foreground">₦{parseFloat(v.savedAmount).toLocaleString()}</p>
                      <span className={`text-micro font-semibold px-2 py-0.5 rounded-full ${color}`}>{label}</span>
                    </div>
                  </div>

                  {/* Progress bar */}
                  <div className="h-1 rounded-full bg-muted overflow-hidden">
                    <div className="h-full rounded-full bg-primary" style={{ width: `${progress}%` }} />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </Layout>
  );
}
