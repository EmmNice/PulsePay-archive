import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError } from "@/lib/queryClient";
import { DuplicateTransactionModal } from "@/components/DuplicateTransactionModal";
import { useLocation } from "wouter";
import { Loader2, Tv } from "lucide-react";

const PROVIDERS = [
  { id: "DSTV",      label: "DSTV",      color: "#0066CC", bg: "#E8F0FB" },
  { id: "GOTV",      label: "GOtv",      color: "#E8820C", bg: "#FEF3E7" },
  { id: "Startimes", label: "Startimes", color: "#9B1B1B", bg: "#FDEAEA" },
];

const CABLE_PLANS: Record<string, {name:string;price:number}[]> = {
  DSTV: [
    { name:"Premium",      price:29500 },
    { name:"Compact Plus", price:19800 },
    { name:"Compact",      price:12500 },
    { name:"Confam",       price:7400  },
    { name:"Yanga",        price:4200  },
  ],
  GOTV: [
    { name:"Supa+", price:12500 },
    { name:"Supa",  price:7600  },
    { name:"Max",   price:5700  },
    { name:"Jolli", price:3950  },
    { name:"Jinja", price:2700  },
  ],
  Startimes: [
    { name:"Super",   price:6500 },
    { name:"Classic", price:4500 },
    { name:"Basic",   price:2600 },
    { name:"Nova",    price:1500 },
  ],
};

const cableSchema = z.object({
  provider: z.enum(["DSTV","GOTV","Startimes"]),
  smartcardNumber: z.string().min(10, "Enter a valid smartcard number"),
  planName: z.string().min(1, "Select a plan"),
});
type CableForm = z.infer<typeof cableSchema>;

export default function CableTV() {
  const { data: wallet } = useWallet();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState("DSTV");
  const [selectedPlanName, setSelectedPlanName] = useState("");

  const form = useForm<CableForm>({
    resolver: zodResolver(cableSchema),
    defaultValues: { provider: "DSTV", smartcardNumber: "", planName: "" },
  });

  const balance = parseFloat(wallet?.balance ?? "0");
  const plans = CABLE_PLANS[selectedProvider] || [];
  const chosenPlan = plans.find(p => p.name === selectedPlanName);
  const insufficient = chosenPlan ? chosenPlan.price > balance : false;

  const mutation = useMutation({
    mutationFn: async (v: CableForm) => {
      const res = await apiRequest("POST", "/api/cable/pay", v);
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Subscription successful!", description: `${selectedProvider} ${selectedPlanName} activated.` });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      form.reset(); setSelectedPlanName(""); setSelectedProvider("DSTV");
    },
    onError: (e: any) => {
      if (e instanceof ApiError && e.code === "DUPLICATE_TRANSACTION") { setShowDuplicateModal(true); return; }
      toast({ title: "Failed", description: e.message, variant: "destructive" });
    },
  });

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-10">

        {/* Balance */}
        <div className="flex items-center justify-between bg-purple-50 dark:bg-purple-900/10 border border-purple-200/60 dark:border-purple-800/30 rounded-2xl px-4 py-3 mb-6">
          <div>
            <p className="text-xs text-muted-foreground">Available Balance</p>
            <p className="text-lg font-bold text-foreground">₦{balance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-purple-100 dark:bg-purple-900/30 flex items-center justify-center">
            <Tv className="w-5 h-5 text-purple-600 dark:text-purple-400" />
          </div>
        </div>

        <form onSubmit={form.handleSubmit(d => mutation.mutate({ ...d, provider: selectedProvider as any, planName: selectedPlanName }))} className="space-y-5">

          {/* Provider selector */}
          <div>
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-3">Select Provider</p>
            <div className="grid grid-cols-3 gap-2.5">
              {PROVIDERS.map(p => (
                <button key={p.id} type="button"
                  onClick={() => { setSelectedProvider(p.id); setSelectedPlanName(""); form.setValue("provider", p.id as any); form.setValue("planName",""); }}
                  className={`flex flex-col items-center gap-1.5 py-3.5 rounded-2xl border-2 transition-all active:scale-95 ${
                    selectedProvider === p.id ? "border-primary shadow-md shadow-primary/20 scale-105" : "border-border/50 bg-card"
                  }`}
                  style={{ background: selectedProvider === p.id ? p.bg : undefined }}
                >
                  <span className="text-xs font-bold" style={{ color: p.color }}>{p.label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Smartcard number */}
          <div>
            <label className="text-sm font-semibold text-foreground mb-1.5 block">Smartcard / IUC Number</label>
            <Input {...form.register("smartcardNumber")} inputMode="numeric"
              placeholder="Enter smartcard number" className="h-13 text-base rounded-xl border-border/60" />
            {form.formState.errors.smartcardNumber && <p className="text-xs text-destructive mt-1">{form.formState.errors.smartcardNumber.message}</p>}
          </div>

          {/* Plans */}
          <div>
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-3">Choose Plan</p>
            <div className="space-y-2">
              {plans.map(plan => (
                <button key={plan.name} type="button"
                  onClick={() => { setSelectedPlanName(plan.name); form.setValue("planName", plan.name); }}
                  className={`w-full flex items-center justify-between p-4 rounded-2xl border-2 text-left transition-all active:scale-[0.99] ${
                    selectedPlanName === plan.name ? "border-primary bg-primary/5 shadow-sm" : "border-border/50 bg-card hover:border-primary/30"
                  }`}
                >
                  <div>
                    <p className="font-bold text-sm text-foreground">{selectedProvider} {plan.name}</p>
                    <p className="text-xs text-muted-foreground mt-0.5">Monthly subscription</p>
                  </div>
                  <p className={`font-black text-base ${selectedPlanName === plan.name ? "text-primary" : "text-foreground"}`}>
                    ₦{plan.price.toLocaleString()}
                  </p>
                </button>
              ))}
            </div>
            {form.formState.errors.planName && <p className="text-xs text-destructive mt-1">{form.formState.errors.planName.message}</p>}
          </div>

          {/* Summary */}
          {chosenPlan && (
            <div className="bg-muted/40 border border-border/50 rounded-2xl p-4">
              <div className="flex justify-between">
                <span className="text-sm text-muted-foreground">{selectedProvider} {chosenPlan.name}</span>
                <span className="font-bold text-primary text-lg">₦{chosenPlan.price.toLocaleString()}</span>
              </div>
              {insufficient && <p className="text-xs text-destructive font-medium mt-1">Insufficient balance — top up your wallet first</p>}
            </div>
          )}

          <Button type="submit" className="w-full h-14 rounded-2xl text-base font-bold"
            disabled={mutation.isPending || insufficient || !selectedPlanName}>
            {mutation.isPending ? <><Loader2 className="w-5 h-5 animate-spin mr-2"/>Processing...</> : "Subscribe Now"}
          </Button>
        </form>
      </div>

      <DuplicateTransactionModal open={showDuplicateModal} onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }} />
    </Layout>
  );
}
