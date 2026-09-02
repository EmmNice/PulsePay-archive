/**
 * The review queue for customer-requested detail corrections.
 *
 * Follows the KYC review panel it sits beside: oldest first, the waiting time on every row, a
 * mandatory reason on a refusal, and the decision recorded against the reviewer.
 *
 * What is different, and deliberately so: the exact before-and-after of every field is on the
 * row. The old flow — an admin setting `users.allow_name_edit` — authorised "a name change" in
 * the abstract and let the customer then type anything, so nobody ever approved a specific
 * value. Here the reviewer approves the values in front of them, and the server applies those
 * and only those.
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest, API_BASE } from "@/lib/queryClient";
import { formatDate } from "@/lib/formatDate";
import { describeNameChangeTime } from "@/features/profile/changeRequestLogic";
import { useToast } from "@/hooks/use-toast";
import { UserCog, CheckCircle2, XCircle, Loader2, Inbox, ShieldCheck } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";

export interface AdminChangeRequest {
  id: number;
  userId: string;
  reason: string;
  status: string;
  createdAt: string;
  waitingDays: number;
  identityVerified: boolean;
  email: string | null;
  phone: string | null;
  firstName: string | null;
  lastName: string | null;
  kycTier: number | null;
  changes: Array<{ field: string; label: string; from: string | null; to: string | null }>;
}

/**
 * Rows waiting long enough that somebody should notice.
 *
 * Three days, matching the tone of the rest of the console: a correction to a customer's own
 * name is a small job, and a small job left for three days is a queue nobody is working.
 */
export const STALE_AFTER_DAYS = 3;

export function isStale(request: Pick<AdminChangeRequest, "waitingDays">): boolean {
  return request.waitingDays >= STALE_AFTER_DAYS;
}

