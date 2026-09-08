/**
 * Subscribers — consent state per category, and the suppression list.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What this screen deliberately does NOT show: a "subscriber count"
 *
 * There is no row in `email_preferences` for a customer who has never made a choice, because no row
 * MEANS subscribed. So the number of subscribers is the user base minus the opt-outs — and counting
 * preference rows would report a brand-new product as having zero subscribers when in fact it has all of
 * them.
 *
 * That is the whole reason the table is shaped that way, and a screen that displayed a row count as a
 * subscriber count would undo it in the one place operators actually look. So this screen reports
 * DECISIONS: how many people opted out, how many explicitly opted back in, and how many addresses are
 * suppressed. The receiving figure lives on Audiences, where it is computed by the same function the
 * sender uses.
 *
 * ## Why un-suppressing is presented as consequential
 *
 * Removing a suppression is a privileged action with a cost borne by OTHER customers: mailing an address
 * that genuinely rejects us degrades the sending domain's reputation, and that reputation is what
 * delivers everybody's OTPs and debit alerts. The confirmation says so rather than treating it as an
 * undo.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";
import { Search, ShieldOff, UserCheck } from "lucide-react";
import { EmailListState, InlineSpinner, StatBlock } from "./ListState";

interface SubscriberSummary {
  optOutsByCategory: Record<string, number>;
  explicitOptInsByCategory: Record<string, number>;
  suppressionsByReason: { bounce: number; complaint: number; unsubscribe: number; manual: number };
  suppressionTotal: number;
  note: string;
}

interface SuppressionRow {
  id: number;
  email: string;
  reason: string;
  detail: string | null;
  createdAt: string;
}

const REASON_TONE: Record<string, string> = {
  bounce: "bg-destructive/15 text-destructive",
  complaint: "bg-destructive/15 text-destructive",
  unsubscribe: "bg-admin-muted text-admin-muted-foreground",
  manual: "bg-sky-500/15 text-sky-500",
};

/** Why an address is suppressed, in words an operator can act on. */
const REASON_MEANING: Record<string, string> = {
  bounce: "The mailbox rejected us permanently. Nothing will reach this address.",
  complaint: "Marked as spam. Continuing to send damages deliverability for everyone.",
  unsubscribe: "The provider reported an unsubscribe for this address.",
  manual: "Suppressed by hand.",
};

function formatWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" });
}

