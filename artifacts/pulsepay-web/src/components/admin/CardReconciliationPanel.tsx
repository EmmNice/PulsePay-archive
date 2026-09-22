/**
 * Card money integrity: what the issuer holds, what we stored, what our ledger implies.
 *
 * ## Why this screen exists
 *
 * Four tables record everything the card-reconciliation machinery knows — `card_balance_drift`,
 * `card_funding_reconciliation`, `card_webhook_events` and `card_ledger_reversals` — and until
 * now **nothing could read any of them**. The drift detector found the ₦2,998 discrepancy on its
 * first production run, and the only person who saw it was whoever ran the SQL. A control nobody
 * can read is not a control.
 *
 * ## Why there is no "edit balance" anywhere on it
 *
 * The provider's figure is the source of truth for what a card holds. An administrator typing a
 * balance would be inventing a third number beside the issuer's and the ledger's, which is how
 * this incident became invisible for two days in the first place.
 *
 * So the only money action here is APPROVE or REJECT on a reversal that the server has already
 * derived from the ledger — twice, by two independent routes that must agree. There is no amount
 * field, because an operator-supplied figure is indistinguishable from a typo and this credits a
 * customer's wallet. See `cards/ledgerReversal.ts`.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Clock, RefreshCw, ShieldAlert } from "lucide-react";

import { apiRequest, queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";

interface DriftRow {
  id: number;
  card_id: string;
  masked_number: string | null;
  currency: string;
  kinds: string;
  severity: string;
  provider_balance: string | null;
  stored_balance: string;
  ledger_balance: string;
  stored_minus_provider: string | null;
  stored_minus_ledger: string | null;
  detail: string;
  related_card_transaction_ids: string | null;
  status: string;
  check_count: number;
  first_detected_at: string;
  last_checked_at: string;
  last_provider_sync_at: string | null;
}

interface FundingRow {
  id: number;
  card_id: string;
  currency: string;
  amount: string;
  amount_ngn: string;
  status: string;
  provider_verdict: string | null;
  verdict_reason: string | null;
  provider_transaction_id: string | null;
  provider_reference: string | null;
  attempts: number;
  created_at: string;
  resolved_at: string | null;
  last_error: string | null;
}

interface UnmatchedEvent {
  id: number;
  event_type: string;
  card_id: string | null;
  process_status: string;
  process_error: string | null;
  deferred_attempts: number;
  next_attempt_at: string | null;
  received_at: string;
  provider_transaction_id: string | null;
  provider_reference: string | null;
  amount: string | null;
  currency: string | null;
  category: string | null;
}

interface ReversalRow {
  id: number;
  card_id: string;
  currency: string;
  incident_ref: string;
  reason: string;
  refundable_amount: string;
  amount: string;
  from_card_ledger: string;
  from_wallet_ledger: string;
  routes_agree: boolean;
  derivation: string;
  related_card_transaction_ids: string | null;
  related_wallet_transaction_ids: string | null;
  status: string;
  blocked_reason: string | null;
  proposed_by: string | null;
  proposed_at: string;
  approved_by: string | null;
  executed_by: string | null;
  executed_at: string | null;
  wallet_transaction_id: number | null;
}

interface AlertRow {
  id: number;
  type: string;
  severity: string;
  user_id: string | null;
  details: string;
  created_at: string;
  acknowledged_at: string | null;
}

interface Payload {
  drift: DriftRow[];
  funding: FundingRow[];
  unmatchedProviderEvents: UnmatchedEvent[];
  reversals: ReversalRow[];
  alerts: AlertRow[];
}

const money = (v: string | null | undefined, currency: string): string => {
  if (v === null || v === undefined) return "—";
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  const symbol = currency === "USD" ? "$" : "₦";
  return `${n < 0 ? "−" : ""}${symbol}${Math.abs(n).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
};

const when = (v: string | null | undefined): string =>
  v ? new Date(v).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" }) : "—";

const Pill = ({ tone, children }: { tone: "bad" | "warn" | "ok" | "mute"; children: React.ReactNode }) => (
  <span
    className={
      "inline-flex items-center rounded-full px-2 py-0.5 text-caption font-semibold " +
      (tone === "bad"
        ? "bg-destructive/10 text-destructive"
        : tone === "warn"
          ? "bg-warning-surface text-warning"
          : tone === "ok"
            ? "bg-success/10 text-success"
            : "bg-muted text-muted-foreground")
    }
  >
    {children}
  </span>
);

const statusTone = (s: string): "bad" | "warn" | "ok" | "mute" => {
  /*
   * MANUAL_REVIEW reads as "bad" alongside NEEDS_REVIEW, because it means the same thing to the
   * person looking at it: nothing automatic will ever resolve this row. It is the status every
   * `CARD_REFUND` row is born in, deliberately outside any sweep's reach — so this screen is the
   * only place one surfaces, and it must not be styled as routine.
   */
  if (["REFUND_REQUIRED", "NEEDS_REVIEW", "MANUAL_REVIEW", "BLOCKED", "FAILED", "OPEN"].includes(s))
    return "bad";
  if (["PENDING", "PROPOSED", "APPROVED", "deferred", "EXECUTING"].includes(s)) return "warn";
  if (["SETTLED_SUCCESS", "EXECUTED", "RESOLVED"].includes(s)) return "ok";
  return "mute";
};

