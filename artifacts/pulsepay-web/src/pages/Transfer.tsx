import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, ApiError, API_BASE, newIdempotencyKey } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { UnifiedReceipt, type UnifiedReceiptProps } from "@/components/UnifiedReceipt";
import { useLocation } from "wouter";
import {
  ArrowRight,
  Loader2,
  CheckCircle2,
  Users,
  Building2,
  X,
  ChevronDown,
  ChevronUp,
  Search,
  ArrowLeftRight,
  AlertCircle,
  RotateCcw,
} from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { useWallet } from "@/hooks/use-wallet";
import { PinSetupModal } from "@/components/PinSetupModal";
import { PinVerifyModal } from "@/components/PinVerifyModal";
import { toUserMessage } from "@/lib/errors";
import { BankLogo } from "@/components/brand/BankLogo";

interface Bank { name: string; code: string; }
interface Beneficiary {
  recipientAccountNumber: string;
  recipientAccountName: string;
  recipientBankCode: string;
  recipientBankName: string;
  transferType?: string;
  useCount?: number;
  createdAt: string;
}

const AVATAR_COLORS = [
  { bg: "#DBEAFE", text: "#1D4ED8" }, { bg: "#D1FAE5", text: "#065F46" },
  { bg: "#FEF3C7", text: "#92400E" }, { bg: "#EDE9FE", text: "#5B21B6" },
  { bg: "#FCE7F3", text: "#9D174D" }, { bg: "#DCFCE7", text: "#166534" },
  { bg: "#FEE2E2", text: "#991B1B" }, { bg: "#E0E7FF", text: "#3730A3" },
];
function getAvatarColor(name: string) {
  return AVATAR_COLORS[(name.charCodeAt(0) || 0) % AVATAR_COLORS.length];
}

interface ResolvedUser {
  userId: string;
  firstName: string | null;
  lastName: string | null;
  accountName: string;
  accountNumber: string;
  bankName: string;
}

type TransferStep = "type" | "recipient" | "amount" | "review" | "pin" | "processing" | "result";

