import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useLocation } from "wouter";
import { format } from "date-fns";
import {
  ArrowLeft,
  CheckCircle2,
  Headphones,
  Loader2,
  RotateCcw,
  Send,
  ShieldCheck,
} from "lucide-react";

import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { PulseAssistMark } from "@/components/brand/AssistMark";
import { apiRequest } from "@/lib/queryClient";
import { toUserMessage } from "@/lib/errors";
import { useToast } from "@/hooks/use-toast";
import { formatNaira } from "@/lib/format";
import { TicketProgress, ticketProgressSummary } from "@/features/support/TicketProgress";
import type { SupportTicketDetail } from "@/features/support/types";

/**
 * One support case.
 *
 * The case is the object; the assistant and the agent are services acting on it.
 * That ordering is the whole point of the refactor, so this page leads with
 * status, history and the attached transaction, and offers the assistant as a
 * panel rather than making the conversation the page.
 */
export default function TicketDetail() {
  const params = useParams<{ reference: string }>();
  const reference = params.reference;
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [reply, setReply] = useState("");
  const [assistQuestion, setAssistQuestion] = useState("");
  const [showAssist, setShowAssist] = useState(false);
  const [reopenReason, setReopenReason] = useState("");
  const [showReopen, setShowReopen] = useState(false);
  const threadEndRef = useRef<HTMLDivElement>(null);

  const queryKey = ["/api/support/tickets", reference];
  const { data: ticket, isLoading } = useQuery<SupportTicketDetail>({
    queryKey,
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/support/tickets/${reference}`);
      return await res.json();
    },
    // An agent may reply while the customer is looking at the page.
    refetchInterval: 20_000,
  });

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [ticket?.messages.length]);

  const refresh = () => queryClient.invalidateQueries({ queryKey });

  const sendReply = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/support/tickets/${reference}/messages`, {
        body: reply.trim(),
      });
      return await res.json();
    },
    onSuccess: () => {
      setReply("");
      refresh();
    },
    onError: (e) =>
      toast({ title: "Message not sent", description: toUserMessage(e, "support"), variant: "destructive" }),
  });

  const askAssistant = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/support/tickets/${reference}/assist`, {
        message: assistQuestion.trim(),
      });
      return (await res.json()) as { escalated: boolean; degraded: boolean };
    },
    onSuccess: (result) => {
      setAssistQuestion("");
      refresh();
      if (result.escalated) {
        toast({
          title: "Passed to our support team",
          description: "This needs a person. An agent will reply on this case.",
        });
      }
    },
    onError: (e) =>
      toast({ title: "PulseAssist unavailable", description: toUserMessage(e, "support"), variant: "destructive" }),
  });

  const requestHuman = useMutation({
    mutationFn: async () => apiRequest("POST", `/api/support/tickets/${reference}/escalate`),
    onSuccess: () => {
      refresh();
      toast({
        title: "Support team notified",
        description: "An agent will pick this up and reply here.",
      });
    },
    onError: (e) =>
      toast({ title: "Could not escalate", description: toUserMessage(e, "support"), variant: "destructive" }),
  });

  const confirmResolution = useMutation({
    mutationFn: async () => apiRequest("POST", `/api/support/tickets/${reference}/confirm`),
    onSuccess: () => {
      refresh();
      queryClient.invalidateQueries({ queryKey: ["/api/support/tickets"] });
      toast({ title: "Thanks for confirming", description: "This case is now closed." });
    },
    onError: (e) =>
      toast({ title: "Could not confirm", description: toUserMessage(e, "support"), variant: "destructive" }),
  });

  const reopen = useMutation({
    mutationFn: async () =>
      apiRequest("POST", `/api/support/tickets/${reference}/reopen`, { reason: reopenReason.trim() }),
    onSuccess: () => {
      setReopenReason("");
      setShowReopen(false);
      refresh();
      toast({ title: "Case reopened", description: "We'll take another look and reply here." });
    },
    onError: (e) =>
      toast({ title: "Could not reopen", description: toUserMessage(e, "support"), variant: "destructive" }),
  });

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

  const isClosed = ticket.status === "closed";
  const isResolved = ticket.status === "resolved";

  return (
    <Layout title={`Case ${ticket.reference}`}>
      <div className="mx-auto w-full max-w-2xl space-y-5">
        <button
          onClick={() => navigate("/support")}
          className="flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
          data-testid="btn-back-support"
        >
          <ArrowLeft className="h-4 w-4" /> All cases
        </button>

        {/* ── Header: reference, subject, status ─────────────────────────── */}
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
                {format(new Date(ticket.createdAt), "d MMM yyyy")}
              </p>
            </div>
            <Badge
              variant={isResolved || isClosed ? "success" : ticket.status === "action_required" ? "warning" : "info"}
              data-testid="badge-ticket-status"
            >
              {ticket.statusLabel}
            </Badge>
          </div>

          <div className="mt-5">
            <TicketProgress current={ticket.status} journey={ticket.journey} />
            <p className="sr-only">{ticketProgressSummary(ticket.status)}</p>
          </div>

          <p className="mt-4 text-sm text-muted-foreground">{ticket.statusHelp}</p>
        </Card>

        {/* ── Attached transaction ────────────────────────────────────────── */}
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

        {/* ── Resolution ──────────────────────────────────────────────────── */}
        {ticket.resolution && (
          <Card className="border-success/30 bg-success-surface px-card py-card" data-testid="ticket-resolution">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" />
              <div className="min-w-0 flex-1">
                <p className="text-body-strong text-foreground">Resolution</p>
                <p className="mt-1 whitespace-pre-wrap text-sm text-foreground">{ticket.resolution}</p>
                {isResolved && (
                  <div className="mt-4 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      onClick={() => confirmResolution.mutate()}
                      disabled={confirmResolution.isPending}
                      data-testid="btn-confirm-resolution"
                    >
                      This is resolved
                    </Button>
                    {ticket.canReopen && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setShowReopen((v) => !v)}
                        data-testid="btn-show-reopen"
                      >
                        <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                        Still not resolved
                      </Button>
                    )}
                  </div>
                )}
                {isResolved && !ticket.canReopen && (
                  <p className="mt-3 text-micro text-muted-foreground">
                    This case has been reopened the maximum number of times. If it is still wrong,
                    create a new ticket and we'll take a fresh look.
                  </p>
                )}
              </div>
            </div>
          </Card>
        )}

        {showReopen && (
          <Card className="px-card py-card">
            <p className="text-body-strong text-foreground">What is still wrong?</p>
            <Textarea
              value={reopenReason}
              onChange={(e) => setReopenReason(e.target.value)}
              rows={3}
              className="mt-2"
              placeholder="Tell us what hasn't been fixed."
              data-testid="input-reopen-reason"
            />
            <div className="mt-3 flex gap-2">
              <Button
                size="sm"
                onClick={() => reopen.mutate()}
                disabled={!reopenReason.trim() || reopen.isPending}
                data-testid="btn-reopen-ticket"
              >
                {reopen.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Reopen case"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setShowReopen(false)}>
                Cancel
              </Button>
            </div>
            <p className="mt-2 text-micro text-muted-foreground">
              {ticket.reopensRemaining} reopen{ticket.reopensRemaining === 1 ? "" : "s"} remaining on this case.
            </p>
          </Card>
        )}

        {/* ── Conversation ────────────────────────────────────────────────── */}
        <Card className="overflow-hidden">
          <div className="border-b border-border/60 px-card py-3">
            <p className="text-body-strong text-foreground">Case history</p>
          </div>
          <div className="space-y-3 px-card py-4">
            {ticket.messages.map((m) => {
              const mine = m.author === "customer";
              const isSystem = m.author === "system";
              if (isSystem) {
                return (
                  <div key={m.id} className="flex justify-center" data-testid={`ticket-msg-${m.id}`}>
                    <p className="rounded-full border border-border/60 bg-muted px-3.5 py-1.5 text-center text-micro text-muted-foreground">
                      {m.body}
                    </p>
                  </div>
                );
              }
              return (
                <div
                  key={m.id}
                  className={`flex gap-2 ${mine ? "flex-row-reverse" : ""}`}
                  data-testid={`ticket-msg-${m.id}`}
                >
                  {!mine && (
                    <span className="mt-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary-fill text-primary-foreground">
                      {m.author === "ai" ? (
                        <PulseAssistMark size={15} />
                      ) : (
                        <Headphones className="h-3.5 w-3.5" />
                      )}
                    </span>
                  )}
                  <div
                    className={[
                      "max-w-[78%] break-words rounded-2xl px-3.5 py-2.5",
                      mine
                        ? "rounded-tr-sm bg-primary-fill text-primary-foreground"
                        : "rounded-tl-sm bg-muted text-foreground",
                    ].join(" ")}
                  >
                    <p className="whitespace-pre-wrap text-sm leading-relaxed">{m.body}</p>
                    <p
                      className={`mt-1 text-micro ${mine ? "text-primary-foreground/70" : "text-muted-foreground"}`}
                    >
                      {m.author === "ai" ? "PulseAssist" : mine ? "You" : m.authorName} ·{" "}
                      {format(new Date(m.createdAt), "d MMM, h:mm a")}
                    </p>
                  </div>
                </div>
              );
            })}
            <div ref={threadEndRef} />
          </div>

          {/* Reply box, or an explanation of why there isn't one. */}
          {isClosed ? (
            <div className="border-t border-border/60 bg-muted/30 px-card py-4">
              <p className="text-sm text-muted-foreground">
                This case is closed. Its history stays here for your records — create a new ticket if
                you need anything else.
              </p>
            </div>
          ) : (
            <div className="border-t border-border/60 px-card py-3">
              <div className="flex gap-2">
                <Input
                  value={reply}
                  onChange={(e) => setReply(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && reply.trim()) {
                      e.preventDefault();
                      sendReply.mutate();
                    }
                  }}
                  placeholder="Add a message to this case…"
                  className="bg-background"
                  data-testid="input-ticket-reply"
                />
                <Button
                  size="icon"
                  onClick={() => sendReply.mutate()}
                  disabled={!reply.trim() || sendReply.isPending}
                  data-testid="btn-send-ticket-reply"
                >
                  {sendReply.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                </Button>
              </div>
            </div>
          )}
        </Card>

        {/* ── Assistance ──────────────────────────────────────────────────── */}
        {ticket.assistantAvailable && (
          <Card className="px-card py-card" data-testid="ticket-assist-panel">
            <div className="flex items-start gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-primary-surface text-primary">
                <PulseAssistMark size={18} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-body-strong text-foreground">Need help with this case?</p>
                <p className="mt-0.5 text-label text-muted-foreground">
                  PulseAssist has already read your report{ticket.transaction ? " and the transaction" : ""}.
                </p>

                {showAssist ? (
                  <div className="mt-3 space-y-2">
                    <Textarea
                      value={assistQuestion}
                      onChange={(e) => setAssistQuestion(e.target.value)}
                      rows={3}
                      placeholder="Ask about this case…"
                      data-testid="input-assist-question"
                    />
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        onClick={() => askAssistant.mutate()}
                        disabled={!assistQuestion.trim() || askAssistant.isPending}
                        data-testid="btn-ask-assist"
                      >
                        {askAssistant.isPending ? (
                          <>
                            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> Thinking…
                          </>
                        ) : (
                          "Ask PulseAssist"
                        )}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setShowAssist(false)}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button size="sm" onClick={() => setShowAssist(true)} data-testid="btn-open-assist">
                      Ask PulsePay Support
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => requestHuman.mutate()}
                      disabled={requestHuman.isPending}
                      data-testid="btn-request-human"
                    >
                      <Headphones className="mr-1.5 h-3.5 w-3.5" />
                      Talk to a human
                    </Button>
                  </div>
                )}
              </div>
            </div>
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
