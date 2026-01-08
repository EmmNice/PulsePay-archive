import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useMutation } from "@tanstack/react-query";
import { Landmark, CreditCard, Copy, CheckCircle2 } from "lucide-react";
import { useState } from "react";

const fundSchema = z.object({
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount"),
});

type FundForm = z.infer<typeof fundSchema>;

export default function FundWallet() {
  const { data: wallet } = useWallet();
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  
  const form = useForm<FundForm>({
    resolver: zodResolver(fundSchema),
    defaultValues: {
      amount: '',
    }
  });

  const mutation = useMutation({
    mutationFn: async (values: FundForm) => {
      const res = await apiRequest("POST", "/api/wallet/fund", {
        ...values,
        method: "Bank Transfer",
      });
      return res.json();
    },
    onSuccess: () => {
      toast({
        title: "Success",
        description: "Wallet funded successfully",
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

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
    toast({
      description: "Account number copied",
    });
  };

  return (
    <Layout>
      <div className="max-w-2xl mx-auto space-y-8">
        <div>
          <h1 className="text-3xl font-display font-bold tracking-tight">Fund Wallet</h1>
          <p className="text-muted-foreground">Add money to your PayPulse wallet.</p>
        </div>

        <Tabs defaultValue="bank" className="w-full">
          <TabsList className="grid w-full grid-cols-2 h-12 p-1 rounded-xl">
            <TabsTrigger value="bank" className="rounded-lg">Bank Transfer</TabsTrigger>
            <TabsTrigger value="card" className="rounded-lg">Credit Card</TabsTrigger>
          </TabsList>
          
          <TabsContent value="bank" className="mt-6 space-y-6">
            <Card className="border-border/50 shadow-sm rounded-2xl overflow-hidden">
              <div className="bg-primary/5 p-4 border-b border-primary/10 flex items-center gap-2">
                <Landmark className="w-5 h-5 text-primary" />
                <span className="text-sm font-semibold text-primary">Your Virtual Account</span>
              </div>
              <CardContent className="pt-6 space-y-4">
                <div className="space-y-4">
                  <div className="flex justify-between items-center p-4 bg-muted/50 rounded-xl border border-border/50">
                    <div>
                      <p className="text-xs text-muted-foreground uppercase tracking-wider font-medium">Bank Name</p>
                      <p className="font-bold">Wema Bank / PayPulse</p>
                    </div>
                  </div>
                  <div className="flex justify-between items-center p-4 bg-muted/50 rounded-xl border border-border/50">
                    <div>
                      <p className="text-xs text-muted-foreground uppercase tracking-wider font-medium">Account Number</p>
                      <p className="text-xl font-mono font-bold tracking-tight">7820193847</p>
                    </div>
                    <Button 
                      size="icon" 
                      variant="ghost" 
                      onClick={() => copyToClipboard("7820193847")}
                      className="rounded-lg hover:bg-primary/10"
                    >
                      {copied ? <CheckCircle2 className="w-5 h-5 text-green-500" /> : <Copy className="w-5 h-5" />}
                    </Button>
                  </div>
                  <div className="flex justify-between items-center p-4 bg-muted/50 rounded-xl border border-border/50">
                    <div>
                      <p className="text-xs text-muted-foreground uppercase tracking-wider font-medium">Account Name</p>
                      <p className="font-bold">PAYPULSE-{wallet?.id || 'USER'}</p>
                    </div>
                  </div>
                </div>

                <div className="pt-4 border-t border-border/50">
                  <form onSubmit={form.handleSubmit((data) => mutation.mutate(data))} className="space-y-4">
                    <div className="space-y-2">
                      <Label>Amount Paid (₦)</Label>
                      <Input 
                        {...form.register("amount")}
                        type="number"
                        placeholder="Enter amount transferred"
                        className="rounded-xl h-12"
                      />
                    </div>
                    <Button 
                      type="submit" 
                      className="w-full h-12 rounded-xl text-lg font-semibold"
                      disabled={mutation.isPending}
                    >
                      {mutation.isPending ? "Confirming..." : "I have paid"}
                    </Button>
                    <p className="text-xs text-center text-muted-foreground">
                      Transfer money to the account above and click 'I have paid' to credit your wallet instantly.
                    </p>
                  </form>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="card" className="mt-6">
            <Card className="border-border/50 shadow-sm rounded-2xl border-dashed">
              <CardContent className="pt-12 pb-12 flex flex-col items-center justify-center text-center space-y-4">
                <div className="p-4 bg-muted rounded-full">
                  <CreditCard className="w-8 h-8 text-muted-foreground" />
                </div>
                <div className="space-y-1">
                  <h3 className="font-bold">Card Funding Unavailable</h3>
                  <p className="text-sm text-muted-foreground max-w-[250px]">
                    Card payments are currently undergoing maintenance. Please use bank transfer.
                  </p>
                </div>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </Layout>
  );
}
