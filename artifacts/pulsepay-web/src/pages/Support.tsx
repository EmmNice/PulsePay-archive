import { useState, useEffect, useRef } from "react";
import { Link } from "wouter";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
const insertSupportMessageSchema = z.object({ message: z.string().min(1), subject: z.string().optional(), priority: z.string().optional() });
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient, API_BASE } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { useChat, type ChatMessage } from "@/hooks/use-chat";
import { format } from "date-fns";
import { Layout } from "@/components/Layout";
import { toUserMessage } from "@/lib/errors";
import {
  HeadphonesIcon, Send, Wallet, ShieldAlert, CircleHelp,
  ExternalLink, Mail, MessageSquare, CheckCircle2,
  Wifi, WifiOff, Clock, Phone, ChevronLeft, History,
  RotateCcw, PlusCircle, AlertCircle, MessageCircle,
  ArrowRight, List, XCircle, Sparkles, Loader2,
} from "lucide-react";

// ── Helpers ──────────────────────────────────────────────────
function statusConfig(status: string) {
  if (status === "resolved") return { label: "Resolved", className: "bg-success-surface text-success" };
  if (status === "pending")  return { label: "Pending",  className: "bg-warning-surface text-warning" };
  if (status === "reopened") return { label: "Reopened", className: "bg-warning-surface text-warning" };
  return { label: "Open", className: "bg-info-surface text-info" };
}

