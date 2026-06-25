import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, ApiError } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { useLocation } from "wouter";
import { ArrowRight, Loader2, CheckCircle, Users, Building2, X } from "lucide-react";
import { format } from "date-fns";
import { useAuth } from "@/hooks/use-auth";
import { PinSetupModal } from "@/components/PinSetupModal";
import { PinVerifyModal } from "@/components/PinVerifyModal";

interface Bank { name: string; code: string; }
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

export default function Transfer() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);

  // ── PIN / security state ─────────────────────────────────────────────────
  const { user } = useAuth();
  const [showPinSetup, setShowPinSetup] = useState(false);
  const [showPinVerify, setShowPinVerify] = useState(false);
  const [pendingTransfer, setPendingTransfer] = useState<any>(null);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);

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

  // ── Lookup PulsePay user by account number ───────────────────────────────
  const lookupMutation = useMutation({
    mutationFn: async (acctNum: string) => {
      const res = await fetch(`/api/users/by-account?accountNumber=${encodeURIComponent(acctNum)}`, { credentials: "include" });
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

  // Auto-lookup when 10 digits entered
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
    onSuccess: () => {
      setShowPinVerify(false);
      setPendingTransfer(null);
      setPinError(null);
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      toast({ title: "Transfer successful!", description: `₦${internalAmount} sent successfully.` });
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
    onSuccess: () => {
      setShowPinVerify(false);
      setPendingTransfer(null);
      setPinError(null);
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transfers/history"] });
      toast({ title: "Transfer initiated!", description: "Your transfer is being processed." });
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

  return (
    <Layout>
      <div className="max-w-2xl mx-auto space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Transfer</h1>
          <p className="text-muted-foreground mt-1">Send money to another PulsePay user or any Nigerian bank account.</p>
        </div>

        <Tabs defaultValue="internal">
          <TabsList className="grid grid-cols-2 w-full">
            <TabsTrigger value="internal" data-testid="tab-internal-transfer">
              <Users className="w-4 h-4 mr-2" />
              PulsePay Users
            </TabsTrigger>
            <TabsTrigger value="external" data-testid="tab-external-transfer">
              <Building2 className="w-4 h-4 mr-2" />
              Bank Transfer
            </TabsTrigger>
          </TabsList>

          {/* ── Internal Transfer ── */}
          <TabsContent value="internal" className="space-y-4 mt-4">
            <Card>
              <CardHeader><CardTitle className="text-base">Send to PulsePay User</CardTitle></CardHeader>
              <CardContent className="space-y-4">

                {!resolvedUser ? (
                  <div className="space-y-3">
                    <div className="space-y-1">
                      <Label>PulsePay Account Number</Label>
                      <div className="relative">
                        <Input
                          placeholder="Enter 10-digit account number"
                          maxLength={10}
                          value={internalAccountNumber}
                          onChange={(e) => setInternalAccountNumber(e.target.value.replace(/\D/g, ""))}
                          data-testid="input-internal-account-number"
                        />
                        {lookupMutation.isPending && (
                          <div className="absolute right-3 top-1/2 -translate-y-1/2">
                            <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                          </div>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {internalAccountNumber.length}/10 digits — enter the recipient's PulsePay account number
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between p-3 rounded-xl bg-primary/5 border border-primary/20">
                    <div className="flex items-center gap-3">
                      <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-sm">
                        {(resolvedUser.firstName?.[0] || resolvedUser.accountName?.[0] || "U").toUpperCase()}
                      </div>
                      <div>
                        <p className="font-semibold text-sm">
                          {resolvedUser.firstName && resolvedUser.lastName
                            ? `${resolvedUser.firstName} ${resolvedUser.lastName}`
                            : resolvedUser.accountName}
                        </p>
                        <p className="text-xs text-muted-foreground">{resolvedUser.accountNumber} · {resolvedUser.bankName}</p>
                      </div>
                    </div>
                    <button
                      onClick={() => { setResolvedUser(null); setInternalAccountNumber(""); }}
                      className="p-1.5 rounded-lg hover:bg-muted transition-colors"
                      data-testid="button-clear-recipient"
                    >
                      <X className="w-4 h-4 text-muted-foreground" />
                    </button>
                  </div>
                )}

                <div className="space-y-1">
                  <Label>Amount (₦)</Label>
                  <Input
                    type="number"
                    placeholder="0.00"
                    min="10"
                    value={internalAmount}
                    onChange={(e) => setInternalAmount(e.target.value)}
                    data-testid="input-internal-amount"
                  />
                </div>
                <div className="space-y-1">
                  <Label>Note (optional)</Label>
                  <Input
                    placeholder="What's this for?"
                    value={internalNote}
                    onChange={(e) => setInternalNote(e.target.value)}
                    data-testid="input-internal-note"
                  />
                </div>
                <Button
                  className="w-full rounded-xl font-bold py-5 text-sm mt-2"
                  disabled={!resolvedUser || !internalAmount || parseFloat(internalAmount) <= 0 || internalTransferMutation.isPending}
                  onClick={() => {
                    const data = { toUserId: resolvedUser!.userId, amount: parseFloat(internalAmount), note: internalNote, type: "internal" };
                    setPendingTransfer(data);
                    if (!(user as any)?.hasPin || (user as any)?.forcesPinReset) { setShowPinSetup(true); }
                    else { setPinError(null); setShowPinVerify(true); }
                  }}
                  data-testid="button-send-internal"
                >
                  {internalTransferMutation.isPending
                    ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Processing...</>
                    : <><ArrowRight className="w-4 h-4 mr-2" /> Confirm Transfer</>}
                </Button>
              </CardContent>
            </Card>
          </TabsContent>

          {/* ── External Transfer ── */}
          <TabsContent value="external" className="space-y-4 mt-4">
            <Card>
              <CardHeader><CardTitle className="text-base">Send to Bank Account</CardTitle></CardHeader>
              <CardContent className="space-y-4">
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
                    <Select
                      value={selectedBank}
                      onValueChange={(v) => {
                        setSelectedBank(v);
                        setSelectedBankName(banks.find(b => b.code === v)?.name || "");
                        setVerifiedAccount(null);
                      }}
                    >
                      <SelectTrigger data-testid="select-bank">
                        <SelectValue placeholder="Select bank..." />
                      </SelectTrigger>
                      <SelectContent>
                        {banks.map((b) => (
                          <SelectItem key={b.code} value={b.code}>{b.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>

                <div className="space-y-1">
                  <Label>Account Number</Label>
                  <div className="relative">
                    <Input
                      placeholder="0123456789"
                      maxLength={10}
                      value={accountNumber}
                      onChange={(e) => { setAccountNumber(e.target.value.replace(/\D/g, "")); setVerifiedAccount(null); }}
                      data-testid="input-account-number"
                    />
                    {verifyMutation.isPending && (
                      <div className="absolute right-3 top-1/2 -translate-y-1/2">
                        <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                      </div>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Account name will be resolved automatically when you enter 10 digits
                  </p>
                </div>

                {verifiedAccount && (
                  <div className="flex items-center gap-2 p-3 rounded-xl bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800">
                    <CheckCircle className="w-4 h-4 text-green-600 shrink-0" />
                    <p className="text-sm font-semibold text-green-700 dark:text-green-400">{verifiedAccount.accountName}</p>
                  </div>
                )}

                <div className="space-y-1">
                  <Label>Amount (₦)</Label>
                  <Input type="number" placeholder="0.00" min="100" value={externalAmount} onChange={(e) => setExternalAmount(e.target.value)} data-testid="input-external-amount" />
                  <p className="text-xs text-muted-foreground">Transfer fee: ₦10 flat · Minimum ₦100</p>
                </div>

                <div className="space-y-1">
                  <Label>Narration (optional)</Label>
                  <Input placeholder="Payment for..." value={narration} onChange={(e) => setNarration(e.target.value)} data-testid="input-narration" />
                </div>

                <Button
                  className="w-full rounded-xl font-bold py-5 text-sm mt-2"
                  disabled={!verifiedAccount || !externalAmount || parseFloat(externalAmount) < 100 || externalTransferMutation.isPending}
                  onClick={() => {
                    const data = { bankCode: selectedBank, bankName: selectedBankName, accountNumber, accountName: verifiedAccount?.accountName, amount: parseFloat(externalAmount), narration, type: "external" };
                    setPendingTransfer(data);
                    if (!(user as any)?.hasPin || (user as any)?.forcesPinReset) { setShowPinSetup(true); }
                    else { setPinError(null); setShowPinVerify(true); }
                  }}
                  data-testid="button-send-external"
                >
                  {externalTransferMutation.isPending
                    ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Processing...</>
                    : <><ArrowRight className="w-4 h-4 mr-2" /> Confirm Transfer</>}
                </Button>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>

        {/* Bank Transfer History */}
        <div>
          <h2 className="font-semibold text-base mb-3">Bank Transfer History</h2>
          {transfersLoading ? (
            <div className="space-y-2">
              {[1, 2].map((i) => <Skeleton key={i} className="h-16 w-full rounded-xl" />)}
            </div>
          ) : !Array.isArray(transfers) || transfers.length === 0 ? (
            <Card className="border-dashed">
              <CardContent className="flex flex-col items-center py-8 text-center text-muted-foreground">
                <Building2 className="w-8 h-8 mb-2 opacity-40" />
                <p className="text-sm">No bank transfers yet</p>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-2">
              {transfers.map((t) => (
                <Card key={t.id} className="hover:shadow-sm transition-shadow">
                  <CardContent className="flex items-center gap-3 py-3 px-4">
                    <div className="w-9 h-9 rounded-full bg-muted flex items-center justify-center shrink-0">
                      <Building2 className="w-4 h-4 text-muted-foreground" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="font-medium text-sm truncate">{t.recipientAccountName}</p>
                      <p className="text-xs text-muted-foreground">{t.recipientBankName} · {t.recipientAccountNumber}</p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="font-semibold text-sm">₦{parseFloat(t.amount).toLocaleString()}</p>
                      <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${statusColor(t.status)}`}>{t.status}</span>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </div>
      </div>

      <PinSetupModal
        open={showPinSetup}
        onClose={() => setShowPinSetup(false)}
        onSuccess={() => {
          setShowPinSetup(false);
          queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
          setPinError(null);
          setPinAttemptsLeft(null);
          setShowPinVerify(true);
        }}
        isReset={(user as any)?.forcesPinReset}
      />
      <PinVerifyModal
        open={showPinVerify}
        onClose={() => { setShowPinVerify(false); setPendingTransfer(null); setPinError(null); setPinAttemptsLeft(null); }}
        onVerified={(pin: string) => {
          if (!pendingTransfer) return;
          const { type, ...data } = pendingTransfer;
          if (type === "internal") internalTransferMutation.mutate({ ...data, pin });
          else externalTransferMutation.mutate({ ...data, pin });
        }}
        loading={internalTransferMutation.isPending || externalTransferMutation.isPending}
        pinError={pinError}
        attemptsLeft={pinAttemptsLeft}
      />
      <DuplicateTransactionModal
        open={showDuplicateModal}
        onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }}
      />
    </Layout>
  );
}
