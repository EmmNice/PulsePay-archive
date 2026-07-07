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
import { CheckCircle2, Loader2 } from "lucide-react";

const NETWORKS = [
  { id: "MTN",     label: "MTN",     color: "#FFC003", bg: "#FFF8DC" },
  { id: "Glo",     label: "Glo",     color: "#008751", bg: "#E8F5E9" },
  { id: "Airtel",  label: "Airtel",  color: "#E40000", bg: "#FFEBEE" },
  { id: "9mobile", label: "T2", color: "#FF6B00", bg: "#FFF0E6" },
];

const QUICK_AMOUNTS = [100, 200, 500, 1000, 2000, 5000];

// Nigerian network prefix detection (NCC-registered prefixes)
function detectNetwork(phone: string): string | null {
  const clean = phone.replace(/\D/g, "");
  const p = clean.startsWith("0") ? clean.slice(0, 4) : "0" + clean.slice(0, 3);
  const MTN     = ["0803","0806","0813","0816","0703","0706","0903","0906","0913","0916"];
  const GLO     = ["0805","0807","0815","0905","0915","0705"];
  const AIRTEL  = ["0802","0808","0812","0902","0907","0912","0708"];
  const T2      = ["0809","0817","0818","0908","0909"];
  if (MTN.includes(p))    return "MTN";
  if (GLO.includes(p))    return "Glo";
  if (AIRTEL.includes(p)) return "Airtel";
  if (T2.includes(p))     return "9mobile";
  return null;
}



const airtimeSchema = z.object({
  network: z.enum(["MTN", "Glo", "Airtel", "9mobile"]),
  phoneNumber: z.string().min(10, "Enter a valid phone number"),
  amount: z.string().refine(v => parseFloat(v.replace(/,/g,"")) >= 50, { message: "Minimum ₦50" }),
});
type AirtimeForm = z.infer<typeof airtimeSchema>;

export default function Airtime() {
  const { data: wallet } = useWallet();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  const [selectedNetwork, setSelectedNetwork] = useState("MTN");
  const [rawAmount, setRawAmount] = useState("");

  const form = useForm<AirtimeForm>({
    resolver: zodResolver(airtimeSchema),
    defaultValues: { network: "MTN", phoneNumber: "", amount: "" },
  });

  const balance = parseFloat(wallet?.balance ?? "0");
  const numericAmount = parseFloat(rawAmount.replace(/,/g, "")) || 0;
  const youPay = +(numericAmount * 0.95).toFixed(2);
  const insufficient = youPay > 0 && youPay > balance;

  const mutation = useMutation({
    mutationFn: async (v: AirtimeForm) => {
      const res = await apiRequest("POST", "/api/airtime/topup", { ...v, amount: String(numericAmount) });
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Airtime sent!", description: `₦${numericAmount.toLocaleString()} top-up successful.` });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      form.reset(); setRawAmount(""); setSelectedNetwork("MTN");
    },
    onError: (e: any) => {
      if (e instanceof ApiError && e.code === "DUPLICATE_TRANSACTION") { setShowDuplicateModal(true); return; }
      toast({ title: "Failed", description: e.message, variant: "destructive" });
    },
  });

  function handleAmountInput(val: string) {
    const clean = val.replace(/[^0-9]/g, "");
    setRawAmount(clean ? Number(clean).toLocaleString() : "");
    form.setValue("amount", clean);
  }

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
              <rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/>
            </svg>
          </div>
        </div>

        <form onSubmit={form.handleSubmit(d => mutation.mutate({ ...d, network: selectedNetwork as any }))} className="space-y-5">

          {/* Network selector */}
          <div>
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mb-3">Select Network</p>
            <div className="grid grid-cols-4 gap-2.5">
              {NETWORKS.map(n => (
                <button key={n.id} type="button"
                  onClick={() => { setSelectedNetwork(n.id); form.setValue("network", n.id as any); }}
                  className={`flex flex-col items-center gap-1.5 py-3 rounded-2xl border-2 transition-all active:scale-95 ${
                    selectedNetwork === n.id ? "border-primary shadow-md shadow-primary/20 scale-105" : "border-border/50 bg-card"
                  }`}
                  style={{ background: selectedNetwork === n.id ? n.bg : undefined }}
                >
                  <span className="text-[10px] font-bold leading-none" style={{ color: n.color }}>{n.label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Phone number */}
          <div>
            <label className="text-sm font-semibold text-foreground mb-1.5 block">Phone Number</label>
            <Input
              {...form.register("phoneNumber")}
              type="tel" inputMode="numeric" placeholder="08012345678"
              className="h-13 text-base rounded-xl border-border/60 focus:border-primary"
              onChange={e => {
                form.setValue("phoneNumber", e.target.value);
                const detected = detectNetwork(e.target.value);
                if (detected) {
                  setSelectedNetwork(detected);
                  form.setValue("network", detected as any);
                }
              }}
            />
            {form.formState.errors.phoneNumber && (
              <p className="text-xs text-destructive mt-1">{form.formState.errors.phoneNumber.message}</p>
            )}
          </div>

          {/* Amount */}
          <div>
            <label className="text-sm font-semibold text-foreground mb-1.5 block">Amount</label>
            <div className="relative">
              <span className="absolute left-4 top-1/2 -translate-y-1/2 text-muted-foreground font-bold text-lg">₦</span>
              <Input
                value={rawAmount}
                onChange={e => handleAmountInput(e.target.value)}
                inputMode="numeric" placeholder="0"
                className="h-14 text-xl font-bold pl-8 rounded-xl border-border/60 focus:border-primary"
              />
            </div>
            {/* Quick amounts */}
            <div className="grid grid-cols-3 gap-2 mt-3">
              {QUICK_AMOUNTS.map(a => (
                <button key={a} type="button"
                  onClick={() => handleAmountInput(String(a))}
                  className={`py-2 rounded-xl text-sm font-semibold border transition-all active:scale-95 ${
                    numericAmount === a ? "bg-primary text-white border-primary" : "border-border/50 bg-card text-foreground hover:border-primary/40"
                  }`}
                >₦{a.toLocaleString()}</button>
              ))}
            </div>
            {form.formState.errors.amount && <p className="text-xs text-destructive mt-1">{form.formState.errors.amount.message}</p>}
          </div>

          {/* Summary */}
          {numericAmount > 0 && (
            <div className="bg-muted/40 border border-border/50 rounded-2xl p-4 space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">Airtime value</span>
                <span className="font-semibold">₦{numericAmount.toLocaleString()}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">5% discount</span>
                <span className="font-semibold text-green-600">-₦{(numericAmount * 0.05).toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
              </div>
              <div className="border-t border-border/50 pt-2 flex justify-between">
                <span className="font-bold text-foreground">You pay</span>
                <span className="font-bold text-lg text-primary">₦{youPay.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
              </div>
              {insufficient && <p className="text-xs text-destructive font-medium">Insufficient balance</p>}
            </div>
          )}

          <Button type="submit" className="w-full h-14 rounded-2xl text-base font-bold"
            disabled={mutation.isPending || insufficient || numericAmount < 50}>
            {mutation.isPending ? <><Loader2 className="w-5 h-5 animate-spin mr-2" />Processing...</> : "Buy Airtime"}
          </Button>
        </form>
      </div>

      <DuplicateTransactionModal open={showDuplicateModal} onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }} />
    </Layout>
  );
}
