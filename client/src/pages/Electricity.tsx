import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useMutation } from "@tanstack/react-query";
import { Zap, Wallet } from "lucide-react";
import { ApiError } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { useLocation } from "wouter";
import { useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";

const discos = [
  "IKEDC (Ikeja)",
  "EKEDC (Eko)",
  "AEDC (Abuja)",
  "KEDCO (Kano)",
  "PHED (Port Harcourt)",
  "JED (Jos)",
  "EEDC (Enugu)",
  "IBEDC (Ibadan)",
  "KAEDCO (Kaduna)",
];

const electricitySchema = z.object({
  disco: z.string().min(1, "Please select a DISCO"),
  meterNumber: z.string().min(10, "Meter number must be at least 10 digits"),
  type: z.enum(['prepaid', 'postpaid']),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount").refine(v => parseFloat(v) >= 500, { message: "Minimum electricity payment is ₦500" }),
});

type ElectricityForm = z.infer<typeof electricitySchema>;

export default function Electricity() {
  const { data: wallet } = useWallet();
  const { toast } = useToast();
  const [successToken, setSuccessToken] = useState<string | null>(null);
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  
  const form = useForm<ElectricityForm>({
    resolver: zodResolver(electricitySchema),
    defaultValues: {
      disco: '',
      meterNumber: '',
      type: 'prepaid',
      amount: '',
    }
  });

  const balance = parseFloat(wallet?.balance ?? "0");
  const watchedAmount = form.watch("amount");
  const isInsufficientFunds = watchedAmount ? parseFloat(watchedAmount) > balance : false;

  const mutation = useMutation({
    mutationFn: async (values: ElectricityForm) => {
      const res = await apiRequest("POST", "/api/electricity/pay", values);
      return res.json();
    },
    onSuccess: (data) => {
      const note = data.note || "";
      const tokenMatch = note.match(/Token: ([\d-]+)/);
      if (tokenMatch) {
        setSuccessToken(tokenMatch[1]);
        toast({
          title: "Payment Successful",
          description: `Electricity bill of ₦${form.getValues("amount")} paid successfully!`,
        });
      } else {
        toast({
          title: "Success",
          description: `Electricity bill of ₦${form.getValues("amount")} paid successfully!`,
        });
      }
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      form.reset();
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.code === "DUPLICATE_TRANSACTION") {
        setShowDuplicateModal(true);
        return;
      }
      toast({
        title: "Failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  return (
    <Layout>
      <div className="max-w-2xl mx-auto space-y-8">
        <div>
          <h1 className="text-3xl font-display font-bold tracking-tight">Electricity Bill</h1>
          <p className="text-muted-foreground">Pay your utility bills quickly and securely.</p>
        </div>

        {/* Wallet balance */}
        <div className="flex items-center justify-between px-4 py-3 bg-muted/50 border border-border/50 rounded-xl">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Wallet className="w-4 h-4" />
            <span>Wallet Balance</span>
          </div>
          <span className="font-bold text-sm">₦{balance.toLocaleString(undefined, { minimumFractionDigits: 2 })}</span>
        </div>

        {isInsufficientFunds && (
          <div className="px-4 py-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl text-sm text-red-700 dark:text-red-400 font-medium">
            Insufficient balance. You need ₦{parseFloat(watchedAmount).toLocaleString()} but have ₦{balance.toLocaleString(undefined, { minimumFractionDigits: 2 })}.
          </div>
        )}

        <Card className="border-border/50 shadow-sm rounded-2xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Zap className="w-5 h-5 text-primary" />
              Payment Details
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={form.handleSubmit((data) => mutation.mutate(data))} className="space-y-6">
              <div className="space-y-2">
                <Label>DISCO (Distribution Company)</Label>
                <Select 
                  value={form.watch("disco")} 
                  onValueChange={(v) => form.setValue("disco", v)}
                >
                  <SelectTrigger className="rounded-xl h-12">
                    <SelectValue placeholder="Select DISCO" />
                  </SelectTrigger>
                  <SelectContent>
                    {discos.map((d) => (
                      <SelectItem key={d} value={d}>{d}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Meter Type</Label>
                  <Select 
                    value={form.watch("type")} 
                    onValueChange={(v) => form.setValue("type", v as any)}
                  >
                    <SelectTrigger className="rounded-xl h-12">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="prepaid">Prepaid</SelectItem>
                      <SelectItem value="postpaid">Postpaid</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>Amount (₦)</Label>
                  <Input 
                    {...form.register("amount")}
                    type="number"
                    placeholder="Min ₦500"
                    className="rounded-xl h-12"
                  />
                  {form.formState.errors.amount && (
                    <p className="text-xs text-destructive col-span-2">{form.formState.errors.amount.message}</p>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                <Label>Meter Number</Label>
                <Input 
                  {...form.register("meterNumber")}
                  placeholder="Enter 11-13 digit meter number"
                  className="rounded-xl h-12"
                />
              </div>

              <Button 
                type="submit" 
                className="w-full h-12 rounded-xl text-lg font-semibold"
                disabled={mutation.isPending || isInsufficientFunds}
                data-testid="button-pay-electricity"
              >
                {mutation.isPending ? "Processing..." : "Pay Bill"}
              </Button>
            </form>
          </CardContent>
        </Card>

        <Dialog open={!!successToken} onOpenChange={() => setSuccessToken(null)}>
          <DialogContent className="rounded-2xl">
            <DialogHeader>
              <DialogTitle>Payment Successful</DialogTitle>
              <DialogDescription>
                Your electricity token has been generated.
              </DialogDescription>
            </DialogHeader>
            <div className="py-6 flex flex-col items-center justify-center space-y-4">
              <div className="p-6 bg-primary/10 rounded-2xl border border-primary/20 w-full text-center">
                <p className="text-xs font-medium text-primary uppercase tracking-widest mb-2">Your Token</p>
                <p className="text-2xl font-mono font-bold tracking-tighter text-primary">
                  {successToken}
                </p>
              </div>
              <Button onClick={() => setSuccessToken(null)} className="w-full rounded-xl">
                Close
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>

      <DuplicateTransactionModal
        open={showDuplicateModal}
        onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }}
      />
    </Layout>
  );
}
