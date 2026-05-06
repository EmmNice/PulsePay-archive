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
import { insertSupportMessageSchema } from "@shared/schema";
import { useMutation } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { useChat, type ChatMessage } from "@/hooks/use-chat";
import { format } from "date-fns";
import {
  HeadphonesIcon, Send, Wallet, ShieldAlert, CircleHelp,
  ExternalLink, Mail, MessageSquare, CheckCircle2,
  Wifi, WifiOff, Clock, Phone,
} from "lucide-react";
import { Layout } from "@/components/Layout";

// ── Status badge for chat ticket ──────────────────────────
function TicketStatusBadge({ status }: { status: string }) {
  if (status === "resolved") {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1 rounded-full bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400">
        <CheckCircle2 className="w-3 h-3" /> Resolved
      </span>
    );
  }
  if (status === "pending") {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1 rounded-full bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400">
        <Clock className="w-3 h-3" /> Pending
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1 rounded-full bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400">
      <Wifi className="w-3 h-3" /> Open
    </span>
  );
}

// ── Shared info cards shown to all users ──────────────────
function InfoCards() {
  const policyItems = [
    { icon: Wallet, title: "Wallet usage", text: "Funds in your wallet are for in-app services only: airtime, data, electricity, and bills." },
    { icon: ShieldAlert, title: "Security notice", text: "Never share your password or OTP. PulsePay will never ask for your password." },
    { icon: CircleHelp, title: "Common issues", text: "If your wallet is not updating, refresh the app or check transaction history." },
  ];
  return (
    <>
      {/* Quick contact */}
      <Card className="border-none shadow-lg">
        <CardHeader>
          <CardTitle>Get in Touch</CardTitle>
          <CardDescription>Other ways to reach us</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2">
          <a href="mailto:support@pulsepay.ng" className="block">
            <button className="w-full flex items-center justify-between rounded-2xl border border-border/60 bg-card px-4 py-3 text-left hover:bg-muted/40 transition-colors" data-testid="button-email-support">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center"><Mail className="w-4 h-4" /></div>
                <div>
                  <p className="font-semibold text-sm">Email</p>
                  <p className="text-xs text-muted-foreground">support@pulsepay.ng</p>
                </div>
              </div>
              <ExternalLink className="w-4 h-4 text-muted-foreground" />
            </button>
          </a>
          <a href="https://wa.me/2348100000000" target="_blank" rel="noopener noreferrer" className="block">
            <button className="w-full flex items-center justify-between rounded-2xl border border-border/60 bg-card px-4 py-3 text-left hover:bg-muted/40 transition-colors" data-testid="button-whatsapp-support">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg bg-green-500/10 text-green-600 dark:text-green-400 flex items-center justify-center"><MessageSquare className="w-4 h-4" /></div>
                <div>
                  <p className="font-semibold text-sm">WhatsApp</p>
                  <p className="text-xs text-muted-foreground">Chat with us</p>
                </div>
              </div>
              <ExternalLink className="w-4 h-4 text-muted-foreground" />
            </button>
          </a>
        </CardContent>
      </Card>

      {/* Important info */}
      <Card className="border-none shadow-lg">
        <CardHeader>
          <CardTitle>Important Information</CardTitle>
          <CardDescription>Important wallet and account details</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2">
          {policyItems.map((item) => (
            <div key={item.title} className="rounded-2xl border border-border/60 bg-muted/20 p-4">
              <div className="flex items-center gap-2 mb-2">
                <div className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center"><item.icon className="w-4 h-4" /></div>
                <p className="font-semibold text-sm">{item.title}</p>
              </div>
              <p className="text-sm text-muted-foreground">{item.text}</p>
            </div>
          ))}
        </CardContent>
      </Card>

      {/* Legal */}
      <Card className="border-none shadow-lg">
        <CardHeader>
          <CardTitle>Legal</CardTitle>
          <CardDescription>Review our policies</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2">
          <Link href="/terms" className="block">
            <button className="w-full flex items-center justify-between rounded-2xl border border-border/60 bg-card px-4 py-3 text-left hover:bg-muted/40 transition-colors" data-testid="button-open-terms">
              <div>
                <p className="font-semibold text-sm">Terms of Service</p>
                <p className="text-xs text-muted-foreground">Wallet use and restrictions</p>
              </div>
              <ExternalLink className="w-4 h-4 text-muted-foreground" />
            </button>
          </Link>
          <Link href="/privacy" className="block">
            <button className="w-full flex items-center justify-between rounded-2xl border border-border/60 bg-card px-4 py-3 text-left hover:bg-muted/40 transition-colors" data-testid="button-open-privacy">
              <div>
                <p className="font-semibold text-sm">Privacy Policy</p>
                <p className="text-xs text-muted-foreground">What we collect and how we use it</p>
              </div>
              <ExternalLink className="w-4 h-4 text-muted-foreground" />
            </button>
          </Link>
        </CardContent>
      </Card>
    </>
  );
}

