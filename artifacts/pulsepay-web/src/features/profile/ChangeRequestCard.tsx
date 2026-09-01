/**
 * "Something here is wrong" — the affordance the Personal details screen was missing.
 *
 * Renders one of three things, in priority order:
 *   1. the request under review, if there is one;
 *   2. the form, if the customer has opened it;
 *   3. the invitation to open it.
 *
 * Plus the last decided request, so a decline and its reason are visible after the fact rather
 * than only in an email.
 */

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { toUserMessage } from "@/lib/errors";
import { formatDate } from "@/lib/formatDate";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Clock, CheckCircle2, XCircle, Pencil, X } from "lucide-react";
import {
  approvedChangeNotYetVisible,
  changedFields,
  draftFromCurrent,
  pendingRequest,
  requestPayload,
  statusPresentation,
  validateDraft,
  REASON_MAX_LENGTH,
  type ChangeRequestDraft,
  type ChangeRequestSummary,
  type CurrentDetails,
} from "./changeRequestLogic";

const TONE_CLASSES: Record<string, string> = {
  pending: "border-warning/30 bg-warning-surface",
  approved: "border-success/30 bg-success-surface",
  rejected: "border-destructive/30 bg-destructive-surface",
  neutral: "border-border/50 bg-muted/40",
};

