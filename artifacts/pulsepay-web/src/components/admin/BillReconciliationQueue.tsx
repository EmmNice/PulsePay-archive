import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { AlertTriangle, Clock, Inbox, ShieldAlert } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";

export interface AwaitingRow {
  transactionId: number;
  type: string;
  provider: string | null;
  providerReference: string | null;
  amount: string;
  status: string;
  providerStatus: string | null;
  reconciliationStatus: string | null;
  reconciliationNote: string | null;
  lastRequeryAt: string | null;
  requeryAttempts: number;
  createdAt: string | null;
}

export interface ExceptionRow {
  kind: string;
  transactionId: number;
  ledgerStatus: string;
  providerStatus: string | null;
  provider: string | null;
  providerReference: string | null;
  amount: string;
  createdAt: string | null;
  detail: string;
}

export interface BillReconciliationPayload {
  awaitingReconciliation: { count: number; rows: AwaitingRow[] };
  exceptions: { counts: Record<string, number>; rows: ExceptionRow[] };
  coverage: { note: string };
}

export const EXCEPTION_LABELS: Record<string, { title: string; who: string }> = {
  PROVIDER_SUCCESS_LEDGER_UNKNOWN: {
    title: "Provider delivered, we have not recorded it",
    who: "Nobody is out of pocket yet, but the customer is being shown a pending payment for a service they already have.",
  },
  PROVIDER_FAILED_LEDGER_SUCCESS: {
    title: "Provider failed, we recorded success",
    who: "The customer may be owed a refund.",
  },
  FLOAT_DEBITED_CUSTOMER_REFUNDED: {
    title: "Our float paid and the customer was refunded",
    who: "PulsePay is out of pocket.",
  },
  REFUNDED_BUT_PROVIDER_DELIVERED: {
    title: "We refunded something the provider delivered",
    who: "PulsePay is out of pocket; the customer has both the service and their money.",
  },
  DUPLICATE_PROVIDER_VEND: {
    title: "The same payment vended twice",
    who: "PulsePay paid twice for one payment.",
  },
};

export function labelFor(kind: string): { title: string; who: string } {
  return (
    EXCEPTION_LABELS[kind] ?? {
      title: kind.replace(/_/g, " ").toLowerCase(),
      who: "Check the detail below.",
    }
  );
}

const wat = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-NG", { timeZone: "Africa/Lagos" }) : "—";

