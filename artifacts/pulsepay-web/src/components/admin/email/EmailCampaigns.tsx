/**
 * Campaigns — every send, and what became of it.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why `sent` and `failed` are shown separately from `recipients`
 *
 * Three numbers, not one progress bar. The gap between them is the diagnostic: a campaign showing
 * 8,000 recipients / 6,200 sent / 40 failed has 1,760 still in the queue, and that is a completely
 * different situation from 8,000 / 6,200 / 1,800 — which is finished and one recipient in five never
 * got it. A single "delivered %" cannot express the difference.
 *
 * ## Why `delivered` is not the same as `sent`
 *
 * `sent` means the provider ACCEPTED the message. `delivered` is an event the provider reported
 * afterwards, and a message can be accepted and then bounce. They are two columns because collapsing
 * them would let a campaign report a delivery that never happened — the same class of lie the bill
 * screens used to tell by reporting a handover as a completion.
 */
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { BarChart3 } from "lucide-react";
import { EmailListState } from "./ListState";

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

const STATUS_TONE: Record<string, string> = {
  draft: "bg-admin-muted text-admin-muted-foreground",
  queued: "bg-sky-500/15 text-sky-500",
  sending: "bg-sky-500/15 text-sky-500",
  completed: "bg-emerald-500/15 text-emerald-500",
  failed: "bg-destructive/15 text-destructive",
};

function formatWhen(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" });
}

export function EmailCampaigns() {
  const query = useQuery<CampaignRow[]>({
    queryKey: ["/api/admin/email/campaigns"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/email/campaigns")).json(),
    /*
     * Polled while a campaign is in flight. A paced fan-out takes tens of minutes, and a static screen
     * would have an operator reloading to find out whether it is progressing.
     */
    refetchInterval: 15_000,
  });

  const rows = query.data ?? [];

  return (
    <div className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-e1">
      <header className="flex items-center gap-2 border-b border-border/60 px-5 py-4">
        <BarChart3 className="h-4 w-4 text-admin-muted-foreground" aria-hidden />
        <h2 className="text-sm font-semibold text-admin-content-foreground">Campaigns</h2>
        {rows.length > 0 && (
          <span className="ml-auto text-xs text-admin-muted-foreground">{rows.length} shown</span>
        )}
      </header>

      <div className="p-5">
        <EmailListState
          isLoading={query.isLoading}
          error={query.error}
          isEmpty={rows.length === 0}
          noun="campaigns"
          emptyHint="Nothing has been sent through the Email module yet. Compose one to reach your customers."
          onRetry={() => void query.refetch()}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border/60 text-left text-[11px] uppercase tracking-wide text-admin-muted-foreground">
                  <th className="px-3 py-2 font-medium">Subject</th>
                  <th className="px-3 py-2 font-medium">Category</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 text-right font-medium">Recipients</th>
                  <th className="px-3 py-2 text-right font-medium">Sent</th>
                  <th className="px-3 py-2 text-right font-medium">Failed</th>
                  <th className="px-3 py-2 text-right font-medium">Delivered</th>
                  <th className="px-3 py-2 text-right font-medium">Opened</th>
                  <th className="px-3 py-2 text-right font-medium">Clicked</th>
                  <th className="px-3 py-2 text-right font-medium">Bounced</th>
                  <th className="px-3 py-2 font-medium">Created</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const inFlight = row.recipientCount - row.sentCount - row.failedCount;
                  return (
                    <tr
                      key={row.id}
                      className="border-b border-border/40 last:border-0"
                      data-testid={`email-campaign-row-${row.id}`}
                    >
                      <td className="max-w-xs px-3 py-3">
                        <p className="truncate font-medium text-admin-content-foreground">{row.subject}</p>
                        <p className="text-[11px] text-admin-muted-foreground">
                          {row.createdByEmail ?? "unknown sender"}
                          {/*
                           * The scope is shown only for a tenant send. A platform campaign is the normal
                           * case and labelling every row "platform" would be noise that hides the
                           * exception.
                           */}
                          {row.scope === "tenant" && row.workspaceId && ` · workspace ${row.workspaceId}`}
                        </p>
                        {row.lastError && (
                          <p className="mt-1 text-[11px] text-destructive">{row.lastError}</p>
                        )}
                      </td>
                      <td className="px-3 py-3 text-admin-muted-foreground">{row.category}</td>
                      <td className="px-3 py-3">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            STATUS_TONE[row.status] ?? "bg-admin-muted text-admin-muted-foreground"
                          }`}
                        >
                          {row.status}
                        </span>
                        {inFlight > 0 && row.status !== "completed" && (
                          <p className="mt-1 text-[11px] text-admin-muted-foreground">
                            {inFlight.toLocaleString("en-NG")} still queued
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums text-admin-content-foreground">
                        {row.recipientCount.toLocaleString("en-NG")}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums text-admin-content-foreground">
                        {row.sentCount.toLocaleString("en-NG")}
                      </td>
                      <td
                        className={`px-3 py-3 text-right tabular-nums ${
                          row.failedCount > 0 ? "text-destructive" : "text-admin-muted-foreground"
                        }`}
                      >
                        {row.failedCount.toLocaleString("en-NG")}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums text-admin-muted-foreground">
                        {row.events.delivered.toLocaleString("en-NG")}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums text-admin-muted-foreground">
                        {row.events.open.toLocaleString("en-NG")}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums text-admin-muted-foreground">
                        {row.events.click.toLocaleString("en-NG")}
                      </td>
                      <td
                        className={`px-3 py-3 text-right tabular-nums ${
                          row.events.bounce > 0 ? "text-amber-500" : "text-admin-muted-foreground"
                        }`}
                      >
                        {row.events.bounce.toLocaleString("en-NG")}
                      </td>
                      <td className="px-3 py-3 text-[11px] text-admin-muted-foreground">
                        {formatWhen(row.createdAt)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <p className="mt-4 text-xs text-admin-muted-foreground">
            <strong className="font-medium text-admin-content-foreground">Sent</strong> means the
            provider accepted the message.{" "}
            <strong className="font-medium text-admin-content-foreground">Delivered</strong> is a later
            event from the provider — a message can be accepted and then bounce, so the two are counted
            separately.
            {/*
             * Stated on the screen rather than left to a reader's assumption. This distinction is the
             * one people get wrong about email metrics, and reading `sent` as `delivered` overstates
             * reach by exactly the bounce rate.
             */}
          </p>
        </EmailListState>
      </div>
    </div>
  );
}