function TicketStatusBadge({ status }: { status: string }) {
  const cfg = statusConfig(status);
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-full ${cfg.className}`}>
      {cfg.label}
    </span>
  );
}

// ── Legal links shown at the bottom ────────────────────────────
function InfoCards() {
  return (
    <Card className="border-none shadow-lg">
      <CardHeader><CardTitle>Legal</CardTitle></CardHeader>
      <CardContent className="grid gap-3 md:grid-cols-2">
        <Link href="/terms" className="block">
          <button className="w-full flex items-center justify-between rounded-2xl border border-border/60 bg-card px-4 py-3 text-left hover:bg-muted/40 transition-colors" data-testid="button-open-terms">
            <div><p className="font-semibold text-sm">Terms of Service</p><p className="text-xs text-muted-foreground">View our terms and conditions</p></div>
            <ExternalLink className="w-4 h-4 text-muted-foreground" />
          </button>
        </Link>
        <Link href="/privacy" className="block">
          <button className="w-full flex items-center justify-between rounded-2xl border border-border/60 bg-card px-4 py-3 text-left hover:bg-muted/40 transition-colors" data-testid="button-open-privacy">
            <div><p className="font-semibold text-sm">Privacy Policy</p><p className="text-xs text-muted-foreground">What we collect and how we use it</p></div>
            <ExternalLink className="w-4 h-4 text-muted-foreground" />
          </button>
        </Link>
      </CardContent>
    </Card>
  );
}

// ── Public support form (unauthenticated) ──────────────────────
function PublicSupportForm() {
  const { toast } = useToast();
  const [submitted, setSubmitted] = useState(false);

  const form = useForm({
    resolver: zodResolver(insertSupportMessageSchema),
    defaultValues: { name: "", email: "", phone: "", subject: "", message: "" },
  });

  const ticketMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/support", {
        name: data.name, email: data.email,
        phone: data.phone || undefined,
        subject: data.subject, message: data.message,
      });
      return res.json();
    },
    onSuccess: () => { setSubmitted(true); form.reset(); },
    onError: (e: Error) => toast({ title: "Error", description: toUserMessage(e, "generic"), variant: "destructive" }),
  });

  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-2xl mx-auto space-y-6 px-4 py-8">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">Customer Support</h1>
            <p className="text-muted-foreground">We're here to help. Sign in for live chat or send a message below.</p>
          </div>
          <Link href="/login">
            <Button variant="outline" data-testid="button-login-support">Sign In</Button>
          </Link>
        </div>

        {/* Contact options */}
        <div className="flex flex-col gap-3">
          <a href="mailto:support@pulsepay.com.ng" className="block">
            <button className="w-full flex items-center gap-3 rounded-2xl border border-border/60 bg-card px-4 py-4 text-left hover:bg-muted/40 transition-colors active:scale-[0.99]" data-testid="button-email-support">
              <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <Mail className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-sm text-foreground">Email Support</p>
                <p className="text-xs text-muted-foreground truncate">support@pulsepay.com.ng</p>
                <p className="text-micro text-muted-foreground/60 mt-0.5">Replies within 24 hours</p>
              </div>
              <ArrowRight className="w-4 h-4 text-muted-foreground shrink-0" />
            </button>
          </a>
          <div className="opacity-40 cursor-not-allowed">
            <button disabled className="w-full flex items-center gap-3 rounded-2xl border border-border/60 bg-card px-4 py-4 text-left" data-testid="button-whatsapp-support">
              <div className="w-10 h-10 rounded-xl bg-success-surface flex items-center justify-center shrink-0">
                <MessageSquare className="w-5 h-5 text-success" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-sm text-foreground">WhatsApp</p>
                <p className="text-xs text-muted-foreground">Coming Soon</p>
                <p className="text-micro text-muted-foreground/60 mt-0.5">Available soon</p>
              </div>
            </button>
          </div>
        </div>

        <Card className="border-none shadow-lg">
          <CardHeader>
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-primary/10 text-primary flex items-center justify-center"><MessageSquare className="w-5 h-5" /></div>
              <div><CardTitle>Send a Message</CardTitle><CardDescription>Tell us how we can help</CardDescription></div>
            </div>
          </CardHeader>
          <CardContent>
            {submitted ? (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <div className="w-16 h-16 rounded-full bg-success-surface flex items-center justify-center mb-4">
                  <CheckCircle2 className="w-8 h-8 text-success" />
                </div>
                <h3 className="text-lg font-bold mb-2">Message Sent!</h3>
                <p className="text-muted-foreground text-sm max-w-sm">Your message has been received. We'll review it and respond within 24–48 hours.</p>
                <Button variant="outline" className="mt-6" onClick={() => setSubmitted(false)}>Send another message</Button>
              </div>
            ) : (
              <Form {...form}>
                <form onSubmit={form.handleSubmit((d) => ticketMutation.mutate(d))} className="space-y-4">
                  <FormField control={form.control} name="name" render={({ field }) => (
                    <FormItem><FormLabel>Full Name</FormLabel><FormControl><Input placeholder="Your full name" data-testid="input-support-name" {...field} /></FormControl><FormMessage /></FormItem>
                  )} />
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <FormField control={form.control} name="email" render={({ field }) => (
                      <FormItem><FormLabel>Email Address</FormLabel><FormControl><Input type="email" placeholder="your@email.com" data-testid="input-support-email" {...field} /></FormControl><FormMessage /></FormItem>
                    )} />
                    <FormField control={form.control} name="phone" render={({ field }) => (
                      <FormItem>
                        <FormLabel>Phone <span className="text-muted-foreground text-xs">(optional)</span></FormLabel>
                        <FormControl>
                          <div className="relative"><Phone className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" /><Input placeholder="+234 800 000 0000" className="pl-9" data-testid="input-support-phone" {...field} /></div>
                        </FormControl><FormMessage />
                      </FormItem>
                    )} />
                  </div>
                  <FormField control={form.control} name="subject" render={({ field }) => (
                    <FormItem><FormLabel>Subject</FormLabel>
                      <Select onValueChange={field.onChange} defaultValue={field.value}>
                        <FormControl><SelectTrigger data-testid="select-support-subject"><SelectValue placeholder="Select a subject" /></SelectTrigger></FormControl>
                        <SelectContent>
                          <SelectItem value="Account Issue">Account Issue</SelectItem>
                          <SelectItem value="Wallet Problem">Wallet Problem</SelectItem>
                          <SelectItem value="Airtime Problem">Airtime Problem</SelectItem>
                          <SelectItem value="Data Problem">Data Problem</SelectItem>
                          <SelectItem value="Payment Issue">Payment Issue</SelectItem>
                          <SelectItem value="Other">Other</SelectItem>
                        </SelectContent>
                      </Select><FormMessage />
                    </FormItem>
                  )} />
                  <FormField control={form.control} name="message" render={({ field }) => (
                    <FormItem><FormLabel>Message</FormLabel><FormControl><Textarea placeholder="Type your message here..." className="min-h-[130px] resize-none" data-testid="textarea-support-message" {...field} /></FormControl><FormMessage /></FormItem>
                  )} />
                  <Button type="submit" className="w-full h-12 text-base font-semibold" disabled={ticketMutation.isPending} data-testid="button-support-submit">
                    {ticketMutation.isPending ? "Sending..." : <><Send className="w-4 h-4 mr-2" />Send Message</>}
                  </Button>
                </form>
              </Form>
            )}
          </CardContent>
        </Card>
        <InfoCards />
      </div>
    </div>
  );
}

// ── Support Hub (4 options) ────────────────────────────────────
function SupportHubView({
  onLiveChat, onHistory, hasActive, activeRoomStatus, ticketCount, isCreating,
}: {
  onLiveChat: () => void;
  onHistory: () => void;
  hasActive: boolean;
  activeRoomStatus?: string;
  ticketCount: number;
  isCreating: boolean;
}) {
  return (
    <Layout>
      <div className="max-w-2xl mx-auto space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Customer Support</h1>
          <p className="text-muted-foreground text-sm">How can we help you today?</p>
        </div>

        {/* Primary options */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {/* Live Chat */}
          <button
            onClick={onLiveChat}
            disabled={isCreating}
            className="flex items-center gap-4 rounded-2xl border border-border/60 bg-card p-5 text-left hover:border-primary/50 hover:bg-primary/5 hover:shadow-md transition-all group disabled:opacity-60"
            data-testid="btn-live-chat"
          >
            <div className="w-12 h-12 rounded-2xl bg-primary/10 text-primary flex items-center justify-center shrink-0 group-hover:bg-primary group-hover:text-primary-foreground transition-colors">
              <HeadphonesIcon className="w-6 h-6" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <p className="font-semibold">Live Chat</p>
                {hasActive && <TicketStatusBadge status={activeRoomStatus || "open"} />}
              </div>
              <p className="text-sm text-muted-foreground mt-0.5">
                {isCreating ? "Starting…" : hasActive ? "Continue your active chat" : "Start a new support chat"}
              </p>
            </div>
            <ArrowRight className="w-4 h-4 text-muted-foreground shrink-0" />
          </button>

          {/* Email */}
          <a href="mailto:support@pulsepay.com.ng">
            <button className="w-full flex items-center gap-4 rounded-2xl border border-border/60 bg-card p-5 text-left hover:border-primary/50 hover:bg-primary/5 hover:shadow-md transition-all group" data-testid="btn-email-support">
              <div className="w-12 h-12 rounded-2xl bg-primary/10 text-primary flex items-center justify-center shrink-0 group-hover:bg-primary group-hover:text-primary-foreground transition-colors">
                <Mail className="w-6 h-6" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-semibold">Email Support</p>
                <p className="text-sm text-muted-foreground mt-0.5">support@pulsepay.com.ng</p>
              </div>
              <ExternalLink className="w-4 h-4 text-muted-foreground shrink-0" />
            </button>
          </a>

          {/* WhatsApp */}
          <div className="opacity-50 cursor-not-allowed">
            <button disabled className="w-full flex items-center gap-4 rounded-2xl border border-border/60 bg-card p-5 text-left" data-testid="btn-whatsapp-support">
              <div className="w-12 h-12 rounded-2xl bg-success-surface text-success flex items-center justify-center shrink-0">
                <MessageSquare className="w-6 h-6" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-semibold select-none">WhatsApp (Coming Soon)</p>
                <p className="text-sm text-muted-foreground mt-0.5 select-none">Available soon</p>
              </div>
            </button>
          </div>

          {/* Previous tickets */}
          <button
            onClick={onHistory}
            className="flex items-center gap-4 rounded-2xl border border-border/60 bg-card p-5 text-left hover:border-primary/50 hover:bg-primary/5 hover:shadow-md transition-all group"
            data-testid="btn-view-tickets"
          >
            <div className="w-12 h-12 rounded-2xl bg-primary/10 text-primary flex items-center justify-center shrink-0 group-hover:bg-primary group-hover:text-primary-foreground transition-colors">
              <History className="w-6 h-6" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="font-semibold">Previous Tickets</p>
              <p className="text-sm text-muted-foreground mt-0.5">
                {ticketCount > 0 ? `${ticketCount} ticket${ticketCount > 1 ? "s" : ""}` : "View your support history"}
              </p>
            </div>
            <ArrowRight className="w-4 h-4 text-muted-foreground shrink-0" />
          </button>
        </div>

        <InfoCards />
      </div>
    </Layout>
  );
}

// ── Ticket History List ────────────────────────────────────────
function TicketHistoryView({
  rooms, onBack, onOpenTicket,
}: {
  rooms: any[];
  onBack: () => void;
  onOpenTicket: (id: number) => void;
}) {
  const [historyTab, setHistoryTab] = useState<"active" | "past">("active");
  const ACTIVE_STATUSES = ["open", "pending", "reopened"];
  const activeRooms = rooms.filter(r => ACTIVE_STATUSES.includes(r.status || "open"));
  const pastRooms = rooms.filter(r => !ACTIVE_STATUSES.includes(r.status || "open"));
  const displayed = historyTab === "active" ? activeRooms : pastRooms;

  return (
    <Layout>
      <div className="max-w-2xl mx-auto space-y-4">
        {/* back handled by Layout header */}
        <div>
          <h1 className="text-2xl font-bold">Your Tickets</h1>
          <p className="text-muted-foreground text-sm">All your support conversations</p>
        </div>

        {/* Active / Past tabs */}
        <div className="flex gap-1 bg-muted/50 rounded-xl p-1">
          <button
            onClick={() => setHistoryTab("active")}
            className={`flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-sm font-semibold transition-all ${historyTab === "active" ? "bg-card shadow-sm text-foreground" : "text-muted-foreground hover:text-foreground"}`}
            data-testid="btn-tickets-active"
          >
            <MessageCircle className="w-3.5 h-3.5" />
            Active
            {activeRooms.length > 0 && <span className="bg-primary text-primary-foreground text-micro font-bold px-1.5 py-0.5 rounded-full">{activeRooms.length}</span>}
          </button>
          <button
            onClick={() => setHistoryTab("past")}
            className={`flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-sm font-semibold transition-all ${historyTab === "past" ? "bg-card shadow-sm text-foreground" : "text-muted-foreground hover:text-foreground"}`}
            data-testid="btn-tickets-past"
          >
            <History className="w-3.5 h-3.5" />
            Past
            {pastRooms.length > 0 && <span className="bg-muted-foreground/20 text-muted-foreground text-micro font-bold px-1.5 py-0.5 rounded-full">{pastRooms.length}</span>}
          </button>
        </div>

        {displayed.length === 0 ? (
          <div className="bg-card border border-border/60 rounded-2xl p-12 text-center">
            {historyTab === "active" ? (
              <>
                <MessageCircle className="w-12 h-12 mx-auto mb-3 opacity-30" />
                <p className="font-semibold">No active tickets</p>
                <p className="text-sm text-muted-foreground mt-1">Start a live chat to open a new support ticket.</p>
              </>
            ) : (
              <>
                <History className="w-12 h-12 mx-auto mb-3 opacity-30" />
                <p className="font-semibold">No past tickets</p>
                <p className="text-sm text-muted-foreground mt-1">Resolved tickets will appear here.</p>
              </>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            {displayed.map((room) => {
              const cfg = statusConfig(room.status || "open");
              return (
                <button
                  key={room.id}
                  onClick={() => onOpenTicket(room.id)}
                  className="w-full flex items-center gap-4 bg-card border border-border/60 rounded-2xl p-4 text-left hover:border-primary/40 hover:bg-primary/5 transition-all"
                  data-testid={`btn-ticket-${room.id}`}
                >
                  <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${historyTab === "active" ? "bg-primary/10" : "bg-muted"}`}>
                    <MessageCircle className={`w-5 h-5 ${historyTab === "active" ? "text-primary" : "text-muted-foreground"}`} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-0.5">
                      <span className="text-sm font-semibold">Ticket #{room.id}</span>
                      <span className={`text-micro px-2 py-0.5 rounded-full font-bold uppercase tracking-wide ${cfg.className}`}>{cfg.label}</span>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {room.updatedAt ? format(new Date(room.updatedAt), "MMM d, yyyy · h:mm a") : ""}
                    </p>
                  </div>
                  <ArrowRight className="w-4 h-4 text-muted-foreground shrink-0" />
                </button>
              );
            })}
          </div>
        )}
      </div>
    </Layout>
  );
}

