/**
 * Bills whose money may be in the wrong place.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this screen had to exist before the auto-refund could be removed
 *
 * Both bill reconcilers used to settle an unconfirmed vend by refunding it after thirty minutes.
 * That was wrong — a 9PSB vend takes 18-45 seconds and succeeds, so a vend we stopped waiting for
 * may well have been delivered, and refunding it hands the customer both the service and their
 * money while our float pays for it.
 *
 * But it did have one property the platform relied on: it left no unresolved rows. Removing it means
 * rows now stop and WAIT for a person. Without somewhere to see them, that would trade a silent
 * wrong answer for a silent absence of one, which is no better for the customer whose money is held.
 *
 * ## Two lists, because they are different problems
 *
 *   Awaiting reconciliation — we do not know what happened. The provider has not answered. The
 *                            customer's payment is held and their app correctly says "in progress".
 *                            This is the state the auto-refund used to hide.
 *
 *   Discrepancies          — we DO know, and the two sides disagree. Money is already in the wrong
 *                            place; the entry says which way and by how much.
 *
 * A screen showing only the second would report "nothing wrong" for a payment held for a day.
 *
 * ## This screen reports. It does not fix.
 *
 * There is deliberately no resolve button, no refund button and no requery button. The fault being
 * recovered from here was an automated process deciding, on no evidence, what a provider had done. A
 * console that could act on the same absence of evidence would be the same mistake with a nicer
 * interface. Remediation goes through the existing dual-controlled balance adjustment, which needs a
 * second approver and is audited.
 */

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

/**
 * A readable heading per class, and a one-line statement of who is out of pocket.
 *
 * The direction matters more than the name. "Provider failed, we recorded success" is a sentence an
 * operator has to translate; "the customer is owed money" is one they can act on. Exported so a test
 * can assert every kind the server can emit has a label here — an unlabelled kind would render as a
 * raw enum, which is exactly the sort of thing that makes a queue look broken and get ignored.
 */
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
      // Legible rather than a raw enum, if the server ever grows a class the console has not learned.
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
        className="rounded-xl border border-red-500/40 bg-red-500/5 p-4"
        data-testid="bill-recon-error"
      >
        <p className="text-sm font-semibold">Could not read bill reconciliation state.</p>
        {/*
          Said plainly, because the wrong inference here is expensive. A failed read is not an
          all-clear, and an operator who takes a blank screen as "nothing outstanding" stops looking.
        */}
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
      {/* ── Awaiting reconciliation ─────────────────────────────────────────── */}
      <section
        className="rounded-xl border border-border/60 bg-card p-4 space-y-3"
        data-testid="bill-recon-awaiting"
      >
        <div className="flex items-start gap-2">
          <Clock className="w-4 h-4 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div>
            <h3 className="text-sm font-bold">
              Awaiting reconciliation
              {awaiting.count > 0 && (
                <span className="ml-2 text-xs font-semibold text-amber-600 dark:text-amber-400">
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
                className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3"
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
                <p className="text-[11px] text-muted-foreground mt-1 break-all">
                  Provider reference {r.providerReference ?? "—"} · provider says{" "}
                  {r.providerStatus ?? "nothing yet"} · our status {r.status}
                </p>
                {/*
                  The requery count is what distinguishes "asked once and gave up" from "asked forty
                  times and the provider still will not say" — different situations needing different
                  responses, and previously indistinguishable.
                */}
                <p className="text-[11px] text-muted-foreground">
                  Started {wat(r.createdAt)} · {r.requeryAttempts} requer
                  {r.requeryAttempts === 1 ? "y" : "ies"} · last asked {wat(r.lastRequeryAt)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* ── Discrepancies ──────────────────────────────────────────────────── */}
      <section
        className="rounded-xl border border-border/60 bg-card p-4 space-y-3"
        data-testid="bill-recon-exceptions"
      >
        <div className="flex items-start gap-2">
          <ShieldAlert className="w-4 h-4 mt-0.5 shrink-0 text-red-600 dark:text-red-400" />
          <div>
            <h3 className="text-sm font-bold">
              Our records and the provider's disagree
              {(exceptions.counts.TOTAL ?? 0) > 0 && (
                <span className="ml-2 text-xs font-semibold text-red-600 dark:text-red-400">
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
                  className="rounded-lg border border-red-500/40 bg-red-500/5 p-3"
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
                  <p className="text-[11px] text-muted-foreground mt-1 break-all">
                    {e.provider ?? "unknown provider"} · reference {e.providerReference ?? "—"} ·{" "}
                    {wat(e.createdAt)}
                  </p>
                </li>
              );
            })}
          </ul>
        )}

        {/*
          The coverage note comes from the server rather than being written here, so the limitation
          travels with the data. An operator reading a clean float report needs to know that two of
          the five checks depend on a figure 9PSB never sends.
        */}
        <div className="pt-3 border-t border-border/60 flex items-start gap-2">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-muted-foreground" />
          <p className="text-[11px] text-muted-foreground">{data.coverage.note}</p>
        </div>
      </section>

      <p className="text-[11px] text-muted-foreground">
        This screen reports only — nothing here moves money, changes a status or calls a provider.
        Correcting a discrepancy goes through the dual-controlled balance adjustment, which needs a
        second approver.
      </p>
    </div>
  );
}

/** Kept for parity with the other admin panels, which are imported both ways. */
export default BillReconciliationQueue;
