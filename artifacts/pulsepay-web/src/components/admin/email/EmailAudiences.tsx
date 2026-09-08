/**
 * Audiences — who receives each kind of email, and why everyone else does not.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The number here IS the number that gets mailed
 *
 * This screen and the sender both call `resolveEmailAudience`. There is no second query computing "the
 * same idea", because two queries that agree today diverge the first time one is edited — and the
 * failure is never an error, it is a correct-looking number describing a different set of people than
 * the send used.
 *
 * ## Why the exclusions are chips rather than a table
 *
 * An operator scanning ten categories needs to see "10 of 56, and 42 of the gap is closed accounts" at
 * a glance. A closed account is not a problem to investigate; a suppression is. Splitting them into
 * separate labelled chips is what lets someone tell in one look whether a small audience is healthy or
 * broken — a single "46 excluded" cannot.
 *
 * `breakdownSumsToMatched` is DISPLAYED rather than assumed: if a future exclusion is added to the
 * resolver without a bucket, the parts stop summing and this screen says so instead of quietly
 * under-reporting.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { apiRequest } from "@/lib/queryClient";
import { AlertTriangle, ArrowRight, Eye, Lock, RefreshCw, Users } from "lucide-react";
import { EmailListState, StatBlock } from "./ListState";

interface Breakdown {
  noVerifiedAddress: number;
  suppressed: { total: number; bounce: number; complaint: number; unsubscribe: number; manual: number };
  optedOut: number;
  suspendedAccount: number;
  closedAccount: number;
}

interface AudienceRow {
  category: string;
  label: string;
  description: string;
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

/**
 * The exclusion chips for one category.
 *
 * Zero-valued chips are omitted. A row of "0 Suspended · 0 Closed · 0 Unverified" is noise that hides
 * the one number that is not zero, and the total is already shown beside it.
 */
