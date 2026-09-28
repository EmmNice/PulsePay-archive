import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest, API_BASE } from "@/lib/queryClient";
import { formatDate } from "@/lib/formatDate";
import { useToast } from "@/hooks/use-toast";
import {
  UserCog,
  CheckCircle2,
  XCircle,
  Loader2,
  Inbox,
  ShieldCheck,
  FileText,
  FolderOpen,
  PenLine,
  AlertTriangle,
  RefreshCw,
} from "lucide-react";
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
  documentType: string | null;
  documentUrl: string | null;
  internalFailureReason?: string | null;
  reviewNote?: string | null;
  changes: Array<{ field: string; label: string; from: string | null; to: string | null }>;
}

export const STALE_AFTER_DAYS = 3;

/** Mirrors `ProviderStepView` on the server — see nameChangeProviderSteps.ts. */
export interface ProviderStepView {
  provider: "BANK" | "CARD";
  label: string;
  state: "REQUIRED" | "SENT" | "CONFIRMED" | "REPLACEMENT_REQUIRED" | "NOT_APPLICABLE";
  terminal: boolean;
  summary: string;
  sentAt?: string | null;
  confirmedAt?: string | null;
  confirmedBy?: string | null;
  reference?: string | null;
  note?: string | null;
}

export function isStale(request: Pick<AdminChangeRequest, "waitingDays">): boolean {
  return request.waitingDays >= STALE_AFTER_DAYS;
}

