/**
 * Card withdrawals where the customer's money is in neither place.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The report this screen exists because of
 *
 * > "I try to withdraw from my card to my wallet and it didn't go through"
 *
 * $1.00 off a USD card. The card was debited, the app said the naira was on its way, and it never
 * arrived. The money was in neither place: gone from the card, absent from the wallet.
 *
 * ## Why nobody could have found it
 *
 * A card withdrawal is authorise-then-confirm, and confirmation arrived by exactly one route — an
 * inbound provider webhook. When that did not arrive, a 15-minute sweeper moved the row to
 * `NEEDS_REVIEW` after an hour and deliberately credited nothing, because silence from a provider is
 * not evidence that money did not move.
 *
 * That was the correct decision and it had no second half. `withdrawalsNeedingReview()` existed in
 * the server with a docblock calling it "withdrawals an operator needs to look at"; it had no route
 * and no caller outside a test. The sweeper's own comment said these rows "surface in the operator
 * queue". There was no operator queue. So the only path to resolution was somebody noticing,
 * unprompted, in the database.
 *
 * ## Unlike the bill reconciliation queue, this screen CAN act
 *
 * `BillReconciliationQueue` deliberately has no buttons, and the reasoning there is sound: the fault
 * it was built for was an automated process deciding, on no evidence, what a provider had done.
 *
 * This is the opposite situation. "Reconcile now" does not decide anything — it asks the provider's
 * own transaction ledger what happened and applies the answer through the same `confirmWithdrawal`
 * the webhook uses, with the same exactly-once claim, the same KYC balance cap and the same FX quote
 * locked at authorisation. It is a second way to LEARN the outcome, not a second way to pay it. That
 * is why it is safe to put behind a button, and why it is audited.
 *
 * It runs on a timer too. The button exists for the case that actually happened: an operator with a
 * customer on the phone should not have to wait fifteen minutes.
 *
 * ## The `unmatchable` count is the number that needs a human
 *
 * Reconciliation matches on the provider's transaction id, recorded at authorisation. It will never
 * fall back to matching by amount, because the transaction DTO carries no category — a withdrawal
 * and an ordinary purchase both arrive as a debit, so matching by amount could credit a customer for
 * money they spent at a merchant. Rows with no recorded id are therefore beyond automatic repair by
 * design, and they are counted separately so an operator can tell "still waiting on the provider"
 * from "only a person can answer this".
 */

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

/** How long this row has been unresolved, which is what makes it urgent rather than interesting. */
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
        className="rounded-xl border border-red-500/40 bg-red-500/5 p-4"
        data-testid="withdrawal-review-error"
      >
        <p className="text-sm font-semibold">Could not read the withdrawal review queue.</p>
        {/*
          Stated plainly, for the same reason the bill queue states it: a failed read is not an
          all-clear, and an operator who reads a blank screen as "nothing outstanding" stops looking —
          on a queue where every row is a customer whose money is missing.
        */}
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
            <AlertTriangle className="h-4 w-4 text-amber-500" />
            Card withdrawals needing review
            <span
              className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-semibold text-amber-600"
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

      {/*
        What the run actually did, itemised.

        "Reconciled successfully" would be useless here: the interesting outcomes are the ones that
        changed nothing, and an operator needs to know WHICH nothing. `stillPending` means wait,
        `notFound` means the transaction is not in the provider's recent ledger, `errors` means we
        could not ask — and only `unmatchable` means no amount of retrying will help.
      */}
      {outcome ? (
        <div
          className="rounded-lg border bg-muted/30 p-3 text-xs grid grid-cols-2 sm:grid-cols-4 gap-2"
          data-testid="withdrawal-reconcile-outcome"
        >
          <span>Examined: <strong>{outcome.examined}</strong></span>
          <span className="text-emerald-600">Credited: <strong>{outcome.confirmed}</strong></span>
          <span>Hold released: <strong>{outcome.released}</strong></span>
          <span>Still pending: <strong>{outcome.stillPending}</strong></span>
          <span>Not in ledger: <strong>{outcome.notFound}</strong></span>
          <span>Needs a person: <strong>{outcome.unmatchable}</strong></span>
          <span className={outcome.errors > 0 ? "text-red-600" : ""}>
            Could not ask: <strong>{outcome.errors}</strong>
          </span>
        </div>
      ) : null}

      {reconcile.isError ? (
        <p className="text-xs text-red-600" data-testid="withdrawal-reconcile-error">
          The reconciliation request failed. Nothing was changed.
        </p>
      ) : null}

      {data.unmatchable > 0 ? (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 flex gap-2">
          <UserSearch className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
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
                    <em className="text-amber-600">none recorded — needs a person</em>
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

/**
 * "Did the provider approve this withdrawal, or not?"
 *
 * ## Why a per-row control and not more columns
 *
 * The question this answers is the one that actually gets asked when money is missing, and until now
 * nothing in the console could answer it. The queue shows OUR row — amount, age, whether a provider
 * transaction id was recorded — which establishes that a withdrawal is stuck without saying why.
 * "Reconcile now" asks the provider but reports only counters, so a `notFound` or `unmatchable` told
 * an operator that reconciliation failed without showing what the provider actually returned.
 *
 * It is collapsed by default and fetched on demand because it costs a provider API call per row. A
 * queue that made one call per row on render would hammer the provider every 60 seconds on the
 * auto-refetch, for rows nobody is looking at.
 *
 * Read-only. It settles nothing — "Reconcile now" is what acts on the answer.
 */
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
      <p className="text-red-500" data-testid={`issuer-view-error-${withdrawalId}`}>
        Could not read the provider's answer. This is a failed read, not an all-clear.
      </p>
    );
  }

  return (
    <div className="mt-2 rounded-md border bg-muted/20 p-2 space-y-2" data-testid={`issuer-view-${withdrawalId}`}>
      {/*
        The verdict first, in the customer's terms, because it is what gets read out on a call.
        `nextAction` comes from the server so it corresponds exactly to the reconciler's own branches
        rather than being re-derived here from a status string.
      */}
      <p className="font-semibold" data-testid={`issuer-view-next-${withdrawalId}`}>
        {data.issuer.reachable
          ? (data.verdict.nextAction ?? "—")
          : `The provider could not be reached${data.issuer.error ? `: ${data.issuer.error}` : ""}`}
      </p>

      {/*
        The "$1 became $2" line. Two unresolved withdrawals on one card each hold their own dollars,
        and that is far more often the explanation for "it took double" than a provider double-charge.
      */}
      {data.card.unresolvedCount > 1 ? (
        <p className="text-amber-600" data-testid={`issuer-view-held-${withdrawalId}`}>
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
                    ? "text-emerald-600"
                    : e.verdict === "candidate"
                      ? "text-amber-600"
                      : "text-muted-foreground"
                }
                data-testid={`issuer-entry-${withdrawalId}-${i}`}
              >
                <span className="font-medium">
                  {e.verdict === "match" ? "✓ settles this" : e.verdict === "candidate" ? "? could be this" : "· not this"}
                </span>{" "}
                — {e.category ?? "no category"} · {e.status ?? "no status"} · {e.amount ?? "?"} ·{" "}
                {e.id ?? "no id"}
                {/*
                  Every reason, not just the first, so an operator does not fix one thing to discover
                  the next. These strings come from the same function the reconciler decides with.
                */}
                {e.reasons.length ? <span> — {e.reasons.join("; ")}</span> : null}
              </li>
            ))}
          </ul>
        )
      ) : null}
    </div>
  );
}
