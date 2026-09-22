/**
 * The security queue that replaces the operator's email inbox.
 *
 * ## Why this exists as a component rather than a block inside Admin.tsx
 *
 * The Security tab already listed events, and that list is why security alerts were being
 * emailed to a personal inbox: it showed the newest hundred rows, with no filters, no
 * pagination, and no way to mark one as dealt with. There was no such thing as an
 * outstanding event, so the panel could not tell anybody that something needed attention,
 * and email was doing that job — badly, because a channel that fires for every recurrence
 * of a condition lasting days is a channel people stop reading.
 *
 * Turning it into a queue needs filter state, pagination state, selection state and a
 * mutation. Four pieces of state inline in a 6,000-line component is how that file got to
 * 6,000 lines, so this follows `ComplianceTabs.tsx` and `SupportCenter.tsx` instead.
 *
 * ## What "outstanding" means here
 *
 * The default view is `state=open` and severity `high` or above, because that is the set
 * that used to generate email. Low-severity events are recorded for forensics and require
 * no response — `admin_session_ip_drift` fires on nearly every request from a mobile
 * network — so including them by default would put a permanent four-figure backlog on the
 * screen, which fails in exactly the same way the flooded inbox did.
 */

import React, { useMemo, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { formatDate } from "@/lib/formatDate";
import { useToast } from "@/hooks/use-toast";
import { Shield, CheckCircle2, Loader2, RefreshCw, Inbox, AlertTriangle } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";

export interface SecurityEventRow {
  id: number;
  type: string;
  severity: string;
  userId: string | null;
  ipAddress: string | null;
  endpoint: string | null;
  details: string | null;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  acknowledgedNote: string | null;
}

export interface SecurityEventPage {
  events: SecurityEventRow[];
  total: number;
  /**
   * True when `total` is a floor rather than the exact count.
   *
   * The server counts a bounded subquery, because an exact `count(*)` over append-only telemetry
   * is a full scan whose cost rises forever — and it rose far enough to time the request out,
   * which is what made this panel fail to load at all. Rendered as "10,000+" so the figure is
   * never presented as exact.
   */
  totalIsCapped?: boolean;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface SecurityEventSummary {
  bySeverity: Record<string, number>;
  needsAttention: number;
  total: number;
}

const PAGE_SIZE = 50;

/** `all` is offered but is not the default — see the docblock. */
export const SECURITY_STATES = ["open", "acknowledged", "all"] as const;
export type SecurityState = (typeof SECURITY_STATES)[number];

export const SECURITY_SEVERITIES = ["", "critical", "high", "medium", "low"] as const;

/*
 * Four severities, four VISUALLY DISTINCT styles, all from design tokens.
 *
 * The ramp used to be a raw palette one — red, orange, yellow, grey. Converting it to tokens
 * naively maps both orange and yellow onto `warning`, which silently merges "high" and
 * "medium" into the same badge; `severityStyle`'s own test caught exactly that. `pending` is
 * the fourth token in the same warm family, so the ramp keeps four steps:
 *
 *     critical  destructive   high  warning   medium  pending   low  muted
 *
 * If a future pass touches these, the constraint to preserve is DISTINCTNESS, not the hue.
 * An operator triaging a queue reads the badge to rank the row.
 */
const SEVERITY_STYLES: Record<string, string> = {
  critical: "bg-destructive-surface text-destructive",
  high: "bg-warning-surface text-warning",
  medium: "bg-pending-surface text-pending",
  low: "bg-muted text-muted-foreground",
};

export function severityStyle(severity: string): string {
  return SEVERITY_STYLES[severity] ?? "bg-muted text-muted-foreground";
}

/**
 * Build the querystring for a filter set.
 *
 * Extracted and exported so a test can assert it without rendering: the empty-string
 * severity must be OMITTED rather than sent as `severity=`, which the server would treat as
 * a filter on the empty string and return nothing for.
 */
export function securityEventsQuery(params: {
  state: SecurityState;
  severity: string;
  type: string;
  offset: number;
  limit?: number;
}): string {
  const search = new URLSearchParams();
  search.set("limit", String(params.limit ?? PAGE_SIZE));
  search.set("offset", String(params.offset));
  if (params.state !== "all") search.set("state", params.state);
  if (params.severity) search.set("severity", params.severity);
  if (params.type.trim()) search.set("type", params.type.trim());
  return search.toString();
}

export function SecurityEventLog({ active }: { active: boolean }) {
  const { toast } = useToast();
  const [state, setState] = useState<SecurityState>("open");
  const [severity, setSeverity] = useState<string>("");
  const [typeFilter, setTypeFilter] = useState("");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Set<number>>(new Set());

  const search = securityEventsQuery({ state, severity, type: typeFilter, offset });

  /*
   * `isError` is read, and that is not a detail.
   *
   * It was not, and the consequence was the worst failure mode this panel has. On any failed
   * request — an expired session, a 500, a dropped connection — `data` is `undefined`, so
   * `events` fell back to `[]` and the component rendered "No security events match these
   * filters." An operator asking "is anything attacking us right now" was answered "no" by a
   * panel that had not managed to ask.
   *
   * This was found while hunting a mobile launch crash: a report was posted to
   * `/api/client-error`, accepted, and then could not be found here — and there was no way to
   * tell from the screen whether the queue was empty or the query had failed. Same shape as the
   * audit checks that reported ENOENT as a HIGH finding: a control that cannot run must say so,
   * never render as a pass.
   */
  const { data, isLoading, isFetching, isError, error, refetch } = useQuery<SecurityEventPage>({
    queryKey: ["/api/admin/security-events", search],
    queryFn: async () =>
      (await apiRequest("GET", `/api/admin/security-events?${search}`)).json(),
    enabled: active,
    staleTime: 30 * 1000,
    refetchInterval: active ? 30_000 : false,
  });

  const events = data?.events ?? [];
  const total = data?.total ?? 0;
  const totalIsCapped = data?.totalIsCapped ?? false;

  const acknowledge = useMutation({
    mutationFn: async (payload: { ids: number[]; note?: string }) =>
      (
        await apiRequest("POST", `/api/admin/security-events/acknowledge`, payload)
      ).json(),
    onSuccess: (result: { acknowledged: number }) => {
      setSelected(new Set());
      /*
       * Both the list and the badge count. They are separate queries on purpose — the badge
       * has to stay correct while a different tab is open — so acknowledging has to
       * invalidate both or the tab keeps claiming work that is done.
       */
      queryClient.invalidateQueries({ queryKey: ["/api/admin/security-events"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/security-events/summary"] });
      toast({
        title: `${result.acknowledged} event${result.acknowledged === 1 ? "" : "s"} acknowledged`,
      });
    },
    onError: (err: any) => {
      toast({
        title: "Could not acknowledge",
        description: err?.message ?? "Please try again.",
        variant: "destructive",
      });
    },
  });

  /** Only unacknowledged rows are selectable — re-acknowledging is a no-op server-side. */
  const selectableIds = useMemo(
    () => events.filter((ev) => !ev.acknowledgedAt).map((ev) => ev.id),
    [events],
  );
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.has(id));

  const toggle = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const applyFilter = (fn: () => void) => {
    fn();
    // Any filter change invalidates the current page number: staying on page 4 of a
    // narrower result set shows an empty list that looks like "no events".
    setOffset(0);
    setSelected(new Set());
  };

  return (
    <div className="bg-card border border-border/50 rounded-2xl p-5 space-y-4 shadow-e1">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="font-semibold flex items-center gap-2">
            <Shield className="w-4 h-4 text-warning" />
            Security Event Log
          </h3>
          <p className="text-micro text-muted-foreground mt-1">
            High and critical events are no longer emailed. This is where they are worked.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => refetch()}
          disabled={isFetching}
          data-testid="button-refresh-security-events"
        >
          {isFetching ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <RefreshCw className="w-3.5 h-3.5" />
          )}
          <span className="ml-1.5">Refresh</span>
        </Button>
      </div>

      {/* ── Filters ─────────────────────────────────────────────────────────── */}
      <div className="flex items-center gap-2 flex-wrap">
        <div className="flex rounded-lg border border-border/60 overflow-hidden">
          {SECURITY_STATES.map((s) => (
            <button
              key={s}
              onClick={() => applyFilter(() => setState(s))}
              data-testid={`filter-state-${s}`}
              className={`text-xs px-3 py-1.5 font-medium capitalize transition-colors ${
                state === s ? "bg-primary text-primary-foreground" : "hover:bg-muted"
              }`}
            >
              {s}
            </button>
          ))}
        </div>

        <select
          value={severity}
          onChange={(e) => applyFilter(() => setSeverity(e.target.value))}
          data-testid="filter-severity"
          className="text-xs bg-background border border-border/60 rounded-lg px-2 py-1.5"
        >
          <option value="">All severities</option>
          <option value="critical">Critical</option>
          <option value="high">High</option>
          <option value="medium">Medium</option>
          <option value="low">Low</option>
        </select>

        <input
          value={typeFilter}
          onChange={(e) => applyFilter(() => setTypeFilter(e.target.value))}
          placeholder="Filter by event type…"
          data-testid="filter-type"
          className="text-xs bg-background border border-border/60 rounded-lg px-2.5 py-1.5 flex-1 min-w-[180px]"
        />
      </div>

      {/* ── Bulk action ─────────────────────────────────────────────────────── */}
      {selectableIds.length > 0 && (
        <div className="flex items-center justify-between gap-3 bg-muted/40 border border-border/40 rounded-xl px-3 py-2">
          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={() =>
                setSelected(allSelected ? new Set() : new Set(selectableIds))
              }
              data-testid="checkbox-select-all-security"
            />
            <span>
              {selected.size > 0
                ? `${selected.size} selected`
                : `Select all ${selectableIds.length} on this page`}
            </span>
          </label>
          <Button
            size="sm"
            disabled={selected.size === 0 || acknowledge.isPending}
            onClick={() => acknowledge.mutate({ ids: [...selected] })}
            data-testid="button-acknowledge-security"
          >
            {acknowledge.isPending ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5" />
            )}
            <span className="ml-1.5">Acknowledge</span>
          </Button>
        </div>
      )}

      {/* ── List ────────────────────────────────────────────────────────────── */}
      {isLoading ? (
        <div className="space-y-2">
          {[...Array(5)].map((_, i) => (
            <Skeleton key={i} className="h-12 rounded-xl" />
          ))}
        </div>
      ) : isError ? (
        /*
         * Checked BEFORE the empty state, because the empty state is a claim about the world
         * ("there are no events") and this is a claim about us ("we could not find out"). Getting
         * the order wrong is what made a broken query look like a clean queue.
         */
        <div
          className="text-center py-10 border border-destructive/30 bg-destructive/5 rounded-xl"
          data-testid="security-events-error"
        >
          <AlertTriangle className="w-10 h-10 mx-auto mb-2 text-destructive opacity-70" />
          <p className="text-sm font-semibold text-destructive">
            Could not load the security queue.
          </p>
          <p className="text-xs text-muted-foreground mt-1 px-4">
            This is <strong>not</strong> the same as there being no events — nothing is known
            either way until this succeeds.
          </p>
          <p className="text-micro text-muted-foreground mt-2 px-4 break-words">
            {error instanceof Error ? error.message : "Unknown error"}
          </p>
          <button
            type="button"
            onClick={() => void refetch()}
            className="mt-3 text-xs font-medium underline underline-offset-2 text-destructive min-h-11 px-4"
          >
            Try again
          </button>
        </div>
      ) : !events.length ? (
        <div className="text-center py-10 text-muted-foreground" data-testid="security-events-empty">
          <Inbox className="w-10 h-10 mx-auto mb-2 opacity-30" />
          <p className="text-sm">
            {state === "open"
              ? "Nothing outstanding. Every event has been acknowledged."
              : "No security events match these filters."}
          </p>
        </div>
      ) : (
        <div className="space-y-1.5">
          {events.map((ev) => (
            <div
              key={ev.id}
              className={`bg-background border rounded-xl px-3 py-2.5 flex items-start gap-3 ${
                ev.acknowledgedAt ? "border-border/30 opacity-60" : "border-border/40"
              }`}
              data-testid={`security-event-${ev.id}`}
            >
              {ev.acknowledgedAt ? (
                <CheckCircle2 className="w-4 h-4 text-success shrink-0 mt-0.5" />
              ) : (
                <input
                  type="checkbox"
                  checked={selected.has(ev.id)}
                  onChange={() => toggle(ev.id)}
                  className="mt-1 shrink-0"
                  data-testid={`checkbox-security-${ev.id}`}
                />
              )}
              <span
                className={`text-micro font-bold uppercase tracking-wide px-1.5 py-0.5 rounded shrink-0 mt-0.5 ${severityStyle(ev.severity)}`}
              >
                {ev.severity}
              </span>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-mono font-semibold">{ev.type}</span>
                  {ev.endpoint && (
                    <span className="text-micro text-muted-foreground">{ev.endpoint}</span>
                  )}
                </div>
                {/*
                  Not truncated. `details` on the events that matter is a written
                  instruction — "Chase 9PSB, or clear identityStatus via PATCH
                  /api/admin/users/:userId/kyc" — and the previous list clipped it to one
                  line, so the only actionable part of the record was the part the email
                  showed and the console did not.
                */}
                <p className="text-micro text-muted-foreground mt-0.5 break-words">
                  {ev.ipAddress && <>{ev.ipAddress} · </>}
                  {ev.details ?? "No details"}
                </p>
                {ev.userId && (
                  <p className="text-micro text-muted-foreground/70 mt-0.5 font-mono">
                    user {ev.userId}
                  </p>
                )}
                {ev.acknowledgedAt && (
                  <p className="text-micro text-success mt-1">
                    Acknowledged {formatDate(ev.acknowledgedAt, "MMM d HH:mm")}
                    {ev.acknowledgedNote ? ` — ${ev.acknowledgedNote}` : ""}
                  </p>
                )}
              </div>
              <p className="text-micro text-muted-foreground shrink-0 whitespace-nowrap">
                {formatDate(ev.createdAt, "MMM d HH:mm")}
              </p>
            </div>
          ))}
        </div>
      )}

      {/* ── Pagination ──────────────────────────────────────────────────────── */}
      {total > 0 && (
        <div className="flex items-center justify-between gap-3 pt-1">
          <p className="text-micro text-muted-foreground" data-testid="security-events-range">
            {offset + 1}–{offset + events.length} of {total.toLocaleString()}
            {totalIsCapped ? "+" : ""}
          </p>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={offset === 0}
              onClick={() => {
                setOffset(Math.max(0, offset - PAGE_SIZE));
                setSelected(new Set());
              }}
              data-testid="button-security-prev"
            >
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!data?.hasMore}
              onClick={() => {
                setOffset(offset + PAGE_SIZE);
                setSelected(new Set());
              }}
              data-testid="button-security-next"
            >
              Next
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
