// Reusing similar logic to SendMoney but calling request endpoint
import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Layout } from "@/components/Layout";
import { useRequestMoney } from "@/hooks/use-wallet";
import { api } from "@shared/routes";
import { 
  Form, 
  FormControl, 
  FormField, 
  FormItem, 
  FormLabel, 
  FormMessage 
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { ArrowDownLeft, Loader2 } from "lucide-react";

const requestSchema = api.transactions.request.input;

export default function RequestMoney() {
  const { toast } = useToast();
  const requestMutation = useRequestMoney();
  
  const form = useForm<z.infer<typeof requestSchema>>({
    resolver: zodResolver(requestSchema),
    defaultValues: {
      fromEmail: "",
      amount: "",
      note: ""
    }
  });

  const onSubmit = (data: z.infer<typeof requestSchema>) => {
    requestMutation.mutate(data, {
      onSuccess: () => {
        toast({
          title: "Request Sent!",
          description: `Requested $${data.amount} from ${data.fromEmail}`,
        });
        form.reset();
      },
      onError: (error) => {
        toast({
          title: "Request Failed",
          description: error.message,
          variant: "destructive",
        });
      }
    });
  };

  return (
    <Layout>
      <div className="max-w-xl mx-auto py-12">
         <div className="text-center mb-10">
           <div className="w-16 h-16 bg-blue-100 rounded-2xl flex items-center justify-center mx-auto mb-6 text-blue-600 shadow-lg shadow-blue-600/20 transform rotate-12">
             <ArrowDownLeft className="w-8 h-8" />
           </div>
           <h1 className="text-3xl font-display font-bold mb-2">Request Money</h1>
           <p className="text-muted-foreground">Ask for a payment from anyone using their email.</p>
         </div>

         <Card className="border-none shadow-2xl shadow-primary/5">
           <CardContent className="p-8">
             <Form {...form}>
               <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
                 <FormField
                   control={form.control}
                   name="fromEmail"
                   render={({ field }) => (
                     <FormItem>
                       <FormLabel>Request From (Email)</FormLabel>
                       <FormControl>
                         <Input {...field} placeholder="friend@example.com" className="h-12 rounded-xl" />
                       </FormControl>
                       <FormMessage />
                     </FormItem>
                   )}
                 />

                 <FormField
                    control={form.control}
                    name="amount"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Amount</FormLabel>
                        <FormControl>
                          <div className="relative">
                            <span className="absolute left-4 top-1/2 -translate-y-1/2 text-lg font-bold text-muted-foreground">$</span>
                            <Input {...field} className="pl-10 h-12 text-lg font-semibold rounded-xl" placeholder="0.00" />
                          </div>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="note"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Note</FormLabel>
                        <FormControl>
                          <Input {...field} placeholder="Dinner last night..." className="h-12 rounded-xl" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <Button 
                    type="submit" 
                    className="w-full h-12 text-lg rounded-xl mt-4" 
                    disabled={requestMutation.isPending}
                  >
                    {requestMutation.isPending ? (
                      <Loader2 className="w-5 h-5 animate-spin" />
                    ) : (
                      "Send Request"
                    )}
                  </Button>
               </form>
             </Form>
           </CardContent>
         </Card>
      </div>
    </Layout>
  );
}
