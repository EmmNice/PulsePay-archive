/**
 * Inbound bank funding: what 9PSB says landed, versus what our ledger shows.
 *
 * ## Why this screen exists
 *
 * Until now, every naira entering PulsePay by bank transfer depended on ONE inbound webhook. If that
 * delivery was lost, rejected, or failed after 9PSB exhausted its ten retries, the money sat in the
 * customer's 9PSB wallet, absent from our ledger, and **nobody could find out** — there was no sweep,
 * no report and no alert for inbound funding.
 *
 * This asks 9PSB's own authoritative list (`POST /api/v1/wallet_transactions`) for every active
 * account and shows the credits we cannot account for. Each row is a customer whose money is at the
 * bank and not in their balance.
 *
 * ## It has no action button, deliberately
 *
 * `CardWithdrawalReviewQueue` has "Reconcile now" because that reconciler can settle — it asks the
 * issuer and applies the answer through the same crediting function the webhook uses, so a duplicate
 * is impossible.
 *
 * This one cannot yet. Crediting from a `wallet_transactions` entry is only safe once we know which key
 * on that entry carries the same session reference the webhook path builds its idempotency marker
 * from (`psb_ref:<ref>`, protected by a partial unique index). Every sandbox account currently returns
 * an empty list, so that key is an inference. A button that credited on an inference would be the
 * defect this whole exercise exists to prevent — so the screen reports, and a human decides.
 */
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
    /*
     * Not on an interval. Each run costs one provider call per active account, and the server already
     * sweeps hourly and alarms on its own — this screen is for looking, not for polling.
     */
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  if (isLoading) {
    return <Skeleton className="h-24 w-full" data-testid="inbound-recon-loading" />;
  }

  if (error || !data) {
    return (
      <div
        className="rounded-xl border border-red-500/40 bg-red-500/5 p-4"
        data-testid="inbound-recon-error"
      >
        <p className="text-sm font-semibold">Could not compare 9PSB's ledger with ours.</p>
        {/*
          Said out loud for the same reason the other two queues say it: a failed read is not an
          all-clear, and an operator who reads a blank screen as "nothing outstanding" stops looking.
        */}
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
              <AlertTriangle className="h-4 w-4 text-amber-500" />
            ) : (
              <CheckCircle2 className="h-4 w-4 text-emerald-500" />
            )}
            Inbound funding 9PSB reports and we cannot account for
            <span
              className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-semibold text-amber-600"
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
              className="rounded-lg border border-amber-500/40 p-3 text-xs space-y-1"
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
                    {/*
                      The honest version of "we cannot tell". Matching this by amount is how one credit
                      becomes two, so it is reported rather than guessed at.
                    */}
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
          {/*
            Kept separate from the findings. An unreachable provider is not evidence that nothing
            landed, and folding these into "0 unaccounted" would turn an outage into an all-clear.
          */}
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
  const colour = tone === "good" ? "text-emerald-600" : tone === "warn" ? "text-amber-600" : "";
  return (
    <div className="rounded-md border p-2">
      <p className="text-muted-foreground">{label}</p>
      <p className={`text-base font-semibold ${colour}`}>{value}</p>
    </div>
  );
}
