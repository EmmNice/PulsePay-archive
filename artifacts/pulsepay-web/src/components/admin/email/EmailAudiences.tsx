/**
 * Audiences — for each category, who receives it and what became of everyone else.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The number shown here IS the number that gets mailed
 *
 * Both this screen and the sender call `resolveEmailAudience`. There is no second query computing "the
 * same idea" — that is the specific thing the server-side design forbids, because two queries that
 * agree today diverge the first time one is edited, and the symptom is an operator reporting a figure
 * that describes a different set of people than the send did.
 *
 * ## Why the exclusions are reconciled on screen
 *
 * `breakdownSumsToMatched` comes from the API and is DISPLAYED rather than assumed. If a future
 * exclusion is added to the resolver without a bucket in the breakdown, the parts stop summing to the
 * whole and this screen says so — instead of quietly under-reporting and letting an operator believe
 * everybody is accounted for. A breakdown whose parts do not add up is worse than no breakdown, because
 * it invites arithmetic that produces a wrong answer.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { AlertTriangle, Lock, ShieldCheck, Users } from "lucide-react";
import { EmailListState, StatBlock } from "./ListState";

interface Breakdown {
  noVerifiedAddress: number;
  suppressed: { total: number; bounce: number; complaint: number; unsubscribe: number; manual: number };
  optedOut: number;
  ineligibleAccount: number;
}

interface AudienceRow {
  category: string;
  label: string;
  optional: boolean;
  recipientCount: number;
  matched: number;
  breakdown: Breakdown;
}

interface AudienceDetail extends AudienceRow {
  excluded: number;
  breakdownSumsToMatched: boolean;
  consentNote: string;
}

export function EmailAudiences() {
  const [expanded, setExpanded] = useState<string | null>(null);

  const listQuery = useQuery<AudienceRow[]>({
    queryKey: ["/api/admin/email/audiences"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/email/audiences")).json(),
  });

  const detailQuery = useQuery<AudienceDetail>({
    queryKey: ["/api/admin/email/audiences", expanded],
    queryFn: async () =>
      (await apiRequest("GET", `/api/admin/email/audiences/${expanded}`)).json(),
    enabled: !!expanded,
  });

  const rows = listQuery.data ?? [];

  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-e1">
        <header className="flex items-center gap-2 border-b border-border/60 px-5 py-4">
          <Users className="h-4 w-4 text-admin-muted-foreground" aria-hidden />
          <h2 className="text-sm font-semibold text-admin-content-foreground">Audiences</h2>
        </header>

        <div className="p-5">
          <EmailListState
            isLoading={listQuery.isLoading}
            error={listQuery.error}
            isEmpty={rows.length === 0}
            noun="audiences"
            emptyHint="No email categories are configured, which should not happen. Check the API."
            skeletonRows={6}
            onRetry={() => void listQuery.refetch()}
          >
            <div className="space-y-2">
              {rows.map((row) => {
                const unreachable = row.breakdown.suppressed.total + row.breakdown.noVerifiedAddress;
                const isOpen = expanded === row.category;
                return (
                  <div
                    key={row.category}
                    className="rounded-xl border border-border/60"
                    data-testid={`email-audience-${row.category}`}
                  >
                    <button
                      type="button"
                      onClick={() => setExpanded(isOpen ? null : row.category)}
                      className="flex w-full items-center gap-3 px-4 py-3 text-left"
                      aria-expanded={isOpen}
                    >
                      {row.optional ? (
                        <ShieldCheck className="h-4 w-4 shrink-0 text-admin-muted-foreground" aria-hidden />
                      ) : (
                        <Lock className="h-4 w-4 shrink-0 text-amber-500" aria-hidden />
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-admin-content-foreground">
                          {row.label}
                        </p>
                        <p className="text-[11px] text-admin-muted-foreground">
                          {row.optional ? "Optional — customers can unsubscribe" : "Contractual"}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="text-sm font-semibold tabular-nums text-emerald-500">
                          {row.recipientCount.toLocaleString("en-NG")}
                        </p>
                        <p className="text-[11px] text-admin-muted-foreground">will receive</p>
                      </div>
                      <div className="hidden text-right sm:block">
                        <p
                          className={`text-sm font-semibold tabular-nums ${
                            row.breakdown.optedOut > 0 ? "text-amber-500" : "text-admin-muted-foreground"
                          }`}
                        >
                          {row.breakdown.optedOut.toLocaleString("en-NG")}
                        </p>
                        <p className="text-[11px] text-admin-muted-foreground">opted out</p>
                      </div>
                      <div className="hidden text-right sm:block">
                        <p
                          className={`text-sm font-semibold tabular-nums ${
                            unreachable > 0 ? "text-destructive" : "text-admin-muted-foreground"
                          }`}
                        >
                          {unreachable.toLocaleString("en-NG")}
                        </p>
                        <p className="text-[11px] text-admin-muted-foreground">unreachable</p>
                      </div>
                    </button>

                    {isOpen && (
                      <div className="border-t border-border/60 p-4">
                        <EmailListState
                          isLoading={detailQuery.isLoading}
                          error={detailQuery.error}
                          isEmpty={false}
                          noun="the breakdown"
                          skeletonRows={2}
                          onRetry={() => void detailQuery.refetch()}
                        >
                          {detailQuery.data && (
                            <div className="space-y-4">
                              <p className="text-xs text-admin-muted-foreground">
                                {detailQuery.data.consentNote}
                              </p>

                              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                                <StatBlock
                                  label="Will receive"
                                  value={detailQuery.data.recipientCount.toLocaleString("en-NG")}
                                  tone="good"
                                />
                                <StatBlock
                                  label="Opted out"
                                  value={detailQuery.data.breakdown.optedOut.toLocaleString("en-NG")}
                                  tone={detailQuery.data.breakdown.optedOut > 0 ? "warn" : "neutral"}
                                  hint={
                                    row.optional
                                      ? "Their own choice"
                                      : "Always 0 — this category cannot be switched off"
                                  }
                                />
                                <StatBlock
                                  label="No verified address"
                                  value={detailQuery.data.breakdown.noVerifiedAddress.toLocaleString(
                                    "en-NG",
                                  )}
                                  hint="Missing, blank, or never confirmed"
                                />
                                <StatBlock
                                  label="Closed or erased"
                                  value={detailQuery.data.breakdown.ineligibleAccount.toLocaleString(
                                    "en-NG",
                                  )}
                                  hint="Never mailed"
                                />
                              </div>

                              <div>
                                <p className="mb-2 text-[11px] uppercase tracking-wide text-admin-muted-foreground">
                                  Suppressed — {detailQuery.data.breakdown.suppressed.total.toLocaleString("en-NG")}
                                </p>
                                <div className="grid gap-3 sm:grid-cols-4">
                                  <StatBlock
                                    label="Hard bounce"
                                    value={detailQuery.data.breakdown.suppressed.bounce.toLocaleString("en-NG")}
                                    tone={detailQuery.data.breakdown.suppressed.bounce > 0 ? "bad" : "neutral"}
                                  />
                                  <StatBlock
                                    label="Complaint"
                                    value={detailQuery.data.breakdown.suppressed.complaint.toLocaleString("en-NG")}
                                    tone={
                                      detailQuery.data.breakdown.suppressed.complaint > 0 ? "bad" : "neutral"
                                    }
                                  />
                                  <StatBlock
                                    label="Unsubscribe"
                                    value={detailQuery.data.breakdown.suppressed.unsubscribe.toLocaleString(
                                      "en-NG",
                                    )}
                                  />
                                  <StatBlock
                                    label="Manual"
                                    value={detailQuery.data.breakdown.suppressed.manual.toLocaleString("en-NG")}
                                  />
                                </div>
                                {!row.optional &&
                                  detailQuery.data.breakdown.suppressed.total > 0 && (
                                    <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                                      Suppression applies even to this contractual category. An address
                                      that hard-bounced cannot receive anything, and continuing to try
                                      damages deliverability for every other customer.
                                    </p>
                                  )}
                              </div>

                              {/*
                               * The reconciliation. Displayed rather than assumed — see the file header
                               * for why a breakdown whose parts do not sum to the whole is worse than
                               * none at all.
                               */}
                              <div
                                className={`flex items-start gap-2 rounded-lg px-3 py-2 text-xs ${
                                  detailQuery.data.breakdownSumsToMatched
                                    ? "bg-admin-muted/50 text-admin-muted-foreground"
                                    : "bg-destructive/10 text-destructive"
                                }`}
                                data-testid="email-audience-reconciliation"
                              >
                                {!detailQuery.data.breakdownSumsToMatched && (
                                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                                )}
                                <span>
                                  {detailQuery.data.recipientCount.toLocaleString("en-NG")} receiving +{" "}
                                  {detailQuery.data.excluded.toLocaleString("en-NG")} excluded ={" "}
                                  {detailQuery.data.matched.toLocaleString("en-NG")} accounts
                                  {detailQuery.data.breakdownSumsToMatched
                                    ? " — every account is accounted for."
                                    : " — these do NOT add up, so an exclusion is missing from this breakdown. Do not rely on these figures."}
                                </span>
                              </div>
                            </div>
                          )}
                        </EmailListState>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </EmailListState>
        </div>
      </div>
    </div>
  );
}
