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
import { Loader2 } from "lucide-react";

const NETWORKS = [
  { id: "MTN",     label: "MTN",     color: "#FFC003", bg: "#FFF8DC" },
  { id: "Glo",     label: "Glo",     color: "#008751", bg: "#E8F5E9" },
  { id: "Airtel",  label: "Airtel",  color: "#E40000", bg: "#FFEBEE" },
  { id: "9mobile", label: "T2", color: "#FF6B00", bg: "#FFF0E6" },
];


function detectNetwork(phone: string): string | null {
  const clean = phone.replace(/\D/g, "");
  const p = clean.startsWith("0") ? clean.slice(0, 4) : "0" + clean.slice(0, 3);
  const MTN    = ["0803","0806","0813","0816","0703","0706","0903","0906","0913","0916"];
  const GLO    = ["0805","0807","0815","0905","0915","0705"];
  const AIRTEL = ["0802","0808","0812","0902","0907","0912","0708"];
  const T2     = ["0809","0817","0818","0908","0909"];
  if (MTN.includes(p))    return "MTN";
  if (GLO.includes(p))    return "Glo";
  if (AIRTEL.includes(p)) return "Airtel";
  if (T2.includes(p))     return "9mobile";
  return null;
}

const DATA_PLANS: Record<string, {id:string;label:string;size:string;validity:string;price:number}[]> = {
  MTN: [
    { id:"mtn-1", label:"1GB",   size:"1GB",   validity:"1 Day",   price:350 },
    { id:"mtn-2", label:"2GB",   size:"2GB",   validity:"2 Days",  price:600 },
    { id:"mtn-3", label:"5GB",   size:"5GB",   validity:"30 Days", price:1500 },
    { id:"mtn-4", label:"10GB",  size:"10GB",  validity:"30 Days", price:2500 },
    { id:"mtn-5", label:"20GB",  size:"20GB",  validity:"30 Days", price:4500 },
  ],
  Glo: [
    { id:"glo-1", label:"1.25GB", size:"1.25GB", validity:"30 Days", price:500 },
    { id:"glo-2", label:"3GB",    size:"3GB",    validity:"30 Days", price:1000 },
    { id:"glo-3", label:"7.5GB",  size:"7.5GB",  validity:"30 Days", price:2500 },
    { id:"glo-4", label:"15GB",   size:"15GB",   validity:"30 Days", price:4000 },
  ],
  Airtel: [
    { id:"at-1", label:"1GB",   size:"1GB",   validity:"2 Days",  price:350 },
    { id:"at-2", label:"2GB",   size:"2GB",   validity:"30 Days", price:1000 },
    { id:"at-3", label:"5GB",   size:"5GB",   validity:"30 Days", price:2000 },
    { id:"at-4", label:"10GB",  size:"10GB",  validity:"30 Days", price:3500 },
  ],
  "9mobile": [
    { id:"9m-1", label:"1GB",   size:"1GB",   validity:"30 Days", price:500 },
    { id:"9m-2", label:"2.5GB", size:"2.5GB", validity:"30 Days", price:1000 },
    { id:"9m-3", label:"11GB",  size:"11GB",  validity:"30 Days", price:3000 },
  ],
};

const dataSchema = z.object({
  network: z.enum(["MTN", "Glo", "Airtel", "9mobile"]),
  phoneNumber: z.string().min(10, "Enter a valid phone number"),
  planId: z.string().min(1, "Select a data plan"),
});
type DataForm = z.infer<typeof dataSchema>;

