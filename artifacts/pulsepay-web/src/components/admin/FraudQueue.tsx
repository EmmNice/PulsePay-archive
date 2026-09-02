/**
 * The fraud review queue.
 *
 * ## Why this had to be built
 *
 * `fraud/engine.ts` scores every payment and can BLOCK one outright. The operator side of it —
 * `GET /api/admin/fraud/alerts`, `/summary`, and `POST /alerts/:id/review` — was complete,
 * compliance-gated and correct. Nothing in the console called any of it.
 *
 * So PulsePay could decline a customer's transfer for suspected fraud and there was no screen
 * on which that decision appeared. Nobody could see who had been blocked, nobody could clear a
 * false positive, and the rule that caused it could not be identified, let alone loosened. A
 * detection system whose alerts nobody reads is not a control; it is a way of losing customers
 * quietly.
 *
 * The queue is empty today, which is the reason this is worth doing now rather than after the
 * first real alert arrives with a customer on the phone.
 *
 * ## What the design follows from
 *
 * Both fraud tables are append-only, enforced by a database trigger. An alert is never edited
 * and its disposition is the newest row in `fraud_alert_reviews`. So this screen never offers
 * "undo" — it offers another review, and shows the current one. That is not a limitation to
 * work around; it is what makes "who cleared this, when, and why" survive a change of mind.
 *
 * The signals blob is rendered rather than summarised. An alert that cannot be inspected cannot
 * be judged, and a reviewer who cannot see why a rule fired will either rubber-stamp or
 * dismiss everything.
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest, API_BASE } from "@/lib/queryClient";
import { formatDate } from "@/lib/formatDate";
import { useToast } from "@/hooks/use-toast";
import {
  ShieldAlert,
  Inbox,
  Loader2,
  Ban,
  Eye,
  CheckCircle2,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface FraudAlert {
  id: number;
  userId: string;
  customer: { email: string | null; name: string | null; riskRating: string | null; kycTier: number | null };
  action: string | null;
  amount: number | null;
  counterparty: string | null;
  ruleCodes: string[];
  score: number | null;
  decision: string | null;
  signals: Record<string, unknown> | null;
  ipAddress: string | null;
  createdAt: string;
  review: {
    outcome: string;
    actionTaken: string;
    reviewedBy: string | null;
    reviewedAt: string | null;
    note: string | null;
  } | null;
}

export interface FraudSummary {
  totals: {
    all: number;
    blocked: number;
    flagged: number;
    last24h: number;
    amountBlocked: number;
    awaitingReview: number;
  };
  rules: Array<{ code: string; fired: number; falsePositives: number; falsePositiveRate: number }>;
  thresholds: { block: number; review: number };
}

/**
 * What a reviewer can conclude, and what they can do about it.
 *
 * Mirrors the server's `VALID_OUTCOMES` / `VALID_ACTIONS` exactly — the endpoint 400s on
 * anything else, so a mismatch here would be a button that always fails. A test pins the two
 * lists together.
 */
export const FRAUD_OUTCOMES = ["CONFIRMED_FRAUD", "FALSE_POSITIVE", "ESCALATED", "MONITORING"] as const;
export const FRAUD_ACTIONS = ["NONE", "BLOCK_USER", "UNBLOCK_USER", "RESTRICT", "CONTACT_CUSTOMER"] as const;

export type FraudOutcome = (typeof FRAUD_OUTCOMES)[number];
export type FraudAction = (typeof FRAUD_ACTIONS)[number];

const OUTCOME_LABEL: Record<FraudOutcome, string> = {
  CONFIRMED_FRAUD: "Confirmed fraud",
  FALSE_POSITIVE: "False positive",
  ESCALATED: "Escalated",
  MONITORING: "Monitoring",
};

const ACTION_LABEL: Record<FraudAction, string> = {
  NONE: "No account action",
  BLOCK_USER: "Block the customer",
  UNBLOCK_USER: "Clear the customer",
  RESTRICT: "Mark high risk",
  CONTACT_CUSTOMER: "Contact the customer",
};

