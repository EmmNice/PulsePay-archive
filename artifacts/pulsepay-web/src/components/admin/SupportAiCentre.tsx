import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  Hand,
  Loader2,
  MessageSquare,
  Plus,
  Search,
  Trash2,
  UserSearch,
} from "lucide-react";

import { SupportLiveChat } from "./SupportLiveChat";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { formatDate } from "@/lib/formatDate";
import { formatNaira } from "@/lib/format";
import { accountStanding } from "@/lib/accountTier";

/**
 * The AI Support Centre — deliberately NOT part of the Support Center tab.
 *
 * These are two different products and joining them is what caused the confusion this
 * replaces. A CASE is a record: it has a reference the customer follows, a status, a history,
 * and it stays after it is closed. A HANDOFF is a conversation waiting for a person: it is
 * live, it is claimed, and it is over in minutes. Putting them in one queue meant a complaint
 * and a request to talk sat next to each other looking identical while needing completely
 * different responses.
 *
 * Three panels, matching the three things an operator actually does:
 *
 *  - QUEUE     — who is waiting to speak to a person, and claiming them.
 *  - TRAINING  — correcting what the assistant says, with a preview that shows whether an
 *                answer would ever actually be reached.
 *  - LOOKUP    — type the one identifier a customer always knows, their account number.
 */

type Panel = "live" | "queue" | "training" | "lookup";

const HANDOFF_TONE: Record<string, "info" | "warning" | "success" | "muted" | "destructive"> = {
  WAITING: "warning",
  CLAIMED: "info",
  RESOLVED: "success",
  CANCELLED: "muted",
};

interface Handoff {
  id: number;
  reference: string;
  user_id: string | null;
  account_number: string | null;
  email: string | null;
  reason: string | null;
  transcript: string | null;
  /*
   * The case raised for this handoff.
   *
   * The column has existed since the table was created and nothing ever wrote to it, so
   * a customer who asked for a human produced a queue entry that lived entirely outside
   * the case system — no status transitions, no SLA clock, no audit trail. It is
   * populated now; null means the handoff predates the link or the case could not be
   * raised, which is visible below rather than silent.
   */
  ticket_id: number | null;
  /**
   * The linked case's reference, joined server-side.
   *
   * Replying is addressed by reference, not by id, so without this the console could show that a
   * case existed and still had no way to write to it.
   */
  ticket_reference: string | null;
  status: string;
  claimed_by_admin_id: string | null;
  claimed_at: string | null;
  resolved_at: string | null;
  resolution_note: string | null;
  created_at: string;
}

interface KbEntry {
  id: number;
  question: string;
  answer: string;
  keywords: string;
  category: string | null;
  is_active: boolean;
  priority: number;
  times_served: number;
  updated_at: string;
}

interface PreviewResult {
  id: number;
  question: string;
  answer: string;
  keywords: string;
  score: number;
  matched: string[];
  wouldBeUsed: boolean;
}

