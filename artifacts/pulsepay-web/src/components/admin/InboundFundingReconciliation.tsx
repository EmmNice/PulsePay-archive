import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, RefreshCw } from "lucide-react";

import { apiRequest } from "@/lib/queryClient";
import { Skeleton } from "@/components/ui/skeleton";

export interface UnaccountedCredit {
  accountNumber: string;
  userId: string;
  providerRef: string | null;
  amount: number | null;
  expectedNoteTag: string | null;
  reason: "no_ledger_row" | "no_identifiable_reference";
  raw: unknown;
}

export interface InboundReconcileOutcome {
  accountsExamined: number;
  entriesExamined: number;
  creditEntries: number;
  matched: number;
  unaccounted: UnaccountedCredit[];
  errors: Array<{ accountNumber: string; error: string }>;
}

export function InboundFundingReconciliation({ active }: { active: boolean }) {
  const { data, isLoading, error, refetch, isFetching } = useQuery<InboundReconcileOutcome>({
    queryKey: ["/api/admin/inbound-funding/reconcile"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/inbound-funding/reconcile")).json(),
    enabled: active,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  if (isLoading) {
    return <Skeleton className="h-24 w-full" data-testid="inbound-recon-loading" />;
  }

  if (error || !data) {
    return (
      <div
        className="rounded-xl border border-destructive/40 bg-destructive/5 p-4"
        data-testid="inbound-recon-error"
      >
        <p className="text-sm font-semibold">Could not compare 9PSB's ledger with ours.</p>
        {}
        <p className="text-xs text-muted-foreground mt-1">
          This is a failed read, not an all-clear. Do not treat it as "no missing credits".
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="inbound-recon">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold flex items-center gap-2">
            {data.unaccounted.length > 0 ? (
              <AlertTriangle className="h-4 w-4 text-warning" />
            ) : (
              <CheckCircle2 className="h-4 w-4 text-success" />
            )}
            Inbound funding 9PSB reports and we cannot account for
            <span
              className="rounded-full bg-warning/15 px-2 py-0.5 text-xs font-semibold text-warning"
              data-testid="inbound-recon-count"
            >
              {data.unaccounted.length}
            </span>
          </h3>
          <p className="text-xs text-muted-foreground mt-1 max-w-2xl">
            Every row is a customer whose money is at the bank and not in their PulsePay balance.
            Inbound funding used to depend on a single webhook with no safety net — this is the check
            that was missing. Nothing on this screen moves money.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void refetch()}
          disabled={isFetching}
          className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs font-medium disabled:opacity-50"
          data-testid="inbound-recon-refresh"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />
          {isFetching ? "Asking 9PSB…" : "Check again"}
        </button>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs" data-testid="inbound-recon-counters">
        <Counter label="Accounts checked" value={data.accountsExamined} />
        <Counter label="Credits at 9PSB" value={data.creditEntries} />
        <Counter label="Matched in our ledger" value={data.matched} tone="good" />
        <Counter label="Could not read" value={data.errors.length} tone={data.errors.length ? "warn" : undefined} />
      </div>

      {data.unaccounted.length === 0 ? (
        <div className="rounded-xl border bg-muted/20 p-6 text-center" data-testid="inbound-recon-empty">
          <p className="text-sm font-medium">Every credit 9PSB reports is in our ledger</p>
          <p className="text-xs text-muted-foreground mt-1">
            Checked {data.accountsExamined} active account{data.accountsExamined === 1 ? "" : "s"}.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {data.unaccounted.map((u, i) => (
            <div
              key={`${u.accountNumber}-${u.providerRef ?? i}`}
              className="rounded-lg border border-warning/40 p-3 text-xs space-y-1"
              data-testid={`inbound-recon-row-${i}`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-semibold">
                  {u.amount != null ? `₦${u.amount.toLocaleString()}` : "amount unreadable"} into{" "}
                  {u.accountNumber}
                </span>
                <span className="text-muted-foreground">customer {u.userId}</span>
              </div>
              <p className="text-muted-foreground">
                {u.reason === "no_ledger_row" ? (
                  <>
                    9PSB reference <code>{u.providerRef}</code> has no matching ledger row. We looked
                    for <code>{u.expectedNoteTag}</code>.
                  </>
                ) : (
                  <>
                    {}
                    9PSB gave no reference we can identify on this entry, so it cannot be matched
                    safely. A person has to reconcile this one against 9PSB directly.
                  </>
                )}
              </p>
            </div>
          ))}
        </div>
      )}

      {data.errors.length > 0 ? (
        <div className="rounded-lg border p-3 text-xs" data-testid="inbound-recon-errors">
          <p className="font-medium">Accounts we could not read</p>
          {}
          <ul className="text-muted-foreground mt-1 space-y-0.5">
            {data.errors.map((e) => (
              <li key={e.accountNumber}>
                {e.accountNumber} — {e.error}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function Counter({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone?: "good" | "warn";
}) {
  const colour = tone === "good" ? "text-success" : tone === "warn" ? "text-warning" : "";
  return (
    <div className="rounded-md border p-2">
      <p className="text-muted-foreground">{label}</p>
      <p className={`text-base font-semibold ${colour}`}>{value}</p>
    </div>
  );
}