export function EmailSubscribers() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [manualAddress, setManualAddress] = useState("");
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const summaryQuery = useQuery<SubscriberSummary>({
    queryKey: ["/api/admin/email/subscribers"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/email/subscribers")).json(),
  });

  const suppressionsQuery = useQuery<SuppressionRow[]>({
    queryKey: ["/api/admin/email/suppressions"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/email/suppressions")).json(),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["/api/admin/email/suppressions"] });
    void queryClient.invalidateQueries({ queryKey: ["/api/admin/email/subscribers"] });
    /*
     * Audiences too. Suppressing an address changes who a campaign will reach, and leaving that screen
     * cached would show a recipient count that no longer matches what a send would do — the exact
     * mismatch the single-resolver design exists to prevent.
     */
    void queryClient.invalidateQueries({ queryKey: ["/api/admin/email/audiences"] });
  };

  const suppressMutation = useMutation({
    mutationFn: async () =>
      (await apiRequest("POST", "/api/admin/email/suppressions", { email: manualAddress })).json(),
    onSuccess: (data: any) => {
      setManualAddress("");
      invalidate();
      toast({
        title: data?.alreadySuppressed ? "Already suppressed" : "Address suppressed",
        description: data?.alreadySuppressed
          ? "This address was already on the list; the original reason was kept."
          : "No further email will be sent to it.",
      });
    },
    onError: (e) =>
      toast({ title: "Could not suppress", description: toUserMessage(e), variant: "destructive" }),
  });

  const unsuppressMutation = useMutation({
    mutationFn: async (email: string) =>
      (
        await apiRequest("DELETE", `/api/admin/email/suppressions/${encodeURIComponent(email)}`)
      ).json(),
    onSuccess: () => {
      setConfirmRemove(null);
      invalidate();
      toast({ title: "Suppression removed", description: "This address can be mailed again." });
    },
    onError: (e) => {
      setConfirmRemove(null);
      toast({ title: "Could not remove", description: toUserMessage(e), variant: "destructive" });
    },
  });

  const suppressions = suppressionsQuery.data ?? [];
  const filtered = search
    ? suppressions.filter((s) => s.email.toLowerCase().includes(search.toLowerCase()))
    : suppressions;

  const summary = summaryQuery.data;
  const categories = summary ? Object.keys(summary.optOutsByCategory) : [];

  return (
    <div className="space-y-6">
      {/* ── Consent decisions ─────────────────────────────────────────────── */}
      <div className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-e1">
        <header className="flex items-center gap-2 border-b border-border/60 px-5 py-4">
          <UserCheck className="h-4 w-4 text-admin-muted-foreground" aria-hidden />
          <h2 className="text-sm font-semibold text-admin-content-foreground">Consent decisions</h2>
        </header>
        <div className="p-5">
          <EmailListState
            isLoading={summaryQuery.isLoading}
            error={summaryQuery.error}
            isEmpty={!summaryQuery.isLoading && !summary}
            noun="consent data"
            emptyHint="The summary returned nothing. Check the API."
            skeletonRows={2}
            onRetry={() => void summaryQuery.refetch()}
          >
            {summary && (
              <div className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {categories.map((category) => (
                    <StatBlock
                      key={category}
                      label={category.replace(/_/g, " ")}
                      value={summary.optOutsByCategory[category]?.toLocaleString("en-NG") ?? "0"}
                      tone={(summary.optOutsByCategory[category] ?? 0) > 0 ? "warn" : "neutral"}
                      hint={`${summary.explicitOptInsByCategory[category] ?? 0} explicitly opted back in`}
                    />
                  ))}
                </div>
                {/*
                 * The server's own note, rendered verbatim. It is the sentence that stops somebody
                 * reading these as a subscriber count — see the file header.
                 */}
                <p className="rounded-lg bg-admin-muted/50 px-3 py-2 text-xs text-admin-muted-foreground">
                  {summary.note} These are opt-out counts per category, not the size of your list.
                </p>
              </div>
            )}
          </EmailListState>
        </div>
      </div>

      {/* ── Suppression list ──────────────────────────────────────────────── */}
      <div className="overflow-hidden rounded-2xl border border-border/60 bg-card shadow-e1">
        <header className="flex flex-wrap items-center gap-2 border-b border-border/60 px-5 py-4">
          <ShieldOff className="h-4 w-4 text-admin-muted-foreground" aria-hidden />
          <h2 className="text-sm font-semibold text-admin-content-foreground">Suppressed addresses</h2>
          {summary && (
            <span className="text-xs text-admin-muted-foreground">
              {summary.suppressionTotal.toLocaleString("en-NG")} total
            </span>
          )}
          <div className="ml-auto flex items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-admin-muted-foreground"
                aria-hidden
              />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search address"
                className="w-56 pl-8"
                data-testid="email-suppression-search"
              />
            </div>
          </div>
        </header>

        <div className="space-y-4 p-5">
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex-1 space-y-1">
              <label
                htmlFor="manual-suppress"
                className="text-[11px] uppercase tracking-wide text-admin-muted-foreground"
              >
                Suppress an address by hand
              </label>
              <Input
                id="manual-suppress"
                value={manualAddress}
                onChange={(e) => setManualAddress(e.target.value)}
                placeholder="customer@example.com"
                data-testid="email-suppress-input"
              />
            </div>
            <Button
              variant="outline"
              onClick={() => suppressMutation.mutate()}
              disabled={!manualAddress.includes("@") || suppressMutation.isPending}
              data-testid="email-suppress-button"
            >
              {suppressMutation.isPending ? <InlineSpinner label="Suppressing…" /> : "Suppress"}
            </Button>
          </div>

          <EmailListState
            isLoading={suppressionsQuery.isLoading}
            error={suppressionsQuery.error}
            isEmpty={filtered.length === 0}
            noun={search ? "matching addresses" : "suppressed addresses"}
            emptyHint={
              search
                ? "No suppressed address matches that search."
                : "Nothing is suppressed. Hard bounces and spam complaints will appear here automatically once the provider reports them."
            }
            onRetry={() => void suppressionsQuery.refetch()}
          >
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border/60 text-left text-[11px] uppercase tracking-wide text-admin-muted-foreground">
                    <th className="px-3 py-2 font-medium">Address</th>
                    <th className="px-3 py-2 font-medium">Reason</th>
                    <th className="px-3 py-2 font-medium">Since</th>
                    <th className="px-3 py-2 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((row) => (
                    <tr
                      key={row.id}
                      className="border-b border-border/40 last:border-0"
                      data-testid={`email-suppression-row-${row.id}`}
                    >
                      <td className="px-3 py-3 font-medium text-admin-content-foreground">{row.email}</td>
                      <td className="px-3 py-3">
                        <span
                          className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            REASON_TONE[row.reason] ?? "bg-admin-muted text-admin-muted-foreground"
                          }`}
                        >
                          {row.reason}
                        </span>
                        <p className="mt-1 max-w-sm text-[11px] text-admin-muted-foreground">
                          {REASON_MEANING[row.reason] ?? ""}
                          {row.detail && ` ${row.detail}`}
                        </p>
                      </td>
                      <td className="px-3 py-3 text-[11px] text-admin-muted-foreground">
                        {formatWhen(row.createdAt)}
                      </td>
                      <td className="px-3 py-3 text-right">
                        {confirmRemove === row.email ? (
                          <div className="inline-flex flex-col items-end gap-2">
                            <p className="max-w-xs text-[11px] text-amber-600 dark:text-amber-400">
                              Mailing an address that rejects us degrades the sending reputation, which
                              delays OTPs and alerts for every other customer. Only do this if the
                              address is known to work again.
                            </p>
                            <div className="flex gap-2">
                              <Button
                                size="sm"
                                variant="destructive"
                                onClick={() => unsuppressMutation.mutate(row.email)}
                                disabled={unsuppressMutation.isPending}
                              >
                                {unsuppressMutation.isPending ? (
                                  <InlineSpinner label="Removing…" />
                                ) : (
                                  "Remove anyway"
                                )}
                              </Button>
                              <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(null)}>
                                Keep
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setConfirmRemove(row.email)}
                            data-testid={`email-unsuppress-${row.id}`}
                          >
                            Remove
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </EmailListState>
        </div>
      </div>
    </div>
  );
}