export function SupportAiCentre({ adminUserId }: { adminUserId: string }) {
  const [panel, setPanel] = useState<Panel>("queue");

  const { data: queue } = useQuery<{ handoffs: Handoff[]; counts: Record<string, number> }>({
    queryKey: ["/api/admin/support/handoffs", "all"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/admin/support/handoffs");
      return await res.json();
    },
    refetchInterval: 20_000,
  });
  const waiting = queue?.counts?.WAITING ?? 0;

  /*
   * The live queue's own count, for the tab badge. Polled here as well as inside the panel so an
   * agent sitting on another tab still sees somebody arrive — that is the whole point of a badge.
   */
  const { data: liveQueue } = useQuery<{ counts: Record<string, number> }>({
    queryKey: ["/api/admin/support/live", "counts"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/support/live")).json(),
    refetchInterval: 15_000,
  });
  const liveWaiting = liveQueue?.counts?.WAITING_AGENT ?? 0;

  const PANELS: { key: Panel; label: string; icon: any; count?: number }[] = [
    /*
     * Live chat first, because it is the only panel where somebody is waiting in real time. The
     * handoff queue beside it is the older out-of-band flow: a request to be contacted, not a
     * conversation.
     */
    { key: "live", label: "Live chat", icon: MessageSquare, count: liveWaiting || undefined },
    { key: "queue", label: "Handoff queue", icon: Hand, count: waiting || undefined },
    { key: "training", label: "Train the assistant", icon: BookOpen },
    { key: "lookup", label: "Account lookup", icon: UserSearch },
  ];

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-semibold">AI Support Centre</h2>
        <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
          The assistant and the people behind it. Cases live in Support Center — this is for
          customers waiting to speak to somebody, and for correcting what the assistant tells
          them.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        {PANELS.map((p) => {
          const Icon = p.icon;
          const active = panel === p.key;
          return (
            <button
              key={p.key}
              onClick={() => setPanel(p.key)}
              data-testid={`tab-support-ai-${p.key}`}
              className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold transition-colors border ${
                active
                  ? "bg-primary-fill text-primary-foreground border-transparent"
                  : "bg-card text-muted-foreground border-border/60 hover:text-foreground"
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {p.label}
              {p.count !== undefined && (
                <span
                  className={`px-1.5 py-0.5 rounded-md text-[10px] ${
                    active ? "bg-black/20" : "bg-warning-surface text-warning"
                  }`}
                >
                  {p.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {panel === "live" && <SupportLiveChat adminUserId={adminUserId} />}
      {panel === "queue" && <HandoffQueue adminUserId={adminUserId} />}
      {panel === "training" && <KbTraining />}
      {panel === "lookup" && <AccountLookup />}
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════════════
// Panel 1 — the queue of people waiting for a person
// ════════════════════════════════════════════════════════════════════════════

const QUEUE_FILTERS = [
  { key: "WAITING", label: "Waiting" },
  { key: "CLAIMED", label: "Claimed" },
  { key: "RESOLVED", label: "Resolved" },
  { key: "", label: "All" },
] as const;

function HandoffQueue({ adminUserId }: { adminUserId: string }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<string>("WAITING");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [note, setNote] = useState("");
  /**
   * The reply to the customer — deliberately separate state from `note`.
   *
   * They are different acts with different audiences and one of them is irreversible. An operator
   * typed "Hello how can we assist you" into the resolve note, pressed the only button there was,
   * and closed the request without the customer ever hearing from anybody.
   */
  const [reply, setReply] = useState("");

  const { data, isLoading } = useQuery<{ handoffs: Handoff[]; counts: Record<string, number> }>({
    queryKey: ["/api/admin/support/handoffs", status],
    queryFn: async () => {
      const qs = status ? `?status=${status}` : "";
      const res = await apiRequest("GET", `/api/admin/support/handoffs${qs}`);
      return await res.json();
    },
    // Paused while a request is open, so the row being read does not move under the cursor.
    refetchInterval: expanded ? false : 15_000,
  });

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ["/api/admin/support/handoffs"] });

  const claim = useMutation({
    mutationFn: async (reference: string) => {
      const res = await apiRequest("POST", `/api/admin/support/handoffs/${reference}/claim`);
      return await res.json();
    },
    onSuccess: (_d, reference) => {
      toast({ title: "Claimed", description: `${reference} is yours. Contact the customer now.` });
      refresh();
    },
    onError: (e: any) => {
      /*
       * ALREADY_CLAIMED is not an error the agent caused — the server rejects the second of
       * two simultaneous claims by design, so this reads as information, not a failure.
       */
      const alreadyClaimed = e?.code === "ALREADY_CLAIMED";
      toast({
        title: alreadyClaimed ? "Someone got there first" : "Could not claim",
        description: e?.message ?? "Please try again.",
        variant: alreadyClaimed ? undefined : "destructive",
      });
      if (alreadyClaimed) refresh();
    },
  });

  /**
   * Send the customer a message.
   *
   * Posts to the LINKED CASE's thread rather than to a new handoff-only channel, because that
   * pipeline is already built and already reaches the customer: `TicketService.addMessage` with
   * `author_type: 'agent'` writes an in-app notification AND an email, and the case screen in the
   * app renders agent messages. Inventing a second message store for handoffs would have given the
   * customer a reply in a place nothing displays.
   */
  const sendReply = useMutation({
    mutationFn: async ({ ticketReference, body }: { ticketReference: string; body: string }) => {
      const res = await apiRequest(
        "POST",
        `/api/admin/support/tickets/${ticketReference}/messages`,
        {
          body,
          /*
           * `false`, and not configurable here. This is the reply the customer is waiting for; an
           * internal note would look identical to the agent who sent it and be invisible to the
           * person who asked for help.
           */
          internal: false,
        },
      );
      return await res.json();
    },
    onSuccess: () => {
      toast({
        title: "Reply sent",
        description: "The customer has been notified by email and in their app.",
      });
      setReply("");
      refresh();
    },
    onError: (e: any) =>
      toast({
        title: "Could not send",
        description: e?.message ?? "Please try again.",
        variant: "destructive",
      }),
  });

  const resolve = useMutation({
    mutationFn: async ({ reference, note }: { reference: string; note: string }) => {
      const res = await apiRequest(
        "POST",
        `/api/admin/support/handoffs/${reference}/resolve`,
        { note },
      );
      return await res.json();
    },
    onSuccess: () => {
      toast({ title: "Resolved", description: "The request has been closed." });
      setNote("");
      setReply("");
      setExpanded(null);
      refresh();
    },
    onError: (e: any) =>
      toast({
        title: "Could not resolve",
        description: e?.message ?? "Please try again.",
        variant: "destructive",
      }),
  });

  const handoffs = data?.handoffs ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        {QUEUE_FILTERS.map((f) => (
          <button
            key={f.key || "all"}
            onClick={() => {
              setStatus(f.key);
              setExpanded(null);
            }}
            data-testid={`filter-handoff-${f.key.toLowerCase() || "all"}`}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
              status === f.key
                ? "bg-foreground text-background"
                : "bg-card text-muted-foreground hover:text-foreground border border-border/60"
            }`}
          >
            {f.label}
            {data?.counts?.[f.key] !== undefined && f.key && (
              <span className="ml-1.5 opacity-70">{data.counts[f.key]}</span>
            )}
          </button>
        ))}
      </div>

      <div className="bg-card border border-border/60 rounded-xl shadow-e1 overflow-hidden">
        {isLoading ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
          </div>
        ) : handoffs.length === 0 ? (
          <div className="py-16 text-center">
            <CheckCircle2 className="w-8 h-8 text-success mx-auto mb-3" />
            <p className="text-sm font-medium">Nobody is waiting</p>
            <p className="text-xs text-muted-foreground mt-1">
              Requests appear here the moment a customer asks to speak to a person.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-border/60">
            {handoffs.map((h) => {
              const open = expanded === h.reference;
              return (
                <div key={h.reference} data-testid={`handoff-row-${h.reference}`}>
                  <button
                    onClick={() => {
                      setExpanded(open ? null : h.reference);
                      setNote("");
                      // A half-typed reply must not follow the agent into a different customer's row.
                      setReply("");
                    }}
                    className="w-full text-left px-4 py-3.5 hover:bg-muted/40 transition-colors"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          {open ? (
                            <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                          )}
                          <span className="font-mono text-xs font-semibold">{h.reference}</span>
                          <Badge variant={HANDOFF_TONE[h.status] ?? "info"}>{h.status}</Badge>
                          {h.claimed_by_admin_id === adminUserId && (
                            <Badge variant="muted">Mine</Badge>
                          )}
                        </div>
                        <p className="text-sm mt-1.5 truncate">
                          {h.reason || <span className="text-muted-foreground">No reason given</span>}
                        </p>
                        <p className="text-xs text-muted-foreground mt-1">
                          {h.account_number ?? "no account number"} · {h.email ?? "no email"}
                        </p>
                      </div>
                      <span className="text-xs text-muted-foreground whitespace-nowrap shrink-0">
                        {formatDate(h.created_at, "d MMM, h:mm a")}
                      </span>
                    </div>
                  </button>

                  {open && (
                    <div className="px-4 pb-4 space-y-3 bg-muted/20">
                      {/*
                        What the customer typed, next to what we hold. The form asks for these
                        rather than reading the session precisely so a mismatch is visible — it
                        is usually the fastest explanation for whatever went wrong.
                      */}
                      <div className="grid sm:grid-cols-2 gap-3 pt-3">
                        <Field label="Account number they gave" value={h.account_number} mono />
                        <Field label="Email they gave" value={h.email} />
                      </div>

                      {/*
                        The linked case. Shown even when absent: an unlinked handoff is
                        recoverable but only if somebody can see that it is unlinked.
                      */}
                      <div className="text-xs">
                        {h.ticket_id ? (
                          <span className="text-muted-foreground">
                            Linked case:{" "}
                            <span className="font-mono text-foreground" data-testid={`handoff-ticket-${h.reference}`}>
                              #{h.ticket_id}
                            </span>
                          </span>
                        ) : (
                          <span className="text-amber-600 dark:text-amber-400" data-testid={`handoff-unlinked-${h.reference}`}>
                            No case linked to this handoff
                          </span>
                        )}
                      </div>

                      {h.transcript && (
                        <div>
                          <p className="text-[11px] uppercase tracking-wide text-muted-foreground font-semibold mb-1.5">
                            Conversation before the handoff
                          </p>
                          <pre className="text-xs bg-card border border-border/60 rounded-lg p-3 max-h-64 overflow-auto whitespace-pre-wrap font-sans leading-relaxed">
                            {h.transcript}
                          </pre>
                        </div>
                      )}

                      {h.status === "RESOLVED" ? (
                        <div className="text-xs text-muted-foreground">
                          Resolved {formatDate(h.resolved_at, "d MMM yyyy, h:mm a")}
                          {h.resolution_note ? ` — ${h.resolution_note}` : ""}
                        </div>
                      ) : (
                        <>
                          {/*
                            ── REPLYING TO THE CUSTOMER ──────────────────────────────────────────
                            The queue used to offer a transcript, a Claim button and a resolve note,
                            and no way to say anything to the person who had asked to speak to
                            somebody. The claim toast told the agent to "contact the customer now"
                            without giving them anything to contact them WITH.
                          */}
                          <div className="space-y-2">
                            <p className="text-[11px] uppercase tracking-wide text-muted-foreground font-semibold">
                              Reply to the customer
                            </p>
                            <Textarea
                              value={reply}
                              onChange={(e) => setReply(e.target.value)}
                              rows={3}
                              placeholder="Type your reply. The customer gets it in their app and by email."
                              className="text-xs"
                              data-testid={`input-handoff-reply-${h.reference}`}
                            />
                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                size="sm"
                                onClick={() =>
                                  sendReply.mutate({
                                    ticketReference: h.ticket_reference!,
                                    body: reply.trim(),
                                  })
                                }
                                disabled={
                                  sendReply.isPending || !reply.trim() || !h.ticket_reference
                                }
                                data-testid={`btn-handoff-reply-${h.reference}`}
                              >
                                {sendReply.isPending ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  "Send reply"
                                )}
                              </Button>
                              {h.ticket_reference ? (
                                <span className="text-[11px] text-muted-foreground">
                                  Sent as PulsePay Support on case{" "}
                                  <span className="font-mono">{h.ticket_reference}</span> — the
                                  customer is notified in-app and by email.
                                </span>
                              ) : (
                                /*
                                 * Disabled with the reason stated. A reply needs a case to live on;
                                 * a button that silently did nothing would be worse than no button,
                                 * which is what this whole change is about.
                                 */
                                <span
                                  className="text-[11px] text-amber-600 dark:text-amber-400"
                                  data-testid={`handoff-reply-blocked-${h.reference}`}
                                >
                                  No case is linked to this handoff, so there is no thread to reply
                                  on. Raise a case for this customer in Support Center first.
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-col sm:flex-row gap-2 sm:items-end pt-1">
                          {h.status === "WAITING" && (
                            <Button
                              size="sm"
                              onClick={() => claim.mutate(h.reference)}
                              disabled={claim.isPending}
                              data-testid={`btn-claim-${h.reference}`}
                            >
                              {claim.isPending ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                "Claim"
                              )}
                            </Button>
                          )}
                          {/*
                            Says "internal" now. Identical-looking boxes where one messages a
                            customer and the other closes the request is how a greeting ended up
                            filed as a resolution note.
                          */}
                          <Input
                            value={note}
                            onChange={(e) => setNote(e.target.value)}
                            placeholder="Internal note — the customer never sees this (optional)"
                            className="text-xs h-9"
                            data-testid={`input-resolve-note-${h.reference}`}
                          />
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => resolve.mutate({ reference: h.reference, note })}
                            disabled={resolve.isPending}
                            data-testid={`btn-resolve-${h.reference}`}
                          >
                            {resolve.isPending ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              "Mark resolved"
                            )}
                          </Button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function Field({
  label,
  value,
  mono,
}: {
  label: string;
  value: string | null | undefined;
  mono?: boolean;
}) {
  return (
    <div>
      <p className="text-[11px] uppercase tracking-wide text-muted-foreground font-semibold">
        {label}
      </p>
      <p className={`text-sm mt-0.5 ${mono ? "font-mono" : ""}`}>
        {value || <span className="text-muted-foreground">—</span>}
      </p>
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════════════
// Panel 2 — training
// ════════════════════════════════════════════════════════════════════════════

const BLANK = { question: "", answer: "", keywords: "", category: "", priority: 0 };

function KbTraining() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [form, setForm] = useState({ ...BLANK });

  const { data, isLoading } = useQuery<{ entries: KbEntry[] }>({
    queryKey: ["/api/admin/support/kb"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/admin/support/kb");
      return await res.json();
    },
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["/api/admin/support/kb"] });

  const save = useMutation({
    mutationFn: async () => {
      if (editing === "new") {
        const res = await apiRequest("POST", "/api/admin/support/kb", form);
        return await res.json();
      }
      const res = await apiRequest("PATCH", `/api/admin/support/kb/${editing}`, form);
      return await res.json();
    },
    onSuccess: () => {
      toast({
        title: editing === "new" ? "Answer added" : "Answer updated",
        description: "The assistant uses this from the next question onward — no deploy needed.",
      });
      setEditing(null);
      setForm({ ...BLANK });
      refresh();
    },
    onError: (e: any) =>
      toast({
        title: e?.code === "KEYWORDS_REQUIRED" ? "Keywords are required" : "Could not save",
        description: e?.message ?? "Please try again.",
        variant: "destructive",
      }),
  });

  const deactivate = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("DELETE", `/api/admin/support/kb/${id}`);
      return await res.json();
    },
    onSuccess: () => {
      toast({
        title: "Deactivated",
        // Says what actually happened. An operator who believes a row was deleted will be
        // confused to find it still listed, and the honest description is also the reassuring
        // one: nothing was destroyed.
        description: "It is no longer served. The record of what it answered is kept.",
      });
      refresh();
    },
    onError: (e: any) =>
      toast({ title: "Could not deactivate", description: e?.message, variant: "destructive" }),
  });

  /**
   * Put a deactivated answer back into service.
   *
   * The panel could take an answer out of service but had no way to put it back: the deactivate
   * control was the only status control, and the edit form does not carry `is_active`. So an answer
   * withdrawn to be reviewed could only be restored by someone calling the API by hand, which makes
   * "review it before customers see it" a workflow nobody can actually complete in the panel.
   *
   * It reuses the existing PATCH, which already accepts `isActive` — no new endpoint, and the same
   * `updated_by` provenance as every other edit.
   */
  const reactivate = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("PATCH", `/api/admin/support/kb/${id}`, { isActive: true });
      return await res.json();
    },
    onSuccess: () => {
      toast({
        title: "Published",
        description: "The assistant uses this from the next question onward.",
      });
      refresh();
    },
    onError: (e: any) =>
      toast({ title: "Could not publish", description: e?.message, variant: "destructive" }),
  });

  const entries = data?.entries ?? [];

  return (
    <div className="space-y-4">
      <MatchPreview />

      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold">Curated answers</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            These override the assistant's built-in knowledge. They cannot override its safety
            rules.
          </p>
        </div>
        <Button
          size="sm"
          onClick={() => {
            setEditing("new");
            setForm({ ...BLANK });
          }}
          data-testid="btn-kb-new"
        >
          <Plus className="w-3.5 h-3.5 mr-1" />
          New answer
        </Button>
      </div>

      {editing !== null && (
        <div className="bg-card border border-border/60 rounded-xl shadow-e1 p-4 space-y-3">
          <Input
            value={form.question}
            onChange={(e) => setForm({ ...form, question: e.target.value })}
            placeholder="The question, as you would write it"
            data-testid="input-kb-question"
          />
          <Textarea
            value={form.answer}
            onChange={(e) => setForm({ ...form, answer: e.target.value })}
            placeholder="The answer the assistant should give"
            rows={4}
            data-testid="input-kb-answer"
          />
          <div>
            <Input
              value={form.keywords}
              onChange={(e) => setForm({ ...form, keywords: e.target.value })}
              placeholder="Keywords, comma separated — e.g. airtime, not received, no credit"
              data-testid="input-kb-keywords"
            />
            {/*
              Stated on the form, not discovered on rejection. Keywords are what retrieves the
              entry; the question above is only what a human reads in the list. An answer saved
              without them is never served, and nothing about the list would show that.
            */}
            <p className="text-[11px] text-muted-foreground mt-1.5 flex items-start gap-1.5">
              <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0 text-warning" />
              Required. Keywords are what match a customer's wording — write how customers
              phrase it, not how the question reads above. Multi-word phrases score highest.
            </p>
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            <Input
              value={form.category}
              onChange={(e) => setForm({ ...form, category: e.target.value })}
              placeholder="Category (optional)"
              data-testid="input-kb-category"
            />
            <Input
              type="number"
              value={String(form.priority)}
              onChange={(e) => setForm({ ...form, priority: Number(e.target.value) || 0 })}
              placeholder="Priority (higher wins ties)"
              data-testid="input-kb-priority"
            />
          </div>
          <div className="flex gap-2">
            <Button
              size="sm"
              onClick={() => save.mutate()}
              disabled={save.isPending}
              data-testid="btn-kb-save"
            >
              {save.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Save"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setEditing(null);
                setForm({ ...BLANK });
              }}
              data-testid="btn-kb-cancel"
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      <div className="bg-card border border-border/60 rounded-xl shadow-e1 overflow-hidden">
        {isLoading ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
          </div>
        ) : entries.length === 0 ? (
          <div className="py-16 text-center">
            <BookOpen className="w-8 h-8 text-muted-foreground mx-auto mb-3" />
            <p className="text-sm font-medium">Nothing curated yet</p>
            <p className="text-xs text-muted-foreground mt-1 max-w-sm mx-auto">
              The assistant is answering from its built-in knowledge alone. Add an answer the
              next time it gets something wrong.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-border/60">
            {entries.map((e) => (
              <div
                key={e.id}
                className="px-4 py-3.5 flex items-start justify-between gap-3"
                data-testid={`kb-row-${e.id}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-medium">{e.question}</span>
                    {!e.is_active && <Badge variant="muted">Inactive</Badge>}
                    {e.category && <Badge variant="outline">{e.category}</Badge>}
                    {e.priority !== 0 && <Badge variant="info">priority {e.priority}</Badge>}
                  </div>
                  <p className="text-xs text-muted-foreground mt-1 line-clamp-2">{e.answer}</p>
                  <p className="text-[11px] text-muted-foreground mt-1.5 font-mono">
                    {e.keywords}
                  </p>
                  <p className="text-[11px] text-muted-foreground mt-1">
                    {/*
                      times_served is the most useful number here, and mostly for being zero:
                      a curated answer that has never matched is written in language no
                      customer uses.
                    */}
                    served {e.times_served} {e.times_served === 1 ? "time" : "times"} · updated{" "}
                    {formatDate(e.updated_at, "d MMM yyyy")}
                  </p>
                </div>
                <div className="flex gap-1 shrink-0">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setEditing(e.id);
                      setForm({
                        question: e.question,
                        answer: e.answer,
                        keywords: e.keywords,
                        category: e.category ?? "",
                        priority: e.priority,
                      });
                    }}
                    data-testid={`btn-kb-edit-${e.id}`}
                  >
                    Edit
                  </Button>
                  {e.is_active ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => deactivate.mutate(e.id)}
                      data-testid={`btn-kb-deactivate-${e.id}`}
                      title="Take this answer out of service"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => reactivate.mutate(e.id)}
                      data-testid={`btn-kb-publish-${e.id}`}
                      title="Put this answer back into service"
                    >
                      Publish
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * "If a customer asked this, what would the assistant be given, and why?"
 *
 * The most important control on this screen. Without it, writing a curated answer is guesswork
 * with a feedback loop measured in real customers asking real questions — far too slow to
 * build a corpus against. Near-misses are shown deliberately: seeing an entry score 4 against
 * a threshold of 6 is what tells an operator which keyword is missing.
 */
function MatchPreview() {
  const [question, setQuestion] = useState("");
  const [data, setData] = useState<{
    threshold: number;
    maxUsed: number;
    results: PreviewResult[];
  } | null>(null);

  const run = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/admin/support/kb/preview", { question });
      return await res.json();
    },
    onSuccess: (d) => setData(d),
  });

  return (
    <div className="bg-card border border-border/60 rounded-xl shadow-e1 p-4 space-y-3">
      <div className="flex items-center gap-2">
        <FlaskConical className="w-4 h-4 text-primary" />
        <h3 className="text-sm font-semibold">Test a question</h3>
      </div>
      <p className="text-xs text-muted-foreground">
        Type what a customer would say. This shows which curated answers match, what they
        scored, and which words did the matching — so you can see whether an answer would ever
        actually be used.
      </p>
      <div className="flex gap-2">
        <Input
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && question.trim().length >= 3) run.mutate();
          }}
          placeholder="e.g. my airtime never came"
          data-testid="input-kb-preview"
        />
        <Button
          size="sm"
          onClick={() => run.mutate()}
          disabled={run.isPending || question.trim().length < 3}
          data-testid="btn-kb-preview"
        >
          {run.isPending ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Search className="w-3.5 h-3.5" />
          )}
        </Button>
      </div>

      {data && (
        <div className="space-y-2 pt-1">
          <p className="text-[11px] text-muted-foreground">
            Threshold {data.threshold} · at most {data.maxUsed} answers are sent to the assistant
          </p>
          {data.results.length === 0 ? (
            <p className="text-xs text-muted-foreground py-3">
              No curated answers scored at all. The assistant would answer from its built-in
              knowledge.
            </p>
          ) : (
            <div className="divide-y divide-border/60 border border-border/60 rounded-lg overflow-hidden">
              {data.results.map((r) => (
                <div
                  key={r.id}
                  className={`px-3 py-2.5 ${r.wouldBeUsed ? "bg-success-surface/40" : ""}`}
                  data-testid={`kb-preview-row-${r.id}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium truncate">{r.question}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[11px] font-mono text-muted-foreground">
                        {r.score}
                      </span>
                      {r.wouldBeUsed ? (
                        <Badge variant="success">used</Badge>
                      ) : r.score >= data.threshold ? (
                        <Badge variant="muted">ranked out</Badge>
                      ) : (
                        <Badge variant="muted">below threshold</Badge>
                      )}
                    </div>
                  </div>
                  {r.matched.length > 0 && (
                    <p className="text-[11px] text-muted-foreground mt-1">
                      matched: <span className="font-mono">{r.matched.join(", ")}</span>
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ════════════════════════════════════════════════════════════════════════════
// Panel 3 — account lookup
// ════════════════════════════════════════════════════════════════════════════

/**
 * Type an account number, see who it is.
 *
 * The console's customer search filtered the loaded user list client-side over name and email
 * only — the payload did not even carry an account number — so an agent holding the one
 * identifier every customer knows by heart had no way to use it.
 *
 * Details come back masked, the same as every other admin read. Full contact details already
 * have a deliberate path that re-checks the admin's password and writes a security event;
 * a second endpoint returning them unmasked would make that control decorative.
 */
function AccountLookup() {
  const [accountNumber, setAccountNumber] = useState("");
  const [submitted, setSubmitted] = useState("");

  const { data, isLoading, error } = useQuery<{
    user: any;
    wallets: { balance: string; currency: string }[];
    recentHandoffs: { reference: string; status: string; created_at: string }[];
    recentCases: { reference: string; status: string; subject: string; created_at: string }[];
  }>({
    queryKey: ["/api/admin/support/lookup", submitted],
    queryFn: async () => {
      const res = await apiRequest(
        "GET",
        `/api/admin/support/lookup?accountNumber=${encodeURIComponent(submitted)}`,
      );
      return await res.json();
    },
    enabled: submitted.length === 10,
    retry: false,
  });

  return (
    <div className="space-y-4">
      <div className="bg-card border border-border/60 rounded-xl shadow-e1 p-4 space-y-3">
        <div className="flex items-center gap-2">
          <UserSearch className="w-4 h-4 text-primary" />
          <h3 className="text-sm font-semibold">Find a customer by account number</h3>
        </div>
        <div className="flex gap-2">
          <Input
            value={accountNumber}
            onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, "").slice(0, 10))}
            onKeyDown={(e) => {
              if (e.key === "Enter" && accountNumber.length === 10) setSubmitted(accountNumber);
            }}
            placeholder="10-digit account number"
            className="font-mono"
            data-testid="input-lookup-account"
          />
          <Button
            size="sm"
            onClick={() => setSubmitted(accountNumber)}
            disabled={accountNumber.length !== 10}
            data-testid="btn-lookup"
          >
            <Search className="w-3.5 h-3.5" />
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground">
          Contact details are masked here. To see them in full, use Reveal contact on the
          customer's record — it asks for your password and is recorded.
        </p>
      </div>

      {isLoading && submitted && (
        <div className="flex items-center justify-center py-10">
          <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
        </div>
      )}

      {error && (
        <div
          className="bg-card border border-border/60 rounded-xl p-4 text-sm text-muted-foreground"
          data-testid="text-lookup-error"
        >
          {(error as any)?.message ?? "No account with that number."}
        </div>
      )}

      {data?.user && (
        <div className="bg-card border border-border/60 rounded-xl shadow-e1 p-4 space-y-4">
          <div className="grid sm:grid-cols-2 gap-3">
            <Field
              label="Name"
              value={[data.user.firstName, data.user.lastName].filter(Boolean).join(" ") || null}
            />
            <Field label="Email" value={data.user.email} />
            <Field label="Phone" value={data.user.phone} />
            {/*
              `accountStanding`, not `Tier ${x}` — so an agent reads the same words the customer
              reads on their own account screen, including "Ultimate" for a granted customer.

              And no `?? 0` default. This field said "Tier 0" for a fully verified Tier 3 customer
              because the value was undefined, and a fallback that invents the WORST possible answer
              is the one that gets a verified customer refused. Absent now renders as "—".
            */}
            <Field
              label="Account standing"
              value={
                data.user.kycTier === undefined || data.user.kycTier === null
                  ? null
                  : accountStanding(data.user).headline
              }
            />
          </div>

          {data.wallets?.length > 0 && (
            <div>
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground font-semibold mb-1.5">
                Wallets
              </p>
              <div className="flex flex-wrap gap-2">
                {data.wallets.map((w, i) => (
                  <Badge key={i} variant="outline">
                    {w.currency === "NGN"
                      ? formatNaira(Number(w.balance))
                      : `${w.currency} ${w.balance}`}
                  </Badge>
                ))}
              </div>
            </div>
          )}

          {/*
            Handoffs and cases listed separately, and labelled as different things, because
            they are: one is a request to speak to somebody, the other is a tracked record.
          */}
          <div className="grid sm:grid-cols-2 gap-4">
            <div>
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground font-semibold mb-1.5">
                Recent handoffs
              </p>
              {data.recentHandoffs?.length ? (
                <ul className="space-y-1">
                  {data.recentHandoffs.map((h) => (
                    <li key={h.reference} className="text-xs flex items-center gap-2">
                      <span className="font-mono">{h.reference}</span>
                      <Badge variant={HANDOFF_TONE[h.status] ?? "info"}>{h.status}</Badge>
                      <span className="text-muted-foreground">
                        {formatDate(h.created_at, "d MMM")}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted-foreground">None</p>
              )}
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground font-semibold mb-1.5">
                Recent cases
              </p>
              {data.recentCases?.length ? (
                <ul className="space-y-1">
                  {data.recentCases.map((c) => (
                    <li key={c.reference} className="text-xs">
                      <span className="font-mono">{c.reference}</span>{" "}
                      <span className="text-muted-foreground">{c.subject}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted-foreground">None</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
