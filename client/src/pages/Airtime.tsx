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
import { Smartphone, Wallet } from "lucide-react";
import { useState } from "react";
import { ApiError } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { useLocation } from "wouter";

const airtimeSchema = z.object({
  network: z.enum(['MTN', 'Glo', 'Airtel', '9mobile']),
  phoneNumber: z.string().min(10, "Phone number must be at least 10 digits"),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount").refine(v => parseFloat(v) >= 50, { message: "Minimum airtime amount is ₦50" }),
});

type AirtimeForm = z.infer<typeof airtimeSchema>;

export default function Airtime() {
  const { data: wallet } = useWallet();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  
  const form = useForm<AirtimeForm>({
    resolver: zodResolver(airtimeSchema),
    defaultValues: {
      network: 'MTN',
      phoneNumber: '',
      amount: '',
    }
  });

  const amount = form.watch("amount");
  const discountedAmount = amount ? (parseFloat(amount) * 0.95).toFixed(2) : "0.00";
  const balance = parseFloat(wallet?.balance ?? "0");
  const costToPay = amount ? parseFloat((parseFloat(amount) * 0.95).toFixed(2)) : 0;
  const isInsufficientFunds = costToPay > 0 && costToPay > balance;

  const mutation = useMutation({
    mutationFn: async (values: AirtimeForm) => {
      const res = await apiRequest("POST", "/api/airtime/topup", values);
      return res.json();
    },
    onSuccess: (data) => {
      toast({
        title: "Success",
        description: `Airtime of ₦${form.getValues("amount")} sent to ${form.getValues("phoneNumber")} successfully!`,
      });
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
          <h1 className="text-3xl font-display font-bold tracking-tight">Airtime Top-up</h1>
          <p className="text-muted-foreground">Recharge your phone instantly with a 5% discount.</p>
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
            Insufficient balance. You need ₦{costToPay.toLocaleString()} but have ₦{balance.toLocaleString(undefined, { minimumFractionDigits: 2 })}.
          </div>
        )}

        <Card className="border-border/50 shadow-sm rounded-2xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Smartphone className="w-5 h-5 text-primary" />
              Recharge Details
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={form.handleSubmit((data) => mutation.mutate(data))} className="space-y-6">
              <div className="space-y-2">
                <Label>Network Provider</Label>
                <Select 
                  value={form.watch("network")} 
                  onValueChange={(v) => form.setValue("network", v as any)}
                >
                  <SelectTrigger className="rounded-xl h-12">
                    <SelectValue placeholder="Select network" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="MTN">MTN</SelectItem>
                    <SelectItem value="Glo">Glo</SelectItem>
                    <SelectItem value="Airtel">Airtel</SelectItem>
                    <SelectItem value="9mobile">9mobile</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label>Phone Number</Label>
                <Input 
                  {...form.register("phoneNumber")}
                  placeholder="e.g. 08012345678"
                  className="rounded-xl h-12"
                />
              </div>

              <div className="space-y-2">
                <Label>Amount (₦)</Label>
                <Input 
                  {...form.register("amount")}
                  type="number"
                  placeholder="Minimum ₦50"
                  className="rounded-xl h-12"
                />
                {form.formState.errors.amount && (
                  <p className="text-xs text-destructive">{form.formState.errors.amount.message}</p>
                )}
                {amount && !form.formState.errors.amount && (
                  <p className="text-sm text-green-600 font-medium animate-in fade-in slide-in-from-top-1">
                    You pay: ₦{discountedAmount} (5% off)
                  </p>
                )}
              </div>

              <Button 
                type="submit" 
                className="w-full h-12 rounded-xl text-lg font-semibold"
                disabled={mutation.isPending || isInsufficientFunds}
                data-testid="button-pay-airtime"
              >
                {mutation.isPending ? "Processing..." : "Pay Now"}
              </Button>
            </form>
          </CardContent>
        </Card>

        {/* Balance check removed for direct pay simulation */}
      </div>

      <DuplicateTransactionModal
        open={showDuplicateModal}
        onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }}
      />
    </Layout>
  );
}