// ── PUBLIC view: support form for non-logged-in users ─────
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
        name: data.name,
        email: data.email,
        phone: data.phone || undefined,
        subject: data.subject,
        message: data.message,
      });
      return res.json();
    },
    onSuccess: () => {
      setSubmitted(true);
      form.reset();
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-2xl mx-auto space-y-6 px-4 py-8">
        {/* Header */}
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">Customer Support</h1>
            <p className="text-muted-foreground">We're here to help. Reach out and we'll respond within 24–48 hours.</p>
          </div>
          <Link href="/login">
            <Button variant="outline" data-testid="button-login-support">Sign In</Button>
          </Link>
        </div>

        {/* Contact form */}
        <Card className="border-none shadow-lg">
          <CardHeader>
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-primary/10 text-primary flex items-center justify-center">
                <MessageSquare className="w-5 h-5" />
              </div>
              <div>
                <CardTitle>Send a Message</CardTitle>
                <CardDescription>Tell us how we can help</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            {submitted ? (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <div className="w-16 h-16 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center mb-4">
                  <CheckCircle2 className="w-8 h-8 text-green-600 dark:text-green-400" />
                </div>
                <h3 className="text-lg font-bold mb-2">Message Sent!</h3>
                <p className="text-muted-foreground text-sm max-w-sm">
                  Your message has been received. We'll review it and respond within 24–48 hours.
                </p>
                <Button variant="outline" className="mt-6" onClick={() => setSubmitted(false)}>Send another message</Button>
              </div>
            ) : (
              <Form {...form}>
                <form onSubmit={form.handleSubmit((d) => ticketMutation.mutate(d))} className="space-y-4">
                  <FormField control={form.control} name="name" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Full Name</FormLabel>
                      <FormControl>
                        <Input placeholder="Your full name" data-testid="input-support-name" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )} />

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <FormField control={form.control} name="email" render={({ field }) => (
                      <FormItem>
                        <FormLabel>Email Address</FormLabel>
                        <FormControl>
                          <Input type="email" placeholder="your@email.com" data-testid="input-support-email" {...field} />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )} />

                    <FormField control={form.control} name="phone" render={({ field }) => (
                      <FormItem>
                        <FormLabel>Phone Number <span className="text-muted-foreground text-xs">(optional)</span></FormLabel>
                        <FormControl>
                          <div className="relative">
                            <Phone className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                            <Input placeholder="+234 800 000 0000" className="pl-9" data-testid="input-support-phone" {...field} />
                          </div>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )} />
                  </div>

                  <FormField control={form.control} name="subject" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Subject</FormLabel>
                      <Select onValueChange={field.onChange} defaultValue={field.value}>
                        <FormControl>
                          <SelectTrigger data-testid="select-support-subject">
                            <SelectValue placeholder="Select a subject" />
                          </SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="Account Issue">Account Issue</SelectItem>
                          <SelectItem value="Wallet Problem">Wallet Problem</SelectItem>
                          <SelectItem value="Airtime Problem">Airtime Problem</SelectItem>
                          <SelectItem value="Data Problem">Data Problem</SelectItem>
                          <SelectItem value="Payment Issue">Payment Issue</SelectItem>
                          <SelectItem value="Other">Other</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )} />

                  <FormField control={form.control} name="message" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Message</FormLabel>
                      <FormControl>
                        <Textarea
                          placeholder="Describe your issue in detail..."
                          className="min-h-[130px] resize-none"
                          data-testid="textarea-support-message"
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )} />

                  <Button
                    type="submit"
                    className="w-full h-12 text-base font-semibold"
                    disabled={ticketMutation.isPending}
                    data-testid="button-support-submit"
                  >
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

