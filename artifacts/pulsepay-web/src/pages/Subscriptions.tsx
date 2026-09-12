import { useState } from "react";
import { Layout } from "@/components/Layout";
import { useSubscriptions, useCancelSubscription } from "@/hooks/use-wallet";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDate } from "@/lib/formatDate";
import { formatNaira } from "@/lib/format";
import { subscriptionChargeDisplay } from "@/lib/subscriptionCharge";
import { Trash2, Zap, AlertCircle } from "lucide-react";
import { ConfirmDialog } from "@/components/ds/ConfirmDialog";


export default function Subscriptions() {
  const { data: subscriptions, isLoading } = useSubscriptions();
  const cancelMutation = useCancelSubscription() as any;
  const { toast } = useToast();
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


  return (
    <Layout>
      <div className="space-y-8">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-display font-bold">Subscriptions</h1>
            <p className="text-muted-foreground">Manage your recurring payments.</p>
            {/*
              Says where they are created, because the "Add New" button is gone from this header.
              A missing button with no explanation reads as a broken page — and the explanation is
              a real one: a recurring bill needs the provider, package and account-number flow the
              bill screens have, which this app does not have a counterpart for yet.
            */}
            <p className="text-sm text-muted-foreground mt-1">
              Set one up in the PulsePay app — switch on auto-renew when you pay for airtime, data,
              cable TV or electricity. You can pause or cancel any of them here.
            </p>
          </div>
          {/*
            ── NO CREATE FORM HERE ANY MORE ──────────────────────────────────────
            There was one, and every subscription it made was unpayable.

            It collected a free-text name ("Netflix, Spotify, etc."), an amount, a frequency and a
            date, and it posted no biller fields at all. A subscription with no biller is charged by
            the engine with `toWalletId: null` and vends nothing — PulsePay cannot pay Netflix, and
            does not pay anybody's landlord. So the form debited the customer on a schedule and
            bought nothing with the money. `billerKind` is now required by the shared contract,
            which this form could not satisfy.

            Creating a recurring bill needs the flow the bill screens already have: provider,
            package, account number, then the schedule. Those screens exist on mobile and carry the
            live catalogue, the authoritative price, the meter and smartcard name lookups and the
            PIN step-up. They have no counterpart here yet, so web is honest about that rather than
            offering a button that 400s.

            This page keeps what it can do correctly: list them, and stop them.
          */}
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
            subscriptions?.map((sub) => {
              const charge = subscriptionChargeDisplay(sub, formatNaira);
              return (
              <Card key={sub.id} className="group hover:shadow-lg transition-all border-border/50 relative overflow-hidden">
                <div className="absolute top-0 left-0 w-1 h-full bg-primary" />
                <CardHeader className="pb-2">
                  <div className="flex justify-between items-start">
                    <div>
                      {/*
                        `displayTitle` is the server's read-time cleaning of `name` — a cable row
                        reached here as "DStv DStv Padi". Sent only when it differs from `name`, so
                        the fallback is the normal path and a rolled-back server still renders.
                        See subscriptions/displaySerialiser.ts.
                      */}
                      <CardTitle className="text-xl font-display">
                        {sub.displayTitle || sub.name}
                      </CardTitle>
                      {sub.displayTarget && (
                        <CardDescription className="mt-1">{sub.displayTarget}</CardDescription>
                      )}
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
                      {/*
                        ── THE CHARGE, NOT THE STORED PACKAGE PRICE ──────────────────
                        This rendered `sub.amount` — ₦4,400.00 — while the billing history for the
                        same subscription read ₦4,600.00. Both were real: the stored amount is the
                        PACKAGE price and the charge adds the convenience fee.

                        The two are deliberately not reconciled into one figure — that would either
                        hide a fee the customer paid or misstate what the package costs. Each is
                        named instead: the total leads and the caption states the breakdown.

                        Falls back to exactly the previous rendering when the server sends no fee
                        fields (an older server, or no fee), with no caption rather than an empty
                        one. See `lib/subscriptionCharge.ts`.
                      */}
                      <p className="text-3xl font-bold tracking-tight">{charge.headline}</p>
                      {charge.caption && (
                        <p className="text-xs text-muted-foreground mt-1">{charge.caption}</p>
                      )}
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
              );
            })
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
