/**
 * Campaigns — a list of what has been sent, and a drill-in per campaign.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Cards, not a table
 *
 * It was a wide table with eleven columns. On the width this console is actually used at, that is a
 * horizontal scroll where the subject — the only thing that identifies a campaign — falls off the left
 * edge. A card shows the subject, the outcome and the date without scrolling, and the detail is one tap
 * away. Detail belongs in a detail view, which is also where a table of per-recipient records makes
 * sense.
 *
 * ## Two numbers, deliberately different
 *
 * The list shows "N sent of M at send". `M` is `recipient_count`, frozen when the audience was
 * resolved; `N` is what actually went out. Showing a single percentage would hide the gap, and the gap
 * is the whole diagnostic — 6,200 of 8,000 with 40 failed means 1,760 are still queued, which is a
 * completely different situation from 6,200 sent and 1,800 failed.
 *
 * The detail view then reports `observed` counts derived from the send LOG next to the campaign's own
 * counters. They should agree; showing both is what makes a disagreement visible rather than invisible.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { apiRequest } from "@/lib/queryClient";
import {
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  Clock,
  Plus,
  XCircle,
} from "lucide-react";
import { EmailListState, StatBlock } from "./ListState";

interface CampaignRow {
  id: number;
  category: string;
  subject: string;
  status: string;
  scope: string;
  workspaceId: string | null;
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  createdByEmail: string | null;
  createdAt: string;
  completedAt: string | null;
  lastError: string | null;
  events: { delivered: number; open: number; click: number; bounce: number; complaint: number };
}

interface DeliveryRecord {
  email: string;
  firstName: string | null;
  status: string;
  skipReason: string | null;
  providerMessageId: string | null;
  sentAt: string | null;
}

interface CampaignDetail {
  campaign: CampaignRow & { categoryLabel: string; preheader: string | null; body: string };
  records: DeliveryRecord[];
  recordCount: number;
  observed: { sent: number; failed: number; skipped: number; queued: number };
}

const STATUS_TONE: Record<string, string> = {
  draft: "bg-admin-muted text-admin-muted-foreground",
  queued: "bg-sky-500/15 text-sky-500",
  sending: "bg-sky-500/15 text-sky-500",
  completed: "bg-emerald-500/15 text-emerald-500",
  failed: "bg-destructive/15 text-destructive",
};

const RECORD_TONE: Record<string, string> = {
  sent: "bg-emerald-500/15 text-emerald-500",
  queued: "bg-sky-500/15 text-sky-500",
  failed: "bg-destructive/15 text-destructive",
  suppressed: "bg-destructive/15 text-destructive",
  unsubscribed: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
};

function StatusBadge({ status }: { status: string }) {
  const Icon =
    status === "completed" ? CheckCircle2 : status === "failed" ? XCircle : Clock;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
        STATUS_TONE[status] ?? "bg-admin-muted text-admin-muted-foreground"
      }`}
    >
      <Icon className="h-3 w-3" aria-hidden />
      {status}
    </span>
  );
}

function formatWhen(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? "—"
    : d.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "medium" });
}

export function EmailCampaigns({ onCompose }: { onCompose?: () => void } = {}) {
  const [openId, setOpenId] = useState<number | null>(null);

  const listQuery = useQuery<CampaignRow[]>({
    queryKey: ["/api/admin/email/campaigns"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/email/campaigns")).json(),
    /*
     * Polled only while the LIST is showing. A paced fan-out takes tens of minutes, and a static screen
     * would have an operator reloading to find out whether it is progressing.
     */
    refetchInterval: openId === null ? 15_000 : false,
  });

  const detailQuery = useQuery<CampaignDetail>({
    queryKey: ["/api/admin/email/campaigns", openId],
    queryFn: async () => (await apiRequest("GET", `/api/admin/email/campaigns/${openId}`)).json(),
    enabled: openId !== null,
    refetchInterval: 15_000,
  });

  // ── Detail view ───────────────────────────────────────────────────────────
  if (openId !== null) {
    const detail = detailQuery.data;
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={() => setOpenId(null)}
          className="flex items-center gap-2 text-sm text-admin-muted-foreground transition-colors hover:text-admin-content-foreground"
          data-testid="email-campaign-back"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          All campaigns
        </button>

        <EmailListState
          isLoading={detailQuery.isLoading}
          error={detailQuery.error}
          isEmpty={false}
          noun="this campaign"
          skeletonRows={4}
          onRetry={() => void detailQuery.refetch()}
        >
          {detail && (
            <div className="space-y-4">
              <section className="rounded-2xl border border-border/60 bg-card p-4 shadow-e1 sm:p-5">
                <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h1 className="break-words text-base font-semibold uppercase tracking-wide text-admin-content-foreground">
                      {detail.campaign.subject}
                    </h1>
                    <p className="mt-1 text-xs text-admin-muted-foreground">
                      {detail.campaign.categoryLabel} · authorised {formatWhen(detail.campaign.createdAt)}
                      {detail.campaign.createdByEmail && ` by ${detail.campaign.createdByEmail}`}
                    </p>
                  </div>
                  <StatusBadge status={detail.campaign.status} />
                </div>

                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <StatBlock
                    label="Audience at send"
                    value={detail.campaign.recipientCount.toLocaleString("en-NG")}
                    hint="Frozen when resolved"
                  />
                  <StatBlock
                    label="Sent"
                    value={detail.observed.sent.toLocaleString("en-NG")}
                    tone="good"
                    hint="Accepted by the provider"
                  />
                  <StatBlock
                    label="Skipped"
                    value={detail.observed.skipped.toLocaleString("en-NG")}
                    tone={detail.observed.skipped > 0 ? "warn" : "neutral"}
                    hint="Unsubscribed or suppressed"
                  />
                  <StatBlock
                    label="Failed"
                    value={detail.observed.failed.toLocaleString("en-NG")}
                    tone={detail.observed.failed > 0 ? "bad" : "neutral"}
                  />
                </div>

                {detail.observed.queued > 0 && (
                  <p className="mt-3 rounded-lg bg-sky-500/10 px-3 py-2 text-xs text-sky-500">
                    {detail.observed.queued.toLocaleString("en-NG")} still queued. Delivery is paced so a
                    campaign cannot delay a debit alert, so this finishes gradually.
                  </p>
                )}

                {/*
                 * The counters next to the log-derived numbers. They should agree; naming the
                 * disagreement is the point of showing both.
                 */}
                {detail.observed.sent !== detail.campaign.sentCount && (
                  <p className="mt-3 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    The campaign's own counter says {detail.campaign.sentCount.toLocaleString("en-NG")}{" "}
                    sent, but the send log holds {detail.observed.sent.toLocaleString("en-NG")}. Trust
                    the log — these should never differ, so this is worth investigating.
                  </p>
                )}

                {detail.campaign.lastError && (
                  <p className="mt-3 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    {detail.campaign.lastError}
                  </p>
                )}
              </section>

              <section className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-e1">
                <header className="border-b border-border/60 px-4 py-3 sm:px-5">
                  <h2 className="text-sm font-semibold text-admin-content-foreground">Message</h2>
                  {detail.campaign.preheader && (
                    <p className="mt-1 text-[11px] text-admin-muted-foreground">
                      Preview line: {detail.campaign.preheader}
                    </p>
                  )}
                </header>
                <div className="p-4 sm:p-5">
                  {/*
                   * The TEMPLATE as written, merge tags and all — rendered as text in a <pre>, never as
                   * HTML. This is the archive of what the operator wrote, not one recipient's copy.
                   */}
                  <pre className="whitespace-pre-wrap font-sans text-[13px] leading-relaxed text-admin-content-foreground">
                    {detail.campaign.body}
                  </pre>
                </div>
              </section>

              <section className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-e1">
                <header className="border-b border-border/60 px-4 py-3 sm:px-5">
                  <h2 className="text-sm font-semibold text-admin-content-foreground">
                    Delivery records
                  </h2>
                  <p className="mt-1 text-[11px] text-admin-muted-foreground">
                    Straight from the send log — the provider's own status per recipient, not derived
                    from the totals above.
                    {detail.recordCount > detail.records.length &&
                      ` Showing ${detail.records.length} of ${detail.recordCount}.`}
                  </p>
                </header>
                <div className="p-4 sm:p-5">
                  <EmailListState
                    isLoading={false}
                    error={null}
                    isEmpty={detail.records.length === 0}
                    noun="delivery records"
                    emptyHint="No recipient rows exist for this campaign, which means the audience resolved to nobody."
                  >
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="border-b border-border/60 text-left text-[11px] uppercase tracking-wide text-admin-muted-foreground">
                            <th className="px-2 py-2 font-medium">Recipient</th>
                            <th className="px-2 py-2 font-medium">Status</th>
                            <th className="px-2 py-2 font-medium">Provider id</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detail.records.map((r, i) => (
                            <tr
                              key={`${r.email}-${i}`}
                              className="border-b border-border/40 last:border-0"
                              data-testid={`email-delivery-record-${i}`}
                            >
                              <td className="px-2 py-2.5">
                                <p className="break-all text-[13px] text-admin-content-foreground">
                                  {r.email}
                                </p>
                                {r.sentAt && (
                                  <p className="text-[11px] text-admin-muted-foreground">
                                    {formatWhen(r.sentAt)}
                                  </p>
                                )}
                              </td>
                              <td className="px-2 py-2.5">
                                <span
                                  className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                    RECORD_TONE[r.status] ??
                                    "bg-admin-muted text-admin-muted-foreground"
                                  }`}
                                >
                                  {r.status}
                                </span>
                                {r.skipReason && (
                                  <p className="mt-1 max-w-[16rem] text-[11px] text-admin-muted-foreground">
                                    {r.skipReason}
                                  </p>
                                )}
                              </td>
                              <td className="px-2 py-2.5">
                                <span className="break-all font-mono text-[11px] text-admin-muted-foreground">
                                  {r.providerMessageId ?? "—"}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </EmailListState>
                </div>
              </section>
            </div>
          )}
        </EmailListState>
      </div>
    );
  }

  // ── List view ─────────────────────────────────────────────────────────────
  const rows = listQuery.data ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-admin-content-foreground">Campaigns</h1>
          <p className="mt-1 max-w-2xl text-sm text-admin-muted-foreground">
            Everything that has been sent, with the real delivery outcome for each recipient.
          </p>
        </div>
        {onCompose && (
          <Button onClick={onCompose} data-testid="email-campaigns-compose">
            <Plus className="mr-2 h-3.5 w-3.5" aria-hidden />
            Compose
          </Button>
        )}
      </div>

      <EmailListState
        isLoading={listQuery.isLoading}
        error={listQuery.error}
        isEmpty={rows.length === 0}
        noun="campaigns"
        emptyHint="Nothing has been sent through the Email module yet. Compose one to reach your customers."
        onRetry={() => void listQuery.refetch()}
      >
        <div className="space-y-2">
          {rows.map((row) => {
            const inFlight = row.recipientCount - row.sentCount - row.failedCount;
            return (
              <button
                key={row.id}
                type="button"
                onClick={() => setOpenId(row.id)}
                className="flex w-full items-center gap-3 rounded-2xl border border-border/60 bg-card p-4 text-left shadow-e1 transition-colors hover:border-border"
                data-testid={`email-campaign-row-${row.id}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="min-w-0 break-words text-sm font-semibold uppercase tracking-wide text-admin-content-foreground">
                      {row.subject}
                    </p>
                    <StatusBadge status={row.status} />
                  </div>
                  <p className="mt-1 text-[11px] text-admin-muted-foreground">
                    {row.category.replace(/_/g, " ")} · {formatWhen(row.createdAt)}
                    {row.scope === "tenant" && row.workspaceId && ` · workspace ${row.workspaceId}`}
                  </p>
                  <p className="mt-1.5 text-xs">
                    <span className="font-medium text-emerald-500">
                      {row.sentCount.toLocaleString("en-NG")} sent
                    </span>
                    <span className="text-admin-muted-foreground">
                      {" "}
                      of {row.recipientCount.toLocaleString("en-NG")} at send
                    </span>
                    {row.failedCount > 0 && (
                      <span className="text-destructive">
                        {" · "}
                        {row.failedCount.toLocaleString("en-NG")} failed
                      </span>
                    )}
                    {inFlight > 0 && row.status !== "completed" && (
                      <span className="text-sky-500">
                        {" · "}
                        {inFlight.toLocaleString("en-NG")} queued
                      </span>
                    )}
                  </p>
                  {(row.events.bounce > 0 || row.events.open > 0) && (
                    <p className="mt-1 text-[11px] text-admin-muted-foreground">
                      {row.events.delivered.toLocaleString("en-NG")} delivered ·{" "}
                      {row.events.open.toLocaleString("en-NG")} opened
                      {row.events.bounce > 0 && (
                        <span className="text-amber-500">
                          {" · "}
                          {row.events.bounce.toLocaleString("en-NG")} bounced
                        </span>
                      )}
                    </p>
                  )}
                </div>
                <ChevronRight
                  className="h-4 w-4 shrink-0 text-admin-muted-foreground"
                  aria-hidden
                />
              </button>
            );
          })}
        </div>

        <p className="mt-4 text-xs text-admin-muted-foreground">
          <strong className="font-medium text-admin-content-foreground">Sent</strong> means the provider
          accepted the message.{" "}
          <strong className="font-medium text-admin-content-foreground">Delivered</strong> is a later
          event from the provider — a message can be accepted and then bounce, so the two are counted
          separately.
        </p>
      </EmailListState>
    </div>
  );
}
