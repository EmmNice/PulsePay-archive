import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Layout } from "@/components/Layout";
import { useSendMoney, useSearchUsers } from "@/hooks/use-wallet";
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
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { Search, Send, UserCircle, CheckCircle2, Loader2 } from "lucide-react";
import { useDebounce } from "@/hooks/use-debounce"; // We'll implement this inline if needed or simpler approach
import { motion, AnimatePresence } from "framer-motion";

// Custom debounce hook
function useDebounceValue<T>(value: T, delay: number): T {
  const [debouncedValue, setDebouncedValue] = useState<T>(value);
  const [isDebouncing, setIsDebouncing] = useState(false);

  useState(() => {
    const handler = setTimeout(() => {
      setDebouncedValue(value);
      setIsDebouncing(false);
    }, delay);
    
    setIsDebouncing(true);
    return () => clearTimeout(handler);
  }, [value, delay]);

  return debouncedValue;
}

const sendSchema = api.transactions.send.input;

export default function SendMoney() {
  const { toast } = useToast();
  const sendMutation = useSendMoney();
  const [step, setStep] = useState<"recipient" | "amount" | "confirm">("recipient");
  const [selectedUser, setSelectedUser] = useState<{ email: string; name: string } | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  
  // Debounce search
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setSearchQuery(e.target.value);
    // Simple debounce
    const timeoutId = setTimeout(() => setDebouncedQuery(e.target.value), 300);
    return () => clearTimeout(timeoutId);
  };

  const { data: searchResults, isLoading: isSearching } = useSearchUsers(debouncedQuery);

  const form = useForm<z.infer<typeof sendSchema>>({
    resolver: zodResolver(sendSchema),
    defaultValues: {
      toEmail: "",
      amount: "",
      note: ""
    }
  });

  const onSubmit = (data: z.infer<typeof sendSchema>) => {
    sendMutation.mutate(data, {
      onSuccess: () => {
        toast({
          title: "Transfer Successful!",
          description: `Sent $${data.amount} to ${selectedUser?.name || data.toEmail}`,
          className: "bg-green-600 text-white border-none",
        });
        form.reset();
        setStep("recipient");
        setSelectedUser(null);
        setSearchQuery("");
      },
      onError: (error) => {
        toast({
          title: "Transfer Failed",
          description: error.message,
          variant: "destructive",
        });
      }
    });
  };

  const selectUser = (user: { email: string; firstName: string | null; lastName: string | null }) => {
    if (!user.email) return;
    form.setValue("toEmail", user.email);
    setSelectedUser({
      email: user.email,
      name: [user.firstName, user.lastName].filter(Boolean).join(" ") || user.email
    });
    setStep("amount");
  };

  return (
    <Layout>
      <div className="max-w-2xl mx-auto py-8">
        <div className="mb-8 text-center">
          <h1 className="text-3xl font-display font-bold mb-2">Send Money</h1>
          <p className="text-muted-foreground">Securely transfer funds to friends and family.</p>
        </div>

        <Card className="border-none shadow-xl bg-card/50 backdrop-blur-sm overflow-hidden">
          <div className="h-2 bg-muted w-full">
            <motion.div 
              className="h-full bg-primary"
              initial={{ width: "33%" }}
              animate={{ width: step === "recipient" ? "33%" : step === "amount" ? "66%" : "100%" }}
            />
          </div>

          <CardContent className="p-8">
            <AnimatePresence mode="wait">
              {step === "recipient" && (
                <motion.div
                  key="recipient"
                  initial={{ opacity: 0, x: 20 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -20 }}
                  className="space-y-6"
                >
                  <div className="text-center mb-6">
                    <div className="w-16 h-16 bg-primary/10 rounded-full flex items-center justify-center mx-auto mb-4 text-primary">
                      <Search className="w-8 h-8" />
                    </div>
                    <h2 className="text-xl font-bold">Find a Recipient</h2>
                  </div>

                  <div className="relative">
                    <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-muted-foreground w-5 h-5" />
                    <Input 
                      placeholder="Search by name or email..." 
                      className="pl-12 py-6 text-lg rounded-xl border-border/50 bg-background/50 focus:bg-background transition-all"
                      value={searchQuery}
                      onChange={e => {
                        setSearchQuery(e.target.value);
                        setTimeout(() => setDebouncedQuery(e.target.value), 300);
                      }}
                    />
                  </div>

                  <div className="space-y-2 mt-4">
                    {isSearching ? (
                      <div className="flex justify-center p-8">
                        <Loader2 className="w-8 h-8 animate-spin text-primary" />
                      </div>
                    ) : searchResults && searchResults.length > 0 ? (
                      <div className="grid gap-2">
                        {searchResults.map(user => (
                          <button
                            key={user.id}
                            onClick={() => selectUser(user as any)}
                            className="flex items-center gap-4 p-4 rounded-xl hover:bg-primary/5 border border-transparent hover:border-primary/20 transition-all text-left w-full group"
                          >
                            {user.profileImageUrl ? (
                              <img src={user.profileImageUrl} alt="" className="w-12 h-12 rounded-full" />
                            ) : (
                              <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center text-muted-foreground group-hover:bg-primary/10 group-hover:text-primary transition-colors">
                                <UserCircle className="w-6 h-6" />
                              </div>
                            )}
                            <div>
                              <p className="font-semibold text-foreground">
                                {[user.firstName, user.lastName].filter(Boolean).join(" ") || "Unknown User"}
                              </p>
                              <p className="text-sm text-muted-foreground">{user.email}</p>
                            </div>
                            <div className="ml-auto opacity-0 group-hover:opacity-100 transition-opacity">
                              <Send className="w-5 h-5 text-primary" />
                            </div>
                          </button>
                        ))}
                      </div>
                    ) : debouncedQuery.length > 2 ? (
                      <p className="text-center text-muted-foreground py-8">No users found.</p>
                    ) : (
                      <div className="text-center py-8">
                         <p className="text-sm text-muted-foreground">Type at least 2 characters to search</p>
                      </div>
                    )}
                  </div>
                </motion.div>
              )}

              {step === "amount" && (
                <motion.div
                  key="amount"
                  initial={{ opacity: 0, x: 20 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -20 }}
                >
                  <div className="flex items-center gap-3 mb-8 p-3 bg-muted/30 rounded-xl border border-border/50">
                    <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold">
                      {selectedUser?.name.charAt(0)}
                    </div>
                    <div className="flex-1">
                      <p className="text-sm text-muted-foreground">Sending to</p>
                      <p className="font-bold">{selectedUser?.name}</p>
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => setStep("recipient")}>Change</Button>
                  </div>

                  <Form {...form}>
                    <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
                      <FormField
                        control={form.control}
                        name="amount"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel className="text-center block text-muted-foreground">Amount</FormLabel>
                            <FormControl>
                              <div className="relative max-w-[200px] mx-auto">
                                <span className="absolute left-0 top-1/2 -translate-y-1/2 text-3xl font-bold text-muted-foreground">$</span>
                                <Input 
                                  {...field}
                                  className="text-center text-4xl font-bold border-none shadow-none bg-transparent h-auto py-2 focus-visible:ring-0 pl-8 placeholder:text-muted-foreground/30"
                                  placeholder="0.00"
                                  autoFocus
                                />
                              </div>
                            </FormControl>
                            <FormMessage className="text-center" />
                          </FormItem>
                        )}
                      />

                      <FormField
                        control={form.control}
                        name="note"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Note (Optional)</FormLabel>
                            <FormControl>
                              <Input {...field} placeholder="What's this for?" className="rounded-xl py-6" />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />

                      <Button 
                        type="submit" 
                        className="w-full py-6 text-lg font-semibold rounded-xl shadow-lg shadow-primary/25 mt-8"
                        disabled={sendMutation.isPending}
                      >
                        {sendMutation.isPending ? (
                          <>
                            <Loader2 className="w-5 h-5 animate-spin mr-2" />
                            Sending...
                          </>
                        ) : (
                          <>
                            Confirm Transfer
                            <Send className="w-5 h-5 ml-2" />
                          </>
                        )}
                      </Button>
                    </form>
                  </Form>
                </motion.div>
              )}
            </AnimatePresence>
          </CardContent>
        </Card>
      </div>
    </Layout>
  );
}