/**
 * The action a reviewer most likely wants, given what they concluded.
 *
 * A default, not a decision — every action stays selectable. It exists because the common
 * path is "false positive → clear the customer", and leaving that on NONE means the reviewer
 * records a judgement while the customer stays blocked. That is the failure mode of a review
 * queue: the note says resolved and the customer still cannot pay.
 */
export function suggestedAction(outcome: FraudOutcome): FraudAction {
  switch (outcome) {
    case "CONFIRMED_FRAUD":
      return "BLOCK_USER";
    case "FALSE_POSITIVE":
      return "UNBLOCK_USER";
    case "ESCALATED":
      return "RESTRICT";
    case "MONITORING":
      return "NONE";
  }
}

/**
 * A rule firing often AND being dismissed often is blocking real customers.
 *
 * Surfaced as a flag rather than left for somebody to divide two columns in their head. The
 * threshold is deliberately low: at a 40% false-positive rate, two in five of the people this
 * rule stops were trying to spend their own money.
 */
export const HIGH_FALSE_POSITIVE_RATE = 0.4;
export const MIN_FIRINGS_TO_JUDGE = 5;

export function ruleNeedsTuning(rule: { fired: number; falsePositiveRate: number }): boolean {
  // Below a handful of firings the rate is noise — one dismissal out of two is not evidence.
  return rule.fired >= MIN_FIRINGS_TO_JUDGE && rule.falsePositiveRate >= HIGH_FALSE_POSITIVE_RATE;
}

