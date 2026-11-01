import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useLocation } from "wouter";
import { formatDate } from "@/lib/formatDate";
import {
  CheckCircle2,
  FileText,
  ImageIcon,
  Info,
  Loader2,
  MessageSquare,
  Paperclip,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";

import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { API_BASE, apiRequest } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";
import { useToast } from "@/hooks/use-toast";
import { formatNaira } from "@/lib/format";
import { TicketProgress, ticketProgressSummary } from "@/features/support/TicketProgress";
import { buildCaseUpdates, reopenReasonFor } from "@/features/support/caseUpdates";
import type { SupportTicketDetail, TicketAttachment } from "@/features/support/types";

const MAX_FILES = 5;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ACCEPTED = "image/jpeg,image/png,image/webp,application/pdf";

function fileSize(bytes: number): string {
  if (!bytes) return "";
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/*
 * The case page is for tracking. The customer sees where their case is, what support has told
 * them and the outcome. They don't write on the case here: when support needs more they email, and
 * the customer's reply to that email is added to the case. Files are the exception: the upload
 * button shows on a new report, and again when support opens uploads to ask for one.
 */
export default function TicketDetail() {
  const params = useParams<{ reference: string }>();
  const reference = params.reference;
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [openingId, setOpeningId] = useState<number | null>(null);

  const queryKey = ["/api/support/tickets", reference];
  const { data: ticket, isLoading } = useQuery<SupportTicketDetail>({
    queryKey,
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/support/tickets/${reference}`);
      return await res.json();
    },
    refetchInterval: 20_000,
  });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey });
    queryClient.invalidateQueries({ queryKey: ["/api/support/tickets"] });
  };

  const reopen = useMutation({
    mutationFn: async (declined: boolean) =>
      apiRequest("POST", `/api/support/tickets/${reference}/reopen`, { reason: reopenReasonFor(declined) }),
    onSuccess: () => {
      refresh();
      toast({ title: "Case reopened", description: "We'll take another look and update you here." });
    },
    onError: (e) =>
      toast({ title: "Could not reopen", description: toUserMessage(e, "support"), variant: "destructive" }),
  });

  // A "No" is recorded as the answer, then the case goes back to the team. One click, two calls.
  const answerSatisfaction = useMutation({
    mutationFn: async (resolved: boolean) => {
      await apiRequest("POST", `/api/support/tickets/${reference}/confirm`, { resolved });
      if (!resolved && ticket?.canReopen) {
        await apiRequest("POST", `/api/support/tickets/${reference}/reopen`, { reason: reopenReasonFor(false) });
      }
      return resolved;
    },
    onSuccess: (resolved) => {
      refresh();
      toast(
        resolved
          ? { title: "Thanks for confirming", description: "This case is now closed." }
          : { title: "Case reopened", description: "We'll take another look and update you here." },
      );
    },
    onError: (e) => {
      refresh();
      toast({ title: "Something went wrong", description: toUserMessage(e, "support"), variant: "destructive" });
    },
  });

  const addFile = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > MAX_FILE_BYTES) throw new Error("That file is larger than 5 MB.");
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`${API_BASE}/api/support/tickets/${reference}/attachments`, {
        method: "POST",
        credentials: "include",
        body: form,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "Could not attach that file.");
      return data;
    },
    onSuccess: () => {
      refresh();
      toast({ title: "File added", description: "Our team can see it on your case." });
    },
    onError: (e: any) => {
      refresh();
      toast({ title: "File not added", description: e?.message || "Could not attach that file.", variant: "destructive" });
    },
  });

  const openFile = async (file: TicketAttachment) => {
    setOpeningId(file.id);
    try {
      const res = await apiRequest("GET", `/api/support/tickets/${reference}/attachments/${file.id}`);
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = file.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      toast({ title: "Could not open the file", description: toUserMessage(e, "support"), variant: "destructive" });
    } finally {
      setOpeningId(null);
    }
  };

  if (isLoading) {
    return (
      <Layout title="Support case">
        <div className="flex justify-center py-16">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </Layout>
    );
  }

  if (!ticket) {
    return (
      <Layout title="Support case">
        <div className="mx-auto max-w-lg space-y-4 py-12 text-center">
          <p className="text-body-strong text-foreground">We couldn't find that case</p>
          <p className="text-sm text-muted-foreground">
            Check the reference, or open your list of cases.
          </p>
          <Button onClick={() => navigate("/support")} data-testid="btn-back-to-support">
            Back to support
          </Button>
        </div>
      </Layout>
    );
  }

  const isResolved = ticket.status === "resolved";
  const isDeclined = ticket.status === "declined";
  const isFinished = isResolved || isDeclined;
  const canConfirm = ticket.canConfirm ?? isResolved;
  const isClosed = ticket.isClosed ?? false;
  const reopenLimitReached = ticket.reopenLimitReached ?? false;
  const isTerminal = isClosed || reopenLimitReached;
  const askSatisfaction = canConfirm && !isTerminal && !(ticket.satisfactionAnswered ?? false);
  const updates = buildCaseUpdates(ticket);
  const files = ticket.attachments ?? [];
  const canAddFiles = !!ticket.canAddAttachments && files.length < MAX_FILES;
  const filesRequested = !!ticket.canAddAttachments && ticket.status === "waiting_for_you";
  const busy = reopen.isPending || answerSatisfaction.isPending;

  return (
    <Layout title="Support case">
      <div className="mx-auto w-full max-w-2xl space-y-5">
        <Card className="px-card py-card">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="font-mono text-label text-muted-foreground" data-testid="text-ticket-reference">
                {ticket.reference}
              </p>
              <h1 className="mt-0.5 text-lg font-bold text-foreground" data-testid="text-ticket-subject">
                {ticket.subject}
              </h1>
              <p className="mt-1 text-label text-muted-foreground">
                {ticket.categoryLabel} · {ticket.issueLabel} · opened{" "}
                {formatDate(ticket.createdAt, "d MMM yyyy")}
              </p>
            </div>
            <Badge
              variant={
                isClosed
                  ? "secondary"
                  : isResolved
                    ? "success"
                    : isDeclined || ticket.status === "waiting_for_you"
                      ? "warning"
                      : "info"
              }
              data-testid="badge-ticket-status"
            >
              {isClosed ? "Closed" : ticket.statusLabel}
            </Badge>
          </div>

          {!isFinished && (
            <>
              <div className="mt-5">
                <TicketProgress current={ticket.status} journey={ticket.journey} />
                <p className="sr-only">{ticketProgressSummary(ticket.status)}</p>
              </div>
              <p className="mt-4 text-sm text-muted-foreground">{ticket.statusHelp}</p>
            </>
          )}
        </Card>

        {ticket.resolution && (
          <Card
            className={
              isDeclined
                ? "border-warning/30 bg-warning-surface px-card py-card"
                : "border-success/30 bg-success-surface px-card py-card"
            }
            data-testid="ticket-resolution"
          >
            <div className="flex items-start gap-3">
              {isDeclined ? (
                <Info className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" />
              )}
              <div className="min-w-0 flex-1">
                <p className="text-body-strong text-foreground">{isDeclined ? "Our decision" : "Resolution"}</p>
                <p className="mt-1 whitespace-pre-wrap text-sm text-foreground">{ticket.resolution}</p>

                {isTerminal ? (
                  <div className="mt-4 space-y-2">
                    <p className="text-sm text-muted-foreground">
                      {reopenLimitReached
                        ? "You've used all the reopens on this case. Need further help?"
                        : "This case is closed. Need further help?"}
                    </p>
                    <Button size="sm" onClick={() => navigate("/support")} data-testid="btn-new-ticket-from-closed">
                      Get more help
                    </Button>
                  </div>
                ) : askSatisfaction ? (
                  <div className="mt-4 space-y-2">
                    <p className="text-sm font-semibold text-foreground">Was your issue resolved?</p>
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        onClick={() => answerSatisfaction.mutate(true)}
                        disabled={busy}
                        data-testid="btn-csat-yes"
                      >
                        Yes
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => answerSatisfaction.mutate(false)}
                        disabled={busy}
                        data-testid="btn-csat-no"
                      >
                        No
                      </Button>
                    </div>
                    {ticket.canReopen && (
                      <p className="text-micro text-muted-foreground">
                        If you choose No, we'll reopen the case and take another look.
                      </p>
                    )}
                  </div>
                ) : ticket.canReopen ? (
                  <div className="mt-4 space-y-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => reopen.mutate(isDeclined)}
                      disabled={busy}
                      data-testid="btn-case-reopen"
                    >
                      <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                      {isDeclined ? "I disagree" : "Still not resolved"}
                    </Button>
                    <p className="text-micro text-muted-foreground">
                      This reopens the case for another look. {ticket.reopensRemaining}{" "}
                      {ticket.reopensRemaining === 1 ? "reopen" : "reopens"} left.
                    </p>
                  </div>
                ) : null}
              </div>
            </div>
          </Card>
        )}

        <Card className="px-card py-card" data-testid="case-updates">
          <p className="text-body-strong text-foreground">Case updates</p>
          <ol className="mt-4">
            {updates.map((u, i) => {
              const latest = i === 0;
              const last = i === updates.length - 1;
              return (
                <li key={u.key} className="flex gap-3">
                  <div className="flex w-4 flex-col items-center">
                    <span
                      className={[
                        "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2",
                        latest ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-muted-foreground",
                      ].join(" ")}
                    >
                      {u.kind === "support" && <MessageSquare className="h-2 w-2" />}
                    </span>
                    {!last && <span className="mt-0.5 w-0.5 flex-1 bg-border" />}
                  </div>
                  <div className={`min-w-0 flex-1 ${last ? "" : "pb-5"}`}>
                    <p className={`text-sm text-foreground ${latest ? "font-semibold" : "font-medium"}`}>{u.title}</p>
                    {u.body &&
                      (u.kind === "support" ? (
                        <p className="mt-1.5 whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 text-sm text-foreground">
                          {u.body}
                        </p>
                      ) : (
                        <p className="mt-0.5 text-sm text-muted-foreground">{u.body}</p>
                      ))}
                    <p className="mt-1 text-micro text-muted-foreground">{formatDate(u.at, "d MMM yyyy, h:mm a")}</p>
                  </div>
                </li>
              );
            })}
          </ol>
          <p className="mt-4 text-micro text-muted-foreground">
            {isTerminal
              ? "This case is closed. Its history stays here for your records."
              : "If we need anything from you, we'll email you. Your reply to that email is added to this case."}
          </p>
        </Card>

        <Card className="px-card py-card">
          <p className="text-body-strong text-foreground">Your report</p>
          {ticket.description && (
            <p className="mt-2 whitespace-pre-wrap text-sm text-foreground">{ticket.description}</p>
          )}
          {filesRequested && (
            <p className="mt-3 text-sm text-foreground" data-testid="files-requested">
              We've asked for more information on this case. You can add photos or a PDF here.
            </p>
          )}
          {(files.length > 0 || canAddFiles) && (
            <div className="mt-3 space-y-2" data-testid="report-attachments">
              {files.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => void openFile(f)}
                  className="flex w-full items-center gap-2 rounded-lg border border-border px-3 py-2 text-left text-sm hover:bg-muted"
                >
                  {f.contentType === "application/pdf" ? (
                    <FileText className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <ImageIcon className="h-4 w-4 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-primary">{f.filename}</span>
                  <span className="text-micro text-muted-foreground">{fileSize(f.sizeBytes)}</span>
                  {openingId === f.id && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                </button>
              ))}
              {canAddFiles && (
                <>
                  <input
                    ref={fileInput}
                    type="file"
                    accept={ACCEPTED}
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (file) addFile.mutate(file);
                    }}
                    data-testid="input-case-file"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => fileInput.current?.click()}
                    disabled={addFile.isPending}
                    data-testid="btn-add-case-file"
                  >
                    {addFile.isPending ? (
                      <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Paperclip className="mr-1.5 h-3.5 w-3.5" />
                    )}
                    {addFile.isPending ? "Attaching…" : "Add a photo or PDF"}
                  </Button>
                </>
              )}
            </div>
          )}
        </Card>

        {ticket.transaction && (
          <Card className="px-card py-card" data-testid="ticket-transaction">
            <p className="text-body-strong text-foreground">Transaction on this case</p>
            <dl className="mt-3 space-y-2 text-sm">
              {ticket.transaction.reference && (
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Reference</dt>
                  <dd className="break-all text-right font-mono text-xs text-foreground">
                    {ticket.transaction.reference}
                  </dd>
                </div>
              )}
              {ticket.transaction.amount != null && (
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Amount</dt>
                  <dd className="font-semibold text-foreground">
                    {formatNaira(Number(ticket.transaction.amount))}
                  </dd>
                </div>
              )}
              {ticket.transaction.type && (
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Type</dt>
                  <dd className="text-foreground">{ticket.transaction.type}</dd>
                </div>
              )}
              {ticket.transaction.status && (
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Status</dt>
                  <dd className="text-foreground">{ticket.transaction.status}</dd>
                </div>
              )}
              {ticket.transaction.counterparty && (
                <div className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">Other party</dt>
                  <dd className="text-right text-foreground">{ticket.transaction.counterparty}</dd>
                </div>
              )}
            </dl>
          </Card>
        )}

        <p className="flex items-center justify-center gap-1.5 pb-2 text-center text-micro text-muted-foreground">
          <ShieldCheck className="h-3 w-3" />
          PulsePay staff will never ask for your PIN, password or one-time codes.
        </p>
      </div>
    </Layout>
  );
}