function ExclusionChips({ breakdown }: { breakdown: Breakdown }) {
  const chips: { label: string; value: number; tone: string }[] = [
    { label: "Opted out", value: breakdown.optedOut, tone: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
    { label: "Unverified", value: breakdown.noVerifiedAddress, tone: "bg-admin-muted text-admin-muted-foreground" },
    { label: "Suppressed", value: breakdown.suppressed.total, tone: "bg-destructive/15 text-destructive" },
    { label: "Suspended", value: breakdown.suspendedAccount, tone: "bg-admin-muted text-admin-muted-foreground" },
    { label: "Closed", value: breakdown.closedAccount, tone: "bg-admin-muted text-admin-muted-foreground" },
  ].filter((c) => c.value > 0);

  if (chips.length === 0) {
    return (
      <p className="text-[11px] text-admin-muted-foreground">
        Nobody is excluded — every account can receive this.
      </p>
    );
  }

  return (
    <div className="flex flex-wrap gap-1.5">
      {chips.map((c) => (
        <span
          key={c.label}
          className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${c.tone}`}
        >
          {c.value.toLocaleString("en-NG")} {c.label}
        </span>
      ))}
    </div>
  );
}

export function EmailAudiences({
  onComposeTo,
}: { onComposeTo?: (category: string) => void } = {}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [sampleFor, setSampleFor] = useState<string | null>(null);

  const listQuery = useQuery<AudienceRow[]>({
    queryKey: ["/api/admin/email/audiences"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/email/audiences")).json(),
  });

  const detailQuery = useQuery<AudienceDetail>({
    queryKey: ["/api/admin/email/audiences", expanded],
    queryFn: async () => (await apiRequest("GET", `/api/admin/email/audiences/${expanded}`)).json(),
    enabled: !!expanded,
  });

  const sampleQuery = useQuery<{
    recipients: { userId: string; email: string; firstName: string | null }[];
  }>({
    queryKey: ["/api/admin/email/audiences", sampleFor, "sample"],
    queryFn: async () =>
      (await apiRequest("GET", `/api/admin/email/audiences/${sampleFor}/sample`)).json(),
    enabled: !!sampleFor,
  });

  const rows = listQuery.data ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-admin-content-foreground">Audiences</h1>
          <p className="mt-1 max-w-2xl text-sm text-admin-muted-foreground">
            Who receives each kind of email, and why everyone else does not. Counts are live — they
            change as people subscribe, unsubscribe and bounce.
          </p>
        </div>
        <Button
          variant="outline"
          onClick={() => void listQuery.refetch()}
          disabled={listQuery.isFetching}
          data-testid="email-audiences-refresh"
        >
          <RefreshCw
            className={`mr-2 h-3.5 w-3.5 ${listQuery.isFetching ? "animate-spin" : ""}`}
            aria-hidden
          />
          Refresh
        </Button>
      </div>

      <EmailListState
        isLoading={listQuery.isLoading}
        error={listQuery.error}
        isEmpty={rows.length === 0}
        noun="audiences"
        emptyHint="No email categories are configured, which should not happen."
        skeletonRows={6}
        onRetry={() => void listQuery.refetch()}
      >
        <div className="space-y-3">
          {rows.map((row) => {
            const isOpen = expanded === row.category;
            const showingSample = sampleFor === row.category;
            return (
              <section
                key={row.category}
                className="rounded-2xl border border-border/60 bg-card p-4 shadow-e1 sm:p-5"
                data-testid={`email-audience-${row.category}`}
              >
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-admin-content-foreground">{row.label}</h2>
                  {row.optional ? (
                    <span className="inline-flex rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-500">
                      Optional
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                      <Lock className="h-3 w-3" aria-hidden />
                      Always sent
                    </span>
                  )}
                </div>

                <p className="mb-3 text-xs text-admin-muted-foreground">{row.description}</p>

                <div className="mb-3 flex items-end gap-2">
                  <span className="text-3xl font-semibold tabular-nums leading-none text-emerald-500">
                    {row.recipientCount.toLocaleString("en-NG")}
                  </span>
                  <span className="pb-0.5 text-xs text-admin-muted-foreground">
                    of {row.matched.toLocaleString("en-NG")} accounts
                  </span>
                </div>

                <div className="mb-3">
                  <ExclusionChips breakdown={row.breakdown} />
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/60 pt-3">
                  {onComposeTo && (
                    <button
                      type="button"
                      onClick={() => onComposeTo(row.category)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-sky-500 transition-opacity hover:opacity-80"
                      data-testid={`email-audience-compose-${row.category}`}
                    >
                      Compose to this audience
                      <ArrowRight className="h-3 w-3" aria-hidden />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setSampleFor(showingSample ? null : row.category)}
                    className="inline-flex items-center gap-1 text-xs text-admin-muted-foreground transition-colors hover:text-admin-content-foreground"
                    data-testid={`email-audience-sample-${row.category}`}
                  >
                    <Eye className="h-3 w-3" aria-hidden />
                    {showingSample ? "Hide sample recipients" : "Show sample recipients"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpanded(isOpen ? null : row.category)}
                    className="inline-flex items-center gap-1 text-xs text-admin-muted-foreground transition-colors hover:text-admin-content-foreground"
                    aria-expanded={isOpen}
                  >
                    {isOpen ? "Hide the full breakdown" : "Full breakdown"}
                  </button>
                </div>

                {showingSample && (
                  <div className="mt-3 rounded-xl bg-admin-muted/40 p-3">
                    <EmailListState
                      isLoading={sampleQuery.isLoading}
                      error={sampleQuery.error}
                      isEmpty={(sampleQuery.data?.recipients.length ?? 0) === 0}
                      noun="sample recipients"
                      emptyHint="This audience resolves to nobody, so there is nothing to sample."
                      skeletonRows={2}
                      onRetry={() => void sampleQuery.refetch()}
                    >
                      <ul className="space-y-1">
                        {(sampleQuery.data?.recipients ?? []).map((r) => (
                          <li
                            key={r.userId}
                            className="break-all text-[11px] text-admin-content-foreground"
                          >
                            {r.firstName ? `${r.firstName} · ` : ""}
                            {r.email}
                          </li>
                        ))}
                      </ul>
                      <p className="mt-2 text-[11px] text-admin-muted-foreground">
                        A stable sample of people this campaign would actually reach — resolved by the
                        same query the sender uses, so nobody here is somebody it would skip.
                      </p>
                    </EmailListState>
                  </div>
                )}

                {isOpen && (
                  <div className="mt-3 border-t border-border/60 pt-3">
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

                          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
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
                                row.optional ? "Their own choice" : "Always 0 — cannot be switched off"
                              }
                            />
                            <StatBlock
                              label="Suspended"
                              value={detailQuery.data.breakdown.suspendedAccount.toLocaleString("en-NG")}
                              hint="Reversible"
                            />
                            <StatBlock
                              label="Closed"
                              value={detailQuery.data.breakdown.closedAccount.toLocaleString("en-NG")}
                              hint="Terminal"
                            />
                          </div>

                          <div>
                            <p className="mb-2 text-[11px] uppercase tracking-wide text-admin-muted-foreground">
                              Suppressed —{" "}
                              {detailQuery.data.breakdown.suppressed.total.toLocaleString("en-NG")}
                            </p>
                            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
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
                                value={detailQuery.data.breakdown.suppressed.unsubscribe.toLocaleString("en-NG")}
                              />
                              <StatBlock
                                label="Manual"
                                value={detailQuery.data.breakdown.suppressed.manual.toLocaleString("en-NG")}
                              />
                            </div>
                            {!row.optional && detailQuery.data.breakdown.suppressed.total > 0 && (
                              <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                                Suppression applies even to this always-sent category. An address that
                                hard-bounced cannot receive anything, and continuing to try damages
                                deliverability for every other customer.
                              </p>
                            )}
                          </div>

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
              </section>
            );
          })}
        </div>
      </EmailListState>

      <p className="flex items-start gap-2 text-xs text-admin-muted-foreground">
        <Users className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>
          Consent and suppression are checked again for every recipient at the moment the email is sent,
          not just when it was counted here — so a customer who unsubscribes mid-campaign is not mailed.
        </span>
      </p>
    </div>
  );
}
