import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
import { Loader2, Zap } from "lucide-react";

const DISCOS = [
  "IKEDC (Ikeja)","EKEDC (Eko)","AEDC (Abuja)","KEDCO (Kano)",
  "PHED (Port Harcourt)","JED (Jos)","EEDC (Enugu)","IBEDC (Ibadan)","KAEDCO (Kaduna)",
];

const QUICK_AMOUNTS = [1000, 2000, 3000, 5000, 10000, 20000];

const electricitySchema = z.object({
  disco: z.string().min(1, "Select a DISCO"),
  meterNumber: z.string().min(10, "Enter a valid meter number"),
  type: z.enum(["prepaid","postpaid"]),
  amount: z.string().refine(v => parseFloat(v.replace(/,/g,"")) >= 500, { message: "Minimum ₦500" }),
});
type ElectricityForm = z.infer<typeof electricitySchema>;

export default function Electricity() {
  const { data: wallet } = useWallet();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  const [rawAmount, setRawAmount] = useState("");
  const [meterType, setMeterType] = useState<"prepaid"|"postpaid">("prepaid");

  const form = useForm<ElectricityForm>({
    resolver: zodResolver(electricitySchema),
    defaultValues: { disco: "", meterNumber: "", type: "prepaid", amount: "" },
  });

  const balance = parseFloat(wallet?.balance ?? "0");
  const numericAmount = parseFloat(rawAmount.replace(/,/g, "")) || 0;
  const insufficient = numericAmount > 0 && numericAmount > balance;

  const mutation = useMutation({
    mutationFn: async (v: ElectricityForm) => {
      const res = await apiRequest("POST", "/api/electricity/pay", { ...v, amount: String(numericAmount) });
      return res.json();
    },
    onSuccess: (data) => {
      // Only claim success when the provider actually vended. This previously said
      // "Payment successful!" unconditionally and printed whatever token the API
      // returned — which, when no provider was configured, was a randomly generated
      // number that a real meter rejects.
      if (data?.providerStatus === "delivered") {
        toast({
          title: "Payment successful",
          description: data?.token
            ? `Token: ${data.token}`
            : "Your meter has been credited.",
        });
      } else {
        toast({
          title: "Payment is being confirmed",
          description:
            "We have sent this to the provider and are waiting for confirmation. " +
            "Your token will appear in Transactions once it completes. You have not been charged twice.",
        });
      }
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      form.reset(); setRawAmount(""); setMeterType("prepaid");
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

        {/* Balance */}
        <div className="flex items-center justify-between bg-yellow-50 dark:bg-yellow-900/10 border border-yellow-200/60 dark:border-yellow-800/30 rounded-2xl px-4 py-3 mb-6">
          <div>
            <p className="text-xs text-muted-foreground">Available Balance</p>
            <p className="text-lg font-bold text-foreground">₦{balance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-yellow-100 dark:bg-yellow-900/30 flex items-center justify-center">
            <Zap className="w-5 h-5 text-yellow-600 dark:text-yellow-400" />
          </div>
        </div>

        <form onSubmit={form.handleSubmit(d => mutation.mutate({ ...d, type: meterType, amount: String(numericAmount) }))} className="space-y-5">

          {/* DISCO */}
          <div>
            <label className="text-sm font-semibold text-foreground mb-1.5 block">Electricity Provider (DISCO)</label>
            <Select onValueChange={v => form.setValue("disco", v)}>
              <SelectTrigger className="h-13 rounded-xl border-border/60">
                <SelectValue placeholder="Select DISCO" />
              </SelectTrigger>
              <SelectContent>
                {DISCOS.map(d => <SelectItem key={d} value={d}>{d}</SelectItem>)}
              </SelectContent>
            </Select>
            {form.formState.errors.disco && <p className="text-xs text-destructive mt-1">{form.formState.errors.disco.message}</p>}
          </div>

          {/* Meter type toggle */}
          <div>
            <label className="text-sm font-semibold text-foreground mb-1.5 block">Meter Type</label>
            <div className="grid grid-cols-2 gap-2.5">
              {(["prepaid","postpaid"] as const).map(t => (
                <button key={t} type="button" onClick={() => { setMeterType(t); form.setValue("type", t); }}
                  className={`py-3 rounded-xl text-sm font-semibold border-2 capitalize transition-all ${
                    meterType === t ? "border-primary bg-primary/5 text-primary" : "border-border/50 bg-card text-foreground"
                  }`}
                >{t}</button>
              ))}
            </div>
          </div>

          {/* Meter number */}
          <div>
            <label className="text-sm font-semibold text-foreground mb-1.5 block">Meter Number</label>
            <Input {...form.register("meterNumber")} inputMode="numeric"
              placeholder="e.g. 4502234512" className="h-13 text-base rounded-xl border-border/60" />
            {form.formState.errors.meterNumber && <p className="text-xs text-destructive mt-1">{form.formState.errors.meterNumber.message}</p>}
          </div>

          {/* Amount */}
          <div>
            <label className="text-sm font-semibold text-foreground mb-1.5 block">Amount</label>
            <div className="relative">
              <span className="absolute left-4 top-1/2 -translate-y-1/2 text-muted-foreground font-bold text-lg">₦</span>
              <Input value={rawAmount} onChange={e => handleAmountInput(e.target.value)}
                inputMode="numeric" placeholder="0"
                className="h-14 text-xl font-bold pl-8 rounded-xl border-border/60" />
            </div>
            <div className="grid grid-cols-3 gap-2 mt-3">
              {QUICK_AMOUNTS.map(a => (
                <button key={a} type="button" onClick={() => handleAmountInput(String(a))}
                  className={`py-2 rounded-xl text-sm font-semibold border transition-all active:scale-95 ${
                    numericAmount === a ? "bg-primary text-white border-primary" : "border-border/50 bg-card text-foreground"
                  }`}>₦{a.toLocaleString()}</button>
              ))}
            </div>
            {form.formState.errors.amount && <p className="text-xs text-destructive mt-1">{form.formState.errors.amount.message}</p>}
          </div>

          {numericAmount > 0 && (
            <div className="bg-muted/40 border border-border/50 rounded-2xl p-4">
              <div className="flex justify-between">
                <span className="text-sm text-muted-foreground">Total</span>
                <span className="font-bold text-primary text-lg">₦{numericAmount.toLocaleString()}</span>
              </div>
              {insufficient && <p className="text-xs text-destructive font-medium mt-1">Insufficient balance</p>}
            </div>
          )}

          <Button type="submit" className="w-full h-14 rounded-2xl text-base font-bold"
            disabled={mutation.isPending || insufficient || numericAmount < 500}>
            {mutation.isPending ? <><Loader2 className="w-5 h-5 animate-spin mr-2"/>Processing...</> : "Pay Electricity Bill"}
          </Button>
        </form>
      </div>

      <DuplicateTransactionModal open={showDuplicateModal} onClose={() => setShowDuplicateModal(false)}
        onViewHistory={() => { setShowDuplicateModal(false); navigate("/transactions"); }} />
    </Layout>
  );
}
