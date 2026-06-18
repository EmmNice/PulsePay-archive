import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { ArrowRight, Search, Loader2, CheckCircle, Users, Building2 } from "lucide-react";
import { format } from "date-fns";

interface Bank { name: string; code: string; }
interface BankTransfer {
  id: number; amount: string; fee: string; recipientBankName: string;
  recipientAccountNumber: string; recipientAccountName: string;
  narration?: string; status: string; createdAt: string;
}

export default function Transfer() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Internal transfer state
  const [internalQuery, setInternalQuery] = useState("");
  const [selectedUser, setSelectedUser] = useState<any>(null);
  const [internalAmount, setInternalAmount] = useState("");
  const [internalNote, setInternalNote] = useState("");

  // External transfer state
  const [selectedBank, setSelectedBank] = useState("");
  const [selectedBankName, setSelectedBankName] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [verifiedAccount, setVerifiedAccount] = useState<{ accountName: string } | null>(null);
  const [externalAmount, setExternalAmount] = useState("");
  const [narration, setNarration] = useState("");

  const { data: searchResults = [], isLoading: searchLoading } = useQuery<any[]>({
    queryKey: ["/api/users/search", internalQuery],
    queryFn: async () => {
      if (!internalQuery || internalQuery.length < 2) return [];
      const res = await fetch(`/api/users/search?q=${encodeURIComponent(internalQuery)}`, { credentials: "include" });
      if (!res.ok) return [];
      return res.json();
    },
    enabled: internalQuery.length >= 2,
  });

  const { data: banks = [], isLoading: banksLoading } = useQuery<Bank[]>({
    queryKey: ["/api/transfers/banks"],
  });

  const { data: transfers = [], isLoading: transfersLoading } = useQuery<BankTransfer[]>({
    queryKey: ["/api/transfers/history"],
  });

  const verifyMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/transfers/verify-account", { accountNumber, bankCode: selectedBank });
      return res.json();
    },
    onSuccess: (data: any) => {
      setVerifiedAccount({ accountName: data.accountName });
      toast({ title: "Account verified", description: `${data.accountName}` });
    },
    onError: (e: any) => {
      setVerifiedAccount(null);
      toast({ title: "Verification failed", description: e.message, variant: "destructive" });
    },
  });

  const internalTransferMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/transfers/internal", data);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      toast({ title: "Transfer successful!", description: `₦${internalAmount} sent successfully.` });
      setSelectedUser(null);
      setInternalAmount("");
      setInternalNote("");
      setInternalQuery("");
    },
    onError: (e: any) => {
      toast({ title: "Transfer failed", description: e.message, variant: "destructive" });
    },
  });

  const externalTransferMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/transfers/external", data);
      return res.json();
    },
    onSuccess: () => {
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

          {/* Internal Transfer */}
          <TabsContent value="internal" className="space-y-4 mt-4">
            <Card>
              <CardHeader><CardTitle className="text-base">Send to PulsePay User</CardTitle></CardHeader>
              <CardContent className="space-y-4">
                {!selectedUser ? (
                  <div className="space-y-3">
                    <div className="relative">
                      <Search className="absolute left-3 top-3 w-4 h-4 text-muted-foreground" />
                      <Input
                        className="pl-9"
                        placeholder="Search by name or email..."
                        value={internalQuery}
                        onChange={(e) => setInternalQuery(e.target.value)}
                        data-testid="input-search-user"
                      />
                    </div>
                    {searchLoading && internalQuery.length >= 2 && (
                      <div className="flex justify-center py-4">
                        <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
                      </div>
                    )}
                    {Array.isArray(searchResults) && searchResults.length > 0 && (
                      <div className="border rounded-xl divide-y">
                        {searchResults.map((u: any) => (
                          <button
                            key={u.id}
                            className="w-full flex items-center gap-3 p-3 hover:bg-muted/50 transition-colors text-left"
                            onClick={() => { setSelectedUser(u); setInternalQuery(""); }}
                            data-testid={`button-select-user-${u.id}`}
                          >
                            <div className="w-9 h-9 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-sm shrink-0">
                              {(u.firstName?.[0] || u.email?.[0] || "U").toUpperCase()}
                            </div>
                            <div>
                              <p className="font-medium text-sm">{u.firstName} {u.lastName}</p>
                              <p className="text-xs text-muted-foreground">{u.email}</p>
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex items-center justify-between p-3 rounded-xl bg-primary/5 border border-primary/20">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-sm">
                        {(selectedUser.firstName?.[0] || selectedUser.email?.[0] || "U").toUpperCase()}
                      </div>
                      <div>
                        <p className="font-medium text-sm">{selectedUser.firstName} {selectedUser.lastName}</p>
                        <p className="text-xs text-muted-foreground">{selectedUser.email}</p>
                      </div>
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => setSelectedUser(null)}>Change</Button>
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
                  className="w-full"
                  disabled={!selectedUser || !internalAmount || parseFloat(internalAmount) <= 0 || internalTransferMutation.isPending}
                  onClick={() => internalTransferMutation.mutate({ toUserId: selectedUser.id, amount: parseFloat(internalAmount), note: internalNote })}
                  data-testid="button-send-internal"
                >
                  {internalTransferMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ArrowRight className="w-4 h-4 mr-2" />}
                  Send ₦{internalAmount || "0"}
                </Button>
              </CardContent>
            </Card>
          </TabsContent>

          {/* External Transfer */}
          <TabsContent value="external" className="space-y-4 mt-4">
            <Card>
              <CardHeader><CardTitle className="text-base">Send to Bank Account</CardTitle></CardHeader>
              <CardContent className="space-y-4">
                <div className="space-y-1">
                  <Label>Bank</Label>
                  {banksLoading ? (
                    <Skeleton className="h-10 w-full" />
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
                  <div className="flex gap-2">
                    <Input
                      placeholder="0123456789"
                      maxLength={10}
                      value={accountNumber}
                      onChange={(e) => { setAccountNumber(e.target.value); setVerifiedAccount(null); }}
                      data-testid="input-account-number"
                    />
                    <Button
                      variant="outline"
                      onClick={() => verifyMutation.mutate()}
                      disabled={!selectedBank || accountNumber.length < 10 || verifyMutation.isPending}
                      data-testid="button-verify-account"
                    >
                      {verifyMutation.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : "Verify"}
                    </Button>
                  </div>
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
                  <p className="text-xs text-muted-foreground">Transfer fee: ₦10 flat • Minimum ₦100</p>
                </div>

                <div className="space-y-1">
                  <Label>Narration (optional)</Label>
                  <Input placeholder="Payment for..." value={narration} onChange={(e) => setNarration(e.target.value)} data-testid="input-narration" />
                </div>

                <Button
                  className="w-full"
                  disabled={!verifiedAccount || !externalAmount || parseFloat(externalAmount) < 100 || externalTransferMutation.isPending}
                  onClick={() =>
                    externalTransferMutation.mutate({
                      bankCode: selectedBank,
                      bankName: selectedBankName,
                      accountNumber,
                      accountName: verifiedAccount?.accountName,
                      amount: parseFloat(externalAmount),
                      narration,
                    })
                  }
                  data-testid="button-send-external"
                >
                  {externalTransferMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <ArrowRight className="w-4 h-4 mr-2" />}
                  Transfer ₦{externalAmount || "0"} {externalAmount ? `(+₦10 fee)` : ""}
                </Button>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>

        {/* Transfer History */}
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
                      <p className="text-xs text-muted-foreground">{t.recipientBankName} • {t.recipientAccountNumber}</p>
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
    </Layout>
  );
}