export function ProfileChangeQueue({ active }: { active: boolean }) {
  const { toast } = useToast();
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [busyId, setBusyId] = useState<number | null>(null);
  const [packetFor, setPacketFor] = useState<number | null>(null);
  const [packet, setPacket] = useState<{
    id: number;
    status: string;
    documentUrl: string | null;
    documentType: string | null;
    authorisationLetterUrl: string | null;
    account: { accountNumber: string; bankName: string; accountName: string } | null;
    providerName: {
      heldName: string | null;
      expectedName: string;
      confirmed: boolean;
      code: string | null;
      detail: string;
    } | null;
    /*
     * What each partner still owes us before this can be approved. See nameChangeProviderSteps.ts on
     * the server: the recorded confirmation is the authority, and a live name enquiry is only
     * corroboration — so an unreachable API no longer stops a customer's request completing.
     */
    providerSteps?: ProviderStepView[];
    approval?: {
      ready: boolean;
      waitingOn: string[];
      bankConfirmed: boolean;
      cardReplacementRequired: boolean;
      reason: string;
    };
  } | null>(null);

  /** Per-step draft input, keyed `${requestId}:${provider}`. */
  const [stepDraft, setStepDraft] = useState<Record<string, { reference: string; note: string }>>({});

  const [blocked, setBlocked] = useState<
    Record<number, { message: string; heldName: string | null; expectedName: string | null }>
  >({});

  const loadPacket = async (id: number) => {
    setPacketFor(id);
    setPacket(null);
    try {
      const res = await apiRequest("GET", `/api/admin/profile-change-requests/${id}/packet`);
      setPacket(await res.json());
    } catch {
      toast({
        title: "Could not load the review file",
        description: "Please try again.",
        variant: "destructive",
      });
    } finally {
      setPacketFor(null);
    }
  };

  const [statusFilter, setStatusFilter] = useState<"PENDING" | "APPROVED">("PENDING");

  const { data, isLoading } = useQuery<{ requests: AdminChangeRequest[]; count: number }>({
    queryKey: ["/api/admin/profile-change-requests", statusFilter],
    queryFn: async () =>
      (
        await apiRequest(
          "GET",
          `/api/admin/profile-change-requests?status=${statusFilter}`,
        )
      ).json(),
    enabled: active,
    staleTime: 30 * 1000,
    refetchInterval: active ? 60_000 : false,
  });

  const refreshWalletName = useMutation({
    mutationFn: async (input: { userId: string; requestId: number }) => {
      const res = await apiRequest(
        "POST",
        `/api/admin/users/${input.userId}/wallet-name/refresh`,
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.message || "Could not re-check the name");
      return body;
    },
    onSuccess: (result, input) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      toast(
        result?.changed
          ? {
              title: "Account name updated",
              description: `Now reads ${result.after} (was ${result.before}).`,
            }
          : {
              title: "No change",
              description: `The bank still answers with ${result?.after ?? "the same name"}.`,
            },
      );
      void loadPacket(input.requestId);
    },
    onError: (err: any) =>
      toast({ title: "Could not re-check", description: err?.message, variant: "destructive" }),
  });

  /*
   * Advancing a partner step.
   *
   * The order the product enforces: the customer asks, we send each partner what they need, each
   * partner confirms, and only then may this request be approved. These two mutations record the middle
   * two — and the confirmation is the artifact the approval reads, which is why it asks for the
   * partner's reference rather than just a click.
   */
  const markSent = useMutation({
    mutationFn: async (input: { requestId: number; provider: "BANK" | "CARD"; reference: string; note: string }) => {
      const res = await apiRequest(
        "POST",
        `/api/admin/profile-change-requests/${input.requestId}/provider-steps/${input.provider}/sent`,
        { reference: input.reference || undefined, note: input.note || undefined },
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.message || "Could not record that");
      return body;
    },
    onSuccess: (_r, input) => {
      toast({ title: "Recorded as sent", description: "Record their confirmation here when it arrives." });
      void loadPacket(input.requestId);
    },
    onError: (err: any) =>
      toast({ title: "Could not record that", description: err?.message, variant: "destructive" }),
  });

  const recordConfirmation = useMutation({
    mutationFn: async (input: {
      requestId: number;
      provider: "BANK" | "CARD";
      outcome: "CONFIRMED" | "REPLACEMENT_REQUIRED" | "NOT_APPLICABLE";
      reference: string;
      note: string;
    }) => {
      const res = await apiRequest(
        "POST",
        `/api/admin/profile-change-requests/${input.requestId}/provider-steps/${input.provider}/confirm`,
        {
          outcome: input.outcome,
          reference: input.reference || undefined,
          note: input.note || undefined,
        },
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.message || "Could not record that");
      return body;
    },
    onSuccess: (_r, input) => {
      toast({
        title: "Confirmation recorded",
        description:
          input.outcome === "REPLACEMENT_REQUIRED"
            ? "Approving will tell the customer they need a replacement card."
            : "This request can be approved once every partner has answered.",
      });
      void loadPacket(input.requestId);
    },
    onError: (err: any) =>
      toast({ title: "Could not record that", description: err?.message, variant: "destructive" }),
  });

  const review = useMutation({
    mutationFn: async (input: {
      id: number;
      action: "APPROVE" | "REJECT";
      note: string;
      overrideProviderCheck?: boolean;
    }) => {
      const res = await apiRequest(
        "POST",
        `/api/admin/profile-change-requests/${input.id}/review`,
        {
          action: input.action,
          note: input.note,
          ...(input.overrideProviderCheck ? { overrideProviderCheck: true } : {}),
        },
      );
      const body = await res.json();
      if (!res.ok) {
        const err = new Error(body.message || "Review failed") as Error & {
          code?: string;
          heldName?: string | null;
          expectedName?: string | null;
        };
        err.code = body.code;
        err.heldName = body.heldName ?? null;
        err.expectedName = body.expectedName ?? null;
        throw err;
      }
      return body;
    },
    onSuccess: (_result, input) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/profile-change-requests"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      setBlocked((prev) => {
        const { [input.id]: _gone, ...rest } = prev;
        return rest;
      });
      if (input.action === "APPROVE" && _result?.verified === false) {
        toast({
          title: "Approved, but not applied",
          description:
            _result?.internalReason
              ? `Verification did not pass (${_result.internalReason}). The customer's name is unchanged and they have been told why.`
              : "Verification did not pass. The customer's name is unchanged and they have been told why.",
          variant: "destructive",
        });
        return;
      }
      if (input.action !== "APPROVE") {
        toast({ title: "Request declined" });
        return;
      }
      const wallet = _result?.walletName;
      toast(
        wallet && wallet.overridden
          ? {
              title: "Applied — bank name NOT confirmed",
              description: `The customer's record now reads the new name, but the account still answers with ${wallet.heldName ?? "the old name"}. Anyone paying them will see that until the bank amends it.`,
              variant: "destructive",
            }
          : wallet && wallet.confirmedByProvider
            ? {
                title: "Name change applied",
                description: `The account now answers with ${wallet.heldName}.`,
              }
            : { title: "Change applied" },
      );
    },
    onError: (err: any, input) => {
      if (err?.code === "PROVIDER_NAME_NOT_UPDATED") {
        setBlocked((prev) => ({
          ...prev,
          [input.id]: {
            message: err.message,
            heldName: err.heldName ?? null,
            expectedName: err.expectedName ?? null,
          },
        }));
        toast({
          title: "Not yet amended at the bank",
          description: err.message,
          variant: "destructive",
        });
        return;
      }
      toast({ title: "Review failed", description: err?.message, variant: "destructive" });
    },
    onSettled: () => setBusyId(null),
  });

  const decide = (
    request: AdminChangeRequest,
    action: "APPROVE" | "REJECT",
    overrideProviderCheck = false,
  ) => {
    const note = (notes[request.id] ?? "").trim();
    if (action === "REJECT" && !note) {
      toast({
        title: "A reason is required",
        description: "The customer is told why, so they can act on it.",
        variant: "destructive",
      });
      return;
    }
    if (overrideProviderCheck && !note) {
      toast({
        title: "A reason is required to override",
        description:
          "Say why the account name is correct despite the check disagreeing. It is recorded against you.",
        variant: "destructive",
      });
      return;
    }
    setBusyId(request.id);
    review.mutate({ id: request.id, action, note, overrideProviderCheck });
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
          the values shown. Send the ID and signed letter to the bank first: a name is only
          applied here once the bank confirms it has amended the account, because the name a payer
          sees on a transfer comes from them and not from us.
        </p>
      </div>

      {}
      <div className="flex gap-1.5" data-testid="profile-change-status-filter">
        {(["PENDING", "APPROVED"] as const).map((option) => (
          <button
            key={option}
            type="button"
            onClick={() => setStatusFilter(option)}
            className={`text-micro font-bold uppercase tracking-wider px-2.5 py-1 rounded-full border ${
              statusFilter === option
                ? "bg-primary/10 text-primary border-primary/30"
                : "text-muted-foreground border-border/50 hover:text-foreground"
            }`}
            data-testid={`filter-${option.toLowerCase()}`}
          >
            {option === "PENDING" ? "Waiting" : "Already approved"}
          </button>
        ))}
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
                      title="This customer's name is verified against their BVN record. Approving will re-sync it everywhere it is held."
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

              {}
              <div className="flex items-center gap-2 flex-wrap">
                <p className="text-micro font-bold text-muted-foreground uppercase tracking-wider">
                  Proof
                </p>
                {request.documentType && (
                  <span className="text-micro font-semibold px-1.5 py-0.5 rounded bg-muted text-foreground">
                    {request.documentType}
                  </span>
                )}
                {request.documentUrl ? (
                  <a
                    href={`${API_BASE}${request.documentUrl}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-semibold text-primary inline-flex items-center gap-1 hover:underline"
                    data-testid={`link-document-${request.id}`}
                  >
                    <FileText className="w-3.5 h-3.5" />
                    View document
                  </a>
                ) : (
                  <span className="text-xs text-muted-foreground" data-testid={`no-document-${request.id}`}>
                    None attached — this request predates the requirement.
                  </span>
                )}
                {}
                <button
                  type="button"
                  onClick={() => void loadPacket(request.id)}
                  className="text-xs font-semibold text-primary inline-flex items-center gap-1 hover:underline"
                  data-testid={`button-review-file-${request.id}`}
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  {packetFor === request.id ? "Loading…" : "Review file"}
                </button>
                {packet?.id === request.id && (
                  <div
                    className="mt-2 w-full rounded-lg border border-border/60 bg-muted/40 p-3 space-y-2 text-xs"
                    data-testid={`packet-${request.id}`}
                  >
                    <p className="font-semibold">Everything on this request</p>
                    {packet.account ? (
                      <p>
                        Account {packet.account.accountNumber} ({packet.account.bankName}) — currently
                        in the name {packet.account.accountName}
                      </p>
                    ) : (
                      <p className="text-muted-foreground">No account number on this customer yet.</p>
                    )}
                    {}
                    {packet.providerName && (
                      <div
                        className={`rounded-md px-2.5 py-2 border ${
                          packet.providerName.confirmed
                            ? "bg-success-surface border-success/30"
                            : "bg-warning-surface border-warning/30"
                        }`}
                        data-testid={`packet-provider-name-${request.id}`}
                      >
                        <p className="font-semibold">
                          {packet.providerName.confirmed
                            ? "The bank has made the amendment"
                            : "The bank has NOT made the amendment yet"}
                        </p>
                        <p className="mt-0.5">
                          Name enquiry currently returns{" "}
                          <span className="font-mono">
                            {packet.providerName.heldName ?? "— could not be read —"}
                          </span>
                        </p>
                        {!packet.providerName.confirmed && (
                          <>
                            <p className="mt-0.5">
                              Expected{" "}
                              <span className="font-mono">{packet.providerName.expectedName}</span>
                            </p>
                            <p className="mt-1 text-muted-foreground">
                              {packet.providerName.detail}
                            </p>
                          </>
                        )}
                        {}
                        {request.status !== "PENDING" && request.status !== "PROCESSING" && (
                          <button
                            type="button"
                            disabled={refreshWalletName.isPending}
                            onClick={() =>
                              refreshWalletName.mutate({
                                userId: request.userId,
                                requestId: request.id,
                              })
                            }
                            className="mt-1.5 font-semibold text-primary inline-flex items-center gap-1 hover:underline disabled:opacity-50"
                            data-testid={`button-refresh-wallet-name-${request.id}`}
                          >
                            <RefreshCw
                              className={`w-3.5 h-3.5 ${refreshWalletName.isPending ? "animate-spin" : ""}`}
                            />
                            Re-check the name with the bank
                          </button>
                        )}
                        {}
                      </div>
                    )}

                    {}
                    {!!packet.providerSteps?.length && (
                      <div
                        className="rounded-md border border-border bg-muted/40 px-2.5 py-2 space-y-2"
                        data-testid={`packet-provider-steps-${request.id}`}
                      >
                        <p className="font-semibold">Before this can be approved</p>
                        {packet.providerSteps.map((step) => {
                          const key = `${request.id}:${step.provider}`;
                          const draft = stepDraft[key] ?? { reference: "", note: "" };
                          const busy = markSent.isPending || recordConfirmation.isPending;
                          const setDraft = (patch: Partial<typeof draft>) =>
                            setStepDraft((prev) => ({ ...prev, [key]: { ...draft, ...patch } }));

                          return (
                            <div
                              key={step.provider}
                              className={`rounded border px-2 py-1.5 ${
                                step.terminal
                                  ? "border-success/30 bg-success-surface"
                                  : "border-warning/30 bg-warning-surface"
                              }`}
                              data-testid={`step-${step.provider}-${request.id}`}
                            >
                              <p className="font-semibold">
                                {step.label} — {step.state.replace(/_/g, " ").toLowerCase()}
                              </p>
                              <p className="mt-0.5 text-muted-foreground">{step.summary}</p>
                              {!!step.reference && (
                                <p className="mt-0.5">
                                  Their reference <span className="font-mono">{step.reference}</span>
                                </p>
                              )}
                              {!!step.confirmedBy && (
                                <p className="mt-0.5 text-muted-foreground">
                                  Recorded by {step.confirmedBy}
                                  {step.confirmedAt
                                    ? ` on ${new Date(step.confirmedAt).toLocaleString()}`
                                    : ""}
                                </p>
                              )}

                              {!step.terminal && (
                                <div className="mt-1.5 space-y-1.5">
                                  {}
                                  <div className="flex flex-wrap gap-1.5">
                                    <input
                                      value={draft.reference}
                                      onChange={(e) => setDraft({ reference: e.target.value })}
                                      placeholder="Their reference"
                                      className="flex-1 min-w-[140px] rounded border border-border bg-background px-2 py-1"
                                      data-testid={`step-reference-${step.provider}-${request.id}`}
                                    />
                                    <input
                                      value={draft.note}
                                      onChange={(e) => setDraft({ note: e.target.value })}
                                      placeholder="Who confirmed it, and when"
                                      className="flex-1 min-w-[160px] rounded border border-border bg-background px-2 py-1"
                                      data-testid={`step-note-${step.provider}-${request.id}`}
                                    />
                                  </div>
                                  <div className="flex flex-wrap gap-2">
                                    {step.state === "REQUIRED" && (
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() =>
                                          markSent.mutate({
                                            requestId: request.id,
                                            provider: step.provider,
                                            reference: draft.reference,
                                            note: draft.note,
                                          })
                                        }
                                        className="font-semibold text-primary hover:underline disabled:opacity-50"
                                        data-testid={`button-step-sent-${step.provider}-${request.id}`}
                                      >
                                        Mark as sent
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() =>
                                        recordConfirmation.mutate({
                                          requestId: request.id,
                                          provider: step.provider,
                                          outcome: "CONFIRMED",
                                          reference: draft.reference,
                                          note: draft.note,
                                        })
                                      }
                                      className="font-semibold text-primary hover:underline disabled:opacity-50"
                                      data-testid={`button-step-confirm-${step.provider}-${request.id}`}
                                    >
                                      Record their confirmation
                                    </button>
                                    {}
                                    {step.provider === "CARD" && (
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() =>
                                          recordConfirmation.mutate({
                                            requestId: request.id,
                                            provider: step.provider,
                                            outcome: "REPLACEMENT_REQUIRED",
                                            reference: draft.reference,
                                            note: draft.note,
                                          })
                                        }
                                        className="font-semibold text-primary hover:underline disabled:opacity-50"
                                        data-testid={`button-step-replacement-${step.provider}-${request.id}`}
                                      >
                                        A replacement card is needed
                                      </button>
                                    )}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                        {!!packet.approval && (
                          <p
                            className={packet.approval.ready ? "text-success" : "text-warning"}
                            data-testid={`packet-approval-reason-${request.id}`}
                          >
                            {packet.approval.reason}
                          </p>
                        )}
                      </div>
                    )}
                    {}
                    {packet.authorisationLetterUrl ? (
                      <a
                        href={`${API_BASE}${packet.authorisationLetterUrl}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-semibold text-primary inline-flex items-center gap-1 hover:underline"
                        data-testid={`packet-letter-${request.id}`}
                      >
                        <PenLine className="w-3.5 h-3.5" />
                        Open signed letter of authorisation (link valid 60 seconds)
                      </a>
                    ) : (
                      <p className="text-destructive font-semibold">
                        No letter of authorisation on file — nobody has signed for this change. Ask the
                        customer to submit again with a signed letter.
                      </p>
                    )}
                    {packet.documentUrl && (
                      <a
                        href={`${API_BASE}${packet.documentUrl}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-semibold text-primary inline-flex items-center gap-1 hover:underline"
                        data-testid={`packet-document-${request.id}`}
                      >
                        <FileText className="w-3.5 h-3.5" />
                        Open {packet.documentType ?? "document"} (link valid 60 seconds)
                      </a>
                    )}
                  </div>
                )}
                <span className="text-micro text-muted-foreground/70">Link expires in 60s</span>
              </div>

              {}
              {request.status === "PROCESSING" && (
                <div
                  className="rounded-lg bg-warning-surface border border-warning/30 px-3 py-2"
                  data-testid={`processing-${request.id}`}
                >
                  <p className="text-xs text-foreground font-semibold">
                    Already approved — verification in progress
                  </p>
                  <p className="text-micro text-muted-foreground mt-0.5">
                    Nothing has been written to the customer's record yet. If this row is still
                    here after a few minutes, the verification did not finish and it needs
                    looking at.
                  </p>
                </div>
              )}

              {}
              {request.internalFailureReason && (
                <div
                  className="rounded-lg bg-destructive-surface border border-destructive/30 px-3 py-2"
                  data-testid={`internal-reason-${request.id}`}
                >
                  <p className="text-micro font-bold text-muted-foreground uppercase tracking-wider">
                    Internal — not shown to the customer
                  </p>
                  <p className="text-xs font-mono mt-0.5 break-words">
                    {request.internalFailureReason}
                  </p>
                </div>
              )}

              {}
              {blocked[request.id] && (
                <div
                  className="rounded-lg bg-warning-surface border border-warning/30 px-3 py-2 space-y-1"
                  data-testid={`provider-blocked-${request.id}`}
                >
                  <p className="text-xs font-semibold">Not applied — the bank still has the old name</p>
                  <p className="text-micro text-muted-foreground">{blocked[request.id].message}</p>
                  {blocked[request.id].heldName && (
                    <p className="text-micro">
                      Enquiry returns{" "}
                      <span className="font-mono">{blocked[request.id].heldName}</span>
                      {blocked[request.id].expectedName && (
                        <>
                          {" "}· expected{" "}
                          <span className="font-mono">{blocked[request.id].expectedName}</span>
                        </>
                      )}
                    </p>
                  )}
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busyId === request.id}
                    onClick={() => decide(request, "APPROVE", true)}
                    data-testid={`button-override-${request.id}`}
                  >
                    <AlertTriangle className="w-3.5 h-3.5" />
                    <span className="ml-1.5">Approve anyway (recorded against you)</span>
                  </Button>
                  <p className="text-micro text-muted-foreground">
                    Overriding updates the customer's record only. It cannot change what the bank
                    answers, so payers will still see the old name.
                  </p>
                </div>
              )}

              <input
                value={notes[request.id] ?? ""}
                onChange={(e) => setNotes({ ...notes, [request.id]: e.target.value })}
                placeholder="Note — required to decline or override, shown to the customer"
                className="w-full text-xs bg-background border border-border/60 rounded-lg px-2.5 py-2"
                data-testid={`input-note-${request.id}`}
              />

              {}
              <div className="flex gap-2">
                {}
                {(request.status === "PENDING" || request.status === "PROCESSING") && (
                  <>
                    <Button
                      size="sm"
                      disabled={busyId === request.id || request.status === "PROCESSING"}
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
                      disabled={busyId === request.id || request.status === "PROCESSING"}
                      onClick={() => decide(request, "REJECT")}
                      data-testid={`button-reject-${request.id}`}
                    >
                      <XCircle className="w-3.5 h-3.5" />
                      <span className="ml-1.5">Decline</span>
                    </Button>
                  </>
                )}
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