export function BillReconciliationQueue({ active }: { active: boolean }) {
  const { data, isLoading, error } = useQuery<BillReconciliationPayload>({
    queryKey: ["/api/admin/diag/bill-reconciliation"],
    queryFn: async () => (await apiRequest("GET", `/api/admin/diag/bill-reconciliation`)).json(),
    enabled: active,
    staleTime: 30 * 1000,
    refetchInterval: active ? 60_000 : false,
  });

  if (isLoading) {
    return (
      <div className="space-y-3" data-testid="bill-recon-loading">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div
        className="rounded-xl border border-destructive/40 bg-destructive/5 p-4"
        data-testid="bill-recon-error"
      >
        <p className="text-sm font-semibold">Could not read bill reconciliation state.</p>
        {}
        <p className="text-xs text-muted-foreground mt-1">
          This is a failed read, not an all-clear. Do not treat it as "nothing outstanding".
        </p>
      </div>
    );
  }

  const awaiting = data.awaitingReconciliation;
  const exceptions = data.exceptions;

  return (
    <div className="space-y-4" data-testid="bill-reconciliation-queue">
      {}
      <section
        className="rounded-xl border border-border/60 bg-card p-4 space-y-3"
        data-testid="bill-recon-awaiting"
      >
        <div className="flex items-start gap-2">
          <Clock className="w-4 h-4 mt-0.5 shrink-0 text-warning" />
          <div>
            <h3 className="text-sm font-bold">
              Awaiting reconciliation
              {awaiting.count > 0 && (
                <span className="ml-2 text-xs font-semibold text-warning">
                  {awaiting.count}
                </span>
              )}
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              The provider never gave a definitive result, so these were not settled automatically.
              The service may still have been delivered — confirm with the provider before refunding.
            </p>
          </div>
        </div>

        {awaiting.rows.length === 0 ? (
          <p className="text-sm text-muted-foreground flex items-center gap-2">
            <Inbox className="w-4 h-4" /> Nothing is waiting. Every bill has a definitive outcome.
          </p>
        ) : (
          <ul className="space-y-2">
            {awaiting.rows.map((r) => (
              <li
                key={r.transactionId}
                className="rounded-lg border border-warning/40 bg-warning/5 p-3"
                data-testid={`bill-recon-awaiting-${r.transactionId}`}
              >
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="text-sm font-semibold">#{r.transactionId}</span>
                  <span className="text-sm">₦{r.amount}</span>
                  <span className="text-xs text-muted-foreground">{r.type}</span>
                  <span className="text-xs text-muted-foreground">
                    via {r.provider ?? "unknown provider"}
                  </span>
                </div>
                {r.reconciliationNote && (
                  <p className="text-xs break-words mt-1">{r.reconciliationNote}</p>
                )}
                <p className="text-caption text-muted-foreground mt-1 break-all">
                  Provider reference {r.providerReference ?? "—"} · provider says{" "}
                  {r.providerStatus ?? "nothing yet"} · our status {r.status}
                </p>
                {}
                <p className="text-caption text-muted-foreground">
                  Started {wat(r.createdAt)} · {r.requeryAttempts} requer
                  {r.requeryAttempts === 1 ? "y" : "ies"} · last asked {wat(r.lastRequeryAt)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      {}
      <section
        className="rounded-xl border border-border/60 bg-card p-4 space-y-3"
        data-testid="bill-recon-exceptions"
      >
        <div className="flex items-start gap-2">
          <ShieldAlert className="w-4 h-4 mt-0.5 shrink-0 text-destructive" />
          <div>
            <h3 className="text-sm font-bold">
              Our records and the provider's disagree
              {(exceptions.counts.TOTAL ?? 0) > 0 && (
                <span className="ml-2 text-xs font-semibold text-destructive">
                  {exceptions.counts.TOTAL}
                </span>
              )}
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Money is already in the wrong place on these. Each entry says which way.
            </p>
          </div>
        </div>

        {exceptions.rows.length === 0 ? (
          <p className="text-sm text-muted-foreground flex items-center gap-2">
            <Inbox className="w-4 h-4" /> No disagreements found.
          </p>
        ) : (
          <ul className="space-y-2">
            {exceptions.rows.map((e, i) => {
              const { title, who } = labelFor(e.kind);
              return (
                <li
                  key={`${e.kind}-${e.transactionId}-${i}`}
                  className="rounded-lg border border-destructive/40 bg-destructive/5 p-3"
                  data-testid={`bill-recon-exception-${e.transactionId}`}
                >
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span className="text-sm font-semibold">{title}</span>
                    <span className="text-xs text-muted-foreground">
                      #{e.transactionId} · ₦{e.amount}
                    </span>
                  </div>
                  <p className="text-xs font-medium mt-1">{who}</p>
                  <p className="text-xs text-muted-foreground break-words mt-1">{e.detail}</p>
                  <p className="text-caption text-muted-foreground mt-1 break-all">
                    {e.provider ?? "unknown provider"} · reference {e.providerReference ?? "—"} ·{" "}
                    {wat(e.createdAt)}
                  </p>
                </li>
              );
            })}
          </ul>
        )}

        {}
        <div className="pt-3 border-t border-border/60 flex items-start gap-2">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-muted-foreground" />
          <p className="text-caption text-muted-foreground">{data.coverage.note}</p>
        </div>
      </section>

      <p className="text-caption text-muted-foreground">
        This screen reports only — nothing here moves money, changes a status or calls a provider.
        Correcting a discrepancy goes through the dual-controlled balance adjustment, which needs a
        second approver.
      </p>
    </div>
  );
}

export default BillReconciliationQueue;
