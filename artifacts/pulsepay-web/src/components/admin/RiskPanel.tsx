/**
 * Risk & High Spenders.
 * ─────────────────────────────────────────────────────────────────────────────
 * The queue of accounts that crossed a monitoring threshold, and the thresholds themselves.
 *
 * ── THE FILTER IS THE FEATURE ────────────────────────────────────────────────
 *
 * A threshold set at or below a customer's own tier ceiling flags them for using the allowance
 * they are entitled to — every single day. So the queue defaults to "unusual only": flags
 * carrying `atTierCeiling = false`, meaning the customer exceeded what their tier normally
 * permits rather than merely reaching it.
 *
 * Compliance owns the figures, not us, and they are configurable — so this cannot rely on any
 * particular number being safe. (They currently sit above Tier 2's limits, at ₦500,000 single
 * and ₦1,000,000 daily, but that is a setting and not a guarantee.) The filter is what keeps the
 * queue readable if they are ever lowered: a queue that opens onto mostly-compliant customers
 * stops being read, which costs more than having none, because it looks like coverage. The
 * "all flags" toggle is one click away for anyone who wants the full picture.
 */

import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { AlertTriangle, ShieldCheck, TrendingUp, Loader2 } from "lucide-react";

export interface HighValueFlagRow {
  id: number;
  userId: string;
  trigger: string;
  currency: string;
  observedAmount: string;
  thresholdAmount: string;
  kycTier: number | null;
  atTierCeiling: boolean;
  status: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  createdAt: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  riskRating: string | null;
  pndRestrictedAt: string | null;
  isSuspended: boolean | null;
}

export interface RiskSummary {
  open: number;
  openUnusual: number;
  reviewed: number;
  thresholds: {
    nairaSingleTxn: number;
    nairaDailyCum: number;
    nairaMonthlyCum: number;
    usdSingleTxn: number;
    usdMonthlyCum: number;
  };
}

/** Human labels for the five windows. Exported so a test can assert none is missing. */
export const TRIGGER_LABELS: Record<string, string> = {
  naira_single: "Single transfer",
  naira_daily: "24-hour total",
  naira_monthly: "30-day total",
  usd_single: "Single card charge",
  usd_monthly: "30-day card total",
};

