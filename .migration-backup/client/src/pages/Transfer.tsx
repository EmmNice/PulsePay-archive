import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { PaymentReceipt, type ReceiptData } from "@/components/PaymentReceipt";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, ApiError, API_BASE } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { useLocation } from "wouter";
import { ArrowRight, Loader2, CheckCircle2, Users, Building2, X, Share2, Download, Clock, ChevronDown, ChevronUp, Search, Copy, BadgeCheck } from "lucide-react";
import { format } from "date-fns";
import { useAuth } from "@/hooks/use-auth";
import { PinSetupModal } from "@/components/PinSetupModal";
import { PinVerifyModal } from "@/components/PinVerifyModal";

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
interface BankTransfer {
  id: number; amount: string; fee: string; recipientBankName: string;
  recipientAccountNumber: string; recipientAccountName: string;
  narration?: string; status: string; createdAt: string;
}
interface ResolvedUser {
  userId: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  accountName: string;
  accountNumber: string;
  bankName: string;
}
interface SuccessReceipt {
  reference: string;
  type: string;
  amount: number;
  recipient?: string;
  destination?: string;
  timestamp: string;
  status?: string;
  fee?: number;
  senderName?: string;
  recipientName?: string;
  recipientAccount?: string;
  recipientBank?: string;
}

