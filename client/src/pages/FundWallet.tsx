import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { Copy, RefreshCw, Building2, Wallet, CheckCircle2, Info } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";

interface VirtualAccount {
  id: number;
  accountName: string;
  accountNumber: string;
  bankName: string;
  bankCode?: string;
  allAccounts?: string;
  currencyCode: string;
  isActive: boolean;
}

interface ParsedAccount {
  bankName: string;
  bankCode: string;
  accountNumber: string;
  accountName: string;
}

export default function FundWallet() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const { data: virtualAccount, isLoading, error } = useQuery<VirtualAccount>({
    queryKey: ["/api/virtual-account"],
    retry: false,
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/virtual-account/create");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/virtual-account"] });
      toast({ title: "Virtual account created!", description: "Your dedicated bank account is ready." });
    },
    onError: (e: any) => {
      toast({ title: "Failed to create account", description: e.message, variant: "destructive" });
    },
  });

  const copyToClipboard = (text: string, label: string) => {
    navigator.clipboard.writeText(text).then(() => {
      toast({ title: "Copied!", description: `${label} copied to clipboard.` });
    });
  };

  const allAccounts: ParsedAccount[] = (() => {
    if (!virtualAccount?.allAccounts) return [];
    try { return JSON.parse(virtualAccount.allAccounts); } catch { return []; }
  })();

  const primaryAccount = allAccounts.length > 0 ? allAccounts[0] : virtualAccount
    ? { bankName: virtualAccount.bankName, bankCode: virtualAccount.bankCode || "", accountNumber: virtualAccount.accountNumber, accountName: virtualAccount.accountName }
    : null;

  const hasAccount = !!virtualAccount && !(error as any);

  return (
    <Layout>
      <div className="max-w-2xl mx-auto space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Fund Wallet</h1>
          <p className="text-muted-foreground mt-1">Transfer money to your dedicated bank account to top up your wallet automatically.</p>
        </div>

        {/* Info banner */}
        <Card className="border-primary/20 bg-primary/5">
          <CardContent className="flex gap-3 pt-4 pb-4">
            <Info className="w-5 h-5 text-primary flex-shrink-0 mt-0.5" />
            <div className="text-sm text-foreground/80">
              <p className="font-medium text-foreground">How it works</p>
              <p className="mt-1">Transfer any amount to your dedicated account number below. Your PulsePay wallet balance will be credited automatically within minutes.</p>
            </div>
          </CardContent>
        </Card>

        {isLoading ? (
          <Card>
            <CardContent className="pt-6 space-y-4">
              <Skeleton className="h-6 w-40" />
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </CardContent>
          </Card>
        ) : !hasAccount ? (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Building2 className="w-5 h-5 text-primary" />
                Get Your Account Number
              </CardTitle>
              <CardDescription>
                Generate a dedicated virtual bank account to fund your wallet instantly via bank transfer.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button
                onClick={() => createMutation.mutate()}
                disabled={createMutation.isPending}
                className="w-full"
                data-testid="button-create-virtual-account"
              >
                {createMutation.isPending ? (
                  <><RefreshCw className="w-4 h-4 mr-2 animate-spin" /> Creating Account...</>
                ) : (
                  <><Building2 className="w-4 h-4 mr-2" /> Generate Virtual Account</>
                )}
              </Button>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center gap-2 text-sm text-green-600 dark:text-green-400 font-medium">
              <CheckCircle2 className="w-4 h-4" />
              Your dedicated account is active
            </div>

            {(allAccounts.length > 0 ? allAccounts : [primaryAccount!]).map((acct, idx) => (
              <Card key={idx} className={idx === 0 ? "border-primary/30 ring-1 ring-primary/20" : ""}>
                <CardHeader className="pb-3">
                  <div className="flex items-center justify-between">
                    <CardTitle className="text-base flex items-center gap-2">
                      <Building2 className="w-4 h-4 text-primary" />
                      {acct.bankName}
                    </CardTitle>
                    {idx === 0 && <Badge variant="secondary" className="text-xs">Recommended</Badge>}
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <p className="text-xs text-muted-foreground font-medium uppercase tracking-wide">Account Number</p>
                      <div className="flex items-center gap-2">
                        <p className="text-xl font-bold tracking-widest font-mono" data-testid={`text-account-number-${idx}`}>{acct.accountNumber}</p>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 shrink-0"
                          onClick={() => copyToClipboard(acct.accountNumber, "Account number")}
                          data-testid={`button-copy-account-${idx}`}
                        >
                          <Copy className="w-3.5 h-3.5" />
                        </Button>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <p className="text-xs text-muted-foreground font-medium uppercase tracking-wide">Account Name</p>
                      <p className="font-semibold text-foreground">{acct.accountName}</p>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}

            <Card className="bg-muted/30 border-dashed">
              <CardContent className="pt-4 pb-4">
                <div className="flex items-start gap-3">
                  <Wallet className="w-5 h-5 text-muted-foreground flex-shrink-0 mt-0.5" />
                  <div className="text-sm text-muted-foreground space-y-1">
                    <p>• Transfer any amount from your bank app or USSD</p>
                    <p>• Wallet credited automatically within 1–5 minutes</p>
                    <p>• No fees on deposits</p>
                    <p>• This account number is permanent and unique to you</p>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>
        )}
      </div>
    </Layout>
  );
}