export function formatAmount(currency: string, raw: string): string {
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return raw;
  return currency === "USD"
    ? `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const PAGE_SIZE = 25;

export function RiskPanel({ active }: { active: boolean }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  // Defaults to the narrowed view. See the note at the top of this file.
  const [unusualOnly, setUnusualOnly] = useState(true);
  const [status, setStatus] = useState<"open" | "reviewed" | "all">("open");
  const [offset, setOffset] = useState(0);
  const [note, setNote] = useState("");
  const [selected, setSelected] = useState<Set<number>>(new Set());

  const search = `?status=${status}&unusualOnly=${unusualOnly}&limit=${PAGE_SIZE}&offset=${offset}`;

  const { data: summary } = useQuery<RiskSummary>({
    queryKey: ["/api/admin/risk/summary"],
    queryFn: async () => (await apiRequest("GET", `/api/admin/risk/summary`)).json(),
    enabled: active,
    staleTime: 30_000,
    refetchInterval: active ? 60_000 : false,
  });

  const { data, isLoading, isError, refetch } = useQuery<{ flags: HighValueFlagRow[]; hasMore: boolean }>({
    queryKey: ["/api/admin/risk/high-spenders", search],
    queryFn: async () => (await apiRequest("GET", `/api/admin/risk/high-spenders${search}`)).json(),
    enabled: active,
    staleTime: 30_000,
  });

  const reviewMutation = useMutation({
    mutationFn: async (ids: number[]) =>
      (await apiRequest("POST", `/api/admin/risk/high-spenders/review`, { ids, note: note || undefined })).json(),
    onSuccess: (res: any) => {
      // Both keys, because the header counts and the sidebar badge read the summary while the
      // list reads its own query — invalidating one would leave the other stale.
      queryClient.invalidateQueries({ queryKey: ["/api/admin/risk/high-spenders"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/risk/summary"] });
      setSelected(new Set());
      setNote("");
      toast({ title: "Marked reviewed", description: `${res?.reviewed ?? 0} flag(s) closed.` });
    },
    onError: (e: any) =>
      toast({ title: "Error", description: e.message || "Could not mark reviewed.", variant: "destructive" }),
  });

  const flags = data?.flags ?? [];
  const toggle = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  /** Any filter change resets paging and the selection, which no longer refers to what is shown. */
  const applyFilter = (fn: () => void) => {
    fn();
    setOffset(0);
    setSelected(new Set());
  };

  return (
    <div className="space-y-4" data-testid="risk-panel">
      <div className="grid gap-3 sm:grid-cols-3">
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-2 text-muted-foreground text-xs uppercase tracking-wide">
              <AlertTriangle className="w-3.5 h-3.5" /> Needs review
            </div>
            <p className="text-2xl font-bold mt-1" data-testid="risk-open-unusual">
              {summary?.openUnusual ?? "—"}
            </p>
            <p className="text-xs text-muted-foreground mt-1">Above the customer's own tier allowance</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-2 text-muted-foreground text-xs uppercase tracking-wide">
              <TrendingUp className="w-3.5 h-3.5" /> All open flags
            </div>
            <p className="text-2xl font-bold mt-1" data-testid="risk-open-total">{summary?.open ?? "—"}</p>
            <p className="text-xs text-muted-foreground mt-1">Includes customers at their tier ceiling</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-2 text-muted-foreground text-xs uppercase tracking-wide">
              <ShieldCheck className="w-3.5 h-3.5" /> Reviewed
            </div>
            <p className="text-2xl font-bold mt-1">{summary?.reviewed ?? "—"}</p>
          </CardContent>
        </Card>
      </div>

      {/*
        The active thresholds, shown rather than left in the source. They are configurable now,
        so "flagged against what?" cannot be answered by reading the code.
      */}
      {summary?.thresholds && (
        <Card>
          <CardContent className="p-4 text-xs text-muted-foreground space-y-1">
            <p className="font-semibold text-foreground uppercase tracking-wide text-[11px]">Active thresholds</p>
            <p>
              Naira — single {formatAmount("NGN", String(summary.thresholds.nairaSingleTxn))}, 24h{" "}
              {formatAmount("NGN", String(summary.thresholds.nairaDailyCum))}, 30d{" "}
              {formatAmount("NGN", String(summary.thresholds.nairaMonthlyCum))}
            </p>
            <p>
              USD cards — single {formatAmount("USD", String(summary.thresholds.usdSingleTxn))}, 30d{" "}
              {formatAmount("USD", String(summary.thresholds.usdMonthlyCum))}
            </p>
            <p className="text-[11px] pt-1">
              Change these in <strong>Controls → Settings</strong> (<code>naira_high_value_single_txn</code> and
              friends). The naira defaults match Tier 2's own limits, so compliant Tier 2 customers appear in
              "all open flags" — use "Needs review" for genuinely unusual activity.
            </p>
          </CardContent>
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant={unusualOnly ? "default" : "outline"}
          onClick={() => applyFilter(() => setUnusualOnly(true))}
          data-testid="risk-filter-unusual"
        >
          Needs review
        </Button>
        <Button
          size="sm"
          variant={!unusualOnly ? "default" : "outline"}
          onClick={() => applyFilter(() => setUnusualOnly(false))}
          data-testid="risk-filter-all"
        >
          All flags
        </Button>
        <span className="mx-1 h-5 w-px bg-border" />
        {(["open", "reviewed", "all"] as const).map((s) => (
          <Button
            key={s}
            size="sm"
            variant={status === s ? "secondary" : "ghost"}
            onClick={() => applyFilter(() => setStatus(s))}
            data-testid={`risk-status-${s}`}
          >
            {s}
          </Button>
        ))}
      </div>

      {isLoading && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground p-4">
          <Loader2 className="w-4 h-4 animate-spin" /> Loading flags…
        </div>
      )}

      {/*
        Rendered rather than falling back to an empty list. A failed request that shows
        "no flagged accounts" reports a pass for a control that could not run — the same
        mistake SecurityEventLog documents having made.
      */}
      {isError && (
        <Card className="border-destructive/40">
          <CardContent className="p-4 text-sm">
            <p className="font-semibold text-destructive">Could not load the risk queue.</p>
            <p className="text-muted-foreground mt-1">
              This is not "no flagged accounts" — the check did not run.
            </p>
            <Button size="sm" variant="outline" className="mt-3" onClick={() => refetch()}>
              Retry
            </Button>
          </CardContent>
        </Card>
      )}

      {!isLoading && !isError && flags.length === 0 && (
        <Card>
          <CardContent className="p-6 text-sm text-muted-foreground text-center">
            No flags match this filter.
          </CardContent>
        </Card>
      )}

      {flags.map((flag) => (
        <Card key={flag.id} data-testid={`risk-flag-${flag.id}`}>
          <CardContent className="p-4 space-y-2">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-semibold text-sm truncate">
                  {[flag.firstName, flag.lastName].filter(Boolean).join(" ") || flag.email || flag.userId}
                </p>
                <p className="text-xs text-muted-foreground truncate">{flag.email}</p>
              </div>
              <div className="text-right shrink-0">
                <p className="font-bold text-sm">{formatAmount(flag.currency, flag.observedAmount)}</p>
                <p className="text-[11px] text-muted-foreground">
                  {TRIGGER_LABELS[flag.trigger] ?? flag.trigger}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5 text-[11px]">
              <span className="px-2 py-0.5 rounded-full bg-muted">Tier {flag.kycTier ?? "?"}</span>
              <span className="px-2 py-0.5 rounded-full bg-muted">
                threshold {formatAmount(flag.currency, flag.thresholdAmount)}
              </span>
              {flag.atTierCeiling ? (
                /*
                  The label that stops this queue becoming noise: this customer stayed inside the
                  allowance their tier grants. Large, not unusual.
                */
                <span className="px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                  within tier allowance
                </span>
              ) : (
                <span className="px-2 py-0.5 rounded-full bg-destructive/15 text-destructive font-medium">
                  above tier allowance
                </span>
              )}
              {flag.riskRating && flag.riskRating !== "LOW" && (
                <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-400">
                  risk {flag.riskRating}
                </span>
              )}
              {flag.pndRestrictedAt && (
                <span className="px-2 py-0.5 rounded-full bg-destructive/15 text-destructive font-medium">
                  under PND
                </span>
              )}
              {flag.isSuspended && (
                <span className="px-2 py-0.5 rounded-full bg-destructive/15 text-destructive font-medium">
                  suspended
                </span>
              )}
            </div>

            <p className="text-[11px] text-muted-foreground">
              {new Date(flag.createdAt).toLocaleString()}
              {flag.status === "reviewed" && flag.reviewedBy
                ? ` · reviewed by ${flag.reviewedBy}${flag.reviewNote ? ` — ${flag.reviewNote}` : ""}`
                : ""}
            </p>

            {flag.status === "open" && (
              <label className="flex items-center gap-2 text-xs cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={selected.has(flag.id)}
                  onChange={() => toggle(flag.id)}
                  data-testid={`risk-select-${flag.id}`}
                />
                Select for review
              </label>
            )}
          </CardContent>
        </Card>
      ))}

      {selected.size > 0 && (
        <Card className="border-primary/40">
          <CardContent className="p-4 space-y-2">
            <p className="text-sm font-semibold">{selected.size} flag(s) selected</p>
            <Input
              placeholder="Review note (optional) — e.g. known trader, verified source of funds"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="text-sm"
              data-testid="risk-review-note"
            />
            <Button
              size="sm"
              onClick={() => reviewMutation.mutate([...selected])}
              disabled={reviewMutation.isPending}
              data-testid="risk-review-submit"
            >
              {reviewMutation.isPending ? "Saving…" : "Mark reviewed"}
            </Button>
            <p className="text-[11px] text-muted-foreground">
              Closing a flag lets a new one be raised if the behaviour continues — that second flag
              is the signal worth acting on.
            </p>
          </CardContent>
        </Card>
      )}

      <div className="flex items-center justify-between text-xs text-muted-foreground pt-2">
        <span>
          {flags.length > 0 ? `${offset + 1}–${offset + flags.length}` : "0"}
          {data?.hasMore ? "+" : ""}
        </span>
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={offset === 0}
            onClick={() => { setOffset(Math.max(0, offset - PAGE_SIZE)); setSelected(new Set()); }}
            data-testid="risk-prev"
          >
            Prev
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!data?.hasMore}
            onClick={() => { setOffset(offset + PAGE_SIZE); setSelected(new Set()); }}
            data-testid="risk-next"
          >
            Next
          </Button>
        </div>
      </div>
    </div>
  );
}