function SuccessScreen({ receipt, onHome }: { receipt: SuccessReceipt; onHome: () => void }) {
  const { toast } = useToast();

  const formatCurrency = (n: number) =>
    `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const receiptLines = [
    "─────────────────────────────",
    "     PulsePay Transfer Receipt",
    "─────────────────────────────",
    `Reference:   ${receipt.reference}`,
    `Type:        ${receipt.type}`,
    `Amount:      ${formatCurrency(receipt.amount)}`,
    `Recipient:   ${receipt.recipient}`,
    `Destination: ${receipt.destination}`,
    `Date & Time: ${format(new Date(receipt.timestamp), "dd MMM yyyy, h:mm a")}`,
    `Status:      SUCCESSFUL ✓`,
    "─────────────────────────────",
    "Powered by PulsePay · pulsepay.ng",
  ].join("\n");

  const handleShare = async () => {
    if (navigator.share) {
      try { await navigator.share({ title: "PulsePay Receipt", text: receiptLines }); } catch {}
    } else {
      await navigator.clipboard.writeText(receiptLines);
      toast({ title: "Copied!", description: "Receipt copied to clipboard." });
    }
  };

  const handleCopyRef = async () => {
    await navigator.clipboard.writeText(receipt.reference);
    toast({ title: "Reference copied" });
  };

  const handleDownload = () => {
    const blob = new Blob([receiptLines], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `PulsePay-${receipt.reference}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const typeLabel: Record<string, string> = {
    internal: "PulsePay Transfer",
    external: "Bank Transfer",
    vault: "Vault Savings",
    airtime: "Airtime",
    data: "Data Topup",
    electricity: "Electricity",
    cable: "Cable TV",
  };

  return (
    <Layout>
      <div className="max-w-md mx-auto flex flex-col items-center gap-5 pb-10">

        {/* ── Hero Badge ── */}
        <div className="flex flex-col items-center gap-3 pt-6">
          {/* Animated success ring */}
          <div className="relative">
            <div className="w-24 h-24 rounded-full bg-gradient-to-br from-green-400 to-emerald-500 flex items-center justify-center shadow-xl shadow-green-500/25">
              <CheckCircle2 className="w-12 h-12 text-white" />
            </div>
            <div className="absolute inset-0 rounded-full bg-green-400/20 animate-ping" style={{ animationDuration: "2s", animationIterationCount: 3 }} />
          </div>
          <div className="text-center space-y-1">
            <div className="flex items-center justify-center gap-1.5">
              <BadgeCheck className="w-4 h-4 text-green-500" />
              <p className="text-sm font-semibold text-green-600 dark:text-green-400">Transfer Successful</p>
            </div>
            <p className="text-4xl font-black text-foreground tracking-tight" data-testid="text-success-amount">
              {formatCurrency(receipt.amount)}
            </p>
            <p className="text-sm text-muted-foreground">
              sent to <span className="font-semibold text-foreground">{receipt.recipient?.split(" ")[0] ?? "recipient"}</span>
            </p>
          </div>
        </div>

        {/* ── Premium Receipt Card ── */}
        <div className="w-full overflow-hidden rounded-3xl shadow-lg border border-border/40" data-testid="card-receipt"
          style={{ background: "linear-gradient(135deg, hsl(var(--card)) 0%, hsl(var(--muted)/0.3) 100%)" }}>

          {/* Card top band */}
          <div className="bg-gradient-to-r from-primary to-primary/70 px-5 py-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-5 h-5 rounded-full bg-white/25 flex items-center justify-center">
                <CheckCircle2 className="w-3 h-3 text-white" />
              </div>
              <p className="text-xs font-bold text-white uppercase tracking-widest">Receipt</p>
            </div>
            <span className="text-[10px] text-white/80 font-semibold bg-white/15 px-2 py-0.5 rounded-full">
              {typeLabel[receipt.type] || receipt.type}
            </span>
          </div>

          {/* Dashed divider (mimics physical receipt) */}
          <div className="relative">
            <div className="absolute left-0 top-0 w-4 h-4 rounded-full bg-background -translate-y-1/2 -translate-x-1/2" />
            <div className="absolute right-0 top-0 w-4 h-4 rounded-full bg-background -translate-y-1/2 translate-x-1/2" />
            <div className="mx-4 border-t-2 border-dashed border-border/60" />
          </div>

          <div className="px-5 py-4 space-y-3.5">
            {[
              { label: "Recipient", value: receipt.recipient, testId: "text-receipt-recipient" },
              { label: "Destination", value: receipt.destination, testId: "text-receipt-destination" },
              { label: "Date & Time", value: format(new Date(receipt.timestamp), "dd MMM yyyy · h:mm a"), testId: "text-receipt-date" },
              { label: "Status", value: "✓ Successful", testId: "text-receipt-status", green: true },
            ].map(({ label, value, testId, green }: any) => (
              <div key={label} className="flex items-start justify-between gap-4">
                <span className="text-xs text-muted-foreground shrink-0 pt-0.5">{label}</span>
                <span className={`text-sm font-semibold text-right break-all ${green ? "text-green-600 dark:text-green-400" : "text-foreground"}`}
                  data-testid={testId}>{value}</span>
              </div>
            ))}
          </div>

          {/* Dashed divider bottom */}
          <div className="relative">
            <div className="absolute left-0 top-0 w-4 h-4 rounded-full bg-background -translate-y-1/2 -translate-x-1/2" />
            <div className="absolute right-0 top-0 w-4 h-4 rounded-full bg-background -translate-y-1/2 translate-x-1/2" />
            <div className="mx-4 border-t-2 border-dashed border-border/60" />
          </div>

          {/* Reference row with copy button */}
          <div className="px-5 py-3 flex items-center justify-between gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-[10px] text-muted-foreground uppercase tracking-wider mb-0.5">Reference ID</p>
              <p className="text-xs font-mono font-bold text-foreground truncate" data-testid="text-receipt-reference">
                {receipt.reference}
              </p>
            </div>
            <button
              onClick={handleCopyRef}
              className="flex items-center gap-1 text-xs text-primary font-semibold hover:underline shrink-0"
              data-testid="button-copy-reference"
            >
              <Copy className="w-3 h-3" /> Copy
            </button>
          </div>

          {/* Footer */}
          <div className="bg-muted/30 px-5 py-2.5 border-t border-border/30 text-center">
            <p className="text-[10px] text-muted-foreground">Powered by <span className="font-bold text-primary">PulsePay</span> · Secure Digital Wallet</p>
          </div>
        </div>

        {/* ── Action Buttons ── */}
        <div className="w-full space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <Button
              variant="outline"
              className="rounded-2xl h-12 gap-2 font-semibold border-border/60"
              onClick={handleShare}
              data-testid="button-share-receipt"
            >
              <Share2 className="w-4 h-4" /> Share
            </Button>
            <Button
              variant="outline"
              className="rounded-2xl h-12 gap-2 font-semibold border-border/60"
              onClick={handleDownload}
              data-testid="button-download-receipt"
            >
              <Download className="w-4 h-4" /> Download
            </Button>
          </div>
          <Button
            className="w-full rounded-2xl h-12 font-bold shadow-md"
            onClick={onHome}
            data-testid="button-back-home"
          >
            Done
          </Button>
        </div>
      </div>
    </Layout>
  );
}

