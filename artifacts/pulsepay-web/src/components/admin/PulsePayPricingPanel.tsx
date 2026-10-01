import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";

import { apiRequest, queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";

/*
 * PulsePay-to-PulsePay pricing — its own transfer type, priced apart from bank transfers.
 *
 * Writes four existing-style controls through PATCH /api/admin/controls/:key (super admin,
 * audit-logged, validated on the server). The server applies them on the very next transfer; no
 * release or app update is needed. Bank-transfer brackets, below on this tab, are not affected.
 */
export const P2P_KEYS = {
  mode: "p2p_pricing_mode",
  allowance: "p2p_free_daily_allowance",
  fee: "p2p_fee_after_allowance",
  reset: "p2p_allowance_reset",
} as const;

interface PulsePayPricing {
  mode: "free" | "allowance";
  freePerDay: number;
  feeAfterAllowance: number;
  reset: "lagos_day" | "rolling_24h";
  effectivelyFree: boolean;
  status: string;
}

export default function PulsePayPricingPanel({ canEdit }: { canEdit: boolean }) {
  const { toast } = useToast();
  const { data, isLoading, isError } = useQuery<PulsePayPricing>({
    queryKey: ["/api/admin/pricing/pulsepay"],
  });

  const [mode, setMode] = useState<"free" | "allowance">("free");
  const [allowance, setAllowance] = useState("5");
  const [fee, setFee] = useState("0");
  const [reset, setReset] = useState<"lagos_day" | "rolling_24h">("lagos_day");

  useEffect(() => {
    if (!data) return;
    setMode(data.mode);
    setAllowance(String(data.freePerDay));
    setFee(String(data.feeAfterAllowance));
    setReset(data.reset);
  }, [data]);

  const save = useMutation({
    mutationFn: async () => {
      // Settings first, the mode last, so switching to "allowance" never briefly applies old numbers.
      const writes: Array<[string, string]> = [
        [P2P_KEYS.allowance, allowance.trim()],
        [P2P_KEYS.fee, fee.trim()],
        [P2P_KEYS.reset, reset],
        [P2P_KEYS.mode, mode],
      ];
      for (const [key, value] of writes) {
        await apiRequest("PATCH", `/api/admin/controls/${key}`, { value });
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/pricing/pulsepay"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/controls"] });
      toast({ title: "PulsePay transfer pricing saved", description: "It applies to the next transfer." });
    },
    onError: (e: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/pricing/pulsepay"] });
      toast({ title: "Could not save", description: e?.message ?? "Please try again.", variant: "destructive" });
    },
  });

  if (isLoading) return <Skeleton className="h-48 w-full rounded-2xl" />;
  if (isError || !data) {
    return <Card className="p-5 text-sm text-destructive">Could not load PulsePay transfer pricing.</Card>;
  }

  const dirty =
    mode !== data.mode ||
    allowance.trim() !== String(data.freePerDay) ||
    fee.trim() !== String(data.feeAfterAllowance) ||
    reset !== data.reset;

  return (
    <Card className="overflow-hidden rounded-2xl" data-testid="admin-p2p-pricing">
      <div className="border-b border-border/60 p-5">
        <h3 className="font-bold">PulsePay-to-PulsePay transfers</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Its own price, separate from transfers to other banks. Changes apply to the next transfer — no app update needed.
        </p>
        <div
          className={`mt-3 rounded-xl border px-3 py-2 text-sm font-semibold ${
            data.effectivelyFree ? "border-success/30 bg-success-surface text-success" : "border-warning/30 bg-warning-surface text-warning"
          }`}
          data-testid="admin-p2p-status"
        >
          Currently: {data.status}
        </div>
      </div>

      <div className="space-y-4 p-5">
        <fieldset className="space-y-2" disabled={!canEdit}>
          <legend className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Rule</legend>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="p2p-mode" checked={mode === "free"} onChange={() => setMode("free")} data-testid="p2p-mode-free" />
            Unlimited and free
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="p2p-mode" checked={mode === "allowance"} onChange={() => setMode("allowance")} data-testid="p2p-mode-allowance" />
            Daily free allowance, then a fee
          </label>
        </fieldset>

        {mode === "allowance" && (
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-1">
              <span className="text-xs font-semibold text-muted-foreground">Free transfers per customer</span>
              <Input inputMode="numeric" value={allowance} onChange={(e) => setAllowance(e.target.value)} disabled={!canEdit} data-testid="p2p-allowance" />
              <span className="block text-micro text-muted-foreground">0 means every transfer is charged.</span>
            </label>
            <label className="space-y-1">
              <span className="text-xs font-semibold text-muted-foreground">Fee after the allowance (₦)</span>
              <Input inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} disabled={!canEdit} data-testid="p2p-fee" />
              <span className="block text-micro text-muted-foreground">Charged to the sender. ₦0 keeps it free.</span>
            </label>
            <label className="space-y-1">
              <span className="text-xs font-semibold text-muted-foreground">Allowance resets</span>
              <select
                className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                value={reset}
                onChange={(e) => setReset(e.target.value as "lagos_day" | "rolling_24h")}
                disabled={!canEdit}
                data-testid="p2p-reset"
              >
                <option value="lagos_day">At midnight, Lagos time</option>
                <option value="rolling_24h">Rolling 24 hours</option>
              </select>
            </label>
          </div>
        )}

        {canEdit ? (
          <Button onClick={() => save.mutate()} disabled={!dirty || save.isPending} data-testid="p2p-save">
            {save.isPending ? "Saving…" : "Save PulsePay pricing"}
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">Only a super admin can change pricing.</p>
        )}
      </div>
    </Card>
  );
}