export function CardReconciliationPanel({ active }: { active: boolean }) {
  const { toast } = useToast();
  const [busyId, setBusyId] = useState<number | null>(null);

  const { data, isLoading, error, refetch, isFetching } = useQuery<Payload>({
    queryKey: ["/api/admin/cards/reconciliation"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/cards/reconciliation")).json(),
    enabled: active,
    refetchOnWindowFocus: false,
  });

  const decide = useMutation({
    /*
     * The two paths are written out in full rather than interpolating the action.
     *
     * `/api/admin/cards/reversals/${id}/${action}` works at runtime but makes the endpoints
     * invisible to `admin-wiring-audit.test.ts`, which only lets a `${}` hole stand in for a
     * `:param`. That rule exists because one generic `/api/admin/${x}` string would otherwise
     * vouch for every admin route in the server — which is how a completed fraud queue sat
     * unreachable. Spelling both out keeps the audit able to see them.
     */
    mutationFn: async ({ id, action }: { id: number; action: "approve" | "reject" }) =>
      (
        await apiRequest(
          "POST",
          action === "approve"
            ? `/api/admin/cards/reversals/${id}/approve`
            : `/api/admin/cards/reversals/${id}/reject`,
          {},
        )
      ).json(),
    onSuccess: (result: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/cards/reconciliation"] });
      toast({ title: result?.message ?? "Done" });
    },
    onError: (e: any) => {
      toast({
        title: "Not actioned",
        description: e?.body?.message ?? e?.message ?? "The reversal was not actioned.",
        variant: "destructive",
      });
    },
    onSettled: () => setBusyId(null),
  });

  /**
   * Ask the server to DERIVE a reversal for a drifted card. Moves no money.
   *
   * There is no amount in the request, deliberately — the server computes it from the card
   * ledger and cross-checks it against the wallet ledger, and refuses if the two disagree. The
   * incident reference is built from the drift row so that re-clicking returns the existing
   * proposal instead of creating a second one (`incident_ref` is UNIQUE).
   */
  const propose = useMutation({
    mutationFn: async (d: DriftRow) =>
      (
        await apiRequest("POST", `/api/admin/cards/${d.card_id}/propose-reversal`, {
          reason:
            `Balance drift ${d.kinds} first detected ${d.first_detected_at}: stored ` +
            `${d.stored_balance} against a ledger implying ${d.ledger_balance}. Proposed from the ` +
            `admin reconciliation screen.`,
          incidentRef: `drift-${d.id}:${d.card_id}`,
        })
      ).json(),
    onSuccess: (result: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/cards/reconciliation"] });
      toast({
        title: result?.blocked ? "Proposal blocked" : "Reversal proposed",
        description: result?.message,
        variant: result?.blocked ? "destructive" : undefined,
      });
    },
    onError: (e: any) => {
      toast({
        title: "Could not propose",
        description: e?.body?.message ?? e?.message ?? "The proposal was not recorded.",
        variant: "destructive",
      });
    },
  });

  if (isLoading) return <Skeleton className="h-64 w-full" />;
  if (error) {
    return (
      <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
        Could not load card reconciliation.
      </div>
    );
  }

  const openDrift = (data?.drift ?? []).filter((d) => d.status === "OPEN");
  const liveFunding = (data?.funding ?? []).filter((f) =>
    /* MANUAL_REVIEW counts as live: a row no sweep can claim stays unresolved until a person acts. */
    ["PENDING", "REFUND_REQUIRED", "NEEDS_REVIEW", "MANUAL_REVIEW"].includes(f.status),
  );
  const awaiting = (data?.reversals ?? []).filter((r) => ["PROPOSED", "APPROVED"].includes(r.status));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-base font-semibold">Card money integrity</h3>
          <p className="text-xs text-muted-foreground">
            The issuer's balance, our stored balance and what our own ledger implies — and every
            correction awaiting a decision. Read-only except for approving a derived reversal.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching}>
          <RefreshCw className={`w-3.5 h-3.5 mr-2 ${isFetching ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          { label: "Open drift", value: openDrift.length, bad: openDrift.length > 0 },
          { label: "Unresolved fundings", value: liveFunding.length, bad: liveFunding.length > 0 },
          { label: "Reversals awaiting decision", value: awaiting.length, bad: awaiting.length > 0 },
          {
            label: "Unmatched provider events",
            value: (data?.unmatchedProviderEvents ?? []).length,
            bad: false,
          },
        ].map((c) => (
          <div key={c.label} className="rounded-xl border border-border/60 p-3">
            <div className="text-caption text-muted-foreground">{c.label}</div>
            <div className={`text-xl font-bold tabular-nums ${c.bad ? "text-destructive" : ""}`}>
              {c.value}
            </div>
          </div>
        ))}
      </div>

      {/* ── REVERSALS ─────────────────────────────────────────────────────── */}
      <section className="space-y-2">
        <h4 className="text-sm font-semibold flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-warning" /> Ledger reversals
        </h4>
        <p className="text-xs text-muted-foreground">
          The amount is derived by the server from the card ledger and cross-checked against the
          wallet ledger; the two must agree before anything can be approved. There is no amount to
          type — approving pays exactly the derived figure, once.
        </p>
        {(data?.reversals ?? []).length === 0 ? (
          <p className="text-xs text-muted-foreground">No reversals proposed.</p>
        ) : (
          <div className="space-y-2">
            {(data?.reversals ?? []).map((r) => (
              <div key={r.id} className="rounded-xl border border-border/60 p-3 space-y-2" data-testid={`reversal-${r.id}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Pill tone={statusTone(r.status)}>{r.status}</Pill>
                      {!r.routes_agree && <Pill tone="bad">LEDGERS DISAGREE</Pill>}
                      <span className="font-mono text-xs truncate">{r.card_id}</span>
                    </div>
                    <div className="text-xs text-muted-foreground mt-1">{r.reason}</div>
                    <div className="text-caption text-muted-foreground mt-1 font-mono">
                      incident {r.incident_ref}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-lg font-bold tabular-nums">{money(r.amount, r.currency)}</div>
                    <div className="text-caption text-muted-foreground">
                      ceiling {money(r.refundable_amount, r.currency)}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 text-caption">
                  <div className="rounded-lg bg-muted/40 p-2">
                    <div className="text-muted-foreground">From the card ledger</div>
                    <div className="font-semibold tabular-nums">{money(r.from_card_ledger, r.currency)}</div>
                  </div>
                  <div className="rounded-lg bg-muted/40 p-2">
                    <div className="text-muted-foreground">From the wallet ledger</div>
                    <div className="font-semibold tabular-nums">{money(r.from_wallet_ledger, r.currency)}</div>
                  </div>
                </div>

                <details className="text-caption">
                  <summary className="cursor-pointer text-muted-foreground">Evidence</summary>
                  <div className="mt-1 space-y-1">
                    <div>{r.derivation}</div>
                    <div className="font-mono">
                      card rows: {r.related_card_transaction_ids || "—"} · wallet rows:{" "}
                      {r.related_wallet_transaction_ids || "—"}
                    </div>
                    <div>
                      proposed by {r.proposed_by ?? "—"} at {when(r.proposed_at)}
                      {r.approved_by ? ` · approved by ${r.approved_by}` : ""}
                      {r.executed_by ? ` · executed by ${r.executed_by} at ${when(r.executed_at)}` : ""}
                      {r.wallet_transaction_id ? ` · wallet transaction ${r.wallet_transaction_id}` : ""}
                    </div>
                    {r.blocked_reason && <div className="text-destructive">Blocked: {r.blocked_reason}</div>}
                  </div>
                </details>

                {r.status === "PROPOSED" || r.status === "BLOCKED" ? (
                  <div className="flex gap-2">
                    {/*
                      A BLOCKED proposal offers no Approve button at all. The server would refuse it
                      anyway — but a button that exists and always fails teaches an operator that
                      refusals are noise.
                    */}
                    {r.status === "PROPOSED" && (
                      <Button
                        size="sm"
                        disabled={decide.isPending}
                        onClick={() => {
                          setBusyId(r.id);
                          decide.mutate({ id: r.id, action: "approve" });
                        }}
                        data-testid={`approve-reversal-${r.id}`}
                      >
                        {busyId === r.id && decide.isPending ? "Working…" : `Approve ${money(r.amount, r.currency)}`}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={decide.isPending}
                      onClick={() => {
                        setBusyId(r.id);
                        decide.mutate({ id: r.id, action: "reject" });
                      }}
                      data-testid={`reject-reversal-${r.id}`}
                    >
                      Reject
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ── DRIFT ─────────────────────────────────────────────────────────── */}
      <section className="space-y-2">
        <h4 className="text-sm font-semibold flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-destructive" /> Balance drift
        </h4>
        {(data?.drift ?? []).length === 0 ? (
          <p className="text-xs text-muted-foreground">No drift recorded.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-caption">
              <thead className="text-muted-foreground">
                <tr className="text-left">
                  <th className="py-1 pr-3">Card</th>
                  <th className="py-1 pr-3">Cur</th>
                  <th className="py-1 pr-3 text-right">Issuer</th>
                  <th className="py-1 pr-3 text-right">Stored</th>
                  <th className="py-1 pr-3 text-right">Ledger</th>
                  <th className="py-1 pr-3 text-right">Stored − ledger</th>
                  <th className="py-1 pr-3">Kind</th>
                  <th className="py-1 pr-3">Status</th>
                  <th className="py-1 pr-3">First seen</th>
                  <th className="py-1 pr-3">Last checked</th>
                  <th className="py-1 pr-3" />
                </tr>
              </thead>
              <tbody>
                {(data?.drift ?? []).map((d) => (
                  <tr key={d.id} className="border-t border-border/40" data-testid={`drift-${d.id}`}>
                    <td className="py-1.5 pr-3 font-mono">{d.masked_number?.slice(-4) ?? d.card_id.slice(-6)}</td>
                    <td className="py-1.5 pr-3">{d.currency}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">{money(d.provider_balance, d.currency)}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">{money(d.stored_balance, d.currency)}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">{money(d.ledger_balance, d.currency)}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums font-semibold">
                      {money(d.stored_minus_ledger, d.currency)}
                    </td>
                    <td className="py-1.5 pr-3">{d.kinds}</td>
                    <td className="py-1.5 pr-3"><Pill tone={statusTone(d.status)}>{d.status}</Pill></td>
                    <td className="py-1.5 pr-3">{when(d.first_detected_at)}</td>
                    <td className="py-1.5 pr-3">{when(d.last_checked_at)}</td>
                    <td className="py-1.5 pr-3">
                      {/*
                        Proposing is where a correction starts, and it starts HERE — from an
                        observed discrepancy rather than from a blank form. The button asks the
                        server to derive the figure; it carries no amount, and it moves no money.
                      */}
                      {d.status === "OPEN" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-caption"
                          disabled={propose.isPending}
                          onClick={() => propose.mutate(d)}
                          data-testid={`propose-reversal-${d.id}`}
                        >
                          Propose reversal
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ── FUNDING RECONCILIATION ────────────────────────────────────────── */}
      <section className="space-y-2">
        <h4 className="text-sm font-semibold flex items-center gap-2">
          <Clock className="w-4 h-4 text-warning" /> Funding reconciliation
        </h4>
        {(data?.funding ?? []).length === 0 ? (
          <p className="text-xs text-muted-foreground">No indeterminate fundings recorded.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-caption">
              <thead className="text-muted-foreground">
                <tr className="text-left">
                  <th className="py-1 pr-3">Card</th>
                  <th className="py-1 pr-3 text-right">Amount</th>
                  <th className="py-1 pr-3 text-right">Debited</th>
                  <th className="py-1 pr-3">Status</th>
                  <th className="py-1 pr-3">Issuer verdict</th>
                  <th className="py-1 pr-3">Provider txn / ref</th>
                  <th className="py-1 pr-3">Tries</th>
                  <th className="py-1 pr-3">Raised</th>
                  <th className="py-1 pr-3">Reason</th>
                </tr>
              </thead>
              <tbody>
                {(data?.funding ?? []).map((f) => (
                  <tr key={f.id} className="border-t border-border/40" data-testid={`funding-recon-${f.id}`}>
                    <td className="py-1.5 pr-3 font-mono">{f.card_id.slice(-6)}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">{money(f.amount, f.currency)}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">{money(f.amount_ngn, "NGN")}</td>
                    <td className="py-1.5 pr-3"><Pill tone={statusTone(f.status)}>{f.status}</Pill></td>
                    <td className="py-1.5 pr-3">{f.provider_verdict ?? "—"}</td>
                    <td className="py-1.5 pr-3 font-mono">
                      {f.provider_transaction_id ?? "—"}
                      {f.provider_reference ? ` / ${f.provider_reference}` : ""}
                    </td>
                    <td className="py-1.5 pr-3 tabular-nums">{f.attempts}</td>
                    <td className="py-1.5 pr-3">{when(f.created_at)}</td>
                    <td className="py-1.5 pr-3 max-w-[22rem]">{f.verdict_reason ?? f.last_error ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ── UNMATCHED PROVIDER MOVEMENTS ──────────────────────────────────── */}
      <section className="space-y-2">
        <h4 className="text-sm font-semibold">Unmatched provider events</h4>
        <p className="text-xs text-muted-foreground">
          Provider deliveries naming a card that was not in our records when they arrived.{" "}
          <strong>deferred</strong> means a retry is scheduled — this is the ordinary outcome of a
          delivery overtaking our own insert, and it resolves itself within seconds. Anything
          abandoned may be a real provider movement we never recorded.
        </p>
        {(data?.unmatchedProviderEvents ?? []).length === 0 ? (
          <p className="text-xs text-muted-foreground">Nothing unmatched.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-caption">
              <thead className="text-muted-foreground">
                <tr className="text-left">
                  <th className="py-1 pr-3">Event</th>
                  <th className="py-1 pr-3">Card</th>
                  <th className="py-1 pr-3 text-right">Amount</th>
                  <th className="py-1 pr-3">Category</th>
                  <th className="py-1 pr-3">Provider txn / ref</th>
                  <th className="py-1 pr-3">Status</th>
                  <th className="py-1 pr-3">Tries</th>
                  <th className="py-1 pr-3">Received</th>
                  <th className="py-1 pr-3">Next try</th>
                </tr>
              </thead>
              <tbody>
                {(data?.unmatchedProviderEvents ?? []).map((e) => (
                  <tr key={e.id} className="border-t border-border/40" data-testid={`unmatched-${e.id}`}>
                    <td className="py-1.5 pr-3">{e.event_type}</td>
                    <td className="py-1.5 pr-3 font-mono">{e.card_id?.slice(-6) ?? "—"}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">
                      {e.amount ? money(e.amount, e.currency ?? "NGN") : "—"}
                    </td>
                    <td className="py-1.5 pr-3">{e.category ?? "—"}</td>
                    <td className="py-1.5 pr-3 font-mono">
                      {e.provider_transaction_id ?? "—"}
                      {e.provider_reference ? ` / ${e.provider_reference}` : ""}
                    </td>
                    <td className="py-1.5 pr-3"><Pill tone={statusTone(e.process_status)}>{e.process_status}</Pill></td>
                    <td className="py-1.5 pr-3 tabular-nums">{e.deferred_attempts}</td>
                    <td className="py-1.5 pr-3">{when(e.received_at)}</td>
                    <td className="py-1.5 pr-3">{when(e.next_attempt_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ── ALERTS ────────────────────────────────────────────────────────── */}
      <section className="space-y-2">
        <h4 className="text-sm font-semibold flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-muted-foreground" /> Related alerts
        </h4>
        {(data?.alerts ?? []).length === 0 ? (
          <p className="text-xs text-muted-foreground">No card reconciliation alerts raised.</p>
        ) : (
          <div className="space-y-1.5">
            {(data?.alerts ?? []).map((a) => (
              <div key={a.id} className="rounded-lg border border-border/50 p-2 text-caption" data-testid={`alert-${a.id}`}>
                <div className="flex items-center gap-2">
                  <Pill tone={a.severity === "critical" ? "bad" : a.severity === "high" ? "warn" : "mute"}>
                    {a.severity}
                  </Pill>
                  <span className="font-mono">{a.type}</span>
                  <span className="text-muted-foreground">{when(a.created_at)}</span>
                </div>
                <div className="mt-1">{a.details}</div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

export default CardReconciliationPanel;