export default function Transfer() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);

  // ── PIN / security state ─────────────────────────────────────────────────
  const { user } = useAuth();
  const [showPinSetup, setShowPinSetup] = useState(false);
  const [transferFee, setTransferFee] = useState<number | null>(null);
  const [feePreview, setFeePreview] = useState<{ fee: number; feeType: string; tierLabel: string; tokensRemaining: number } | null>(null);
  const [bankSearch, setBankSearch] = useState("");
  const [showBankDropdown, setShowBankDropdown] = useState(false);
  const [showPinVerify, setShowPinVerify] = useState(false);
  const [pendingTransfer, setPendingTransfer] = useState<any>(null);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);

  // ── Success receipt state ────────────────────────────────────────────────
  const [successReceipt, setSuccessReceipt] = useState<SuccessReceipt | null>(null);

  // ── Internal transfer state ──────────────────────────────────────────────
  const [internalAccountNumber, setInternalAccountNumber] = useState("");
  const [resolvedUser, setResolvedUser] = useState<ResolvedUser | null>(null);
  const [internalAmount, setInternalAmount] = useState("");
  const [internalNote, setInternalNote] = useState("");

  // ── External transfer state ──────────────────────────────────────────────
  const [selectedBank, setSelectedBank] = useState("");
  const [selectedBankName, setSelectedBankName] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [verifiedAccount, setVerifiedAccount] = useState<{ accountName: string } | null>(null);
  const [externalAmount, setExternalAmount] = useState("");
  const [narration, setNarration] = useState("");

  // ── Beneficiaries state ──────────────────────────────────────────────────
  const [showAllBeneficiaries, setShowAllBeneficiaries] = useState(false);
  const [beneficiarySearch, setBeneficiarySearch] = useState("");
  const [showAccountSuggestions, setShowAccountSuggestions] = useState(false);

  // ── Lookup PulsePay user by account number ───────────────────────────────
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
    onError: (e: any) => {
      setResolvedUser(null);
      toast({ title: "Account not found", description: e.message, variant: "destructive" });
    },
  });

  // Fetch fee preview whenever the external amount changes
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
    if (internalAccountNumber.length === 10) {
      lookupMutation.mutate(internalAccountNumber);
    } else {
      setResolvedUser(null);
    }
  }, [internalAccountNumber]);

  const { data: banks = [], isLoading: banksLoading, isError: banksError, refetch: refetchBanks } = useQuery<Bank[]>({
    queryKey: ["/api/transfers/banks"],
  });

  const { data: transfers = [], isLoading: transfersLoading } = useQuery<BankTransfer[]>({
    queryKey: ["/api/transfers/history"],
  });

  const { data: beneficiaries = [] } = useQuery<Beneficiary[]>({
    queryKey: ["/api/transfers/beneficiaries"],
  });

  // Quick-select a saved beneficiary — fills the form and trusts the historical account name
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
    // useEffect on internalAccountNumber triggers the user lookup automatically
  };

  // ── External account auto-verify ─────────────────────────────────────────
  const verifyMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/transfers/verify-account", { accountNumber, bankCode: selectedBank });
      return res.json();
    },
    onSuccess: (data: any) => {
      setVerifiedAccount({ accountName: data.accountName });
    },
    onError: (e: any) => {
      setVerifiedAccount(null);
      toast({ title: "Verification failed", description: e.message, variant: "destructive" });
    },
  });

  // Auto-verify external when 10 digits + bank selected
  useEffect(() => {
    if (accountNumber.length === 10 && selectedBank) {
      verifyMutation.mutate();
    } else {
      setVerifiedAccount(null);
    }
  }, [accountNumber, selectedBank]);

  const internalTransferMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/transfers/internal", data);
      return res.json();
    },
    onSuccess: (data: any) => {
      setShowPinVerify(false);
      setPendingTransfer(null);
      setPinError(null);
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      setSuccessReceipt(data.receipt ?? {
        reference: `PP-INT-${Date.now()}`,
        type: "internal",
        amount: parseFloat(String(internalAmount).replace(/,/g, "")),
        recipient: resolvedUser?.accountName || "Recipient",
        destination: "PulsePay Wallet",
        timestamp: new Date().toISOString(),
        status: "SUCCESSFUL",
        fee: 0,
        senderName: user ? `${user.firstName || ""} ${user.lastName || ""}`.trim() : undefined,
        recipientName: resolvedUser?.accountName || "Recipient",
        recipientBank: "PulsePay Wallet",
      });
      setResolvedUser(null);
      setInternalAmount("");
      setInternalNote("");
      setInternalAccountNumber("");
    },
    onError: (e: any) => {
      if (e instanceof ApiError && e.code === "DUPLICATE_TRANSACTION") {
        setShowDuplicateModal(true);
        return;
      }
      if (e instanceof ApiError && e.code === "WRONG_PIN") {
        setPinError(e.message);
        setPinAttemptsLeft((e as any).data?.attemptsLeft ?? null);
        return;
      }
      if (e instanceof ApiError && e.code === "ACCOUNT_LOCKED") {
        setShowPinVerify(false);
        return;
      }
      setShowPinVerify(false);
      toast({ title: "Transfer failed", description: e.message, variant: "destructive" });
    },
  });

  const externalTransferMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/transfers/external", data);
      return res.json();
    },
    onSuccess: (data: any) => {
      setShowPinVerify(false);
      setPendingTransfer(null);
      setPinError(null);
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transfers/history"] });
      setSuccessReceipt(data.receipt ?? {
        reference: `PP-EXT-${Date.now()}`,
        type: "external",
        amount: parseFloat(String(externalAmount).replace(/,/g, "")),
        recipient: verifiedAccount?.accountName || accountNumber,
        destination: selectedBankName || "Bank Account",
        timestamp: new Date().toISOString(),
        status: "SUCCESSFUL",
        fee: 10,
        senderName: user ? `${user.firstName || ""} ${user.lastName || ""}`.trim() : undefined,
        recipientName: verifiedAccount?.accountName || accountNumber,
        recipientAccount: accountNumber,
        recipientBank: selectedBankName,
      });
      setSelectedBank("");
      setSelectedBankName("");
      setAccountNumber("");
      setVerifiedAccount(null);
      setExternalAmount("");
      setNarration("");
    },
    onError: (e: any) => {
      if (e instanceof ApiError && e.code === "DUPLICATE_TRANSACTION") {
        setShowDuplicateModal(true);
        return;
      }
      if (e instanceof ApiError && e.code === "WRONG_PIN") {
        setPinError(e.message);
        setPinAttemptsLeft((e as any).data?.attemptsLeft ?? null);
        return;
      }
      if (e instanceof ApiError && e.code === "ACCOUNT_LOCKED") {
        setShowPinVerify(false);
        return;
      }
      setShowPinVerify(false);
      toast({ title: "Transfer failed", description: e.message, variant: "destructive" });
    },
  });

  const statusColor = (status: string) => {
    if (status === "completed") return "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400";
    if (status === "pending") return "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400";
    return "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400";
  };

  // ── Premium Success Screen ────────────────────────────────────────────────
  if (successReceipt) {
    return (
      <Layout>
        <PaymentReceipt
          receipt={{
            ...successReceipt,
            status: (successReceipt.status as "SUCCESSFUL" | "FAILED" | "PENDING") || "SUCCESSFUL",
          }}
          onDone={() => { setSuccessReceipt(null); navigate("/dashboard"); }}
          onDispute={() => {
            navigate(`/support?ref=${encodeURIComponent(successReceipt.reference)}&type=dispute`);
          }}
        />
      </Layout>
    );
  }

  return (
    <Layout>
      <div className="max-w-2xl mx-auto space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Send Money</h1>
          <p className="text-sm text-muted-foreground mt-0.5">Instant · No fees within PulsePay</p>
        </div>

        <Tabs defaultValue="internal">
          <TabsList className="grid grid-cols-2 w-full h-11 rounded-xl p-1">
            <TabsTrigger value="internal" className="rounded-lg font-semibold" data-testid="tab-internal-transfer">
              <Users className="w-4 h-4 mr-1.5" />
              PulsePay
            </TabsTrigger>
            <TabsTrigger value="external" data-testid="tab-external-transfer">
              <Building2 className="w-4 h-4 mr-2" />
              Bank Transfer
            </TabsTrigger>
          </TabsList>

          {/* ── Internal Transfer ── */}
          <TabsContent value="internal" className="space-y-4 mt-4">

            {/* ── Recent PulsePay Contacts ── */}
            {(() => {
              const internalBens = beneficiaries.filter(b => b.transferType === "internal");
              if (internalBens.length === 0) return null;
              return (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest">Recent</p>
                    <span className="text-xs text-muted-foreground">{internalBens.length} contact{internalBens.length !== 1 ? "s" : ""}</span>
                  </div>

                  {/* Horizontal avatar strip */}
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
                          data-testid={`avatar-internal-${b.recipientAccountNumber}`}
                        >
                          <div
                            className={`w-13 h-13 w-[52px] h-[52px] rounded-2xl flex items-center justify-center text-base font-bold transition-all shadow-sm ${
                              isSelected ? "ring-2 ring-primary scale-105" : "group-hover:scale-105 group-hover:shadow-md"
                            }`}
                            style={{ backgroundColor: colors.bg, color: colors.text }}
                          >
                            {initials}
                          </div>
                          <p className="text-[10px] font-semibold text-center leading-tight w-full truncate text-foreground">{first}</p>
                          {b.useCount && b.useCount > 1 && (
                            <span className="text-[9px] text-muted-foreground">{b.useCount}x</span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Recent users as list (sorted by most used) */}
                  {resolvedUser && (
                    <div className="rounded-2xl bg-primary/5 border border-primary/20 p-3 flex items-center gap-3">
                      <div
                        className="w-11 h-11 rounded-xl flex items-center justify-center font-bold text-sm shrink-0"
                        style={{ backgroundColor: getAvatarColor(resolvedUser.accountName).bg, color: getAvatarColor(resolvedUser.accountName).text }}
                      >
                        {((resolvedUser.firstName?.[0] || resolvedUser.accountName?.[0]) ?? "U").toUpperCase()}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-bold text-sm truncate">
                          {resolvedUser.firstName && resolvedUser.lastName ? `${resolvedUser.firstName} ${resolvedUser.lastName}` : resolvedUser.accountName}
                        </p>
                        <p className="text-xs text-muted-foreground">{resolvedUser.accountNumber} · PulsePay</p>
                      </div>
                      <button onClick={() => { setResolvedUser(null); setInternalAccountNumber(""); }} className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground">
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}

            {/* ── Search / Enter Account ── */}
            <div className="rounded-2xl border bg-card shadow-sm overflow-hidden">
              {/* Header */}
              <div className="px-4 pt-4 pb-3 border-b border-border/60">
                <h3 className="font-bold text-sm">Send to PulsePay User</h3>
                <p className="text-xs text-muted-foreground mt-0.5">Instant · No fees</p>
              </div>

              <div className="p-4 space-y-4">
                {/* Account number input with live lookup */}
                {!resolvedUser ? (
                  <div className="space-y-2">
                    <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Account Number</Label>
                    <div className="relative">
                      <Input
                        placeholder="Enter 10-digit account number"
                        maxLength={10}
                        value={internalAccountNumber}
                        onChange={(e) => setInternalAccountNumber(e.target.value.replace(/\D/g, ""))}
                        className="h-12 text-base pr-10 rounded-xl border-border/60 focus:border-primary"
                        data-testid="input-internal-account-number"
                      />
                      {lookupMutation.isPending ? (
                        <div className="absolute right-3 top-1/2 -translate-y-1/2">
                          <Loader2 className="w-4 h-4 animate-spin text-primary" />
                        </div>
                      ) : internalAccountNumber.length === 10 ? (
                        <div className="absolute right-3 top-1/2 -translate-y-1/2">
                          <CheckCircle2 className="w-4 h-4 text-green-500" />
                        </div>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {internalAccountNumber.length}/10 · Account lookup is instant
                    </p>
                  </div>
                ) : (
                  <div className="rounded-xl bg-primary/5 border border-primary/20 p-3 flex items-center gap-3">
                    <div
                      className="w-11 h-11 rounded-xl flex items-center justify-center font-bold text-sm shrink-0"
                      style={{ backgroundColor: getAvatarColor(resolvedUser.accountName).bg, color: getAvatarColor(resolvedUser.accountName).text }}
                    >
                      {((resolvedUser.firstName?.[0] || resolvedUser.accountName?.[0]) ?? "U").toUpperCase()}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="font-bold text-sm truncate">
                        {resolvedUser.firstName && resolvedUser.lastName ? `${resolvedUser.firstName} ${resolvedUser.lastName}` : resolvedUser.accountName}
                      </p>
                      <p className="text-xs text-muted-foreground">{resolvedUser.accountNumber} · PulsePay</p>
                    </div>
                    <button onClick={() => { setResolvedUser(null); setInternalAccountNumber(""); }} className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground">
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                )}

                {/* Amount — formatted number input */}
                {resolvedUser && (
                  <div className="space-y-2">
                    <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Amount</Label>
                    <div className="relative flex items-center">
                      <span className="absolute left-3 text-2xl font-bold text-muted-foreground pointer-events-none select-none">₦</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        placeholder="0"
                        value={internalAmount ? Number(internalAmount.replace(/,/g, "")).toLocaleString("en-NG") : ""}
                        onChange={(e) => {
                          const raw = e.target.value.replace(/,/g, "").replace(/[^0-9]/g, "");
                          setInternalAmount(raw);
                        }}
                        className="w-full h-16 text-3xl font-bold pl-10 pr-4 rounded-xl border border-border/60 bg-background focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary tracking-tight"
                        data-testid="input-internal-amount"
                        autoComplete="off"
                      />
                    </div>
                    {internalAmount && Number(internalAmount) > 0 && (
                      <p className="text-xs text-muted-foreground pl-1">
                        {new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", minimumFractionDigits: 2 }).format(Number(internalAmount))}
                      </p>
                    )}
                    {/* Quick amount chips */}
                    <div className="flex gap-2 flex-wrap">
                      {[500, 1000, 2000, 5000, 10000].map(amt => (
                        <button
                          key={amt}
                          type="button"
                          onClick={() => setInternalAmount(String(amt))}
                          className="px-3 py-1.5 rounded-lg border border-border/60 text-xs font-semibold hover:bg-accent hover:border-primary/40 transition-colors"
                        >
                          ₦{amt.toLocaleString()}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Note */}
                {resolvedUser && (
                  <div className="space-y-1.5">
                    <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Note <span className="font-normal normal-case">(optional)</span></Label>
                    <Input
                      placeholder="e.g. Rent, Food, Thanks 🙏"
                      value={internalNote}
                      onChange={(e) => setInternalNote(e.target.value)}
                      className="h-11 rounded-xl border-border/60"
                      data-testid="input-internal-note"
                    />
                  </div>
                )}

                {/* CTA */}
                <Button
                  className="w-full h-12 rounded-xl font-bold text-sm"
                  disabled={!resolvedUser || !internalAmount || parseFloat(internalAmount) <= 0 || internalTransferMutation.isPending}
                  onClick={() => {
                    const data = { toUserId: resolvedUser!.userId, amount: parseFloat(internalAmount), note: internalNote, type: "internal" };
                    setPendingTransfer(data);
                    if (!(user as any)?.pinReady) { setShowPinSetup(true); }
                    else { setPinError(null); setShowPinVerify(true); }
                  }}
                  data-testid="button-send-internal"
                >
                  {internalTransferMutation.isPending
                    ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Sending…</>
                    : <><ArrowRight className="w-4 h-4 mr-2" /> {internalAmount && parseFloat(internalAmount) > 0 ? `Confirm ₦${Number(internalAmount).toLocaleString()}` : "Confirm Transfer"}</>}
                </Button>

                {/* Instant transfer note */}
                <p className="text-center text-xs text-muted-foreground">⚡ PulsePay transfers are instant and free</p>
              </div>
            </div>
          </TabsContent>

          <TabsContent value="external" className="space-y-4 mt-4">
            <div className="rounded-2xl border bg-card shadow-sm overflow-hidden">
              <div className="px-4 pt-4 pb-3 border-b border-border/60">
                <h3 className="font-bold text-sm">Send to Bank Account</h3>
                <p className="text-xs text-muted-foreground mt-0.5">All Nigerian banks · Usually instant</p>
              </div>
              <CardContent className="space-y-4 p-4">

                {/* ── Recent Recipients ── */}
                {(() => {
                  const externalBeneficiaries = beneficiaries.filter(b => b.transferType !== "internal");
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
                            data-testid="button-toggle-all-beneficiaries"
                          >
                            {showAllBeneficiaries ? <><ChevronUp className="w-3 h-3" />Less</> : <><ChevronDown className="w-3 h-3" />All</>}
                          </button>
                        )}
                      </div>

                      {/* Avatar row */}
                      {!showAllBeneficiaries && (
                        <div className="flex gap-4 overflow-x-auto pb-1 -mx-1 px-1 scrollbar-hide">
                          {externalBeneficiaries.slice(0, 8).map((b) => {
                            const colors = getAvatarColor(b.recipientAccountName);
                            const firstName = b.recipientAccountName.split(" ")[0] || b.recipientAccountName;
                            const bankShort = b.recipientBankName.replace(" Bank", "").replace(" MFB", "").replace(" Limited", "");
                            return (
                              <button
                                key={b.recipientAccountNumber}
                                type="button"
                                onClick={() => selectBeneficiary(b)}
                                className="flex flex-col items-center gap-1.5 shrink-0 w-14 group"
                                data-testid={`avatar-beneficiary-${b.recipientAccountNumber}`}
                              >
                                <div
                                  className="w-12 h-12 rounded-full flex items-center justify-center text-base font-bold shadow-md ring-2 ring-transparent group-hover:ring-primary/30 transition-all"
                                  style={{ backgroundColor: colors.bg, color: colors.text }}
                                >
                                  {(firstName[0] ?? "?").toUpperCase()}
                                </div>
                                <p className="text-[11px] font-medium text-center leading-tight w-full truncate text-foreground">{firstName}</p>
                                <p className="text-[10px] text-muted-foreground w-full truncate text-center">{bankShort}</p>
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {/* Expanded searchable list */}
                      {showAllBeneficiaries && (
                        <div className="space-y-2">
                          <div className="relative">
                            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
                            <input
                              className="w-full pl-8 pr-3 py-2 text-sm rounded-lg border border-border bg-background focus:outline-none focus:ring-1 focus:ring-primary/40"
                              placeholder="Search by name or account number..."
                              value={beneficiarySearch}
                              onChange={(e) => setBeneficiarySearch(e.target.value)}
                              data-testid="input-beneficiary-search"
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
                                    data-testid={`row-beneficiary-${b.recipientAccountNumber}`}
                                  >
                                    <div
                                      className="w-9 h-9 rounded-full flex items-center justify-center font-bold text-sm shrink-0"
                                      style={{ backgroundColor: colors.bg, color: colors.text }}
                                    >
                                      {(b.recipientAccountName.split(" ")[0]?.[0] ?? "?").toUpperCase()}
                                    </div>
                                    <div className="min-w-0 flex-1">
                                      <p className="text-sm font-semibold truncate">{b.recipientAccountName}</p>
                                      <p className="text-xs text-muted-foreground">{b.recipientBankName} · {b.recipientAccountNumber}</p>
                                    </div>
                                    <ArrowRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                                  </button>
                                );
                              })}
                            {externalBeneficiaries.filter((b) => {
                              const q = beneficiarySearch.toLowerCase();
                              return !q || b.recipientAccountName.toLowerCase().includes(q) || b.recipientAccountNumber.includes(q) || b.recipientBankName.toLowerCase().includes(q);
                            }).length === 0 && (
                              <p className="text-xs text-muted-foreground text-center py-4">No recipients match your search.</p>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Account number comes FIRST — autocomplete fills bank automatically from past recipients */}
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
                        const externalBens = beneficiaries.filter(b => b.transferType !== "internal");
                        if (val.length >= 3) {
                          const matches = externalBens.filter(b => b.recipientAccountNumber.startsWith(val));
                          setShowAccountSuggestions(matches.length > 0);
                          // Auto-select exact 10-digit match
                          if (val.length === 10) {
                            const exact = matches.find(b => b.recipientAccountNumber === val);
                            if (exact) { selectBeneficiary(exact); setShowAccountSuggestions(false); }
                          }
                        } else {
                          setShowAccountSuggestions(false);
                        }
                      }}
                      onFocus={() => {
                        if (accountNumber.length >= 3) {
                          const matches = beneficiaries.filter(b => b.transferType !== "internal" && b.recipientAccountNumber.startsWith(accountNumber));
                          setShowAccountSuggestions(matches.length > 0);
                        }
                      }}
                      onBlur={() => setTimeout(() => setShowAccountSuggestions(false), 150)}
                      data-testid="input-external-account-number"
                    />
                    {verifyMutation.isPending && (
                      <div className="absolute right-3 top-1/2 -translate-y-1/2">
                        <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                      </div>
                    )}

                    {/* Autocomplete dropdown — past recipients matching typed digits */}
                    {showAccountSuggestions && (
                      <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-background border border-border rounded-xl shadow-lg overflow-hidden">
                        {beneficiaries
                          .filter(b => b.transferType !== "internal" && b.recipientAccountNumber.startsWith(accountNumber))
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
                                data-testid={`suggestion-${b.recipientAccountNumber}`}
                              >
                                <div
                                  className="w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold shrink-0"
                                  style={{ backgroundColor: colors.bg, color: colors.text }}
                                >
                                  {(firstName[0] ?? "?").toUpperCase()}
                                </div>
                                <div className="min-w-0 flex-1">
                                  <p className="text-sm font-semibold truncate">{b.recipientAccountName}</p>
                                  <p className="text-xs text-muted-foreground">{b.recipientBankName} · {b.recipientAccountNumber}</p>
                                </div>
                                <CheckCircle2 className="w-3.5 h-3.5 text-primary shrink-0" />
                              </button>
                            );
                          })}
                      </div>
                    )}
                  </div>
                  {verifiedAccount && (
                    <p className="text-xs text-green-600 font-medium flex items-center gap-1 mt-1" data-testid="text-verified-account-name">
                      <CheckCircle2 className="w-3 h-3" />{verifiedAccount.accountName}
                    </p>
                  )}
                </div>

                {/* Bank selector — shown below; auto-fills when a past recipient is picked */}
                <div className="space-y-1">
                  <Label>Bank</Label>
                  {banksLoading ? (
                    <Skeleton className="h-10 w-full" />
                  ) : banksError ? (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="error-banks">
                      <span>Couldn't load banks.</span>
                      <button
                        type="button"
                        onClick={() => refetchBanks()}
                        className="font-medium underline underline-offset-2"
                        data-testid="button-retry-banks"
                      >
                        Retry
                      </button>
                    </div>
                  ) : (
                    <div className="relative">
                      <div className="relative">
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
                        <input
                          type="text"
                          placeholder={selectedBankName || "Search bank..."}
                          value={bankSearch}
                          onChange={(e) => { setBankSearch(e.target.value); setShowBankDropdown(true); }}
                          onFocus={() => setShowBankDropdown(true)}
                          onBlur={() => setTimeout(() => setShowBankDropdown(false), 200)}
                          className="w-full pl-9 pr-4 py-3 rounded-xl border border-border/60 bg-background text-sm focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                          data-testid="input-bank-search"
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
                          {banks
                            .filter(b => !bankSearch || b.name.toLowerCase().includes(bankSearch.toLowerCase()))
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
                                className={`w-full text-left px-4 py-2.5 text-sm hover:bg-muted/60 transition-colors flex items-center justify-between ${selectedBank === b.code ? "bg-primary/5 font-semibold text-primary" : ""}`}
                                data-testid={`bank-option-${b.code}`}
                              >
                                <span>{b.name}</span>
                                {selectedBank === b.code && <CheckCircle2 className="w-4 h-4 text-primary shrink-0" />}
                              </button>
                            ))}
                          {banks.filter(b => !bankSearch || b.name.toLowerCase().includes(bankSearch.toLowerCase())).length === 0 && (
                            <p className="text-sm text-muted-foreground text-center py-4">No banks match "{bankSearch}"</p>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Amount</Label>
                  <div className="relative flex items-center">
                    <span className="absolute left-3 text-2xl font-bold text-muted-foreground pointer-events-none select-none">₦</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="0"
                      autoComplete="off"
                      value={externalAmount ? Number(externalAmount.replace(/,/g, "")).toLocaleString("en-NG") : ""}
                      onChange={(e) => {
                        const raw = e.target.value.replace(/,/g, "").replace(/[^0-9]/g, "");
                        setExternalAmount(raw);
                      }}
                      className="w-full h-16 text-3xl font-bold pl-10 pr-4 rounded-xl border border-border/60 bg-background focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary tracking-tight"
                      data-testid="input-external-amount"
                    />
                  </div>
                  {externalAmount && Number(externalAmount) > 0 && (
                    <p className="text-xs text-muted-foreground pl-1">
                      {new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", minimumFractionDigits: 2 }).format(Number(externalAmount))}
                    </p>
                  )}
                  <div className="flex gap-2 flex-wrap">
                    {[1000, 2000, 5000, 10000, 20000].map(amt => (
                      <button key={amt} type="button" onClick={() => setExternalAmount(String(amt))}
                        className="px-3 py-1.5 rounded-lg border border-border/60 text-xs font-semibold hover:bg-accent hover:border-primary/40 transition-colors">
                        ₦{amt.toLocaleString()}
                      </button>
                    ))}
                  </div>
                  {/* Transfer fee preview */}
                  {feePreview && externalAmount && parseFloat(externalAmount) > 0 && (
                    <div className={`flex items-center justify-between rounded-xl px-3 py-2 mt-1 text-xs ${feePreview.feeType === "token" ? "bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800/30 text-emerald-700 dark:text-emerald-400" : "bg-muted border border-border/60 text-muted-foreground"}`}>
                      <span>{feePreview.tierLabel} — {feePreview.feeType === "token" ? "🎟 Token applied" : "Transfer fee"}</span>
                      <span className="font-semibold">
                        {feePreview.fee === 0 ? "Free" : `₦${feePreview.fee.toLocaleString()}`}
                        {feePreview.feeType === "token" && feePreview.tokensRemaining > 0 && <span className="ml-1 opacity-70">({feePreview.tokensRemaining} left)</span>}
                      </span>
                    </div>
                  )}
                </div>
                <div className="space-y-1">
                  <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Narration <span className="font-normal normal-case">(optional)</span></Label>
                  <Input
                    placeholder="e.g. Rent payment"
                    value={narration}
                    onChange={(e) => setNarration(e.target.value)}
                    data-testid="input-narration"
                  />
                </div>
                <Button
                  className="w-full h-12 rounded-xl font-bold text-sm"
                  disabled={!verifiedAccount || !externalAmount || parseFloat(externalAmount) < 100 || externalTransferMutation.isPending}
                  onClick={() => {
                    const data = {
                      bankCode: selectedBank,
                      bankName: selectedBankName,
                      accountNumber,
                      accountName: verifiedAccount!.accountName,
                      amount: parseFloat(externalAmount),
                      narration,
                      type: "external",
                    };
                    setPendingTransfer(data);
                    if (!(user as any)?.pinReady) { setShowPinSetup(true); }
                    else { setPinError(null); setShowPinVerify(true); }
                  }}
                  data-testid="button-send-external"
                >
                  {externalTransferMutation.isPending
                    ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Processing...</>
                    : <><ArrowRight className="w-4 h-4 mr-2" /> Confirm Transfer</>}
                </Button>
              </CardContent>
            </div>
          </TabsContent>
        </Tabs>

        {/* ── Transfer History ── */}
        <Card>
          <CardHeader><CardTitle className="text-base">Bank Transfer History</CardTitle></CardHeader>
          <CardContent>
            {transfersLoading ? (
              <div className="space-y-3">
                {[1, 2, 3].map(i => <Skeleton key={i} className="h-16 w-full rounded-xl" />)}
              </div>
            ) : transfers.length === 0 ? (
              <p className="text-sm text-muted-foreground text-center py-6">No bank transfers yet.</p>
            ) : (
              <div className="space-y-3">
                {transfers.map((t) => (
                  <div key={t.id} className="flex items-center justify-between p-3 rounded-xl bg-muted/40 border border-border/40" data-testid={`card-transfer-${t.id}`}>
                    <div>
                      <p className="font-semibold text-sm">{t.recipientAccountName}</p>
                      <p className="text-xs text-muted-foreground">{t.recipientBankName} · {t.recipientAccountNumber}</p>
                      <p className="text-xs text-muted-foreground mt-0.5">{format(new Date(t.createdAt), "dd MMM yyyy, h:mm a")}</p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="font-bold text-sm">₦{parseFloat(t.amount).toLocaleString()}</p>
                      <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${statusColor(t.status)}`} data-testid={`status-transfer-${t.id}`}>
                        {t.status}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* PIN Setup Modal */}
      {showPinSetup && (
        <PinSetupModal
          open={showPinSetup}
          hasPin={!!(user as any)?.pinReady}
          onClose={() => setShowPinSetup(false)}
          onSuccess={async () => {
            setShowPinSetup(false);
            setPinError(null);
            // Small delay to let the user cache refresh before opening verify modal
            await new Promise(r => setTimeout(r, 300));
            setShowPinVerify(true);
          }}
        />
      )}

      {/* PIN Verify Modal */}
      {showPinVerify && pendingTransfer && (
        <PinVerifyModal
          open={showPinVerify}
          onClose={() => { setShowPinVerify(false); setPendingTransfer(null); setPinError(null); }}
          pinError={pinError}
          attemptsLeft={pinAttemptsLeft}
          onVerified={(pin: string) => {
            if (pendingTransfer.type === "internal") internalTransferMutation.mutate({ ...pendingTransfer, pin });
            else externalTransferMutation.mutate({ ...pendingTransfer, pin });
          }}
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