export function ChangeRequestCard({ current }: { current: CurrentDetails }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ChangeRequestDraft>(() => draftFromCurrent(current));
  const [touched, setTouched] = useState(false);

  const { data } = useQuery<{ requests: ChangeRequestSummary[] }>({
    queryKey: ["/api/profile/change-requests"],
    queryFn: async () => (await apiRequest("GET", "/api/profile/change-requests")).json(),
    staleTime: 30 * 1000,
  });

  const requests = data?.requests ?? [];
  const pending = pendingRequest(requests);
  // The most recent decided one, for the outcome and — on a decline — the reason.
  const lastDecided = requests.find((r) => r.status === "APPROVED" || r.status === "REJECTED");

  /*
   * Pull the new name through once an approval lands.
   *
   * Approval happens server-side, out of band: an administrator reviews the request and the
   * server writes users.firstName itself. This card was never told, and invalidating only
   * the change-request list left the cached auth user untouched — so it rendered
   * "Approved — This change has been applied" directly above the OLD name, indefinitely.
   *
   * Invalidating the auth query rather than calling a refresh helper, because that is how
   * this app holds the user: every consumer of ["/api/auth/user"] re-reads together, so the
   * header, the profile fields and this card cannot disagree with each other.
   *
   * Guarded by request id so it runs at most once per approval; a mismatch the server has
   * genuinely not applied must not refetch on every render for ever.
   */
  const staleApproval = approvedChangeNotYetVisible(requests, current);
  const refreshedForRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!staleApproval) return;
    if (refreshedForRequest.current === staleApproval.id) return;
    refreshedForRequest.current = staleApproval.id;
    queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
  }, [staleApproval]);

  const submit = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/profile/change-requests", requestPayload(draft, current));
      const body = await res.json();
      if (!res.ok) throw Object.assign(new Error(body.message || "Request failed"), { body });
      return body;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/profile/change-requests"] });
      setOpen(false);
      setTouched(false);
      toast({
        title: "Request submitted",
        description: "We will review it and let you know. Nothing has changed yet.",
      });
    },
    onError: (e: any) =>
      toast({ title: "Could not submit", description: toUserMessage(e, "generic"), variant: "destructive" }),
  });

  const withdraw = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("POST", `/api/profile/change-requests/${id}/withdraw`);
      if (!res.ok) { const e = await res.json(); throw new Error(e.message); }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/profile/change-requests"] });
      toast({ title: "Request withdrawn", description: "You can submit a new one now." });
    },
    onError: (e: any) =>
      toast({ title: "Could not withdraw", description: toUserMessage(e, "generic"), variant: "destructive" }),
  });

  const problem = validateDraft(draft, current);
  const drafted = changedFields(draft, current);

  // ── A request is already under review ───────────────────────────────────────
  if (pending) {
    const presentation = statusPresentation(pending.status);
    return (
      <div
        className={`rounded-2xl border overflow-hidden mb-4 ${TONE_CLASSES.pending}`}
        data-testid="change-request-pending"
      >
        <div className="px-5 py-4">
          <div className="flex items-start gap-3">
            <Clock className="w-4 h-4 text-warning shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-sm text-foreground">{presentation.label}</p>
              <p className="text-xs text-muted-foreground mt-0.5">{presentation.detail}</p>
              <div className="mt-3 space-y-1">
                {pending.changes.map((c) => (
                  <p key={c.field} className="text-xs text-foreground">
                    <span className="text-muted-foreground">{c.label}:</span>{" "}
                    <span className="line-through text-muted-foreground">{c.from || "(none)"}</span>{" "}
                    → <span className="font-semibold">{c.to || "(none)"}</span>
                  </p>
                ))}
              </div>
              <p className="text-caption text-muted-foreground/70 mt-2">
                Submitted {formatDate(pending.createdAt, "MMM d")}
              </p>
              {/*
                Withdrawing matters more than it looks. Only one request may be in flight at a
                time, so a customer who mistyped their own request would otherwise be stuck
                waiting for a human to decline something they already know is wrong.
              */}
              <button
                className="text-xs font-semibold text-primary mt-2 disabled:opacity-50"
                disabled={withdraw.isPending}
                onClick={() => withdraw.mutate(pending.id)}
                data-testid="button-withdraw-change-request"
              >
                {withdraw.isPending ? "Withdrawing…" : "Withdraw this request"}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="rounded-2xl border border-border/50 bg-card overflow-hidden mb-4">
        <button
          className="w-full flex items-center justify-between px-5 py-4"
          onClick={() => {
            setOpen((v) => !v);
            if (!open) { setDraft(draftFromCurrent(current)); setTouched(false); }
          }}
          data-testid="button-open-change-request"
        >
          <div className="flex items-center gap-3">
            {open ? <X className="w-4 h-4 text-primary" /> : <Pencil className="w-4 h-4 text-primary" />}
            <div className="text-left">
              <p className="font-semibold text-sm text-foreground">Something wrong here?</p>
              <p className="text-xs text-muted-foreground">
                Request a correction to your name or date of birth
              </p>
            </div>
          </div>
        </button>

        {open && (
          <div className="px-5 pb-5 space-y-3 border-t border-border/40">
            <p className="text-xs text-muted-foreground pt-3">
              These details are on your bank account, so a person checks each change. Nothing
              changes until it is approved.
            </p>

            <div className="space-y-1">
              <Label className="text-xs">First name</Label>
              <Input
                value={draft.firstName}
                onChange={(e) => setDraft({ ...draft, firstName: e.target.value })}
                className="rounded-xl h-10 text-sm"
                data-testid="input-change-first-name"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Middle name</Label>
              <Input
                value={draft.middleName}
                onChange={(e) => setDraft({ ...draft, middleName: e.target.value })}
                placeholder="Optional"
                className="rounded-xl h-10 text-sm"
                data-testid="input-change-middle-name"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Last name</Label>
              <Input
                value={draft.lastName}
                onChange={(e) => setDraft({ ...draft, lastName: e.target.value })}
                className="rounded-xl h-10 text-sm"
                data-testid="input-change-last-name"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Date of birth</Label>
              <Input
                type="date"
                value={draft.dateOfBirth}
                onChange={(e) => setDraft({ ...draft, dateOfBirth: e.target.value })}
                className="rounded-xl h-10 text-sm"
                data-testid="input-change-dob"
              />
              {/*
                No client-side rule about whether this is editable. Whether the date is owned by
                the BVN record depends on `dateOfBirthSource`, and the server refuses it with a
                message naming the real remedy — correct it with your bank. Two places deciding
                that would eventually disagree.
              */}
            </div>

            <div className="space-y-1">
              <Label className="text-xs">Why is this change needed?</Label>
              <textarea
                value={draft.reason}
                onChange={(e) => setDraft({ ...draft, reason: e.target.value })}
                onBlur={() => setTouched(true)}
                rows={3}
                maxLength={REASON_MAX_LENGTH}
                placeholder="e.g. My surname is spelled wrongly — it should be Adeyemi, not Adeyemo."
                className="w-full rounded-xl border border-border/60 bg-background px-3 py-2 text-sm"
                data-testid="input-change-reason"
              />
              <p className="text-caption text-muted-foreground">
                A person reads this, so please say what is wrong and why.
              </p>
            </div>

            {drafted.length > 0 && (
              <div className="rounded-xl bg-muted/50 border border-border/40 px-3 py-2.5 space-y-1">
                <p className="text-caption font-bold text-muted-foreground uppercase tracking-wider">
                  You are asking to change
                </p>
                {drafted.map((c) => (
                  <p key={c.field} className="text-xs">
                    <span className="text-muted-foreground">{c.label}:</span>{" "}
                    <span className="line-through text-muted-foreground">{c.from || "(none)"}</span>{" "}
                    → <span className="font-semibold">{c.to || "(none)"}</span>
                  </p>
                ))}
              </div>
            )}

            {/*
              Held back until the reason field has been blurred, so the form is not red the
              instant it opens — every field starts unchanged, so `problem` is non-null from the
              first render.
            */}
            {touched && problem && (
              <p className="text-xs text-destructive" data-testid="change-request-problem">
                {problem.message}
              </p>
            )}

            <button
              className="w-full h-12 rounded-xl bg-primary-fill text-primary-foreground text-sm font-bold hover:opacity-90 active:scale-[0.98] transition-all disabled:opacity-50"
              disabled={submit.isPending || !!problem}
              onClick={() => submit.mutate()}
              data-testid="button-submit-change-request"
            >
              {submit.isPending ? "Submitting…" : "Submit request"}
            </button>
          </div>
        )}
      </div>

      {/* The outcome of the last decided request, so a decline and its reason survive the email. */}
      {lastDecided && (
        <div
          className={`rounded-2xl border overflow-hidden mb-4 ${TONE_CLASSES[statusPresentation(lastDecided.status).tone]}`}
          data-testid="change-request-outcome"
        >
          <div className="px-5 py-4 flex items-start gap-3">
            {lastDecided.status === "APPROVED" ? (
              <CheckCircle2 className="w-4 h-4 text-success shrink-0 mt-0.5" />
            ) : (
              <XCircle className="w-4 h-4 text-destructive shrink-0 mt-0.5" />
            )}
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-sm text-foreground">
                {statusPresentation(lastDecided.status).label}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {statusPresentation(lastDecided.status).detail}
              </p>
              {lastDecided.reviewNote && (
                <p className="text-xs text-foreground mt-2">{lastDecided.reviewNote}</p>
              )}
              {lastDecided.reviewedAt && (
                <p className="text-caption text-muted-foreground/70 mt-2">
                  {formatDate(lastDecided.reviewedAt, "MMM d, yyyy")}
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
