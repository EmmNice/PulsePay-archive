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
import { Wifi, Wallet } from "lucide-react";
import { useState } from "react";
import { ApiError } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { useLocation } from "wouter";

const dataPlans = {
  MTN: [
    { id: "mtn-1", label: "1GB / 1 Day", price: 350 },
    { id: "mtn-2", label: "2GB / 2 Days", price: 600 },
    { id: "mtn-3", label: "5GB / 30 Days", price: 1500 },
  ],
  Glo: [
    { id: "glo-1", label: "1.25GB / 1 Day", price: 300 },
    { id: "glo-2", label: "2.5GB / 2 Days", price: 500 },
    { id: "glo-3", label: "7GB / 30 Days", price: 1500 },
  ],
  Airtel: [
    { id: "airtel-1", label: "1.5GB / 1 Day", price: 300 },
    { id: "airtel-2", label: "3GB / 2 Days", price: 550 },
    { id: "airtel-3", label: "10GB / 30 Days", price: 2000 },
  ],
  "9mobile": [
    { id: "9mo-1", label: "1GB / 1 Day", price: 300 },
    { id: "9mo-2", label: "2GB / 3 Days", price: 500 },
    { id: "9mo-3", label: "5GB / 30 Days", price: 1500 },
  ],
};

const dataSchema = z.object({
  network: z.enum(['MTN', 'Glo', 'Airtel', '9mobile']),
  phoneNumber: z.string().min(10, "Phone number must be at least 10 digits"),
  planId: z.string().min(1, "Please select a data plan"),
});

type DataForm = z.infer<typeof dataSchema>;

export default function DataTopup() {
  const { data: wallet } = useWallet();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  
  const form = useForm<DataForm>({
    resolver: zodResolver(dataSchema),
    defaultValues: {
      network: 'MTN',
      phoneNumber: '',
      planId: '',
    }
  });

  const selectedNetwork = form.watch("network");
  const plans = dataPlans[selectedNetwork] || [];
  const selectedPlanId = form.watch("planId");
  const selectedPlan = plans.find(p => p.id === selectedPlanId);
  const balance = parseFloat(wallet?.balance ?? "0");
  const isInsufficientFunds = selectedPlan ? selectedPlan.price > balance : false;

  const mutation = useMutation({
    mutationFn: async (values: DataForm) => {
      const plan = plans.find(p => p.id === values.planId);
      const res = await apiRequest("POST", "/api/data/topup", {
        ...values,
        amount: plan?.price.toString() || "0",
      });
      return res.json();
    },
    onSuccess: () => {
      toast({
        title: "Success",
        description: `Data bundle sent to ${form.getValues("phoneNumber")} successfully!`,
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
          <h1 className="text-3xl font-display font-bold tracking-tight">Data Bundles</h1>
          <p className="text-muted-foreground">Stay connected with our affordable data plans.</p>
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
              <Wifi className="w-5 h-5 text-primary" />
              Bundle Details
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={form.handleSubmit((data) => mutation.mutate(data))} className="space-y-6">
              <div className="space-y-2">
                <Label>Network Provider</Label>
                <Select 
                  value={form.watch("network")} 
                  onValueChange={(v) => {
                    form.setValue("network", v as any);
                    form.setValue("planId", "");
                  }}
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
                <Label>Data Plan</Label>
                <Select 
                  value={form.watch("planId")} 
                  onValueChange={(v) => form.setValue("planId", v)}
                >
                  <SelectTrigger className="rounded-xl h-12">
                    <SelectValue placeholder="Choose a plan" />
                  </SelectTrigger>
                  <SelectContent>
                    {plans.map((plan) => (
                      <SelectItem key={plan.id} value={plan.id}>
                        {plan.label} - ₦{plan.price}
                      </SelectItem>
                    ))}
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

              {selectedPlan && (
                <div className="p-4 bg-muted/50 rounded-xl border border-border/50">
                  <p className="text-sm flex justify-between">
                    <span className="text-muted-foreground">Price:</span>
                    <span className="font-bold">₦{selectedPlan.price}</span>
                  </p>
                </div>
              )}

              <Button 
                type="submit" 
                className="w-full h-12 rounded-xl text-lg font-semibold"
                disabled={mutation.isPending || isInsufficientFunds}
                data-testid="button-pay-data"
              >
                {mutation.isPending ? "Processing..." : "Buy Data"}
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
