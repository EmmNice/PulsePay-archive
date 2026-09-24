import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { AlertTriangle, Inbox, RefreshCw, Search, UserSearch } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";

export interface WithdrawalReviewRow {
  id: number;
  cardId: string;
  userId: string;
  provider: string | null;
  amount: string;
  currency: string;
  netNgn: string;
  providerTransactionId: string | null;
  providerAuthReference: string | null;
  failureReason: string | null;
  createdAt: string | null;
}

export interface WithdrawalReviewPayload {
  count: number;
  unmatchable: number;
  withdrawals: WithdrawalReviewRow[];
}

export interface ReconcileOutcome {
  examined: number;
  confirmed: number;
  released: number;
  stillPending: number;
  unmatchable: number;
  notFound: number;
  errors: number;
}

const wat = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-NG", { timeZone: "Africa/Lagos" }) : "—";

function ageOf(iso: string | null): string {
  if (!iso) return "unknown age";
  const ms = Date.now() - new Date(iso).getTime();
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 1) return "under an hour";
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return `${Math.floor(hours / 24)} days`;
}

export function CardWithdrawalReviewQueue({ active }: { active: boolean }) {
  const queryClient = useQueryClient();
  const [outcome, setOutcome] = useState<ReconcileOutcome | null>(null);

  const { data, isLoading, error } = useQuery<WithdrawalReviewPayload>({
    queryKey: ["/api/admin/card-withdrawals/needs-review"],
    queryFn: async () =>
      (await apiRequest("GET", "/api/admin/card-withdrawals/needs-review")).json(),
    enabled: active,
    staleTime: 30 * 1000,
    refetchInterval: active ? 60_000 : false,
  });

  const reconcile = useMutation<ReconcileOutcome>({
    mutationFn: async () =>
      (await apiRequest("POST", "/api/admin/card-withdrawals/reconcile")).json(),
    onSuccess: (res) => {
      setOutcome(res);
      void queryClient.invalidateQueries({
        queryKey: ["/api/admin/card-withdrawals/needs-review"],
      });
    },
  });

  if (isLoading) {
    return (
      <div className="space-y-3" data-testid="withdrawal-review-loading">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div
        className="rounded-xl border border-destructive/40 bg-destructive/5 p-4"
        data-testid="withdrawal-review-error"
      >
        <p className="text-sm font-semibold">Could not read the withdrawal review queue.</p>
        {}
        <p className="text-xs text-muted-foreground mt-1">
          This is a failed read, not an all-clear. Do not treat it as "nothing outstanding".
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="withdrawal-review-queue">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-warning" />
            Card withdrawals needing review
            <span
              className="rounded-full bg-warning/15 px-2 py-0.5 text-xs font-semibold text-warning"
              data-testid="withdrawal-review-count"
            >
              {data.count}
            </span>
          </h3>
          <p className="text-xs text-muted-foreground mt-1 max-w-2xl">
            The card was debited and the wallet was never credited. The hold is deliberately kept —
            silence from the provider is not evidence the money did not move — so each row is a
            customer whose money is currently in neither place.
          </p>
        </div>

        <Button
          size="sm"
          variant="outline"
          onClick={() => reconcile.mutate()}
          disabled={reconcile.isPending}
          data-testid="withdrawal-reconcile-now"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 mr-2 ${reconcile.isPending ? "animate-spin" : ""}`}
          />
          {reconcile.isPending ? "Asking the provider…" : "Reconcile now"}
        </Button>
      </div>

      {}
      {outcome ? (
        <div
          className="rounded-lg border bg-muted/30 p-3 text-xs grid grid-cols-2 sm:grid-cols-4 gap-2"
          data-testid="withdrawal-reconcile-outcome"
        >
          <span>Examined: <strong>{outcome.examined}</strong></span>
          <span className="text-success">Credited: <strong>{outcome.confirmed}</strong></span>
          <span>Hold released: <strong>{outcome.released}</strong></span>
          <span>Still pending: <strong>{outcome.stillPending}</strong></span>
          <span>Not in ledger: <strong>{outcome.notFound}</strong></span>
          <span>Needs a person: <strong>{outcome.unmatchable}</strong></span>
          <span className={outcome.errors > 0 ? "text-destructive" : ""}>
            Could not ask: <strong>{outcome.errors}</strong>
          </span>
        </div>
      ) : null}

      {reconcile.isError ? (
        <p className="text-xs text-destructive" data-testid="withdrawal-reconcile-error">
          The reconciliation request failed. Nothing was changed.
        </p>
      ) : null}

      {data.unmatchable > 0 ? (
        <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 flex gap-2">
          <UserSearch className="h-4 w-4 text-warning shrink-0 mt-0.5" />
          <p className="text-xs">
            <strong>{data.unmatchable}</strong> of these have no provider transaction id, so
            reconciliation can never resolve them automatically — matching a debit by amount could
            credit a customer for card spend. These need the provider's records and a person.
          </p>
        </div>
      ) : null}

      {data.count === 0 ? (
        <div
          className="rounded-xl border bg-muted/20 p-6 text-center"
          data-testid="withdrawal-review-empty"
        >
          <Inbox className="h-5 w-5 mx-auto text-muted-foreground" />
          <p className="text-sm font-medium mt-2">Nothing awaiting review</p>
          <p className="text-xs text-muted-foreground mt-1">
            Every card withdrawal has either been credited or had its hold released.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {data.withdrawals.map((w) => (
            <div
              key={w.id}
              className="rounded-lg border p-3 text-xs space-y-1"
              data-testid={`withdrawal-review-row-${w.id}`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-semibold">
                  {w.currency} {w.amount} → ₦{w.netNgn}
                </span>
                <span className="text-muted-foreground">
                  stuck for {ageOf(w.createdAt)} · {wat(w.createdAt)}
                </span>
              </div>
              <div className="text-muted-foreground grid sm:grid-cols-2 gap-x-4">
                <span>Withdrawal #{w.id} · card {w.cardId}</span>
                <span>Customer {w.userId}</span>
                <span>Provider {w.provider ?? "—"}</span>
                <span>
                  Provider txn{" "}
                  {w.providerTransactionId ?? (
                    <em className="text-warning">none recorded — needs a person</em>
                  )}
                </span>
              </div>
              {w.failureReason ? (
                <p className="text-muted-foreground">{w.failureReason}</p>
              ) : null}
              <IssuerView withdrawalId={w.id} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface IssuerLedgerEntry {
  id: string | null;
  category: string | null;
  status: string | null;
  amount: number | null;
  date: string | null;
  verdict: "match" | "candidate" | "rejected";
  reasons: string[];
}

export interface IssuerViewPayload {
  withdrawal: { id: number; status: string; amount: string; currency: string; netNgn: string };
  card: {
    unresolvedCount: number;
    heldTotal: string;
    unresolved: Array<{ id: number; status: string; amount: string; currency: string }>;
  };
  issuer: { reachable: boolean; error: string | null; entryCount: number; entries: IssuerLedgerEntry[] };
  verdict: {
    matched?: boolean;
    matchedBy?: string | null;
    ambiguous?: boolean;
    issuerStatus?: string | null;
    nextAction?: string;
    reason?: string;
  };
}

function IssuerView({ withdrawalId }: { withdrawalId: number }) {
  const [open, setOpen] = useState(false);

  const { data, isLoading, error } = useQuery<IssuerViewPayload>({
    queryKey: [`/api/admin/card-withdrawals/${withdrawalId}/issuer-view`],
    queryFn: async () =>
      (await apiRequest("GET", `/api/admin/card-withdrawals/${withdrawalId}/issuer-view`)).json(),
    enabled: open,
    staleTime: 30 * 1000,
  });

  if (!open) {
    return (
      <Button
        size="sm"
        variant="ghost"
        className="h-7 px-2 text-xs"
        onClick={() => setOpen(true)}
        data-testid={`issuer-view-open-${withdrawalId}`}
      >
        <Search className="h-3 w-3 mr-1.5" />
        Ask the provider what happened
      </Button>
    );
  }

  if (isLoading) return <Skeleton className="h-16 w-full" data-testid={`issuer-view-loading-${withdrawalId}`} />;

  if (error || !data) {
    return (
      <p className="text-destructive" data-testid={`issuer-view-error-${withdrawalId}`}>
        Could not read the provider's answer. This is a failed read, not an all-clear.
      </p>
    );
  }

  return (
    <div className="mt-2 rounded-md border bg-muted/20 p-2 space-y-2" data-testid={`issuer-view-${withdrawalId}`}>
      {}
      <p className="font-semibold" data-testid={`issuer-view-next-${withdrawalId}`}>
        {data.issuer.reachable
          ? (data.verdict.nextAction ?? "—")
          : `The provider could not be reached${data.issuer.error ? `: ${data.issuer.error}` : ""}`}
      </p>

      {}
      {data.card.unresolvedCount > 1 ? (
        <p className="text-warning" data-testid={`issuer-view-held-${withdrawalId}`}>
          This card has {data.card.unresolvedCount} unresolved withdrawals holding{" "}
          {data.withdrawal.currency} {data.card.heldTotal} between them (#
          {data.card.unresolved.map((u) => u.id).join(", #")}). That total — not a single withdrawal —
          is what the customer is missing from the card.
        </p>
      ) : null}

      {data.issuer.reachable ? (
        data.issuer.entryCount === 0 ? (
          <p className="text-muted-foreground">
            The provider's ledger for this card is empty, so it has no record of this movement.
          </p>
        ) : (
          <ul className="space-y-1">
            {data.issuer.entries.map((e, i) => (
              <li
                key={e.id ?? i}
                className={
                  e.verdict === "match"
                    ? "text-success"
                    : e.verdict === "candidate"
                      ? "text-warning"
                      : "text-muted-foreground"
                }
                data-testid={`issuer-entry-${withdrawalId}-${i}`}
              >
                <span className="font-medium">
                  {e.verdict === "match" ? "✓ settles this" : e.verdict === "candidate" ? "? could be this" : "· not this"}
                </span>{" "}
                — {e.category ?? "no category"} · {e.status ?? "no status"} · {e.amount ?? "?"} ·{" "}
                {e.id ?? "no id"}
                {}
                {e.reasons.length ? <span> — {e.reasons.join("; ")}</span> : null}
              </li>
            ))}
          </ul>
        )
      ) : null}
    </div>
  );
}