const naira = (v: number | null): string =>
  v === null ? "—" : `₦${v.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;

export function FraudQueue({ active }: { active: boolean }) {
  const { toast } = useToast();
  const [status, setStatus] = useState<"open" | "reviewed" | "all">("open");
  const [expanded, setExpanded] = useState<number | null>(null);
  const [draft, setDraft] = useState<Record<number, { outcome: FraudOutcome; action: FraudAction; note: string }>>({});
  const [busyId, setBusyId] = useState<number | null>(null);

  const { data: summary } = useQuery<FraudSummary>({
    queryKey: ["/api/admin/fraud/summary"],
    queryFn: async () => (await apiRequest("GET", `${API_BASE}/api/admin/fraud/summary`)).json(),
    enabled: active,
    staleTime: 60 * 1000,
  });

  const { data, isLoading } = useQuery<{ alerts: FraudAlert[]; total: number }>({
    queryKey: ["/api/admin/fraud/alerts", status],
    queryFn: async () =>
      (await apiRequest("GET", `${API_BASE}/api/admin/fraud/alerts?status=${status}&limit=100`)).json(),
    enabled: active,
    // A blocked customer is waiting, so this does not sit stale for five minutes.
    refetchInterval: active ? 60_000 : false,
  });

  const review = useMutation({
    mutationFn: async (input: { id: number; outcome: FraudOutcome; actionTaken: FraudAction; note: string }) => {
      const res = await apiRequest("POST", `${API_BASE}/api/admin/fraud/alerts/${input.id}/review`, {
        outcome: input.outcome,
        actionTaken: input.actionTaken,
        note: input.note || undefined,
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message || "Could not record the review");
      return body;
    },
    onSuccess: (_r, input) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/fraud/alerts"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/fraud/summary"] });
      /*
       * The customer's own record changed if an account action was taken — risk rating is on
       * the users row — so anything showing them is now stale.
       */
      if (input.actionTaken !== "NONE") {
        queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      }
      setExpanded(null);
      toast({
        title: "Review recorded",
        description:
          input.actionTaken === "NONE"
            ? OUTCOME_LABEL[input.outcome]
            : `${OUTCOME_LABEL[input.outcome]} — ${ACTION_LABEL[input.actionTaken].toLowerCase()}.`,
      });
    },
    onError: (e: any) =>
      toast({ title: "Not recorded", description: e?.message, variant: "destructive" }),
    onSettled: () => setBusyId(null),
  });

  const alerts = data?.alerts ?? [];
  const totals = summary?.totals;

  const draftFor = (id: number) =>
    draft[id] ?? { outcome: "FALSE_POSITIVE" as FraudOutcome, action: suggestedAction("FALSE_POSITIVE"), note: "" };

  return (
    <div className="space-y-4">
      {/* ── Counters ──────────────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          {
            label: "Awaiting review",
            value: totals ? totals.awaitingReview.toLocaleString() : "—",
            hint: "Alerts nobody has looked at yet. The only ones that are actually outstanding.",
            tone: totals && totals.awaitingReview > 0 ? "text-amber-500" : "text-muted-foreground",
            testid: "fraud-awaiting",
          },
          {
            label: "Blocked",
            value: totals ? totals.blocked.toLocaleString() : "—",
            hint: "Payments PulsePay refused. Each one is a customer who was stopped.",
            tone: "text-red-500",
            testid: "fraud-blocked",
          },
          {
            label: "Value blocked",
            value: totals ? naira(totals.amountBlocked) : "—",
            hint: "Total value of refused payments.",
            tone: "text-foreground",
            testid: "fraud-value-blocked",
          },
          {
            label: "Last 24 hours",
            value: totals ? totals.last24h.toLocaleString() : "—",
            hint: "Alerts raised today. A spike is worth looking at before the queue is.",
            tone: "text-blue-500",
            testid: "fraud-last-24h",
          },
        ].map((c) => (
          <div key={c.label} className="bg-card border border-border/60 rounded-2xl p-4" data-testid={c.testid}>
            <p className="text-xs text-muted-foreground font-medium">{c.label}</p>
            <p className={`text-xl font-bold mt-1 ${c.tone}`}>{c.value}</p>
            <p className="text-micro text-muted-foreground/70 mt-1">{c.hint}</p>
          </div>
        ))}
      </div>

      {/* ── Rule tuning ───────────────────────────────────────────────────── */}
      {summary && summary.rules.length > 0 && (
        <div className="bg-card border border-border/60 rounded-2xl p-5 shadow-e1">
          <h3 className="font-semibold flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-500" />
            Rules firing
          </h3>
          <p className="text-micro text-muted-foreground mt-1">
            Block at {summary.thresholds.block}, review at {summary.thresholds.review}. A rule
            dismissed as a false positive most of the time is stopping real customers.
          </p>
          <div className="mt-3 space-y-1.5">
            {summary.rules.map((r) => (
              <div
                key={r.code}
                className="flex items-center gap-3 px-3 py-2 rounded-lg bg-muted/50"
                data-testid={`fraud-rule-${r.code}`}
              >
                <p className="text-xs font-mono flex-1 min-w-0 truncate">{r.code}</p>
                <p className="text-xs text-muted-foreground shrink-0">{r.fired} fired</p>
                <p className="text-xs shrink-0 tabular-nums">
                  {Math.round(r.falsePositiveRate * 100)}% false
                </p>
                {ruleNeedsTuning(r) && (
                  <span
                    className="text-micro font-bold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 shrink-0"
                    data-testid={`fraud-rule-tuning-${r.code}`}
                  >
                    Needs tuning
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── The queue ─────────────────────────────────────────────────────── */}
      <div className="bg-card border border-border/60 rounded-2xl p-5 space-y-4 shadow-e1">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-semibold flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-primary" />
              Fraud alerts
              {data && data.total > 0 && (
                <span className="text-micro font-bold px-2 py-0.5 rounded-full bg-primary/10 text-primary">
                  {data.total}
                </span>
              )}
            </h3>
            <p className="text-micro text-muted-foreground mt-1">
              Alerts and reviews are append-only. Recording a new decision supersedes the old one;
              nothing is overwritten.
            </p>
          </div>
          <div className="flex gap-1">
            {(["open", "reviewed", "all"] as const).map((s) => (
              <button
                key={s}
                onClick={() => setStatus(s)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold capitalize transition-colors ${
                  status === s ? "bg-primary-fill text-primary-foreground" : "bg-muted hover:bg-muted/80"
                }`}
                data-testid={`fraud-filter-${s}`}
              >
                {s}
              </button>
            ))}
          </div>
        </div>

        {isLoading ? (
          <div className="space-y-2">
            {[...Array(3)].map((_, i) => (
              <Skeleton key={i} className="h-24 rounded-xl" />
            ))}
          </div>
        ) : alerts.length === 0 ? (
          <div className="text-center py-10 text-muted-foreground" data-testid="fraud-empty">
            <Inbox className="w-10 h-10 mx-auto mb-2 opacity-30" />
            <p className="text-sm">
              {status === "open" ? "Nothing awaiting review" : "No alerts"}
            </p>
            <p className="text-xs mt-1">
              {status === "open"
                ? "Payments are being scored; nothing has been flagged."
                : "The fraud engine has not raised an alert yet."}
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {alerts.map((a) => {
              const open = expanded === a.id;
              const d = draftFor(a.id);
              return (
                <div
                  key={a.id}
                  className={`rounded-xl border p-4 ${
                    a.decision === "BLOCK"
                      ? "border-red-200 dark:border-red-900/50 bg-red-50/50 dark:bg-red-950/10"
                      : "border-border/60 bg-muted/30"
                  }`}
                  data-testid={`fraud-alert-${a.id}`}
                >
                  <div className="flex flex-wrap items-start gap-3">
                    <div
                      className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                        a.decision === "BLOCK" ? "bg-red-500/15 text-red-500" : "bg-amber-500/15 text-amber-500"
                      }`}
                    >
                      {a.decision === "BLOCK" ? <Ban className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-semibold">
                          {a.customer.name || a.customer.email || a.userId}
                        </p>
                        <span className="text-micro font-bold px-2 py-0.5 rounded-full bg-foreground/10">
                          {a.decision ?? "—"}
                        </span>
                        {a.score !== null && (
                          <span className="text-micro text-muted-foreground">score {a.score}</span>
                        )}
                        {a.customer.riskRating && (
                          <span className="text-micro text-muted-foreground">
                            risk {a.customer.riskRating}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {a.action ?? "—"} · {naira(a.amount)}
                        {a.counterparty ? ` · to ${a.counterparty}` : ""}
                      </p>
                      {a.ruleCodes.length > 0 && (
                        <div className="flex flex-wrap gap-1 mt-1.5">
                          {a.ruleCodes.map((code) => (
                            <span
                              key={code}
                              className="text-micro font-mono px-1.5 py-0.5 rounded bg-foreground/5 text-muted-foreground"
                            >
                              {code}
                            </span>
                          ))}
                        </div>
                      )}
                      <p className="text-micro text-muted-foreground/70 mt-1">
                        {formatDate(a.createdAt, "MMM d, HH:mm")}
                        {a.ipAddress ? ` · ${a.ipAddress}` : ""}
                      </p>
                    </div>

                    {a.review ? (
                      <div className="shrink-0 text-right">
                        <p className="text-xs font-semibold flex items-center gap-1 justify-end">
                          <CheckCircle2 className="w-3.5 h-3.5 text-green-500" />
                          {OUTCOME_LABEL[a.review.outcome as FraudOutcome] ?? a.review.outcome}
                        </p>
                        <p className="text-micro text-muted-foreground mt-0.5">
                          {ACTION_LABEL[a.review.actionTaken as FraudAction] ?? a.review.actionTaken}
                        </p>
                        {a.review.reviewedAt && (
                          <p className="text-micro text-muted-foreground/70">
                            {formatDate(a.review.reviewedAt, "MMM d")}
                          </p>
                        )}
                      </div>
                    ) : null}

                    <button
                      onClick={() => setExpanded(open ? null : a.id)}
                      className="shrink-0 text-xs font-semibold text-primary flex items-center gap-1"
                      data-testid={`fraud-expand-${a.id}`}
                    >
                      {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                      {open ? "Close" : a.review ? "Re-review" : "Review"}
                    </button>
                  </div>

                  {a.review?.note && (
                    <p className="text-xs text-foreground mt-2 pl-12">{a.review.note}</p>
                  )}

                  {open && (
                    <div className="mt-3 pt-3 border-t border-border/50 space-y-3">
                      {/*
                        The evidence, verbatim. A reviewer who cannot see why a rule fired will
                        either rubber-stamp everything or dismiss everything, and both are worse
                        than no queue.
                      */}
                      {a.signals && (
                        <div>
                          <p className="text-xs font-bold text-muted-foreground uppercase tracking-wide mb-1">
                            Signals
                          </p>
                          <pre
                            className="text-micro font-mono bg-muted/60 rounded-lg p-3 overflow-x-auto max-h-48"
                            data-testid={`fraud-signals-${a.id}`}
                          >
                            {JSON.stringify(a.signals, null, 2)}
                          </pre>
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div>
                          <label className="text-xs font-bold text-muted-foreground uppercase tracking-wide">
                            Conclusion
                          </label>
                          <select
                            value={d.outcome}
                            onChange={(e) => {
                              const outcome = e.target.value as FraudOutcome;
                              // Move the action with the conclusion, so "false positive" does not
                              // leave the customer blocked.
                              setDraft({ ...draft, [a.id]: { ...d, outcome, action: suggestedAction(outcome) } });
                            }}
                            className="w-full mt-1 text-sm px-3 py-2 rounded-lg border border-border bg-background"
                            data-testid={`fraud-outcome-${a.id}`}
                          >
                            {FRAUD_OUTCOMES.map((o) => (
                              <option key={o} value={o}>
                                {OUTCOME_LABEL[o]}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="text-xs font-bold text-muted-foreground uppercase tracking-wide">
                            Account action
                          </label>
                          <select
                            value={d.action}
                            onChange={(e) =>
                              setDraft({ ...draft, [a.id]: { ...d, action: e.target.value as FraudAction } })
                            }
                            className="w-full mt-1 text-sm px-3 py-2 rounded-lg border border-border bg-background"
                            data-testid={`fraud-action-${a.id}`}
                          >
                            {FRAUD_ACTIONS.map((x) => (
                              <option key={x} value={x}>
                                {ACTION_LABEL[x]}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <Input
                        placeholder="Note — why this conclusion (recorded against your account)"
                        value={d.note}
                        onChange={(e) => setDraft({ ...draft, [a.id]: { ...d, note: e.target.value } })}
                        className="text-sm"
                        data-testid={`fraud-note-${a.id}`}
                      />

                      {d.action === "BLOCK_USER" && (
                        <p className="text-xs text-red-600 dark:text-red-400">
                          This sets the customer's risk rating to BLOCKED. They will not be able to
                          transact until somebody clears them.
                        </p>
                      )}
                      {d.action === "UNBLOCK_USER" && (
                        <p className="text-xs text-muted-foreground">
                          This returns the customer to LOW risk and clears their failed-verification
                          count, so their next payment is not one borderline rule from another block.
                        </p>
                      )}

                      <Button
                        size="sm"
                        className="w-full"
                        disabled={busyId === a.id}
                        onClick={() => {
                          setBusyId(a.id);
                          review.mutate({ id: a.id, outcome: d.outcome, actionTaken: d.action, note: d.note });
                        }}
                        data-testid={`fraud-submit-${a.id}`}
                      >
                        {busyId === a.id ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> Recording...
                          </>
                        ) : (
                          "Record review"
                        )}
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