export default function Transfer() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const { user } = useAuth();
  const { data: wallet } = useWallet();

  const [step, setStep] = useState<TransferStep>("type");
  const [transferType, setTransferType] = useState<"internal" | "external">("internal");

  const [showDuplicateModal, setShowDuplicateModal] = useState(false);

  const [showPinSetup, setShowPinSetup] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);

  const [feePreview, setFeePreview] = useState<{ fee: number; feeType: string; tierLabel: string; tokensRemaining: number } | null>(null);

  const [internalAccountNumber, setInternalAccountNumber] = useState("");
  const [resolvedUser, setResolvedUser] = useState<ResolvedUser | null>(null);
  const [internalAmount, setInternalAmount] = useState("");
  const [internalNote, setInternalNote] = useState("");

  const [selectedBank, setSelectedBank] = useState("");
  const [selectedBankName, setSelectedBankName] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [verifiedAccount, setVerifiedAccount] = useState<{ accountName: string } | null>(null);
  const [externalAmount, setExternalAmount] = useState("");
  const [narration, setNarration] = useState("");
  const [bankSearch, setBankSearch] = useState("");
  const [showBankDropdown, setShowBankDropdown] = useState(false);

  const [showAllBeneficiaries, setShowAllBeneficiaries] = useState(false);
  const [beneficiarySearch, setBeneficiarySearch] = useState("");
  const [showAccountSuggestions, setShowAccountSuggestions] = useState(false);

  const [receiptData, setReceiptData] = useState<UnifiedReceiptProps | null>(null);

  const balance = parseFloat(wallet?.balance ?? "0");

  const lookupMutation = useMutation({
    mutationFn: async (acctNum: string) => {
      const res = await fetch(`${API_BASE}/api/users/by-account?accountNumber=${encodeURIComponent(acctNum)}`, { credentials: "include" });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message || "User not found");
      }
      return res.json() as Promise<ResolvedUser>;
    },
    onSuccess: (data) => {
      setResolvedUser(data);
    },
    onError: (e: Error) => {
      setResolvedUser(null);
      toast({ title: "Account not found", description: toUserMessage(e, "transfer"), variant: "destructive" });
    },
  });

  /*
   * The PulsePay-to-PulsePay fee, as the server quotes it under the admin-configured rule (free, or
   * N free a day then a fee). Display only — the server charges what it decides. A server without
   * PulsePay pricing answers with bank brackets, not marked `transferType: "pulsepay"`: that means free.
   */
  const [p2pPreview, setP2pPreview] = useState<{ fee: number; summary: string | null } | null>(null);
  useEffect(() => {
    const amt = parseFloat(internalAmount);
    if (!amt || amt <= 0) { setP2pPreview(null); return; }
    const controller = new AbortController();
    fetch(`${API_BASE}/api/pricing/fee-preview?type=pulsepay&amount=${amt}`, { credentials: "include", signal: controller.signal })
      .then(r => r.json())
      .then(d => setP2pPreview(
        d?.transferType === "pulsepay"
          ? { fee: Number(d.fee) > 0 ? Number(d.fee) : 0, summary: typeof d.summary === "string" ? d.summary : null }
          : { fee: 0, summary: null },
      ))
      .catch(() => {});
    return () => controller.abort();
  }, [internalAmount]);

  useEffect(() => {
    const amt = parseFloat(externalAmount);
    if (!amt || amt <= 0) { setFeePreview(null); return; }
    const controller = new AbortController();
    fetch(`${API_BASE}/api/pricing/fee-preview?amount=${amt}`, { credentials: "include", signal: controller.signal })
      .then(r => r.json())
      .then(d => setFeePreview(d))
      .catch(() => {});
    return () => controller.abort();
  }, [externalAmount]);

  useEffect(() => {
    if (internalAccountNumber.length !== 10) {
      setResolvedUser(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      lookupMutation.mutate(internalAccountNumber, {
        onSuccess: (data) => { if (!cancelled) setResolvedUser(data); },
        onError: () => { if (!cancelled) setResolvedUser(null); },
      });
    }, 500);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [internalAccountNumber]);

  const { data: banks = [], isLoading: banksLoading, isError: banksError, refetch: refetchBanks } = useQuery<Bank[]>({
    queryKey: ["/api/transfers/banks"],
  });

  const { data: beneficiaries = [] } = useQuery<Beneficiary[]>({
    queryKey: ["/api/transfers/beneficiaries"],
  });

  const filteredBanks = useMemo(() => {
    const needle = bankSearch.trim().toLowerCase();
    if (!needle) return banks;
    return banks.filter((b) => b.name.toLowerCase().includes(needle));
  }, [banks, bankSearch]);

  const internalBeneficiaries = useMemo(
    () => beneficiaries.filter((b) => b.transferType === "internal"),
    [beneficiaries],
  );
  const externalBeneficiaries = useMemo(
    () => beneficiaries.filter((b) => b.transferType !== "internal"),
    [beneficiaries],
  );

  const accountNumberMatches = useMemo(() => {
    if (accountNumber.length < 3) return [];
    return externalBeneficiaries.filter((b) =>
      b.recipientAccountNumber.startsWith(accountNumber),
    );
  }, [externalBeneficiaries, accountNumber]);

  const selectBeneficiary = (b: Beneficiary) => {
    setSelectedBank(b.recipientBankCode);
    setSelectedBankName(b.recipientBankName);
    setAccountNumber(b.recipientAccountNumber);
    setVerifiedAccount({ accountName: b.recipientAccountName });
    setShowAllBeneficiaries(false);
    setBeneficiarySearch("");
  };

  const selectInternalBeneficiary = (b: Beneficiary) => {
    setInternalAccountNumber(b.recipientAccountNumber);
  };

  const [resolveNotice, setResolveNotice] = useState<string | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const resolveRequestToken = useRef<string>("");
  const [internalSwitchNotice, setInternalSwitchNotice] = useState<string | null>(null);

  const resolveMutation = useMutation({
    mutationFn: async (payload: { accountNumber: string; bankCode?: string }) => {
      const res = await apiRequest("POST", "/api/transfers/resolve-account", payload);
      return { ...(await res.json()), __token: `${payload.accountNumber}|${payload.bankCode ?? ""}` };
    },
    onSuccess: (data: any) => {
      if (data?.__token && data.__token !== resolveRequestToken.current) return;
      if (data?.resolved && data.isInternal) {
        setTransferType("internal");
        setResolvedUser({
          userId: data.userId,
          firstName: null,
          lastName: null,
          accountName: data.accountName,
          accountNumber: data.accountNumber,
          bankName: "PulsePay",
        });
        setInternalAccountNumber(data.accountNumber);
        setSelectedBank("");
        setSelectedBankName("");
        setAccountNumber("");
        setVerifiedAccount(null);
        setResolveError(null);
        setResolveNotice(null);
        setInternalSwitchNotice(
          data.isSelf
            ? "This is your own account."
            : "This is a PulsePay account — send it instantly within PulsePay instead?",
        );
        return;
      }
      if (data?.resolved) {
        const name = String(data.accountName ?? "").trim();
        if (!name) {
          setVerifiedAccount(null);
          setResolveNotice(null);
          setResolveError(
            "We couldn't confirm this account name. Check the number and the bank, then try again.",
          );
          return;
        }
        setVerifiedAccount({ accountName: name });
        if (data.bankName) setSelectedBankName(data.bankName);
        setResolveNotice(null);
        setResolveError(null);
        return;
      }
      setVerifiedAccount(null);
      setResolveError(null);
      setResolveNotice(
        data?.needsBank
          ? "Select the recipient's bank and we'll confirm the account name."
          : (data?.message ?? null),
      );
    },
    onError: (e: Error) => {
      setVerifiedAccount(null);
      setResolveNotice(null);
      setResolveError(toUserMessage(e, "transfer"));
    },
  });

  useEffect(() => {
    if (accountNumber.length !== 10) {
      setVerifiedAccount(null);
      setResolveNotice(null);
      setResolveError(null);
      return;
    }
    const token = `${accountNumber}|${selectedBank}`;
    const t = setTimeout(() => {
      resolveRequestToken.current = token;
      resolveMutation.mutate({ accountNumber, ...(selectedBank ? { bankCode: selectedBank } : {}) });
    }, 500);
    return () => clearTimeout(t);
  }, [accountNumber, selectedBank]);

  const retryResolve = () => {
    if (accountNumber.length !== 10) return;
    setResolveError(null);
    resolveRequestToken.current = `${accountNumber}|${selectedBank}`;
    resolveMutation.mutate({ accountNumber, ...(selectedBank ? { bankCode: selectedBank } : {}) });
  };

  const moneyOutBlock = (() => {
    const restrictedUntil = (user as any)?.transfersRestrictedUntil as string | null | undefined;
    if (restrictedUntil && new Date(restrictedUntil).getTime() > Date.now()) {
      const hours = Math.max(1, Math.ceil((new Date(restrictedUntil).getTime() - Date.now()) / 3_600_000));
      return {
        title: "Money out is paused",
        message:
          `After several incorrect PIN attempts, outgoing payments are paused for about ${hours} more ` +
          `hour${hours === 1 ? "" : "s"}. You can still receive money and view your history.`,
      };
    }
    const hold = (user as any)?.transferHold as { message?: string } | null | undefined;
    if (hold?.message) {
      return { title: "Transfers paused", message: hold.message };
    }
    return null;
  })();

  const handleTransferError = useCallback(
    (e: any) => {
      if (e instanceof ApiError && e.code === "DUPLICATE_TRANSACTION") {
        setShowDuplicateModal(true);
        setStep("review");
        return;
      }
      if (e instanceof ApiError && e.code === "REQUEST_IN_PROGRESS") {
        toast({
          title: "Still processing",
          description: "This transfer is already going through. Check your transaction history in a moment.",
        });
        setStep("review");
        return;
      }
      if (e instanceof ApiError && e.code === "PAYMENT_OUTCOME_UNCONFIRMED") {
        toast({
          title: "Awaiting confirmation",
          description: toUserMessage(e, "transfer"),
          variant: "destructive",
        });
        setStep("review");
        return;
      }
      if (e instanceof ApiError && e.code === "TRANSFER_NOT_SENT") {
        paymentKeyRef.current = null;
        setStep("review");
        toast({
          title: "Transfer not sent",
          description: toUserMessage(e, "transfer"),
          variant: "destructive",
        });
        return;
      }

      if (e instanceof ApiError && e.code === "WRONG_PIN") {
        setPinError(e.message);
        setPinAttemptsLeft((e as any).data?.attemptsLeft ?? null);
        setStep("pin");
        return;
      }
      if (e instanceof ApiError && e.code === "ACCOUNT_LOCKED") {
        setStep("review");
        return;
      }

      if (e instanceof ApiError && e.code === "ACCOUNT_IS_INTERNAL") {
        const toUserId = (e as any).data?.toUserId;
        if (toUserId) {
          setTransferType("internal");
          setResolvedUser({
            userId: toUserId,
            firstName: null,
            lastName: null,
            accountName: verifiedAccount?.accountName || accountNumber,
            accountNumber,
            bankName: "PulsePay",
          });
          setInternalAccountNumber(accountNumber);
          setInternalAmount(externalAmount);
          setInternalNote(narration);
        }
        setStep("review");
        toast({
          title: "This is a PulsePay account",
          description: "We've switched this to a PulsePay transfer — it arrives instantly. Please confirm again.",
        });
        return;
      }

      if (e instanceof ApiError && e.code === "STEP_UP_REQUIRED") {
        setPinError("You have been away for a few minutes. Confirm your PIN to continue.");
        setPinAttemptsLeft(null);
        setStep("pin");
        return;
      }

      if (
        e instanceof ApiError &&
        (e.code === "TRANSFERS_RESTRICTED" ||
          e.code === "TRANSFER_HOLD_ACTIVE" ||
          e.code?.startsWith("VELOCITY_"))
      ) {
        setStep("review");
        toast({
          title:
            e.code === "TRANSFER_HOLD_ACTIVE"
              ? "Transfers paused"
              : e.code === "TRANSFERS_RESTRICTED"
                ? "Money out is paused"
                : "Too many payments",
          description: toUserMessage(e, "transfer"),
          variant: "destructive",
        });
        return;
      }

      setStep("review");
      toast({ title: "Transfer failed", description: toUserMessage(e, "transfer"), variant: "destructive" });
    },
    [toast],
  );

  const internalTransferMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/transfers/internal", data, {
        idempotencyKey: paymentKeyRef.current ?? undefined,
      });
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      const receipt = data.receipt;
      setReceiptData({
        status: "success",
        type: "internal",
        amount: parseFloat(String(internalAmount).replace(/,/g, "")),
        // What the server actually charged, from its receipt.
        fee: Number(receipt?.fee) > 0 ? Number(receipt.fee) : 0,
        reference: receipt?.reference ?? `PP-INT-${Date.now()}`,
        timestamp: receipt?.timestamp ?? new Date().toISOString(),
        recipientName: resolvedUser?.accountName || "Recipient",
        recipientBank: "PulsePay Wallet",
        narration: internalNote || undefined,
        onDone: () => { resetForm(); navigate("/dashboard"); },
        onSendAgain: () => { resetForm(); },
      });
      setStep("result");
    },
    onError: handleTransferError,
  });

  const externalTransferMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/transfers/external", data, {
        idempotencyKey: paymentKeyRef.current ?? undefined,
      });
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transfers/history"] });
      const receipt = data.receipt;
      const completed = data.status === "completed" && data.success === true;
      const pending = !completed;
      setReceiptData({
        status: pending ? "pending" : "success",
        type: "external",
        amount: parseFloat(String(externalAmount).replace(/,/g, "")),
        fee: feePreview?.fee ?? 0,
        reference: receipt?.reference ?? "Unavailable",
        timestamp: receipt?.timestamp ?? new Date().toISOString(),
        recipientName: verifiedAccount?.accountName || accountNumber,
        recipientAccount: accountNumber,
        recipientBank: selectedBankName,
        narration: narration || undefined,
        onDone: () => { resetForm(); navigate("/dashboard"); },
        ...(pending ? {} : { onSendAgain: () => { resetForm(); } }),
      });
      setStep("result");
    },
    onError: handleTransferError,
  });

  function resetForm() {
    paymentKeyRef.current = null;
    setStep("type");
    setTransferType("internal");
    setInternalAccountNumber("");
    setResolvedUser(null);
    setInternalSwitchNotice(null);
    setInternalAmount("");
    setInternalNote("");
    setSelectedBank("");
    setSelectedBankName("");
    setAccountNumber("");
    setVerifiedAccount(null);
    setResolveNotice(null);
    setResolveError(null);
    setExternalAmount("");
    setNarration("");
    setBankSearch("");
    setFeePreview(null);
    setPinError(null);
    setPinAttemptsLeft(null);
    setReceiptData(null);
  }

  const paymentKeyRef = useRef<string | null>(null);

  function goBack() {
    const stepOrder: TransferStep[] = ["type", "recipient", "amount", "review"];
    const idx = stepOrder.indexOf(step);
    if (idx > 0) {
      setStep(stepOrder[idx - 1]);
      return;
    }
    window.history.back();
  }

  function handleConfirmTransfer() {
    if (!(user as any)?.pinReady) {
      setShowPinSetup(true);
    } else {
      setPinError(null);
      setStep("pin");
    }
  }

  function submitTransfer(pin?: string, webauthnAuthorization?: string) {
    setStep("processing");
    if (transferType === "internal") {
      internalTransferMutation.mutate({
        toUserId: resolvedUser!.userId,
        amount: parseFloat(internalAmount),
        note: internalNote,
        type: "internal",
        ...(pin ? { pin } : {}),
        ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
      });
    } else {
      externalTransferMutation.mutate({
        bankCode: selectedBank,
        bankName: selectedBankName,
        accountNumber,
        accountName: verifiedAccount!.accountName,
        amount: parseFloat(externalAmount),
        narration,
        type: "external",
        ...(pin ? { pin } : {}),
        ...(webauthnAuthorization ? { webauthnAuthorization } : {}),
      });
    }
  }

  const numericAmount = transferType === "internal"
    ? parseFloat(internalAmount) || 0
    : parseFloat(externalAmount) || 0;
  const fee = transferType === "external" ? (feePreview?.fee ?? 0) : (p2pPreview?.fee ?? 0);
  const totalDebit = numericAmount + fee;
  const insufficient = numericAmount > 0 && totalDebit > balance;

  if (step === "result" && receiptData) {
    return (
      <Layout>
        <UnifiedReceipt {...receiptData} />
      </Layout>
    );
  }

  if (step === "processing") {
    return (
      <Layout>
        <div className="max-w-md mx-auto flex flex-col items-center justify-center min-h-[60vh] gap-6">
          <div className="relative">
            <div className="w-20 h-20 rounded-full bg-primary/10 flex items-center justify-center">
              <Loader2 className="w-10 h-10 text-primary animate-spin" />
            </div>
            <div className="absolute inset-0 rounded-full border-2 border-primary/30 animate-ping" style={{ animationDuration: "1.5s" }} />
          </div>
          <div className="text-center space-y-2">
            <p className="text-lg font-bold text-foreground">Processing Transfer</p>
            <p className="text-sm text-muted-foreground">Please wait while we send your money...</p>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout onBack={goBack}>
      <div className="max-w-md mx-auto pb-10">

        {}
        {step === "type" && moneyOutBlock && (
          <div
            className="mb-5 p-4 rounded-lg bg-warning-surface border border-warning/30"
            role="status"
            data-testid="banner-transfer-restricted"
          >
            <p className="text-sm font-semibold text-warning mb-1">{moneyOutBlock.title}</p>
            <p className="text-xs text-warning/80">{moneyOutBlock.message}</p>
          </div>
        )}

        {}
        {step === "type" && (
          <div className="space-y-6">
            <div>
              <h1 className="text-2xl font-bold">Send Money</h1>
              <p className="text-sm text-muted-foreground mt-0.5">Choose how you want to send</p>
            </div>

            <div className="space-y-3">
              <button
                onClick={() => { setTransferType("internal"); setStep("recipient"); }}
                className="w-full p-5 rounded-2xl border-2 border-border/50 bg-card hover:border-primary/40 hover:shadow-md transition-all active:scale-[0.98] text-left"
              >
                <div className="flex items-start gap-4">
                  <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center shrink-0">
                    <Users className="w-6 h-6 text-primary" />
                  </div>
                  <div className="flex-1">
                    <p className="font-bold text-foreground">PulsePay Transfer</p>
                    <p className="text-sm text-muted-foreground mt-0.5">Send to any PulsePay user instantly</p>
                    <p className="text-xs text-success font-semibold mt-2">Free - No charges</p>
                  </div>
                  <ArrowRight className="w-5 h-5 text-muted-foreground mt-1 shrink-0" />
                </div>
              </button>

              <button
                onClick={() => { setTransferType("external"); setStep("recipient"); }}
                className="w-full p-5 rounded-2xl border-2 border-border/50 bg-card hover:border-primary/40 hover:shadow-md transition-all active:scale-[0.98] text-left"
              >
                <div className="flex items-start gap-4">
                  <div className="w-12 h-12 rounded-2xl bg-primary/10 flex items-center justify-center shrink-0">
                    <Building2 className="w-6 h-6 text-primary" />
                  </div>
                  <div className="flex-1">
                    <p className="font-bold text-foreground">Bank Transfer</p>
                    <p className="text-sm text-muted-foreground mt-0.5">Send to any Nigerian bank account</p>
                    {}
                  </div>
                  <ArrowRight className="w-5 h-5 text-muted-foreground mt-1 shrink-0" />
                </div>
              </button>
            </div>
          </div>
        )}

        {}
        {step === "recipient" && transferType === "internal" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">PulsePay Transfer</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Enter recipient account number</p>
            </div>

            {}
            {(() => {
              const internalBens = internalBeneficiaries;
              if (internalBens.length === 0) return null;
              return (
                <div className="space-y-3">
                  <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest">Recent</p>
                  <div className="flex gap-3 overflow-x-auto pb-2 -mx-1 px-1 scrollbar-hide">
                    {internalBens.slice(0, 10).map((b) => {
                      const colors = getAvatarColor(b.recipientAccountName);
                      const parts = b.recipientAccountName.trim().split(" ");
                      const first = parts[0] || "?";
                      const initials = parts.length > 1 ? (first[0] + (parts[parts.length-1]?.[0] || "")).toUpperCase() : first[0].toUpperCase();
                      const isSelected = internalAccountNumber === b.recipientAccountNumber && resolvedUser;
                      return (
                        <button
                          key={b.recipientAccountNumber}
                          type="button"
                          onClick={() => selectInternalBeneficiary(b)}
                          className="flex flex-col items-center gap-1.5 shrink-0 w-16 group"
                        >
                          <div
                            className={`w-[52px] h-[52px] rounded-2xl flex items-center justify-center text-base font-bold transition-all shadow-sm ${
                              isSelected ? "ring-2 ring-primary scale-105" : "group-hover:scale-105 group-hover:shadow-md"
                            }`}
                            style={{ backgroundColor: colors.bg, color: colors.text }}
                          >
                            {initials}
                          </div>
                          <p className="text-micro font-semibold text-center leading-tight w-full truncate text-foreground">{first}</p>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {}
            {!resolvedUser ? (
              <div className="space-y-2">
                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Account Number</Label>
                <div className="relative">
                  <Input
                    placeholder="Enter 10-digit account number"
                    maxLength={10}
                    value={internalAccountNumber}
                    onChange={(e) => {
                      setInternalAccountNumber(e.target.value.replace(/\D/g, ""));
                      setInternalSwitchNotice(null);
                    }}
                    className="h-12 text-base pr-10 rounded-xl border-border/60 focus:border-primary"
                    data-testid="input-internal-account-number"
                  />
                  {lookupMutation.isPending ? (
                    <div className="absolute right-3 top-1/2 -translate-y-1/2">
                      <Loader2 className="w-4 h-4 animate-spin text-primary" />
                    </div>
                  ) : internalAccountNumber.length === 10 && resolvedUser ? (
                    <div className="absolute right-3 top-1/2 -translate-y-1/2">
                      <CheckCircle2 className="w-4 h-4 text-success" />
                    </div>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground">{internalAccountNumber.length}/10</p>
              </div>
            ) : (
              <div className="rounded-2xl bg-primary/5 border border-primary/20 p-4 flex items-center gap-3">
                <div
                  className="w-12 h-12 rounded-xl flex items-center justify-center font-bold text-sm shrink-0"
                  style={{ backgroundColor: getAvatarColor(resolvedUser.accountName).bg, color: getAvatarColor(resolvedUser.accountName).text }}
                >
                  {((resolvedUser.firstName?.[0] || resolvedUser.accountName?.[0]) ?? "U").toUpperCase()}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-sm truncate">
                    {resolvedUser.firstName && resolvedUser.lastName ? `${resolvedUser.firstName} ${resolvedUser.lastName}` : resolvedUser.accountName}
                  </p>
                  <p className="text-xs text-muted-foreground">{resolvedUser.accountNumber} - PulsePay</p>
                </div>
                <button onClick={() => { setResolvedUser(null); setInternalAccountNumber(""); setInternalSwitchNotice(null); }} className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground">
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {}
            {resolvedUser && internalSwitchNotice && (
              <p className="text-xs text-success font-medium" data-testid="text-internal-switch-notice">
                {internalSwitchNotice}
              </p>
            )}

            {resolvedUser && (
              <Button
                className="w-full h-12 rounded-xl font-bold"
                onClick={() => setStep("amount")}
              >
                Continue <ArrowRight className="w-4 h-4 ml-2" />
              </Button>
            )}
          </div>
        )}

        {step === "recipient" && transferType === "external" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Bank Transfer</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Enter bank account details</p>
            </div>

            {}
            {(() => {
              if (externalBeneficiaries.length === 0) return null;
              return (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Recent Recipients</p>
                    {externalBeneficiaries.length > 6 && (
                      <button
                        type="button"
                        onClick={() => { setShowAllBeneficiaries(!showAllBeneficiaries); setBeneficiarySearch(""); }}
                        className="flex items-center gap-1 text-xs text-primary font-medium hover:underline"
                      >
                        {showAllBeneficiaries ? <><ChevronUp className="w-3 h-3" />Less</> : <><ChevronDown className="w-3 h-3" />All</>}
                      </button>
                    )}
                  </div>

                  {}
                  {!showAllBeneficiaries && (
                    <div className="flex gap-4 overflow-x-auto pb-1 -mx-1 px-1 scrollbar-hide">
                      {externalBeneficiaries.slice(0, 8).map((b) => {
                        const colors = getAvatarColor(b.recipientAccountName);
                        const firstName = b.recipientAccountName.split(" ")[0] || b.recipientAccountName;
                        return (
                          <button
                            key={b.recipientAccountNumber}
                            type="button"
                            onClick={() => selectBeneficiary(b)}
                            className="flex flex-col items-center gap-1.5 shrink-0 w-14 group"
                          >
                            {}
                            <span className="relative">
                              <span
                                className="w-12 h-12 rounded-full flex items-center justify-center text-base font-bold shadow-md ring-2 ring-transparent group-hover:ring-primary/30 transition-all"
                                style={{ backgroundColor: colors.bg, color: colors.text }}
                              >
                                {(firstName[0] ?? "?").toUpperCase()}
                              </span>
                              {}
                              <BankLogo
                                code={b.recipientBankCode}
                                name={b.recipientBankName}
                                size="sm"
                                className="absolute -bottom-1 -right-1 ring-2 ring-card"
                              />
                            </span>
                            <p className="text-micro font-medium text-center leading-tight w-full truncate text-foreground">{firstName}</p>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {}
                  {showAllBeneficiaries && (
                    <div className="space-y-2">
                      <div className="relative">
                        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
                        <input
                          className="w-full pl-8 pr-3 py-2 text-sm rounded-lg border border-border bg-background focus:outline-none focus:ring-1 focus:ring-primary/40"
                          placeholder="Search by name or account number..."
                          value={beneficiarySearch}
                          onChange={(e) => setBeneficiarySearch(e.target.value)}
                        />
                      </div>
                      <div className="max-h-52 overflow-y-auto space-y-1.5 rounded-lg border border-border/50 p-1.5 bg-muted/20">
                        {externalBeneficiaries
                          .filter((b) => {
                            const q = beneficiarySearch.toLowerCase();
                            return !q || b.recipientAccountName.toLowerCase().includes(q) || b.recipientAccountNumber.includes(q) || b.recipientBankName.toLowerCase().includes(q);
                          })
                          .map((b) => {
                            const colors = getAvatarColor(b.recipientAccountName);
                            return (
                              <button
                                key={b.recipientAccountNumber}
                                type="button"
                                onClick={() => { selectBeneficiary(b); setShowAllBeneficiaries(false); }}
                                className="w-full flex items-center gap-3 p-2.5 rounded-lg hover:bg-primary/5 hover:border-primary/20 border border-transparent transition-colors text-left"
                              >
                                <div
                                  className="w-9 h-9 rounded-full flex items-center justify-center font-bold text-sm shrink-0"
                                  style={{ backgroundColor: colors.bg, color: colors.text }}
                                >
                                  {(b.recipientAccountName.split(" ")[0]?.[0] ?? "?").toUpperCase()}
                                </div>
                                <div className="min-w-0 flex-1">
                                  <p className="text-sm font-semibold truncate">{b.recipientAccountName}</p>
                                  <p className="text-xs text-muted-foreground flex items-center gap-1.5 min-w-0">
                                    <BankLogo
                                      code={b.recipientBankCode}
                                      name={b.recipientBankName}
                                      size="sm"
                                      decorative
                                    />
                                    <span className="truncate">{b.recipientBankName} - {b.recipientAccountNumber}</span>
                                  </p>
                                </div>
                                <ArrowRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                              </button>
                            );
                          })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            {}
            <div className="space-y-1">
              <Label>Account Number</Label>
              <div className="relative">
                <Input
                  placeholder="10-digit account number"
                  maxLength={10}
                  value={accountNumber}
                  onChange={(e) => {
                    const val = e.target.value.replace(/\D/g, "");
                    setAccountNumber(val);
                    setVerifiedAccount(null);
                    if (val.length >= 3) {
                      const matches = externalBeneficiaries.filter(b => b.recipientAccountNumber.startsWith(val));
                      setShowAccountSuggestions(matches.length > 0);
                      if (val.length === 10) {
                        const exact = matches.find(b => b.recipientAccountNumber === val);
                        if (exact) { selectBeneficiary(exact); setShowAccountSuggestions(false); }
                      }
                    } else {
                      setShowAccountSuggestions(false);
                    }
                  }}
                  onFocus={() => {
                    setShowAccountSuggestions(accountNumberMatches.length > 0);
                  }}
                  onBlur={() => setTimeout(() => setShowAccountSuggestions(false), 150)}
                  data-testid="input-external-account-number"
                />
                {resolveMutation.isPending && (
                  <div className="absolute right-3 top-1/2 -translate-y-1/2">
                    <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                  </div>
                )}
                {!resolveMutation.isPending && verifiedAccount && (
                  <div className="absolute right-3 top-1/2 -translate-y-1/2">
                    <CheckCircle2 className="w-4 h-4 text-success" />
                  </div>
                )}

                {}
                {showAccountSuggestions && (
                  <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-background border border-border rounded-xl shadow-lg overflow-hidden">
                    {accountNumberMatches
                      .slice(0, 5)
                      .map(b => {
                        const colors = getAvatarColor(b.recipientAccountName);
                        const firstName = b.recipientAccountName.split(" ")[0] || b.recipientAccountName;
                        return (
                          <button
                            key={b.recipientAccountNumber}
                            type="button"
                            onMouseDown={(e) => { e.preventDefault(); selectBeneficiary(b); setShowAccountSuggestions(false); }}
                            className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-muted/50 transition-colors text-left border-b border-border/30 last:border-0"
                          >
                            <div
                              className="w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold shrink-0"
                              style={{ backgroundColor: colors.bg, color: colors.text }}
                            >
                              {(firstName[0] ?? "?").toUpperCase()}
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-semibold truncate">{b.recipientAccountName}</p>
                              <p className="text-xs text-muted-foreground">{b.recipientBankName} - {b.recipientAccountNumber}</p>
                            </div>
                            <CheckCircle2 className="w-3.5 h-3.5 text-primary shrink-0" />
                          </button>
                        );
                      })}
                  </div>
                )}
              </div>
              {}
              {resolveMutation.isPending && (
                <p
                  className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"
                  role="status"
                  data-testid="text-resolving-account"
                >
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Checking account name…
                </p>
              )}
              {!resolveMutation.isPending && verifiedAccount && (
                <p className="text-xs text-success font-medium flex items-center gap-1 mt-1" data-testid="text-resolved-account-name">
                  <CheckCircle2 className="w-3 h-3" />{verifiedAccount.accountName}
                </p>
              )}
              {}
              {!verifiedAccount && !resolveError && resolveNotice && !resolveMutation.isPending && (
                <p className="text-xs text-muted-foreground mt-1">{resolveNotice}</p>
              )}
              {}
              {!resolveMutation.isPending && resolveError && (
                <div
                  className="mt-1.5 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-surface px-2.5 py-2"
                  role="alert"
                  data-testid="banner-resolve-failed"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-foreground">{resolveError}</p>
                    <button
                      type="button"
                      onClick={retryResolve}
                      className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                      data-testid="btn-retry-resolve"
                    >
                      <RotateCcw className="h-3 w-3" /> Try again
                    </button>
                  </div>
                </div>
              )}
            </div>

            {}
            <div className="space-y-1">
              <Label>Bank</Label>
              {banksLoading ? (
                <Skeleton className="h-10 w-full" />
              ) : banksError ? (
                <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  <span>Couldn't load banks.</span>
                  <button type="button" onClick={() => refetchBanks()} className="font-medium underline underline-offset-2">Retry</button>
                </div>
              ) : (
                <div className="relative">
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
                    {}
                    <input
                      type="text"
                      placeholder={selectedBankName || "Search bank..."}
                      value={bankSearch}
                      onChange={(e) => { setBankSearch(e.target.value); setShowBankDropdown(true); }}
                      onFocus={() => setShowBankDropdown(true)}
                      onBlur={() => setTimeout(() => setShowBankDropdown(false), 200)}
                      className={`w-full pl-9 pr-4 py-3 rounded-xl border border-border/60 bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary ${
                        selectedBankName && !bankSearch ? "placeholder:text-foreground placeholder:font-medium" : ""
                      }`}
                    />
                    {selectedBankName && !bankSearch && (
                      <button type="button" onClick={() => { setSelectedBank(""); setSelectedBankName(""); setBankSearch(""); setVerifiedAccount(null); }}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                  {showBankDropdown && (
                    <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-background border border-border rounded-xl shadow-xl overflow-hidden max-h-56 overflow-y-auto">
                      {filteredBanks
                        .map((b) => (
                          <button
                            key={b.code}
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              setSelectedBank(b.code);
                              setSelectedBankName(b.name);
                              setBankSearch("");
                              setShowBankDropdown(false);
                              setVerifiedAccount(null);
                            }}
                            className={`w-full text-left px-4 py-2.5 text-sm hover:bg-muted/60 transition-colors flex items-center gap-3 ${selectedBank === b.code ? "bg-primary/5 font-semibold text-primary" : ""}`}
                          >
                            {}
                            <BankLogo code={b.code} name={b.name} logoUrl={(b as any).logoUrl} size="sm" decorative />
                            <span className="min-w-0 flex-1 truncate">{b.name}</span>
                            {selectedBank === b.code && <CheckCircle2 className="w-4 h-4 text-primary shrink-0" />}
                          </button>
                        ))}
                      {filteredBanks.length === 0 && (
                        <p className="text-sm text-muted-foreground text-center py-4">No banks match &quot;{bankSearch}&quot;</p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {verifiedAccount && (
              <Button
                className="w-full h-12 rounded-xl font-bold"
                onClick={() => setStep("amount")}
              >
                Continue <ArrowRight className="w-4 h-4 ml-2" />
              </Button>
            )}
          </div>
        )}

        {}
        {step === "amount" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Enter Amount</h2>
              <p className="text-sm text-muted-foreground mt-0.5">
                Balance: ₦{balance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}
              </p>
            </div>

            <div className="space-y-2">
              <div className="relative flex items-center">
                <span className="absolute left-3 text-2xl font-bold text-muted-foreground pointer-events-none select-none">₦</span>
                <input
                  type="text"
                  inputMode="numeric"
                  placeholder="0"
                  autoComplete="off"
                  value={
                    transferType === "internal"
                      ? (internalAmount ? Number(internalAmount.replace(/,/g, "")).toLocaleString("en-NG") : "")
                      : (externalAmount ? Number(externalAmount.replace(/,/g, "")).toLocaleString("en-NG") : "")
                  }
                  onChange={(e) => {
                    const raw = e.target.value.replace(/,/g, "").replace(/[^0-9]/g, "");
                    if (transferType === "internal") setInternalAmount(raw);
                    else setExternalAmount(raw);
                  }}
                  className="w-full h-16 text-3xl font-bold pl-10 pr-4 rounded-xl border border-border/60 bg-background focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                  data-testid="input-amount"
                />
              </div>

              {}
              <div className="flex gap-2 flex-wrap">
                {[500, 1000, 2000, 5000, 10000, 20000].map(amt => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => {
                      if (transferType === "internal") setInternalAmount(String(amt));
                      else setExternalAmount(String(amt));
                    }}
                    className={`px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors ${
                      numericAmount === amt ? "bg-primary-fill text-primary-foreground border-primary" : "border-border/60 hover:bg-accent hover:border-primary/40"
                    }`}
                  >
                    ₦{amt.toLocaleString()}
                  </button>
                ))}
              </div>
            </div>

            {}
            {transferType === "external" && feePreview && numericAmount > 0 && (
              <div className={`flex items-center justify-between rounded-xl px-3 py-2 text-xs ${feePreview.feeType === "token" ? "bg-success-surface border border-success/20 text-success" : "bg-muted border border-border/60 text-muted-foreground"}`}>
                <span>{feePreview.tierLabel} - {feePreview.feeType === "token" ? "Token applied" : "Transfer fee"}</span>
                <span className="font-semibold">
                  {feePreview.fee === 0 ? "Free" : `₦${feePreview.fee.toLocaleString()}`}
                  {feePreview.feeType === "token" && feePreview.tokensRemaining > 0 && <span className="ml-1 opacity-70">({feePreview.tokensRemaining} left)</span>}
                </span>
              </div>
            )}

            {transferType === "internal" && p2pPreview?.summary && numericAmount > 0 && (
              <div
                className={`flex items-center justify-between rounded-xl px-3 py-2 text-xs ${p2pPreview.fee === 0 ? "bg-success-surface border border-success/20 text-success" : "bg-muted border border-border/60 text-muted-foreground"}`}
                data-testid="p2p-fee-summary"
              >
                <span>{p2pPreview.summary}</span>
                <span className="font-semibold">{p2pPreview.fee === 0 ? "Free" : `₦${p2pPreview.fee.toLocaleString()}`}</span>
              </div>
            )}

            {}
            {transferType === "internal" && (
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Note (optional)</Label>
                <Input
                  placeholder="e.g. Rent, Food, Gift"
                  value={internalNote}
                  onChange={(e) => setInternalNote(e.target.value)}
                  className="h-11 rounded-xl border-border/60"
                />
              </div>
            )}
            {transferType === "external" && (
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Narration (optional)</Label>
                <Input
                  placeholder="e.g. Rent payment"
                  value={narration}
                  onChange={(e) => setNarration(e.target.value)}
                  className="h-11 rounded-xl border-border/60"
                />
              </div>
            )}

            {}
            {numericAmount > 0 && (
              <div className="bg-muted/40 border border-border/50 rounded-2xl p-4 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">Amount</span>
                  <span className="font-semibold">₦{numericAmount.toLocaleString()}</span>
                </div>
                {fee > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Fee</span>
                    <span className="font-semibold">₦{fee.toLocaleString()}</span>
                  </div>
                )}
                <div className="border-t border-border/50 pt-2 flex justify-between">
                  <span className="font-bold text-foreground">Total</span>
                  <span className="font-bold text-lg text-primary">₦{totalDebit.toLocaleString()}</span>
                </div>
                {insufficient && <p className="text-xs text-destructive font-medium">Insufficient balance</p>}
              </div>
            )}

            <Button
              className="w-full h-12 rounded-xl font-bold"
              disabled={insufficient || numericAmount <= 0 || (transferType === "external" && numericAmount < 100)}
              onClick={() => {
                paymentKeyRef.current = newIdempotencyKey();
                setStep("review");
              }}
            >
              Continue to Review <ArrowRight className="w-4 h-4 ml-2" />
            </Button>
          </div>
        )}

        {}
        {step === "review" && (
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold">Review Transfer</h2>
              <p className="text-sm text-muted-foreground mt-0.5">Please confirm the details below</p>
            </div>

            <div className="rounded-2xl border border-border/60 bg-card overflow-hidden">
              {}
              <div className="px-5 py-3 border-b border-border/40 flex items-center gap-2">
                <ArrowLeftRight className="w-4 h-4 text-primary" />
                <span className="text-sm font-bold text-foreground">
                  {transferType === "internal" ? "PulsePay Transfer" : "Bank Transfer"}
                </span>
              </div>

              <div className="px-5 py-4 space-y-3.5">
                {}
                <div className="flex items-start justify-between gap-4">
                  <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Recipient</span>
                  <span className="text-sm font-semibold text-right text-foreground">
                    {transferType === "internal"
                      ? (resolvedUser?.firstName && resolvedUser?.lastName ? `${resolvedUser.firstName} ${resolvedUser.lastName}` : resolvedUser?.accountName)
                      : verifiedAccount?.accountName}
                  </span>
                </div>

                {}
                {transferType === "internal" && resolvedUser && (
                  <div className="flex items-start justify-between gap-4">
                    <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Account</span>
                    <span className="text-sm font-semibold text-right text-foreground">{resolvedUser.accountNumber} - PulsePay</span>
                  </div>
                )}
                {transferType === "external" && (
                  <>
                    <div className="flex items-start justify-between gap-4">
                      <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Bank</span>
                      {}
                      <span className="flex items-center gap-2 min-w-0">
                        <BankLogo code={selectedBank} name={selectedBankName} size="sm" decorative />
                        <span className="text-sm font-semibold text-right text-foreground">{selectedBankName}</span>
                      </span>
                    </div>
                    <div className="flex items-start justify-between gap-4">
                      <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Account No.</span>
                      <span className="text-sm font-semibold text-right text-foreground">{accountNumber}</span>
                    </div>
                  </>
                )}

                {}
                <div className="border-t border-border/40 pt-3 space-y-2">
                  <div className="flex items-start justify-between gap-4">
                    <span className="text-xs text-muted-foreground shrink-0">Amount</span>
                    <span className="text-sm font-semibold text-foreground">₦{numericAmount.toLocaleString()}</span>
                  </div>
                  {fee > 0 && (
                    <div className="flex items-start justify-between gap-4">
                      <span className="text-xs text-muted-foreground shrink-0">Fee</span>
                      <span className="text-sm font-semibold text-foreground">₦{fee.toLocaleString()}</span>
                    </div>
                  )}
                  <div className="flex items-start justify-between gap-4 border-t border-border/40 pt-2">
                    <span className="text-xs font-bold text-foreground shrink-0">Total</span>
                    <span className="text-base font-black text-primary">₦{totalDebit.toLocaleString()}</span>
                  </div>
                </div>

                {}
                {(transferType === "internal" ? internalNote : narration) && (
                  <div className="flex items-start justify-between gap-4 border-t border-border/40 pt-3">
                    <span className="text-xs text-muted-foreground shrink-0 pt-0.5">Note</span>
                    <span className="text-sm font-semibold text-right text-foreground">
                      {transferType === "internal" ? internalNote : narration}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <Button
              className="w-full h-14 rounded-2xl text-base font-bold"
              onClick={handleConfirmTransfer}
            >
              Confirm & Send ₦{numericAmount.toLocaleString()}
            </Button>
          </div>
        )}
      </div>

      {}
      {showPinSetup && (
        <PinSetupModal
          open={showPinSetup}
          hasPin={!!(user as any)?.pinReady}
          onClose={() => setShowPinSetup(false)}
          onSuccess={async () => {
            setShowPinSetup(false);
            setPinError(null);
            await new Promise(r => setTimeout(r, 300));
            setStep("pin");
          }}
        />
      )}

      {}
      {step === "pin" && (
        <PinVerifyModal
          open={true}
          onClose={() => { setStep("review"); setPinError(null); }}
          pinError={pinError}
          attemptsLeft={pinAttemptsLeft}
          onVerified={(pin) => submitTransfer(pin)}
          webauthnScope="transfer"
          onWebauthnAuthorized={(nonce) => submitTransfer(undefined, nonce)}
          loading={internalTransferMutation.isPending || externalTransferMutation.isPending}
        />
      )}

      <DuplicateTransactionModal
        open={showDuplicateModal}
        onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }}
      />
    </Layout>
  );
}