export function ProfileChangeQueue({ active }: { active: boolean }) {
  const { toast } = useToast();
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [busyId, setBusyId] = useState<number | null>(null);

  const { data, isLoading } = useQuery<{ requests: AdminChangeRequest[]; count: number }>({
    queryKey: ["/api/admin/profile-change-requests"],
    queryFn: async () =>
      (await apiRequest("GET", `${API_BASE}/api/admin/profile-change-requests`)).json(),
    enabled: active,
    staleTime: 30 * 1000,
    refetchInterval: active ? 60_000 : false,
  });

  const review = useMutation({
    mutationFn: async (input: { id: number; action: "APPROVE" | "REJECT"; note: string }) => {
      const res = await apiRequest(
        "POST",
        `${API_BASE}/api/admin/profile-change-requests/${input.id}/review`,
        { action: input.action, note: input.note },
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.message || "Review failed");
      return body;
    },
    onSuccess: (_result, input) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/profile-change-requests"] });
      // The customer's own record changed, so anything showing their name is now stale.
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      /*
       * "Scheduled", not "applied", when a name is involved.
       *
       * A name change is armed on approval and becomes visible an hour later, so telling the
       * reviewer it is applied would send them to look at a record that still shows the old
       * name and conclude the approval failed. The server reports the effective time for
       * exactly this.
       */
      toast(
        input.action !== "APPROVE"
          ? { title: "Request declined" }
          : _result?.nameChangeEffectiveAt
            ? {
                title: "Name change scheduled",
                description: `It takes effect ${describeNameChangeTime(new Date(_result.nameChangeEffectiveAt))} — the record still shows the old name until then.`,
              }
            : { title: "Change applied" },
      );
    },
    onError: (err: any) =>
      toast({ title: "Review failed", description: err?.message, variant: "destructive" }),
    onSettled: () => setBusyId(null),
  });

  const decide = (request: AdminChangeRequest, action: "APPROVE" | "REJECT") => {
    const note = (notes[request.id] ?? "").trim();
    // Refused client-side as well as server-side, so the reviewer is told before the round
    // trip rather than after it clears nothing.
    if (action === "REJECT" && !note) {
      toast({
        title: "A reason is required",
        description: "The customer is told why, so they can act on it.",
        variant: "destructive",
      });
      return;
    }
    setBusyId(request.id);
    review.mutate({ id: request.id, action, note });
  };

  const requests = data?.requests ?? [];

  return (
    <div className="bg-card border border-border/50 rounded-2xl p-5 space-y-4 shadow-e1">
      <div>
        <h3 className="font-semibold flex items-center gap-2">
          <UserCog className="w-4 h-4 text-primary" />
          Personal Detail Requests
          {requests.length > 0 && (
            <span className="text-micro font-bold px-2 py-0.5 rounded-full bg-primary/10 text-primary">
              {requests.length}
            </span>
          )}
        </h3>
        <p className="text-micro text-muted-foreground mt-1">
          Name and date-of-birth corrections customers have asked for. Approving commits exactly
          the values shown — a date of birth applies at once, a name goes live an hour later
          because it is on the customer's statements and card.
        </p>
      </div>

      {isLoading ? (
        <div className="space-y-2">
          {[...Array(3)].map((_, i) => (
            <Skeleton key={i} className="h-28 rounded-xl" />
          ))}
        </div>
      ) : !requests.length ? (
        <div className="text-center py-10 text-muted-foreground" data-testid="profile-changes-empty">
          <Inbox className="w-10 h-10 mx-auto mb-2 opacity-30" />
          <p className="text-sm">No requests waiting.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {requests.map((request) => (
            <div
              key={request.id}
              className="bg-background border border-border/40 rounded-xl p-4 space-y-3"
              data-testid={`profile-change-${request.id}`}
            >
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <p className="text-sm font-semibold">
                    {[request.firstName, request.lastName].filter(Boolean).join(" ") || "Unnamed"}
                  </p>
                  <p className="text-micro text-muted-foreground font-mono truncate">
                    {request.email ?? request.userId}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {request.identityVerified && (
                    <span
                      className="text-micro font-bold uppercase px-1.5 py-0.5 rounded bg-info-surface text-info flex items-center gap-1"
                      /*
                       * Deliberately does not name the providers. `no-vendor-names-in-ui.test.ts`
                       * keeps vendor names out of rendered copy, with an explicit file allowlist
                       * for the admin screens that genuinely need them — and its docblock says
                       * the list is kept explicit "so that adding a screen to it is a visible
                       * decision in a diff". Widening a branding allowlist for a tooltip is not
                       * worth it when the sentence works without the names.
                       */
                      title="This customer's name is already held by the bank and the card issuer. Approving will re-sync it."
                    >
                      <ShieldCheck className="w-3 h-3" />
                      BVN verified
                    </span>
                  )}
                  <span className="text-micro text-muted-foreground">Tier {request.kycTier ?? 0}</span>
                  <span
                    className={`text-micro font-bold uppercase px-1.5 py-0.5 rounded ${
                      isStale(request)
                        ? "bg-warning-surface text-warning"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {request.waitingDays}d
                  </span>
                </div>
              </div>

              <div className="rounded-lg bg-muted/40 border border-border/30 px-3 py-2 space-y-1">
                {request.changes.map((c) => (
                  <p key={c.field} className="text-xs">
                    <span className="text-muted-foreground">{c.label}:</span>{" "}
                    <span className="line-through text-muted-foreground">{c.from || "(none)"}</span>{" "}
                    → <span className="font-semibold">{c.to || "(none)"}</span>
                  </p>
                ))}
              </div>

              <div>
                <p className="text-micro font-bold text-muted-foreground uppercase tracking-wider">
                  Customer's reason
                </p>
                <p className="text-xs mt-0.5 break-words">{request.reason}</p>
              </div>

              <input
                value={notes[request.id] ?? ""}
                onChange={(e) => setNotes({ ...notes, [request.id]: e.target.value })}
                placeholder="Note — required to decline, shown to the customer"
                className="w-full text-xs bg-background border border-border/60 rounded-lg px-2.5 py-2"
                data-testid={`input-note-${request.id}`}
              />

              <div className="flex gap-2">
                <Button
                  size="sm"
                  disabled={busyId === request.id}
                  onClick={() => decide(request, "APPROVE")}
                  data-testid={`button-approve-${request.id}`}
                >
                  {busyId === request.id ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  )}
                  <span className="ml-1.5">Approve</span>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busyId === request.id}
                  onClick={() => decide(request, "REJECT")}
                  data-testid={`button-reject-${request.id}`}
                >
                  <XCircle className="w-3.5 h-3.5" />
                  <span className="ml-1.5">Decline</span>
                </Button>
                <p className="text-micro text-muted-foreground self-center ml-auto">
                  {formatDate(request.createdAt, "MMM d HH:mm")}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
