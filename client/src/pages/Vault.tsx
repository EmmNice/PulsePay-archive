import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { PiggyBank, Plus, TrendingUp, Lock, AlertTriangle, Loader2, CheckCircle2 } from "lucide-react";
import { format } from "date-fns";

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

function VaultCard({ vault, onDeposit, onWithdraw }: {
  vault: VaultSaving;
  onDeposit: (id: number, amount: number) => void;
  onWithdraw: (id: number) => void;
}) {
  const [depositAmount, setDepositAmount] = useState("");
  const progress = Math.min(100, (parseFloat(vault.savedAmount) / parseFloat(vault.targetAmount)) * 100);
  const isLockActive = vault.isLocked && vault.lockUntil && new Date() < new Date(vault.lockUntil);

  return (
    <Card className={vault.isBroken ? "opacity-60" : ""} data-testid={`card-vault-${vault.id}`}>
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between">
          <div>
            <CardTitle className="text-base flex items-center gap-2">
              <PiggyBank className="w-4 h-4 text-primary" />
              {vault.name}
            </CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5 flex items-center gap-1">
              <TrendingUp className="w-3 h-3" />
              {vault.interestRate}% p.a. interest
            </p>
          </div>
          <Badge variant={vault.isCompleted ? "default" : vault.isBroken ? "destructive" : vault.isLocked ? "secondary" : "outline"}>
            {vault.isCompleted ? "Completed" : vault.isBroken ? "Broken" : vault.isLocked ? (
              <span className="flex items-center gap-1"><Lock className="w-3 h-3" />Locked</span>
            ) : "Active"}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div>
          <div className="flex items-end justify-between mb-1">
            <span className="text-2xl font-bold">₦{parseFloat(vault.savedAmount).toLocaleString()}</span>
            <span className="text-sm text-muted-foreground">of ₦{parseFloat(vault.targetAmount).toLocaleString()}</span>
          </div>
          <Progress value={progress} className="h-2" />
          <p className="text-xs text-muted-foreground mt-1">{progress.toFixed(0)}% reached</p>
        </div>

        {vault.isLocked && vault.lockUntil && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Lock className="w-3 h-3" />
            <span>Locked until {format(new Date(vault.lockUntil), "dd MMM yyyy")}</span>
          </div>
        )}

        {!vault.isBroken && !vault.isCompleted && (
          <div className="flex gap-2">
            {/* Deposit dialog */}
            <Dialog>
              <DialogTrigger asChild>
                <Button variant="outline" size="sm" className="flex-1" data-testid={`button-deposit-vault-${vault.id}`}>
                  <Plus className="w-3.5 h-3.5 mr-1" /> Deposit
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader><DialogTitle>Add to {vault.name}</DialogTitle></DialogHeader>
                <div className="space-y-3 mt-2">
                  <Label>Amount (₦)</Label>
                  <Input type="number" placeholder="0.00" value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} />
                  <Button
                    className="w-full"
                    onClick={() => { onDeposit(vault.id, parseFloat(depositAmount)); setDepositAmount(""); }}
                    disabled={!depositAmount || parseFloat(depositAmount) <= 0}
                  >
                    Add to Vault
                  </Button>
                </div>
              </DialogContent>
            </Dialog>

            {/* Withdraw / break vault */}
            <Dialog>
              <DialogTrigger asChild>
                <Button variant="ghost" size="sm" className="flex-1 text-destructive hover:text-destructive hover:bg-destructive/10" data-testid={`button-withdraw-vault-${vault.id}`}>
                  Withdraw
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader><DialogTitle>Withdraw from Vault</DialogTitle></DialogHeader>
                <div className="space-y-4 mt-2">
                  {isLockActive && (
                    <div className="flex items-start gap-3 p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800">
                      <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                      <p className="text-sm text-amber-800 dark:text-amber-300">
                        This vault is locked. Breaking it early incurs a <strong>5% penalty</strong> on your savings.
                      </p>
                    </div>
                  )}
                  <p className="text-sm text-muted-foreground">
                    You will receive{" "}
                    <strong>₦{(parseFloat(vault.savedAmount) * (isLockActive ? 0.95 : 1)).toLocaleString()}</strong>
                    {isLockActive ? " after 5% early-break penalty." : " back to your wallet."}
                  </p>
                  <Button variant="destructive" className="w-full" onClick={() => onWithdraw(vault.id)}>
                    Confirm Withdrawal
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          </div>
        )}

        {vault.isCompleted && (
          <div className="flex items-center gap-2 text-sm text-green-600 dark:text-green-400">
            <CheckCircle2 className="w-4 h-4" />
            <span>Goal reached! Withdraw your savings anytime.</span>
          </div>
        )}

        {vault.isBroken && (
          <p className="text-xs text-muted-foreground text-center">This vault has been closed.</p>
        )}
      </CardContent>
    </Card>
  );
}

