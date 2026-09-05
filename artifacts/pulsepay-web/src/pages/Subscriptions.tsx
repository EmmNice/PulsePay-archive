import { useState } from "react";
import { Layout } from "@/components/Layout";
import { useSubscriptions, useCreateSubscription, useCancelSubscription } from "@/hooks/use-wallet";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { CurrencyInput } from "@/components/CurrencyInput";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { format } from "date-fns";
import { formatDate } from "@/lib/formatDate";
import { CalendarIcon, Plus, Trash2, Zap, AlertCircle } from "lucide-react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { api } from "@/lib/api-routes";
import { cn } from "@/lib/utils";
import { ConfirmDialog } from "@/components/ds/ConfirmDialog";

const subscriptionSchema = api.subscriptions.create.input;

export default function Subscriptions() {
  const { data: subscriptions, isLoading } = useSubscriptions();
  const createMutation = useCreateSubscription() as any;
  const cancelMutation = useCancelSubscription() as any;
  const { toast } = useToast();
  const [isDialogOpen, setIsDialogOpen] = useState(false);

  const form = useForm<any>({
    resolver: zodResolver(subscriptionSchema),
    defaultValues: {
      name: "",
      amount: "0.00",
      frequency: "monthly",
      nextPaymentDate: new Date(),
    }
  });

  const onSubmit = (data: any) => {
    // We must ensure the date being sent is what the server expects
    // The server is currently failing because it's receiving a string that Zod 
    // might not be liking if it's expecting a Date object in the input schema
    const formattedData = {
      ...data,
      name: data.name.toLowerCase().trim(),
      amount: data.amount.toString(),
      // Send as ISO string, but the backend will manually parse it before Zod validation
      nextPaymentDate: date ? date.toISOString() : new Date().toISOString(),
    };
    
    createMutation.mutate(formattedData, {
      onSuccess: () => {
        setIsDialogOpen(false);
        form.reset();
        setDate(new Date()); // Reset date state as well
        queryClient.invalidateQueries({ queryKey: ["/api/subscriptions"] });
        toast({ title: "Subscription added successfully" });
      },
      onError: (err: any) => {
        console.error("Mutation error:", err);
        const errorMessage = err instanceof Error ? err.message : "Failed to create subscription";
        toast({ title: "Error", description: errorMessage, variant: "destructive" });
      }
    });
  };

  // Which subscription the customer is being asked to confirm cancelling.
  const [cancelTarget, setCancelTarget] = useState<number | null>(null);

  const confirmCancel = () => {
    if (cancelTarget == null) return;
    cancelMutation.mutate(cancelTarget, {
      onSuccess: () => {
        toast({ title: "Subscription cancelled" });
        setCancelTarget(null);
      },
      onError: () => setCancelTarget(null),
    });
  };

  const [date, setDate] = useState<Date | undefined>(new Date());

  return (
    <Layout>
      <div className="space-y-8">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-display font-bold">Subscriptions</h1>
            <p className="text-muted-foreground">Manage your recurring payments.</p>
          </div>
          <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
            <DialogTrigger asChild>
              <Button className="rounded-xl shadow-lg  bg-primary">
                <Plus className="w-4 h-4 mr-2" />
                Add New
              </Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-[425px]">
              <DialogHeader>
                <DialogTitle>Add Subscription</DialogTitle>
                <DialogDescription>
                  Track a recurring payment. We'll deduct it automatically.
                </DialogDescription>
              </DialogHeader>
              <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4 mt-4">
                <div className="space-y-2">
                  <Label>Name</Label>
                  <Input {...form.register("name")} placeholder="Netflix, Spotify, etc." />
                </div>
                <div className="space-y-2">
                  <Label>Amount</Label>
                  {/*
                    The shared amount field — see components/CurrencyInput.tsx.

                    Driven through `watch`/`setValue` rather than `register`, because
                    `CurrencyInput` owns a clean string and hands it back directly instead of
                    emitting a DOM change event. `shouldValidate` keeps the zod resolver firing
                    on every keystroke exactly as `register` did, so the submit button's
                    error state is unchanged.

                    A recurring amount is the worst one to mistype: the mistake repeats every
                    month without anyone re-reading it, which is why this field in particular
                    should not have been the one showing an ungrouped `20000`.
                  */}
                  <CurrencyInput
                    placeholder="0.00"
                    value={String(form.watch("amount") ?? "")}
                    onChangeValue={(v) =>
                      form.setValue("amount", v, { shouldValidate: true, shouldDirty: true })
                    }
                    data-testid="input-subscription-amount"
                  />
                </div>
                <div className="space-y-2">
                  <Label>Frequency</Label>
                  <Select 
                    onValueChange={(val) => form.setValue("frequency", val)} 
                    defaultValue="monthly"
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select frequency" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="weekly">Weekly</SelectItem>
                      <SelectItem value="monthly">Monthly</SelectItem>
                      <SelectItem value="yearly">Yearly</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2 flex flex-col">
                  <Label>Next Payment Date</Label>
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button
                        variant={"outline"}
                        className={cn(
                          "w-full pl-3 text-left font-normal",
                          !date && "text-muted-foreground"
                        )}
                      >
                        {date ? format(date, "PPP") : <span>Pick a date</span>}
                        <CalendarIcon className="ml-auto h-4 w-4 opacity-50" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-auto p-0" align="start">
                      <Calendar
                        mode="single"
                        selected={date}
                        onSelect={(d) => {
                          setDate(d);
                          if(d) form.setValue("nextPaymentDate", d);
                        }}
                        disabled={(date) => date < new Date()}
                        initialFocus
                      />
                    </PopoverContent>
                  </Popover>
                </div>
                <Button type="submit" className="w-full" disabled={createMutation.isPending}>
                  {createMutation.isPending ? "Creating..." : "Create Subscription"}
                </Button>
              </form>
            </DialogContent>
          </Dialog>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {isLoading ? (
             [1, 2, 3].map(i => <Skeleton key={i} className="h-48 w-full rounded-2xl" />)
          ) : subscriptions?.length === 0 ? (
            <div className="col-span-full py-12 text-center text-muted-foreground bg-card rounded-2xl border border-dashed border-border">
              <Zap className="w-12 h-12 mx-auto mb-4 opacity-20" />
              <p>No active subscriptions</p>
            </div>
          ) : (
            subscriptions?.map((sub) => (
              <Card key={sub.id} className="group hover:shadow-lg transition-all border-border/50 relative overflow-hidden">
                <div className="absolute top-0 left-0 w-1 h-full bg-primary" />
                <CardHeader className="pb-2">
                  <div className="flex justify-between items-start">
                    <div>
                      <CardTitle className="text-xl font-display">{sub.name}</CardTitle>
                      <CardDescription className="capitalize mt-1">
                        {sub.frequency} • {sub.isActive ? (
                          <span className="text-success font-medium">Active</span>
                        ) : (
                          <span className="text-muted-foreground font-medium">Cancelled</span>
                        )}
                      </CardDescription>
                    </div>
                    <div className={`w-10 h-10 rounded-full flex items-center justify-center ${sub.isActive ? "bg-accent/10 text-accent" : "bg-muted text-muted-foreground"}`}>
                      <Zap className="w-5 h-5" />
                    </div>
                  </div>
                </CardHeader>
                <CardContent>
                  <div className="mt-4 flex items-end justify-between">
                    <div>
                      <p className="text-3xl font-bold tracking-tight">₦{Number(sub.amount).toLocaleString()}</p>
                      <p className="text-xs text-muted-foreground mt-2 flex items-center gap-1">
                        <AlertCircle className="w-3 h-3" />
                        Next: {formatDate(sub.nextPaymentDate, "MMM d, yyyy")}
                      </p>
                    </div>
                    <Button 
                      variant="ghost" 
                      size="icon" 
                      className="text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                      onClick={() => setCancelTarget(sub.id)}
                    >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ))
          )}
        </div>
      </div>

      <ConfirmDialog
        open={cancelTarget !== null}
        onOpenChange={(o) => !o && setCancelTarget(null)}
        title="Cancel this subscription?"
        description="No further payments will be taken. Any payment already in progress will still complete."
        confirmLabel="Cancel subscription"
        cancelLabel="Keep it"
        tone="destructive"
        pending={cancelMutation.isPending}
        onConfirm={confirmCancel}
      />
    </Layout>
  );
}
