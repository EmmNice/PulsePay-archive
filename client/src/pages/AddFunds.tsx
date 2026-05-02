import { Layout } from "@/components/Layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useMutation } from "@tanstack/react-query";
import { PlusCircle, CreditCard } from "lucide-react";

const addFundsSchema = z.object({
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount").refine(v => parseFloat(v) >= 100, { message: "Minimum funding amount is ₦100" }),
});

type AddFundsForm = z.infer<typeof addFundsSchema>;

export default function AddFunds() {
  const { toast } = useToast();
  
  const form = useForm<AddFundsForm>({
    resolver: zodResolver(addFundsSchema),
    defaultValues: {
      amount: '',
    }
  });

  const mutation = useMutation({
    mutationFn: async (values: AddFundsForm) => {
      // Simulate adding funds to wallet
      const res = await apiRequest("POST", "/api/wallet/fund", {
        amount: values.amount
      });
      return res.json();
    },
    onSuccess: () => {
      toast({
        title: "Success",
        description: `₦${form.getValues("amount")} has been added to your spending balance.`,
      });
      queryClient.invalidateQueries({ queryKey: ["/api/wallet"] });
      queryClient.invalidateQueries({ queryKey: ["/api/transactions"] });
      form.reset();
    },
    onError: (error: Error) => {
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
          <h1 className="text-3xl font-display font-bold tracking-tight">Add Funds</h1>
          <p className="text-muted-foreground">Top up your spending balance to pay for services.</p>
        </div>

        <Card className="border-border/50 shadow-sm rounded-2xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <PlusCircle className="w-5 h-5 text-primary" />
              Funding Details
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={form.handleSubmit((data) => mutation.mutate(data))} className="space-y-6">
              <div className="space-y-2">
                <Label>Amount to Add (₦)</Label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">₦</span>
                  <Input 
                    {...form.register("amount")}
                    type="number"
                    placeholder="Minimum ₦100"
                    className="rounded-xl h-12 pl-8"
                  />
                </div>
                {form.formState.errors.amount && (
                  <p className="text-xs text-destructive">{form.formState.errors.amount.message}</p>
                )}
              </div>

              <div className="p-4 bg-muted/50 rounded-xl border border-border/50 space-y-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Payment Method</p>
                <div className="flex items-center gap-3 p-3 rounded-lg bg-background border border-primary/20">
                  <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary">
                    <CreditCard className="w-5 h-5" />
                  </div>
                  <div>
                    <p className="text-sm font-bold">Debit Card</p>
                    <p className="text-[10px] text-muted-foreground">Pay via Secure Gateway</p>
                  </div>
                </div>
              </div>

              <Button 
                type="submit" 
                className="w-full h-12 rounded-xl text-lg font-semibold"
                disabled={mutation.isPending}
              >
                {mutation.isPending ? "Processing..." : "Fund Wallet"}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    </Layout>
  );
}