export default function Vault() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [vaultName, setVaultName] = useState("");
  const [targetAmount, setTargetAmount] = useState("");
  const [lockDays, setLockDays] = useState("0");
  const [isOpen, setIsOpen] = useState(false);

  const { data: vaults = [], isLoading } = useQuery<VaultSaving[]>({
    queryKey: ["/api/vault"],
  });

  const createMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/vault/create", data);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      toast({ title: "Vault created!", description: `${vaultName} is ready for savings.` });
      setVaultName("");
      setTargetAmount("");
      setLockDays("0");
      setIsOpen(false);
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const depositMutation = useMutation({
    mutationFn: async ({ id, amount }: { id: number; amount: number }) => {
      const res = await apiRequest("POST", `/api/vault/${id}/deposit`, { amount });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      toast({ title: "Deposited to vault!" });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const withdrawMutation = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("POST", `/api/vault/${id}/withdraw`);
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/vault"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      toast({
        title: "Withdrawal successful!",
        description: `₦${(data.payout || 0).toLocaleString()} returned to your wallet.`,
      });
    },
    onError: (e: any) => toast({ title: "Failed", description: e.message, variant: "destructive" }),
  });

  const safeVaults = Array.isArray(vaults) ? vaults : [];
  const totalSaved = safeVaults.filter((v) => !v.isBroken).reduce((sum, v) => sum + parseFloat(v.savedAmount), 0);

  return (
    <Layout>
      <div className="max-w-2xl mx-auto space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold">Pulse Vault</h1>
            <p className="text-muted-foreground mt-1">Save towards goals and earn 7% p.a. interest.</p>
          </div>
          <Dialog open={isOpen} onOpenChange={setIsOpen}>
            <DialogTrigger asChild>
              <Button data-testid="button-new-vault">
                <Plus className="w-4 h-4 mr-2" /> New Vault
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader><DialogTitle>Create Savings Vault</DialogTitle></DialogHeader>
              <div className="space-y-4 mt-2">
                <div className="space-y-1">
                  <Label>Vault Name</Label>
                  <Input placeholder="e.g. Emergency Fund, iPhone 15" value={vaultName} onChange={(e) => setVaultName(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label>Target Amount (₦)</Label>
                  <Input type="number" placeholder="100000" value={targetAmount} onChange={(e) => setTargetAmount(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label>Lock period (days, 0 = no lock)</Label>
                  <Input type="number" placeholder="0" min="0" value={lockDays} onChange={(e) => setLockDays(e.target.value)} />
                  <p className="text-xs text-muted-foreground">Locked vaults earn higher returns but incur 5% penalty if broken early.</p>
                </div>
                <Button
                  className="w-full"
                  disabled={!vaultName || !targetAmount || createMutation.isPending}
                  onClick={() => createMutation.mutate({
                    name: vaultName,
                    targetAmount: parseFloat(targetAmount),
                    lockDays: parseInt(lockDays) || 0,
                  })}
                >
                  {createMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
                  Create Vault
                </Button>
              </div>
            </DialogContent>
          </Dialog>
        </div>

        {/* Summary */}
        <Card className="bg-gradient-to-br from-primary/10 to-primary/5 border-primary/20">
          <CardContent className="pt-4 pb-4 flex items-center gap-4">
            <div className="w-12 h-12 rounded-2xl bg-primary/20 flex items-center justify-center">
              <PiggyBank className="w-6 h-6 text-primary" />
            </div>
            <div>
              <p className="text-sm text-muted-foreground">Total in Vault</p>
              <p className="text-2xl font-bold">₦{totalSaved.toLocaleString()}</p>
            </div>
          </CardContent>
        </Card>

        {isLoading ? (
          <div className="space-y-3">
            {[1, 2].map((i) => <Skeleton key={i} className="h-48 rounded-xl" />)}
          </div>
        ) : safeVaults.length === 0 ? (
          <Card className="border-dashed">
            <CardContent className="flex flex-col items-center py-12 text-center">
              <PiggyBank className="w-12 h-12 text-muted-foreground/40 mb-3" />
              <p className="font-semibold">No vaults yet</p>
              <p className="text-sm text-muted-foreground mt-1">Create a vault and start saving towards your goals.</p>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-3">
            {safeVaults.map((vault) => (
              <VaultCard
                key={vault.id}
                vault={vault}
                onDeposit={(id, amount) => depositMutation.mutate({ id, amount })}
                onWithdraw={(id) => withdrawMutation.mutate(id)}
              />
            ))}
          </div>
        )}
      </div>
    </Layout>
  );
}
