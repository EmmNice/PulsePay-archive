import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { toUserMessage } from "@/lib/errors";
import { formatDate } from "@/lib/formatDate";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Clock, CheckCircle2, XCircle, Pencil, X, Upload, FileCheck2, ShieldCheck, PenLine, Check } from "lucide-react";
import { API_BASE } from "@/lib/apiBase";
import {
  approvedChangeNotYetVisible,
  changedFields,
  describeNameChangeTime,
  draftFromCurrent,
  outcomeStillRelevant,
  pendingRequest,
  pendingReviewNotice,
  scheduledNameChangeOf,
  scheduledNameText,
  statusPresentation,
  validateDraft,
  validateDocument,
  requestFormData,
  validateAuthorisationLetter,
  AUTHORISATION_LETTER_POINTS,
  AUTHORISATION_LETTER_SUMMARY,
  DOCUMENT_ACCEPT_ATTRIBUTE,
  DOCUMENT_TYPE_OPTIONS,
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

export function ChangeRequestCard({
  current,
  scheduledNameSource,
}: {
  current: CurrentDetails;
  scheduledNameSource?: {
    pendingFirstName?: string | null;
    pendingMiddleName?: string | null;
    pendingLastName?: string | null;
    pendingNameEffectiveAt?: string | Date | null;
  } | null;
}) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ChangeRequestDraft>(() => draftFromCurrent(current));
  const [touched, setTouched] = useState(false);
  const [documentFile, setDocumentFile] = useState<File | null>(null);
  const [documentType, setDocumentType] = useState<string>("NIN_SLIP");
  const [letterFile, setLetterFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const letterInputRef = useRef<HTMLInputElement | null>(null);

  const { data } = useQuery<{ requests: ChangeRequestSummary[] }>({
    queryKey: ["/api/profile/change-requests"],
    queryFn: async () => (await apiRequest("GET", "/api/profile/change-requests")).json(),
    staleTime: 30 * 1000,
  });

  const requests = data?.requests ?? [];
  const pending = pendingRequest(requests);
  const decided = requests.find((r) => r.status === "APPROVED" || r.status === "REJECTED");
  const lastDecided = outcomeStillRelevant(decided) ? decided : undefined;

  const scheduledName = scheduledNameChangeOf(scheduledNameSource);

  const staleApproval = approvedChangeNotYetVisible(requests, current, scheduledName);
  const refreshedForRequest = useRef<number | null>(null);
  useEffect(() => {
    if (!staleApproval) return;
    if (refreshedForRequest.current === staleApproval.id) return;
    refreshedForRequest.current = staleApproval.id;
    queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
  }, [staleApproval]);

  const scheduledAtMs = scheduledName?.effectiveAt.getTime() ?? null;
  const [dueTick, setDueTick] = useState(0);
  useEffect(() => {
    if (!scheduledAtMs) return;
    const msUntilDue = scheduledAtMs - Date.now();
    if (msUntilDue > 0) {
      const timer = setTimeout(() => setDueTick((v) => v + 1), msUntilDue + 5_000);
      return () => clearTimeout(timer);
    }
    queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
    const poll = setInterval(() => {
      queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
    }, 30_000);
    return () => clearInterval(poll);
  }, [scheduledAtMs, dueTick]);

  const submit = useMutation({
    mutationFn: async () => {
      if (!documentFile) throw new Error("Attach proof of the correction before submitting.");
      if (!letterFile) {
        throw new Error("Attach your signed letter of authorisation before submitting.");
      }
      const res = await fetch(`${API_BASE}/api/profile/change-requests`, {
        method: "POST",
        credentials: "include",
        body: requestFormData(draft, current, documentFile, documentType, letterFile),
      });
      const body = await res.json();
      if (!res.ok) throw Object.assign(new Error(body.message || "Request failed"), { body });
      return body;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/profile/change-requests"] });
      setOpen(false);
      setTouched(false);
      setDocumentFile(null);
      setLetterFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      if (letterInputRef.current) letterInputRef.current.value = "";
      toast({
        title: "Correction request submitted",
        description: "Our compliance team will review it. Nothing has changed yet.",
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
      setOpen(false);
      setTouched(false);
      setDocumentFile(null);
      setLetterFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      if (letterInputRef.current) letterInputRef.current.value = "";
      toast({ title: "Request withdrawn", description: "You can submit a new one now." });
    },
    onError: (e: any) =>
      toast({ title: "Could not withdraw", description: toUserMessage(e, "generic"), variant: "destructive" }),
  });

  const problem = validateDraft(draft, current);
  const drafted = changedFields(draft, current);
  const firstProblem =
    problem ??
    validateDocument(documentFile, documentType) ??
    validateAuthorisationLetter(letterFile);

  const scheduledBanner = scheduledName ? (
    <div
      className={`rounded-2xl border overflow-hidden mb-4 ${TONE_CLASSES.pending}`}
      data-testid="name-change-scheduled"
    >
      <div className="px-5 py-4 flex items-start gap-3">
        <Clock className="w-4 h-4 text-warning shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0">
          <p className="font-semibold text-sm text-foreground">Name change in progress</p>
          <p className="text-xs text-muted-foreground mt-1">
            Your account will show{" "}
            <span className="font-semibold text-foreground">{scheduledNameText(scheduledName)}</span>{" "}
            {describeNameChangeTime(scheduledName.effectiveAt)}.
          </p>
          <p className="text-xs text-muted-foreground mt-2">
            Your name appears on your statements and your card, so a change takes an hour to go
            through. Nothing else about your account is affected.
          </p>
        </div>
      </div>
    </div>
  ) : null;

  if (pending) {
    const presentation = statusPresentation(pending.status);
    return (
      <>
      {scheduledBanner}
      <div
        className={`rounded-2xl border overflow-hidden mb-4 ${TONE_CLASSES.pending}`}
        data-testid="change-request-pending"
      >
        <div className="px-5 py-4">
          <div className="flex items-start gap-3">
            <Clock className="w-4 h-4 text-warning shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-sm text-foreground">{presentation.label}</p>
              {}
              <p className="text-xs text-muted-foreground mt-0.5" data-testid="change-request-pending-notice">
                {pendingReviewNotice(pending)}
              </p>
              <p className="text-xs text-muted-foreground mt-1">{presentation.detail}</p>
              <div className="mt-3 space-y-1">
                {pending.changes.map((c) => (
                  <p key={c.field} className="text-xs text-foreground">
                    <span className="text-muted-foreground">{c.label}:</span>{" "}
                    <span className="line-through text-muted-foreground">{c.from || "(none)"}</span>{" "}
                    → <span className="font-semibold">{c.to || "(none)"}</span>
                  </p>
                ))}
              </div>
              {}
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
      </>
    );
  }

  return (
    <>
      {scheduledBanner}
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
              These details are on your PulsePay account, so a person checks each change. Nothing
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
              {}
              <p className="text-caption text-muted-foreground" data-testid="bvn-match-note">
                Ensure spelling matches your BVN/NIN records exactly to avoid rejection.
              </p>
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
              {}
            </div>

            {}
            <div className="space-y-2 rounded-xl border border-border/60 bg-muted/30 px-3 py-3">
              <div className="flex items-start gap-2">
                <ShieldCheck className="w-4 h-4 text-primary shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-foreground">
                    Proof of Name Correction / Legal ID
                  </p>
                  <p className="text-caption text-muted-foreground mt-0.5">
                    Upload a photo of your NIN slip, Voter's Card, Passport, or Court Affidavit.
                  </p>
                </div>
              </div>

              <div className="space-y-1">
                <Label className="text-xs">Document type</Label>
                <select
                  value={documentType}
                  onChange={(e) => setDocumentType(e.target.value)}
                  className="w-full rounded-xl border border-border/60 bg-background px-3 h-10 text-sm"
                  data-testid="select-change-document-type"
                >
                  {DOCUMENT_TYPE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              {}
              <input
                ref={fileInputRef}
                type="file"
                accept={DOCUMENT_ACCEPT_ATTRIBUTE}
                className="sr-only"
                id="change-request-document"
                onChange={(e) => {
                  setDocumentFile(e.target.files?.[0] ?? null);
                  setTouched(true);
                }}
                data-testid="input-change-document"
              />
              <label
                htmlFor="change-request-document"
                className="flex items-center gap-2 h-11 px-3 rounded-xl border border-dashed border-border cursor-pointer hover:bg-muted/50 transition-colors"
                data-testid="label-change-document"
              >
                {documentFile ? (
                  <FileCheck2 className="w-4 h-4 text-success shrink-0" />
                ) : (
                  <Upload className="w-4 h-4 text-muted-foreground shrink-0" />
                )}
                <span className="text-sm text-foreground truncate">
                  {documentFile ? documentFile.name : "Choose a file"}
                </span>
              </label>
              <p className="text-caption text-muted-foreground" data-testid="document-limits-note">
                PNG, JPG, PDF (Max 5MB)
              </p>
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

            {}
            {}
            <div className="rounded-xl border border-border/60 bg-muted/40 p-4 space-y-3">
              <div className="flex items-center gap-2">
                <PenLine className="w-4 h-4 text-primary" />
                <p className="font-semibold text-sm">Letter of authorisation</p>
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {AUTHORISATION_LETTER_SUMMARY}
              </p>
              <div className="space-y-1">
                <p className="text-caption font-bold text-muted-foreground uppercase tracking-wider">
                  Your letter must include
                </p>
                <ul className="space-y-1" data-testid="letter-requirements">
                  {AUTHORISATION_LETTER_POINTS.map((point) => (
                    <li key={point} className="flex items-start gap-2 text-xs">
                      <Check className="w-3.5 h-3.5 text-primary shrink-0 mt-0.5" />
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <input
                ref={letterInputRef}
                type="file"
                accept={DOCUMENT_ACCEPT_ATTRIBUTE}
                className="sr-only"
                id="change-request-letter"
                onChange={(e) => {
                  setLetterFile(e.target.files?.[0] ?? null);
                  setTouched(true);
                }}
                data-testid="input-change-letter"
              />
              <label
                htmlFor="change-request-letter"
                className="flex items-center gap-2 h-11 px-3 rounded-xl border border-dashed border-border cursor-pointer hover:bg-muted/50 transition-colors"
                data-testid="label-change-letter"
              >
                {letterFile ? (
                  <FileCheck2 className="w-4 h-4 text-success shrink-0" />
                ) : (
                  <Upload className="w-4 h-4 text-muted-foreground shrink-0" />
                )}
                <span className="text-sm text-foreground truncate">
                  {letterFile ? letterFile.name : "Upload your signed letter"}
                </span>
              </label>
              <p className="text-caption text-muted-foreground" data-testid="letter-limits-note">
                PNG, JPG, PDF (Max 5MB)
              </p>
            </div>

            {touched && firstProblem && (
              <p className="text-xs text-destructive" data-testid="change-request-problem">
                {firstProblem.message}
              </p>
            )}

            <button
              className="w-full h-12 rounded-xl bg-primary-fill text-primary-foreground text-sm font-bold hover:opacity-90 active:scale-[0.98] transition-all disabled:opacity-50"
              disabled={submit.isPending || !!firstProblem}
              onClick={() => submit.mutate()}
              data-testid="button-submit-change-request"
            >
              {submit.isPending ? "Submitting…" : "Submit Correction Request"}
            </button>
          </div>
        )}
      </div>

      {}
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