// Simple markdown renderer for AI messages (bold only)
function renderAiText(text: string) {
  return text.split('\n').map((line, li) => (
    <span key={li}>
      {li > 0 && <br />}
      {line.split(/\*\*([^*]+)\*\*/).map((part, i) =>
        i % 2 === 1 ? <strong key={i}>{part}</strong> : part
      )}
    </span>
  ));
}

// ── Chat View (AI-first + live human handover) ─────────────────
function ChatView({
  user, roomId, rooms, onBack, onStartNewChat, onReopen, onRoomsRefresh,
}: {
  user: any;
  roomId: number;
  rooms: any[];
  onBack: () => void;
  onStartNewChat: () => void;
  onReopen: (id: number) => void;
  onRoomsRefresh: () => void;
}) {
  const { toast } = useToast();
  const room = rooms.find(r => r.id === roomId);
  const isResolved = room?.status === "resolved";
  const isActive = !isResolved;
  const roomMode: "ai" | "human" = (room?.mode as any) ?? "ai";

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [adminTyping, setAdminTyping] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [msgsLoaded, setMsgsLoaded] = useState(false);
  const [requestingHuman, setRequestingHuman] = useState(false);

  /*
   * Is the assistant actually able to answer? /api/ai/status now reports
   * observed model reachability rather than "an API key is configured", so a
   * down model surfaces here instead of leaving the customer talking to a bot
   * that can only return failure text. Polled rather than cached for the
   * session, because the answer changes on its own when the model recovers.
   */
  const { data: aiStatus } = useQuery<{ available: boolean; degraded?: boolean }>({
    queryKey: ["/api/ai/status"],
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  });
  const pulseAssistAvailable = aiStatus?.available !== false;
  const assistantDown = roomMode === "ai" && aiStatus?.available === false;


  const bottomRef = useRef<HTMLDivElement>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const userId = user?.id || "";
  const userName = [user?.firstName, user?.lastName].filter(Boolean).join(" ") || user?.email || "User";

  const { connected, joinRoom, sendMessage, sendTyping, addHandler } = useChat(userId, userName, false);

  // Load message history via REST
  const { data: restMessages, refetch: refetchMessages } = useQuery<ChatMessage[]>({
    queryKey: ["/api/chat/rooms", roomId, "messages"],
    queryFn: () => fetch(`${API_BASE}/api/chat/rooms/${roomId}/messages`, { credentials: 'include' }).then(r => r.json()),
    refetchInterval: isActive ? 5000 : false,
  });

  // Reset messages when switching rooms — prevents bleed-over between sessions
  useEffect(() => { setMessages([]); setMsgsLoaded(false); }, [roomId]);
  useEffect(() => {
    if (restMessages) { setMessages(restMessages); setMsgsLoaded(true); }
  }, [restMessages]);

  // Join room via WS only in human mode
  useEffect(() => {
    if (connected && roomId && isActive && roomMode === "human") joinRoom(roomId);
  }, [connected, roomId, isActive, roomMode, joinRoom]);

  // Handle WS events (human mode admin messages)
  useEffect(() => {
    return addHandler((msg) => {
      if (msg.type === "history" && msg.roomId === roomId) { setMessages(msg.messages); setMsgsLoaded(true); }
      if (msg.type === "message" && String(msg.message.roomId) === String(roomId)) {
        setMessages(prev => prev.find(m => m.id === msg.message.id) ? prev : [...prev, msg.message]);
      }
      if (msg.type === "typing" && msg.isAdmin) {
        setAdminTyping(true);
        if (typingTimer.current) clearTimeout(typingTimer.current);
        typingTimer.current = setTimeout(() => setAdminTyping(false), 2000);
      }
    });
  }, [addHandler, roomId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, adminTyping, aiLoading]);

  const handleSend = async () => {
    const text = input.trim();
    if (!text || aiLoading) return;
    if (roomMode === "human" && !connected) return;
    setInput("");

    if (roomMode === "ai") {
      setAiLoading(true);
      try {
        const res = await apiRequest("POST", `/api/chat/rooms/${roomId}/messages`, { message: text });
        const data = await res.json();
        await refetchMessages();
        if (data.handover) await onRoomsRefresh();
      } catch {
        toast({ title: "Error", description: "Could not send message. Please try again.", variant: "destructive" });
      } finally {
        setAiLoading(false);
      }
    } else {
      sendMessage(roomId, text);
    }
  };

  const handleTyping = (value: string) => {
    setInput(value);
    if (roomMode === "human" && roomId && connected) sendTyping(roomId);
  };

  /*
   * Escalate to a human agent on request.
   *
   * The handover endpoint already existed and was enforced server-side, but
   * nothing in the app ever called it: escalation only happened when the model
   * itself chose to emit [HANDOVER]. That left the one case where escalation
   * matters most — the model being unreachable — with no way out, because a
   * model that cannot answer also cannot ask for help on the customer's behalf.
   */
  const requestHuman = async () => {
    if (requestingHuman) return;
    setRequestingHuman(true);
    try {
      await apiRequest("POST", `/api/chat/rooms/${roomId}/handover`);
      await onRoomsRefresh();
      await refetchMessages();
    } catch {
      toast({
        title: "Could not reach support",
        description: "Please try again, or email support@pulsepay.com.ng.",
        variant: "destructive",
      });
    } finally {
      setRequestingHuman(false);
    }
  };


  const cfg = statusConfig(room?.status || "open");

  return (
    <Layout>
      <div className="max-w-2xl mx-auto flex flex-col space-y-4">
        {/* Header */}
        <div className="flex items-center justify-between gap-3">
          {/* back handled by Layout header */}
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-muted-foreground">Ticket #{roomId}</span>
            <span className={`text-micro px-2.5 py-1 rounded-full font-bold uppercase tracking-wide ${cfg.className}`}>{cfg.label}</span>
          </div>
        </div>

        {/* Chat panel */}
        <div className="bg-card border border-border/60 rounded-2xl overflow-hidden flex flex-col" style={{ height: "calc(100vh - 260px)", minHeight: "420px" }}>

          {/* Chat header */}
          <div className="flex items-center gap-3 px-4 py-3 border-b border-border/50 bg-muted/30 shrink-0">
            <div className={`w-9 h-9 rounded-full flex items-center justify-center text-primary-foreground shrink-0 ${roomMode === "ai" ? "bg-primary" : "bg-primary"}`}>
              {roomMode === "ai" ? <Sparkles className="w-4 h-4" /> : <HeadphonesIcon className="w-4 h-4" />}
            </div>
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-sm">{roomMode === "ai" ? "PulseAssist" : "PulsePay Support"}</p>
              {isActive ? (
                <div className="flex items-center gap-1.5 mt-0.5">
                  {roomMode === "ai" ? (
                    pulseAssistAvailable ? (
                      <><span className="w-2 h-2 rounded-full bg-primary animate-pulse" /><span className="text-caption text-primary">AI Assistant · always on</span></>
                    ) : (
                      /* Never claim "always on" while the model is unreachable. */
                      <><AlertCircle className="w-3 h-3 text-warning" /><span className="text-caption text-warning" data-testid="text-assistant-unavailable">AI Assistant unavailable</span></>
                    )
                  ) : connected ? (
                    <><Wifi className="w-3 h-3 text-success" /><span className="text-caption text-success">Live agent · online</span></>
                  ) : (
                    <><WifiOff className="w-3 h-3 text-muted-foreground" /><span className="text-caption text-muted-foreground">Connecting…</span></>
                  )}
                </div>
              ) : (
                <span className="text-caption text-muted-foreground">This ticket is closed</span>
              )}
            </div>
          </div>

          {/* Messages area */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3 flex flex-col">
            {!msgsLoaded ? (
              <div className="flex-1 flex items-center justify-center"><p className="text-sm text-muted-foreground">Loading conversation…</p></div>
            ) : (
              <>
                {messages.map((msg) => {
                  const isSystem = msg.senderId === "system" || msg.senderName === "System";
                  const isAi = msg.senderId === "ai-assistant";
                  if (isSystem) {
                    return (
                      <div key={msg.id} className="flex justify-center" data-testid={`msg-system-${msg.id}`}>
                        <div className="flex items-center gap-2 px-4 py-2 rounded-full bg-info-surface border border-border/50 max-w-[90%]">
                          <AlertCircle className="w-3.5 h-3.5 text-info shrink-0" />
                          <p className="text-xs text-info">{msg.message}</p>
                        </div>
                      </div>
                    );
                  }
                  if (isAi) {
                    return (
                      <div key={msg.id} className="flex gap-2" data-testid={`msg-${msg.id}`}>
                        <div className="w-7 h-7 rounded-full bg-primary flex items-center justify-center text-primary-foreground shrink-0 mt-auto">
                          <Sparkles className="w-3.5 h-3.5" />
                        </div>
                        <div className="px-3.5 py-2.5 rounded-2xl rounded-tl-sm max-w-[78%] break-words bg-muted">
                          <p className="text-sm leading-relaxed">{renderAiText(msg.message)}</p>
                          <p className="text-micro mt-1 text-muted-foreground">PulseAssist · {msg.createdAt ? format(new Date(msg.createdAt), "h:mm a") : ""}</p>
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div key={msg.id} className={`flex gap-2 ${msg.isAdmin ? "" : "flex-row-reverse"}`} data-testid={`msg-${msg.id}`}>
                      {msg.isAdmin && (
                        <div className="w-7 h-7 rounded-full bg-primary flex items-center justify-center text-primary-foreground text-xs font-bold shrink-0 mt-auto">S</div>
                      )}
                      <div className={`px-3.5 py-2.5 rounded-2xl max-w-[75%] break-words ${msg.isAdmin ? "bg-muted rounded-tl-sm" : "bg-primary text-primary-foreground rounded-tr-sm"}`}>
                        <p className="text-sm leading-relaxed">{msg.message}</p>
                        <p className={`text-micro mt-1 ${msg.isAdmin ? "text-muted-foreground" : "text-primary-foreground/70"}`}>
                          {msg.createdAt ? format(new Date(msg.createdAt), "MMM d · h:mm a") : ""}
                        </p>
                      </div>
                    </div>
                  );
                })}

                {/* Typing indicators */}
                {aiLoading && (
                  <div className="flex items-center gap-2">
                    <div className="w-7 h-7 rounded-full bg-primary flex items-center justify-center text-primary-foreground shrink-0">
                      <Sparkles className="w-3.5 h-3.5" />
                    </div>
                    <div className="bg-muted px-3 py-2.5 rounded-2xl rounded-tl-sm flex gap-1 items-center">
                      <span className="w-1.5 h-1.5 bg-muted-foreground/60 rounded-full animate-bounce [animation-delay:0ms]" />
                      <span className="w-1.5 h-1.5 bg-muted-foreground/60 rounded-full animate-bounce [animation-delay:150ms]" />
                      <span className="w-1.5 h-1.5 bg-muted-foreground/60 rounded-full animate-bounce [animation-delay:300ms]" />
                    </div>
                  </div>
                )}
                {adminTyping && roomMode === "human" && (
                  <div className="flex items-center gap-2">
                    <div className="w-7 h-7 rounded-full bg-primary flex items-center justify-center text-primary-foreground text-xs font-bold shrink-0">S</div>
                    <div className="bg-muted px-3 py-2.5 rounded-2xl rounded-tl-sm flex gap-1 items-center">
                      <span className="w-1.5 h-1.5 bg-muted-foreground/60 rounded-full animate-bounce [animation-delay:0ms]" />
                      <span className="w-1.5 h-1.5 bg-muted-foreground/60 rounded-full animate-bounce [animation-delay:150ms]" />
                      <span className="w-1.5 h-1.5 bg-muted-foreground/60 rounded-full animate-bounce [animation-delay:300ms]" />
                    </div>
                  </div>
                )}
                <div ref={bottomRef} />
              </>
            )}
          </div>

          {/* Footer */}
          {isResolved ? (
            <div className="px-4 py-4 border-t border-border/50 bg-muted/20 shrink-0">
              <div className="flex items-center gap-2 mb-3">
                <XCircle className="w-4 h-4 text-success" />
                <p className="text-sm font-semibold">This ticket has been resolved</p>
              </div>
              <p className="text-xs text-muted-foreground mb-4">Need more help? Choose an option below:</p>
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" className="h-10 text-xs rounded-xl" onClick={() => onReopen(roomId)} data-testid="btn-reopen-ticket">
                  <RotateCcw className="w-3.5 h-3.5 mr-1.5" />Reopen Ticket
                </Button>
                <Button className="h-10 text-xs rounded-xl" onClick={onStartNewChat} data-testid="btn-new-chat">
                  <PlusCircle className="w-3.5 h-3.5 mr-1.5" />Start New Chat
                </Button>
                <a href="mailto:support@pulsepay.com.ng" className="block">
                  <button className="w-full h-10 flex items-center justify-center gap-1.5 text-xs font-medium rounded-xl border border-border hover:bg-muted transition-colors" data-testid="btn-email-resolved">
                    <Mail className="w-3.5 h-3.5" />Email Support
                  </button>
                </a>
                <div className="opacity-50 cursor-not-allowed">
                  <button disabled className="w-full h-10 flex items-center justify-center gap-1.5 text-xs font-medium rounded-xl border border-border select-none" data-testid="btn-whatsapp-resolved">
                    <MessageSquare className="w-3.5 h-3.5" />WhatsApp (Coming Soon)
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="border-t border-border/50 shrink-0">
              {assistantDown && (
                <div className="px-4 pt-3">
                  <div className="flex items-start gap-2 rounded-xl border border-warning/40 bg-warning-surface px-3 py-2.5">
                    <AlertCircle className="w-3.5 h-3.5 text-warning shrink-0 mt-0.5" />
                    <div className="flex-1 min-w-0">
                      <p className="text-xs text-foreground">
                        Our AI assistant can't answer right now. A live agent can help.
                      </p>
                      <button
                        onClick={requestHuman}
                        disabled={requestingHuman}
                        className="mt-1.5 text-xs font-semibold text-primary hover:underline disabled:opacity-60"
                        data-testid="btn-request-human-agent"
                      >
                        {requestingHuman ? "Connecting…" : "Talk to a live agent"}
                      </button>
                    </div>
                  </div>
                </div>
              )}
              {roomMode === "ai" && (
                <div className="px-4 pt-2.5 flex items-center justify-between gap-2">
                  <span className="text-caption text-muted-foreground flex items-center gap-1">
                    <Sparkles className="w-3 h-3 text-primary" />Powered by PulseAssist AI
                  </span>
                  {!assistantDown && (
                    <button
                      onClick={requestHuman}
                      disabled={requestingHuman}
                      className="text-caption font-medium text-muted-foreground hover:text-foreground disabled:opacity-60 flex items-center gap-1"
                      data-testid="btn-request-human"
                    >
                      <HeadphonesIcon className="w-3 h-3" />
                      {requestingHuman ? "Connecting…" : "Talk to a human"}
                    </button>
                  )}
                </div>
              )}
              <div className="px-4 py-3 flex gap-2">
                <Input
                  placeholder={roomMode === "ai" ? "Ask PulseAssist anything…" : "Type your message…"}
                  value={input}
                  onChange={(e) => handleTyping(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
                  disabled={roomMode === "ai" ? aiLoading : !connected}
                  className="bg-background"
                  data-testid="input-support-chat"
                />
                <Button size="icon" onClick={handleSend} disabled={!input.trim() || (roomMode === "ai" ? aiLoading : !connected)} data-testid="btn-chat-send">
                  {aiLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </Layout>
  );
}

// ── Authenticated hub (manages view state) ─────────────────────
function AuthenticatedSupport({ user }: { user: any }) {
  const { toast } = useToast();
  const [view, setView] = useState<"hub" | "chat" | "history">("hub");
  const [activeRoomId, setActiveRoomId] = useState<number | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const autoTriggered = useRef(false);
  const autoChat = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("chat") === "ai";

  const { data: rooms = [], refetch: refetchRooms, isFetched } = useQuery<any[]>({
    queryKey: ["/api/chat/rooms"],
    refetchInterval: 15000,
  });

  const activeRoom = rooms.find((r: any) => ["open", "pending", "reopened"].includes(r.status));

  // Auto-open AI chat when navigated from header icon (?chat=ai)
  useEffect(() => {
    if (!autoChat || !isFetched || autoTriggered.current) return;
    autoTriggered.current = true;
    handleLiveChat();
  }, [isFetched]);

  const handleLiveChat = async () => {
    if (activeRoom) {
      setActiveRoomId(activeRoom.id);
      setView("chat");
      return;
    }
    setIsCreating(true);
    try {
      const res = await apiRequest("POST", "/api/chat/rooms");
      const newRoom = await res.json();
      await refetchRooms();
      setActiveRoomId(newRoom.id);
      setView("chat");
    } catch {
      toast({ title: "Error", description: "Could not start chat. Please try again.", variant: "destructive" });
    } finally {
      setIsCreating(false);
    }
  };

  const handleStartNewChat = async () => {
    setIsCreating(true);
    try {
      const res = await apiRequest("POST", "/api/chat/rooms");
      const newRoom = await res.json();
      await refetchRooms();
      setActiveRoomId(newRoom.id);
      setView("chat");
    } catch {
      toast({ title: "Error", description: "Could not start new chat.", variant: "destructive" });
    } finally {
      setIsCreating(false);
    }
  };

  const handleReopen = async (roomId: number) => {
    try {
      const res = await apiRequest("POST", `/api/chat/rooms/${roomId}/reopen`);
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message);
      }
      const updated = await res.json();
      await refetchRooms();
      setActiveRoomId(updated.id);
      setView("chat");
    } catch (e: any) {
      toast({ title: "Error", description: toUserMessage(e, "generic"), variant: "destructive" });
    }
  };

  if (view === "history") {
    return (
      <TicketHistoryView
        rooms={rooms}
        onBack={() => setView("hub")}
        onOpenTicket={(id) => { setActiveRoomId(id); setView("chat"); }}
      />
    );
  }

  if (view === "chat" && activeRoomId !== null) {
    return (
      <ChatView
        user={user}
        roomId={activeRoomId}
        rooms={rooms}
        onBack={() => setView("hub")}
        onStartNewChat={handleStartNewChat}
        onReopen={handleReopen}
        onRoomsRefresh={refetchRooms}
      />
    );
  }

  return (
    <SupportHubView
      onLiveChat={handleLiveChat}
      onHistory={() => setView("history")}
      hasActive={!!activeRoom}
      activeRoomStatus={activeRoom?.status}
      ticketCount={rooms.length}
      isCreating={isCreating}
    />
  );
}

// ── Main export ────────────────────────────────────────────────
export default function Support() {
  const { user } = useAuth();
  if (user) return <AuthenticatedSupport user={user} />;
  return <PublicSupportForm />;
}
