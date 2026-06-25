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
import { Tv, Wallet } from "lucide-react";
import { useState } from "react";
import { ApiError } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { useLocation } from "wouter";

const cablePlans = {
  DSTV: [
    { name: "DSTV Premium", price: 29500 },
    { name: "DSTV Compact Plus", price: 19800 },
    { name: "DSTV Compact", price: 12500 },
    { name: "DSTV Confam", price: 7400 },
    { name: "DSTV Yanga", price: 4200 },
  ],
  GOTV: [
    { name: "GOtv Supa+", price: 12500 },
    { name: "GOtv Supa", price: 7600 },
    { name: "GOtv Max", price: 5700 },
    { name: "GOtv Jolli", price: 3950 },
    { name: "GOtv Jinja", price: 2700 },
  ],
  Startimes: [
    { name: "Super", price: 6500 },
    { name: "Classic", price: 4500 },
    { name: "Basic", price: 2600 },
    { name: "Nova", price: 1500 },
  ],
};

const cableSchema = z.object({
  provider: z.enum(['DSTV', 'GOTV', 'Startimes']),
  smartcardNumber: z.string().min(10, "Smartcard number must be at least 10 digits"),
  planName: z.string().min(1, "Please select a package"),
});

type CableForm = z.infer<typeof cableSchema>;

export default function CableTV() {
  const { data: wallet } = useWallet();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  
  const form = useForm<CableForm>({
    resolver: zodResolver(cableSchema),
    defaultValues: {
      provider: 'DSTV',
      smartcardNumber: '',
      planName: '',
    }
  });

  const selectedProvider = form.watch("provider");
  const plans = cablePlans[selectedProvider] || [];
  const selectedPlanName = form.watch("planName");
  const selectedPlan = plans.find(p => p.name === selectedPlanName);
  const balance = parseFloat(wallet?.balance ?? "0");
  const isInsufficientFunds = selectedPlan ? selectedPlan.price > balance : false;

  const mutation = useMutation({
    mutationFn: async (values: CableForm) => {
      const plan = plans.find(p => p.name === values.planName);
      const res = await apiRequest("POST", "/api/cable/pay", {
        ...values,
        amount: plan?.price.toString() || "0",
      });
      return res.json();
    },
    onSuccess: () => {
      toast({
        title: "Success",
        description: `Cable TV subscription for ${form.getValues("smartcardNumber")} successful!`,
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
          <h1 className="text-3xl font-display font-bold tracking-tight">Cable TV</h1>
          <p className="text-muted-foreground">Renew your TV subscriptions instantly.</p>
        </div>

        {/* Wallet balance */}
        <div className="flex items-center justify-between px-4 py-3 bg-muted/50 border border-border/50 rounded-xl">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Wallet className="w-4 h-4" />
            <span>Wallet Balance</span>
          </div>
          <span className="font-bold text-sm">₦{balance.toLocaleString(undefined, { minimumFractionDigits: 2 })}</span>
        </div>

        {isInsufficientFunds && selectedPlan && (
          <div className="px-4 py-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl text-sm text-red-700 dark:text-red-400 font-medium">
            Insufficient balance. You need ₦{selectedPlan.price.toLocaleString()} but have ₦{balance.toLocaleString(undefined, { minimumFractionDigits: 2 })}.
          </div>
        )}

        <Card className="border-border/50 shadow-sm rounded-2xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Tv className="w-5 h-5 text-primary" />
              Subscription Details
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={form.handleSubmit((data) => mutation.mutate(data))} className="space-y-6">
              <div className="space-y-2">
                <Label>Service Provider</Label>
                <Select 
                  value={form.watch("provider")} 
                  onValueChange={(v) => {
                    form.setValue("provider", v as any);
                    form.setValue("planName", "");
                  }}
                >
                  <SelectTrigger className="rounded-xl h-12">
                    <SelectValue placeholder="Select provider" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="DSTV">DSTV</SelectItem>
                    <SelectItem value="GOTV">GOtv</SelectItem>
                    <SelectItem value="Startimes">Startimes</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label>Package / Plan</Label>
                <Select 
                  value={form.watch("planName")} 
                  onValueChange={(v) => form.setValue("planName", v)}
                >
                  <SelectTrigger className="rounded-xl h-12">
                    <SelectValue placeholder="Choose a package" />
                  </SelectTrigger>
                  <SelectContent>
                    {plans.map((plan) => (
                      <SelectItem key={plan.name} value={plan.name}>
                        {plan.name} - ₦{plan.price}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label>Smartcard / IUC Number</Label>
                <Input 
                  {...form.register("smartcardNumber")}
                  placeholder="Enter 10-11 digit number"
                  className="rounded-xl h-12"
                />
              </div>

              {selectedPlan && (
                <div className="p-4 bg-muted/50 rounded-xl border border-border/50">
                  <p className="text-sm flex justify-between">
                    <span className="text-muted-foreground">Amount to Pay:</span>
                    <span className="font-bold">₦{selectedPlan.price}</span>
                  </p>
                </div>
              )}

              <Button 
                type="submit" 
                className="w-full h-12 rounded-xl text-lg font-semibold"
                disabled={mutation.isPending || isInsufficientFunds}
                data-testid="button-pay-cable"
              >
                {mutation.isPending ? "Processing..." : "Pay Now"}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>

      <DuplicateTransactionModal
        open={showDuplicateModal}
        onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }}
      />
    </Layout>
  );
}
