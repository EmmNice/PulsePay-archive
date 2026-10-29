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
import { adminHeadersFor } from "@admin-headers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { API_BASE, apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { formatDate } from "@/lib/formatDate";
import { formatNaira } from "@/lib/format";
import { accountStanding } from "@/lib/accountTier";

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
  ticket_id: number | null;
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
  const [panel, setPanel] = useState<Panel>("live");

  const { data: queue } = useQuery<{ handoffs: Handoff[]; counts: Record<string, number> }>({
    queryKey: ["/api/admin/support/handoffs", "all"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/admin/support/handoffs");
      return await res.json();
    },
    refetchInterval: 20_000,
  });
  const waiting = queue?.counts?.WAITING ?? 0;

  const { data: liveQueue } = useQuery<{ counts: Record<string, number> }>({
    queryKey: ["/api/admin/support/live", "counts"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/support/live")).json(),
    refetchInterval: 15_000,
  });
  const liveWaiting = liveQueue?.counts?.ESCALATION_PENDING ?? 0;

  const PANELS: { key: Panel; label: string; icon: any; count?: number }[] = [
    { key: "live", label: "Current live queue", icon: MessageSquare, count: liveWaiting || undefined },
    { key: "queue", label: "Legacy handoffs", icon: Hand, count: waiting || undefined },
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
                  className={`px-1.5 py-0.5 rounded-md text-micro ${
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
      {panel === "training" && (
        <div className="space-y-4">
          <KbDocuments />
          <KbTraining />
        </div>
      )}
      {panel === "lookup" && <AccountLookup />}
    </div>
  );
}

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
  const [reply, setReply] = useState("");

  const { data, isLoading } = useQuery<{ handoffs: Handoff[]; counts: Record<string, number> }>({
    queryKey: ["/api/admin/support/handoffs", status],
    queryFn: async () => {
      const qs = status ? `?status=${status}` : "";
      const res = await apiRequest("GET", `/api/admin/support/handoffs${qs}`);
      return await res.json();
    },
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
      const alreadyClaimed = e?.code === "ALREADY_CLAIMED";
      toast({
        title: alreadyClaimed ? "Someone got there first" : "Could not claim",
        description: e?.message ?? "Please try again.",
        variant: alreadyClaimed ? undefined : "destructive",
      });
      if (alreadyClaimed) refresh();
    },
  });

  const sendReply = useMutation({
    mutationFn: async ({ ticketReference, body }: { ticketReference: string; body: string }) => {
      const res = await apiRequest(
        "POST",
        `/api/admin/support/tickets/${ticketReference}/messages`,
        {
          body,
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
                      {}
                      <div className="grid sm:grid-cols-2 gap-3 pt-3">
                        <Field label="Account number they gave" value={h.account_number} mono />
                        <Field label="Email they gave" value={h.email} />
                      </div>

                      {}
                      <div className="text-xs">
                        {h.ticket_id ? (
                          <span className="text-muted-foreground">
                            Linked case:{" "}
                            <span className="font-mono text-foreground" data-testid={`handoff-ticket-${h.reference}`}>
                              #{h.ticket_id}
                            </span>
                          </span>
                        ) : (
                          <span className="text-warning" data-testid={`handoff-unlinked-${h.reference}`}>
                            No case linked to this handoff
                          </span>
                        )}
                      </div>

                      {h.transcript && (
                        <div>
                          <p className="text-overline text-muted-foreground font-semibold mb-1.5">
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
                          {}
                          <div className="space-y-2">
                            <p className="text-overline text-muted-foreground font-semibold">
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
                                <span className="text-caption text-muted-foreground">
                                  Sent as PulsePay Support on case{" "}
                                  <span className="font-mono">{h.ticket_reference}</span> — the
                                  customer is notified in-app and by email.
                                </span>
                              ) : (
                                <span
                                  className="text-caption text-warning"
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
                          {}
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
      <p className="text-overline text-muted-foreground font-semibold">
        {label}
      </p>
      <p className={`text-sm mt-0.5 ${mono ? "font-mono" : ""}`}>
        {value || <span className="text-muted-foreground">—</span>}
      </p>
    </div>
  );
}

interface KbDocument {
  id: number;
  title: string;
  filename: string;
  kind: string;
  bytes: number;
  sections: number;
  category: string | null;
  created_at: string;
}

/**
 * Training documents: drop a PDF, Word (.docx), Markdown or text file and the assistant learns
 * from it. Each document is split into sections that are matched like hand-written answers.
 */
function KbDocuments() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);

  const { data, isLoading } = useQuery<{ documents: KbDocument[] }>({
    queryKey: ["/api/admin/support/kb/documents"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/support/kb/documents")).json(),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["/api/admin/support/kb/documents"] });

  const upload = async () => {
    if (!file) return;
    setBusy(true);
    try {
      const body = new FormData();
      body.append("file", file);
      if (title.trim()) body.append("title", title.trim());
      if (category.trim()) body.append("category", category.trim());
      const url = "/api/admin/support/kb/documents";
      const res = await fetch(`${API_BASE}${url}`, {
        method: "POST",
        body,
        credentials: "include",
        headers: { ...adminHeadersFor(url) },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.message || "Could not add that document.");
      toast({ title: "Document added", description: `${json.document?.sections ?? 0} sections are now part of the knowledge base.` });
      setFile(null);
      setTitle("");
      setCategory("");
      await refresh();
    } catch (e: any) {
      toast({ title: "Upload failed", description: e?.message, variant: "destructive" });
    } finally {
      setBusy(false);
    }
  };

  const remove = useMutation({
    mutationFn: async (id: number) => (await apiRequest("DELETE", `/api/admin/support/kb/documents/${id}`)).json(),
    onSuccess: () => {
      toast({ title: "Document removed" });
      void refresh();
    },
  });

  const docs = data?.documents ?? [];

  return (
    <div className="rounded-xl border border-border/60 bg-card p-4 space-y-3" data-testid="kb-documents">
      <div>
        <h3 className="text-sm font-bold">Training documents</h3>
        <p className="text-xs text-muted-foreground mt-0.5">
          Drop a PDF, Word (.docx), Markdown or text file: a policy, FAQ sheet or how-to guide. It is split into
          sections the assistant can quote. Scanned PDFs without real text cannot be read.
        </p>
      </div>

      <label
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const f = e.dataTransfer.files?.[0];
          if (f) setFile(f);
        }}
        className={`flex flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed p-6 text-center cursor-pointer ${
          dragging ? "border-primary bg-primary/5" : "border-border"
        }`}
        data-testid="kb-dropzone"
      >
        <BookOpen className="w-5 h-5 text-muted-foreground" />
        <span className="text-sm font-semibold">{file ? file.name : "Drop a file here, or click to choose"}</span>
        <span className="text-xs text-muted-foreground">PDF, DOCX, MD or TXT, up to 10 MB</span>
        <input
          type="file"
          accept=".pdf,.docx,.md,.markdown,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown"
          className="hidden"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          data-testid="kb-file-input"
        />
      </label>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Title (optional, defaults to the file name)"
          className="rounded-md border border-border bg-background px-3 py-2 text-sm"
        />
        <input
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          placeholder="Category (optional), e.g. payment"
          className="rounded-md border border-border bg-background px-3 py-2 text-sm"
        />
      </div>
      <Button onClick={() => void upload()} disabled={!file || busy} data-testid="btn-kb-upload">
        {busy ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Plus className="w-4 h-4 mr-2" />}
        {busy ? "Reading document…" : "Add to knowledge base"}
      </Button>

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : docs.length === 0 ? (
        <p className="text-sm text-muted-foreground">No documents yet.</p>
      ) : (
        <ul className="divide-y divide-border/60">
          {docs.map((d) => (
            <li key={d.id} className="flex items-center gap-3 py-2" data-testid={`kb-doc-${d.id}`}>
              <BookOpen className="w-4 h-4 text-muted-foreground shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold truncate">{d.title}</p>
                <p className="text-xs text-muted-foreground truncate">
                  {d.filename} · {d.kind.toUpperCase()} · {d.sections} sections
                  {d.category ? ` · ${d.category}` : ""} · added {new Date(d.created_at).toLocaleDateString("en-NG")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (window.confirm(`Remove "${d.title}" and its ${d.sections} sections from the knowledge base?`)) {
                    remove.mutate(d.id);
                  }
                }}
                className="text-destructive p-1"
                aria-label={`Remove ${d.title}`}
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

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
        description: "It is no longer served. The record of what it answered is kept.",
      });
      refresh();
    },
    onError: (e: any) =>
      toast({ title: "Could not deactivate", description: e?.message, variant: "destructive" }),
  });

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
            {}
            <p className="text-caption text-muted-foreground mt-1.5 flex items-start gap-1.5">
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
                  <p className="text-caption text-muted-foreground mt-1.5 font-mono">
                    {e.keywords}
                  </p>
                  <p className="text-caption text-muted-foreground mt-1">
                    {}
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
          <p className="text-caption text-muted-foreground">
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
                      <span className="text-caption font-mono text-muted-foreground">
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
                    <p className="text-caption text-muted-foreground mt-1">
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
        <p className="text-caption text-muted-foreground">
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
            {}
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
              <p className="text-overline text-muted-foreground font-semibold mb-1.5">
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

          {}
          <div className="grid sm:grid-cols-2 gap-4">
            <div>
              <p className="text-overline text-muted-foreground font-semibold mb-1.5">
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
              <p className="text-overline text-muted-foreground font-semibold mb-1.5">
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