export default function DataTopup() {
  const { data: wallet } = useWallet();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  const [selectedNetwork, setSelectedNetwork] = useState("MTN");
  const [selectedPlan, setSelectedPlan] = useState("");

  const form = useForm<DataForm>({
    resolver: zodResolver(dataSchema),
    defaultValues: { network: "MTN", phoneNumber: "", planId: "" },
  });

  const balance = parseFloat(wallet?.balance ?? "0");
  const plans = DATA_PLANS[selectedNetwork] || [];
  const chosenPlan = plans.find(p => p.id === selectedPlan);
  const insufficient = chosenPlan ? chosenPlan.price > balance : false;

  const mutation = useMutation({
    mutationFn: async (v: DataForm) => {
      const res = await apiRequest("POST", "/api/data/topup", v);
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Data purchased!", description: `${chosenPlan?.label} sent successfully.` });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      form.reset(); setSelectedPlan(""); setSelectedNetwork("MTN");
    },
    onError: (e: any) => {
      if (e instanceof ApiError && e.code === "DUPLICATE_TRANSACTION") { setShowDuplicateModal(true); return; }
      toast({ title: "Failed", description: e.message, variant: "destructive" });
    },
  });

  return (
    <Layout>
      <div className="max-w-md mx-auto pb-10">

        {/* Balance pill */}
        <div className="flex items-center justify-between bg-primary/8 border border-primary/20 rounded-2xl px-4 py-3 mb-6">
          <div>
            <p className="text-xs text-muted-foreground">Available Balance</p>
            <p className="text-lg font-bold text-foreground">₦{balance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="hsl(var(--primary))" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/>
            </svg>
          </div>
        </div>

        <form onSubmit={form.handleSubmit(d => mutation.mutate({ ...d, network: selectedNetwork as any, planId: selectedPlan }))} className="space-y-5">
          {/* Network selector */}
          <div>
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-3">Select Network</p>
            <div className="grid grid-cols-4 gap-2.5">
              {NETWORKS.map(n => (
                <button key={n.id} type="button"
                  onClick={() => { setSelectedNetwork(n.id); setSelectedPlan(""); form.setValue("network", n.id as any); form.setValue("planId", ""); }}
                  className={`flex flex-col items-center gap-1.5 py-3 rounded-2xl border-2 transition-all active:scale-95 ${
                    selectedNetwork === n.id ? "border-primary shadow-md shadow-primary/20 scale-105" : "border-border/50 bg-card"
                  }`}
                  style={{ background: selectedNetwork === n.id ? n.bg : undefined }}
                >
                  <span className="text-[10px] font-bold" style={{ color: n.color }}>{n.label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Phone number */}
          <div>
            <label className="text-sm font-semibold text-foreground mb-1.5 block">Phone Number</label>
            <Input {...form.register("phoneNumber")} type="tel" inputMode="numeric"
              placeholder="08012345678" className="h-13 text-base rounded-xl border-border/60"
              onChange={e => {
                form.setValue("phoneNumber", e.target.value);
                const detected = detectNetwork(e.target.value);
                if (detected) {
                  setSelectedNetwork(detected);
                  setSelectedPlan("");
                  form.setValue("network", detected as any);
                  form.setValue("planId", "");
                }
              }} />
            {form.formState.errors.phoneNumber && <p className="text-xs text-destructive mt-1">{form.formState.errors.phoneNumber.message}</p>}
          </div>

          {/* Data plans grid */}
          <div>
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-3">Choose Plan</p>
            <div className="grid grid-cols-2 gap-2.5">
              {plans.map(plan => (
                <button key={plan.id} type="button"
                  onClick={() => { setSelectedPlan(plan.id); form.setValue("planId", plan.id); }}
                  className={`p-3.5 rounded-2xl border-2 text-left transition-all active:scale-95 ${
                    selectedPlan === plan.id ? "border-primary bg-primary/5 shadow-md shadow-primary/15" : "border-border/50 bg-card hover:border-primary/30"
                  }`}
                >
                  <p className="text-base font-black text-foreground">{plan.size}</p>
                  <p className="text-[11px] text-muted-foreground mt-0.5">{plan.validity}</p>
                  <p className={`text-sm font-bold mt-2 ${selectedPlan === plan.id ? "text-primary" : "text-foreground"}`}>
                    ₦{plan.price.toLocaleString()}
                  </p>
                </button>
              ))}
            </div>
            {form.formState.errors.planId && <p className="text-xs text-destructive mt-1">{form.formState.errors.planId.message}</p>}
          </div>

          {/* Summary */}
          {chosenPlan && (
            <div className="bg-muted/40 border border-border/50 rounded-2xl p-4 space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">{chosenPlan.size} · {chosenPlan.validity}</span>
                <span className="font-bold text-primary">₦{chosenPlan.price.toLocaleString()}</span>
              </div>
              {insufficient && <p className="text-xs text-destructive font-medium">Insufficient balance — top up your wallet first</p>}
            </div>
          )}

          <Button type="submit" className="w-full h-14 rounded-2xl text-base font-bold"
            disabled={mutation.isPending || insufficient || !selectedPlan}>
            {mutation.isPending ? <><Loader2 className="w-5 h-5 animate-spin mr-2"/>Processing...</> : "Buy Data"}
          </Button>
        </form>
      </div>

      <DuplicateTransactionModal open={showDuplicateModal} onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }} />
    </Layout>
  );
}