// ── LOGGED-IN view: full embedded live chat ────────────────
function LiveChatSupport({ user }: { user: any }) {
  const { toast } = useToast();
  const [roomId, setRoomId] = useState<number | null>(null);
  const [roomStatus, setRoomStatus] = useState<string>("open");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [adminTyping, setAdminTyping] = useState(false);
  const [roomLoading, setRoomLoading] = useState(true);
  const bottomRef = useRef<HTMLDivElement>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const userId = user?.id || "";
  const userName = [user?.firstName, user?.lastName].filter(Boolean).join(" ") || user?.email || "User";

  const { connected, joinRoom, sendMessage, sendTyping, addHandler } = useChat(userId, userName, false);

  // Get or create room on mount
  useEffect(() => {
    if (!userId) return;
    setRoomLoading(true);
    apiRequest("POST", "/api/chat/room")
      .then(r => r.json())
      .then(room => {
        setRoomId(room.id);
        setRoomStatus(room.status || "open");
      })
      .catch(() => toast({ title: "Error", description: "Could not connect to support.", variant: "destructive" }))
      .finally(() => setRoomLoading(false));
  }, [userId]);

  // Join room when WS connects and we have a room
  useEffect(() => {
    if (connected && roomId) joinRoom(roomId);
  }, [connected, roomId, joinRoom]);

  // Handle incoming WebSocket events
  useEffect(() => {
    return addHandler((msg) => {
      if (msg.type === "history" && msg.roomId === roomId) {
        setMessages(msg.messages);
      }
      if (msg.type === "message" && msg.message.roomId === roomId) {
        setMessages(prev =>
          prev.find(m => m.id === msg.message.id) ? prev : [...prev, msg.message]
        );
      }
      if (msg.type === "typing" && msg.isAdmin) {
        setAdminTyping(true);
        if (typingTimer.current) clearTimeout(typingTimer.current);
        typingTimer.current = setTimeout(() => setAdminTyping(false), 2000);
      }
    });
  }, [addHandler, roomId]);

  // Auto-scroll to latest message
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, adminTyping]);

  const handleSend = () => {
    if (!input.trim() || !roomId || !connected) return;
    sendMessage(roomId, input.trim());
    setInput("");
  };

  const handleTyping = (value: string) => {
    setInput(value);
    if (roomId && connected) sendTyping(roomId);
  };

  return (
    <Layout>
      <div className="max-w-2xl mx-auto space-y-6">
        {/* Page header */}
        <div>
          <h1 className="text-2xl font-bold">Customer Support</h1>
          <p className="text-muted-foreground text-sm">Chat directly with our support team. Your conversation is saved.</p>
        </div>

        {/* Chat panel */}
        <div className="bg-card border border-border/60 rounded-2xl overflow-hidden flex flex-col" style={{ height: "calc(100vh - 220px)", minHeight: "460px" }}>
          {/* Chat header */}
          <div className="flex items-center justify-between px-4 py-3 border-b border-border/50 bg-muted/30 shrink-0">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white shrink-0">
                <HeadphonesIcon className="w-4 h-4" />
              </div>
              <div>
                <p className="font-semibold text-sm">PulsePay Support</p>
                <div className="flex items-center gap-1.5 mt-0.5">
                  {connected
                    ? <><Wifi className="w-3 h-3 text-green-500" /><span className="text-[11px] text-green-600 dark:text-green-400">Online</span></>
                    : <><WifiOff className="w-3 h-3 text-muted-foreground" /><span className="text-[11px] text-muted-foreground">Connecting...</span></>
                  }
                </div>
              </div>
            </div>
            <TicketStatusBadge status={roomStatus} />
          </div>

          {/* Messages area */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3 flex flex-col">
            {roomLoading ? (
              <div className="flex-1 flex items-center justify-center text-muted-foreground">
                <p className="text-sm">Connecting to support...</p>
              </div>
            ) : messages.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center text-muted-foreground py-12">
                <div className="w-14 h-14 rounded-full bg-primary/10 flex items-center justify-center mb-3">
                  <HeadphonesIcon className="w-6 h-6 text-primary" />
                </div>
                <p className="font-semibold text-sm">Start a conversation</p>
                <p className="text-xs mt-1 max-w-xs">Send a message and our support team will reply as soon as possible.</p>
              </div>
            ) : (
              <>
                {messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`flex gap-2 ${msg.isAdmin ? "" : "flex-row-reverse"}`}
                    data-testid={`support-chat-msg-${msg.id}`}
                  >
                    {msg.isAdmin && (
                      <div className="w-7 h-7 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold shrink-0 mt-auto">
                        S
                      </div>
                    )}
                    <div
                      className={`px-3.5 py-2.5 rounded-2xl max-w-[75%] break-words ${
                        msg.isAdmin
                          ? "bg-muted rounded-tl-sm"
                          : "bg-primary text-primary-foreground rounded-tr-sm"
                      }`}
                    >
                      <p className="text-sm leading-relaxed">{msg.message}</p>
                      <p className={`text-[10px] mt-1 ${msg.isAdmin ? "text-muted-foreground" : "text-primary-foreground/70"}`}>
                        {msg.createdAt ? format(new Date(msg.createdAt), "MMM d · h:mm a") : ""}
                      </p>
                    </div>
                  </div>
                ))}
                {adminTyping && (
                  <div className="flex items-center gap-2">
                    <div className="w-7 h-7 rounded-full bg-gradient-to-br from-primary to-accent flex items-center justify-center text-white text-xs font-bold shrink-0">S</div>
                    <div className="bg-muted px-3 py-2 rounded-2xl rounded-tl-sm flex gap-1 items-center">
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

          {/* Input bar */}
          {roomStatus === "resolved" ? (
            <div className="px-4 py-3 border-t border-border/50 bg-muted/30 text-center shrink-0">
              <p className="text-sm text-muted-foreground">This ticket has been resolved.</p>
              <p className="text-xs text-muted-foreground/70 mt-0.5">Contact us again via email if you need further help.</p>
            </div>
          ) : (
            <div className="px-4 py-3 border-t border-border/50 flex gap-2 shrink-0">
              <Input
                placeholder="Type your message..."
                value={input}
                onChange={(e) => handleTyping(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
                disabled={!connected || roomLoading}
                className="bg-background"
                data-testid="input-support-chat"
              />
              <Button
                size="icon"
                onClick={handleSend}
                disabled={!input.trim() || !connected || roomLoading}
                data-testid="button-support-chat-send"
              >
                <Send className="w-4 h-4" />
              </Button>
            </div>
          )}
        </div>

        {/* Info cards */}
        <InfoCards />
      </div>
    </Layout>
  );
}

// ── Main export ───────────────────────────────────────────
export default function Support() {
  const { user } = useAuth();

  if (user) {
    return <LiveChatSupport user={user} />;
  }

  return <PublicSupportForm />;
}
