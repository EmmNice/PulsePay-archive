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
  /** The human label of the attached proof — "NIN slip". Null on requests predating it. */
  documentType: string | null;
  /**
   * A 60-second tokenised path, minted per listing. Never the storage key.
   *
   * It expires on its own, which is the point: a durable link to somebody's ID document goes
   * on working after the tab is closed or the URL is pasted into a ticket.
   */
  documentUrl: string | null;
  /** The reviewer-facing diagnostic when a verification failed. Never shown to a customer. */
  internalFailureReason?: string | null;
  reviewNote?: string | null;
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
  /*
   * ── The full review file for one request ─────────────────────────────────────
   *
   * Everything needed to decide a name correction: the account it applies to, the proof, and the
   * customer's signed letter of authorisation. Fetched on demand rather than with the listing,
   * because loading it mints document tokens and writes an audit entry — doing that for every row
   * every time the queue opens would fill the trail with views nobody performed and hand out links
   * nobody asked for.
   *
   * It also works AFTER the decision, which the listing's own tokens do not: those last sixty
   * seconds, cannot be renewed, and vanish with the row once it leaves the pending filter — so a
   * question about a correction already made had no answer.
   */
  const [packetFor, setPacketFor] = useState<number | null>(null);
  const [packet, setPacket] = useState<{
    id: number;
    status: string;
    documentUrl: string | null;
    documentType: string | null;
    authorisationLetterUrl: string | null;
    account: { accountNumber: string; bankName: string; accountName: string } | null;
    /*
     * What the bank answers a name enquiry with TODAY, read live rather than from our own
     * column. This is the decisive fact on the screen: the wallet name cannot be changed from
     * here, only mirrored, so `confirmed: false` means approving will be refused.
     */
    providerName: {
      heldName: string | null;
      expectedName: string;
      confirmed: boolean;
      code: string | null;
      detail: string;
    } | null;
  } | null>(null);

  /*
   * Requests whose approval was refused because the bank has not made the amendment yet.
   *
   * Kept per row rather than as one banner: a reviewer works through a queue, and a message
   * about the row they looked at two rows ago is worse than no message.
   */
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

  /*
   * ── Why already-decided requests are reachable ───────────────────────────────
   *
   * The name on the account is amended by the bank, and they do it out of band — an operator
   * emails them the ID and the signed letter, and some time later a person at the bank makes the
   * change. There is no notification when that happens.
   *
   * For a request still in flight that does not matter: approving re-reads the name live, so the
   * check simply passes once they have done it. But a request approved BEFORE that check existed
   * is closed, and its wallet name can still be stale with no in-flight row left to re-approve —
   * which is the exact state one live customer is in. Without a way to look at decided requests,
   * that is unfixable from the console.
   */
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

  /*
   * Pull in whatever name the bank currently answers with.
   *
   * Safe by construction: the only value it can write is a string the bank just gave us, never
   * one composed here. So running it at the wrong moment does nothing rather than something
   * wrong.
   */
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
        /*
         * The refusal carries structure, and it has to survive the throw. A 409 here is not a
         * failure the reviewer caused — it is the platform reporting that the bank has not done
         * its part yet — and the difference decides whether they are shown "try again" or
         * "here is what to do next".
         */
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
      // The customer's own record changed, so anything showing their name is now stale.
      queryClient.invalidateQueries({ queryKey: ["/api/admin/users"] });
      // A successful decision clears any earlier refusal for the row.
      setBlocked((prev) => {
        const { [input.id]: _gone, ...rest } = prev;
        return rest;
      });
      /*
       * An approval that failed verification comes back HTTP 200.
       *
       * The reviewer's action succeeded — they did approve it — but the platform then checked
       * its own preconditions, declined the request and left the customer's name alone. That
       * is not a 4xx, so this branch has to read `verified` rather than the status code.
       *
       * Without it the reviewer was toasted "Change applied" for a request that had just been
       * REJECTED, and would go looking for a name that was never going to change.
       */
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
      /*
       * The wallet name is reported explicitly on success, because "applied" is ambiguous on
       * this screen: the customer's record and the name the bank answers with are two different
       * facts, and an override deliberately moves only the first.
       */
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
        /*
         * Not a failure, and deliberately not phrased as one. The reviewer's next step is with
         * 9PSB, not with this screen, so the message names that step and the row keeps its
         * place in the queue.
         */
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
    /*
     * The same rule as a refusal, for the same reason. An override is a compliance operator
     * asserting, against the evidence, that the bank's record is right — and without a reason
     * recorded it cannot be told apart afterwards from a mis-click.
     */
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

      {/*
        Decided requests are reachable because the bank amends a name out of band and tells nobody.
        A request approved before that was checked can still hold a stale account name, with no
        in-flight row left to re-approve — so it has to be openable to be fixable.
      */}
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
                      /*
                       * Deliberately does not name the providers. `no-vendor-names-in-ui.test.ts`
                       * keeps vendor names out of rendered copy, with an explicit file allowlist
                       * for the admin screens that genuinely need them — and its docblock says
                       * the list is kept explicit "so that adding a screen to it is a visible
                       * decision in a diff". Widening a branding allowlist for a tooltip is not
                       * worth it when the sentence works without the names.
                       */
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

              {/*
                ── The proof ────────────────────────────────────────────────────────────
                The evidence the whole gate exists for. Before this, a reviewer was asked to
                change the name on a bank account with nothing but the sentence above.

                Opens in a new tab rather than rendering inline: the file may be a PDF, and
                the token lasts 60 seconds, so a stale <img> on a long-lived list would show
                a broken image the moment it expired. A fresh token is minted on every
                listing, and the list refetches each minute.
              */}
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
                  /*
                   * Requests created before the document was mandatory have none. Said plainly
                   * rather than hidden: a reviewer needs to know the difference between "no
                   * proof was required" and "the proof is missing", because only one of those
                   * is a reason to decline.
                   */
                  <span className="text-xs text-muted-foreground" data-testid={`no-document-${request.id}`}>
                    None attached — this request predates the requirement.
                  </span>
                )}
                {/*
                  ── The full review file ─────────────────────────────────────────
                  The listing's own document token lasts sixty seconds, cannot be renewed, and
                  disappears with the row once it leaves the pending filter. This mints fresh links
                  for both documents, names the account the change applies to, and works after the
                  decision — which is when a question about a correction usually arrives.
                */}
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
                    {/*
                      ── What the bank answers with today ──────────────────────────────
                      The one fact that decides whether this request can be approved, and the one
                      the reviewer cannot get anywhere else. The name on the account is amended by
                      the bank, not here; until they have done it, approving would move our records
                      ahead of theirs and every payer checking the account would still be shown the
                      old name.
                    */}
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
                        {/*
                          Only offered on a request that is already decided. While it is still in
                          flight, approving re-reads the name live and the check passes on its own —
                          a separate button there would be a second way to do the same thing.
                        */}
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
                      </div>
                    )}
                    {/*
                      The customer's signed instruction, or its absence, said plainly. A request with
                      no letter has no authority behind it: the honest action is to ask the customer to
                      submit again, not to approve a name change nobody signed for.
                    */}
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

              {/*
                A row already claimed by a reviewer and mid-verification.
                Visible because the default queue now lists the whole in-flight set: a
                verification that crashed between the claim and the decision would otherwise
                leave this row invisible to everyone while still blocking the customer from
                submitting a replacement.
              */}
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

              {/*
                The internal diagnostic, on the one surface that should see it. The customer's
                copy of this row carries `reviewNote` — a plain-English sentence — instead, and
                a test asserts this reason never appears in a customer-facing component.
              */}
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

              {/*
                ── Approval refused because the bank has not acted ──────────────────
                The row is still PENDING and nothing was written. This is not an error the
                reviewer made, so it names their next step — send the documents to the bank — and
                offers the override only from here, where the reason for needing one is on screen
                directly above the button.
              */}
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

              {/*
                Both actions are disabled once a row is PROCESSING. The server refuses it
                anyway — the review handler claims the row conditionally and returns 409
                ALREADY_REVIEWED for anything that is no longer PENDING — so leaving the
                buttons live would offer the reviewer an action whose only outcome is an error.
              */}
              <div className="flex gap-2">
                {/*
                  Hidden rather than disabled on a request that has already been decided. The
                  server answers 409 ALREADY_REVIEWED for anything that is no longer PENDING, so
                  showing the buttons on the "Already approved" list would offer an action whose
                  only possible outcome is an error.
                */}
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
