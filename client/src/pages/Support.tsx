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
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/use-auth";
import { useChat, type ChatMessage } from "@/hooks/use-chat";
import { HeadphonesIcon, Send, MessageCircle, FileText, WifiOff, ShieldAlert, Wallet, ArrowRightLeft, CircleHelp, ExternalLink } from "lucide-react";

type SupportTab = "message" | "livechat";

export default function Support() {
  const { toast } = useToast();
  const { user } = useAuth();
  const [activeTab, setActiveTab] = useState<SupportTab>("message");

  // ── ticket form ──────────────────────────────────────────────
  const form = useForm({
    resolver: zodResolver(insertSupportMessageSchema.omit({ userId: true, email: true })),
    defaultValues: { subject: "", message: "" },
  });

  const ticketMutation = useMutation({
    mutationFn: async (data: any) => (await apiRequest("POST", "/api/support", data)).json(),
    onSuccess: () => {
      toast({ title: "Message Sent", description: "We'll get back to you shortly." });
      form.reset();
    },
    onError: (e: Error) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  // ── live chat ────────────────────────────────────────────────
  const userId = user?.id || "";
  const userName = user?.firstName || user?.email || "User";
  // Only initialize chat if user is authenticated
  const { connected, error, joinRoom, sendMessage, sendTyping, addHandler } = userId 
    ? useChat(userId, userName, false)
    : { connected: false, error: "You must be logged in to use live chat", joinRoom: () => {}, sendMessage: () => {}, sendTyping: () => {}, addHandler: () => () => {} };

  const [roomId, setRoomId] = useState<number | null>(null);
  const roomIdRef = useRef<number | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [adminTyping, setAdminTyping] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Get or create room once user is available
  useEffect(() => {
    if (!userId) return;
    apiRequest("POST", "/api/chat/room").then(r => r.json()).then(room => {
      setRoomId(room.id);
      roomIdRef.current = room.id;
    }).catch(err => console.error("Failed to create chat room:", err));
  }, [userId]);

  // Load message history via REST — reliable, no WebSocket race condition
  // Poll every 4s on live chat tab so admin replies appear quickly even if WS hiccups
  const { data: restMessages, refetch: refetchMessages } = useQuery<ChatMessage[]>({
    queryKey: ["/api/chat/messages"],
    enabled: !!userId,
    refetchInterval: activeTab === "livechat" ? 4000 : 20000,
  });

  // Seed messages from REST, then let WebSocket add new ones on top
  useEffect(() => {
    if (restMessages) setMessages(restMessages);
  }, [restMessages]);

  // Join room when connected and we have a roomId
  useEffect(() => {
    if (connected && roomId) joinRoom(roomId);
  }, [connected, roomId, joinRoom]);

  // Handle incoming WS messages (real-time layer on top of REST)
  useEffect(() => {
    return addHandler((msg) => {
      if (msg.type === "history" && msg.roomId === roomIdRef.current) {
        setMessages(msg.messages);
      }
      if (msg.type === "message" && msg.message.roomId === roomIdRef.current) {
        setMessages(prev => prev.find(m => m.id === msg.message.id) ? prev : [...prev, msg.message]);
        refetchMessages();
      }
      if (msg.type === "typing" && msg.isAdmin) {
        setAdminTyping(true);
        if (typingTimer.current) clearTimeout(typingTimer.current);
        typingTimer.current = setTimeout(() => setAdminTyping(false), 2000);
      }
    });
  }, [addHandler, refetchMessages]);

  // Auto-scroll on new messages
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, adminTyping]);

  const handleSend = () => {
    if (!chatInput.trim() || !roomId) return;
    sendMessage(roomId, chatInput.trim());
    setChatInput("");
    // Optimistically refetch after short delay
    setTimeout(() => refetchMessages(), 500);
  };

  const tabs = [
    { key: "message" as SupportTab, label: "Send Message", icon: FileText },
    { key: "livechat" as SupportTab, label: "Live Chat", icon: MessageCircle },
  ];
  const policyItems = [
    { icon: Wallet, title: "Wallet usage", text: "Funds in your wallet are for in-app services only: airtime, data, electricity, and bills." },
    { icon: ShieldAlert, title: "Security notice", text: "Never share your password or OTP. PayPulse will never ask for your password." },
    { icon: CircleHelp, title: "Common issues", text: "If your wallet is not updating, refresh the app or check transaction history." },
  ];

  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-2xl mx-auto space-y-6 px-4 py-8">
        {/* Header */}
        <div className="flex items-center justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">Customer Support</h1>
            <p className="text-muted-foreground">Need help? We're here for you. Email support@paypulse.ng for assistance.</p>
          </div>
          <Link href="/">
            <Button variant="outline" data-testid="button-home-support">Home</Button>
          </Link>
        </div>

        {/* Tab switcher */}
        <div className="flex gap-2 p-1 bg-muted rounded-xl w-fit">
          {tabs.map(t => (
            <button
              key={t.key}
              onClick={() => setActiveTab(t.key)}
              data-testid={`tab-support-${t.key}`}
              className={`flex items-center gap-2 px-5 py-2.5 rounded-lg text-sm font-semibold transition-all ${
                activeTab === t.key
                  ? "bg-card shadow text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <t.icon className="w-4 h-4" />
              {t.label}
            </button>
          ))}
        </div>

        {/* ── Send Message tab ── */}
        {activeTab === "message" && (
          <Card className="border-none shadow-lg">
            <CardHeader>
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-primary/10 text-primary flex items-center justify-center">
                  <HeadphonesIcon className="w-5 h-5" />
                </div>
                <div>
                  <CardTitle>Contact Us</CardTitle>
                  <CardDescription>Response time: 24–48 hours</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              <Form {...form}>
                <form onSubmit={form.handleSubmit((d) => ticketMutation.mutate(d))} className="space-y-4">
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
                          <SelectItem value="Balance">Balance Issue</SelectItem>
                          <SelectItem value="Airtime">Airtime Problem</SelectItem>
                          <SelectItem value="Data">Data Problem</SelectItem>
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
                          placeholder="Tell us what's wrong..."
                          className="min-h-[150px] resize-none"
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
            </CardContent>
          </Card>
        )}

        <Card className="border-none shadow-lg">
          <CardHeader>
            <CardTitle>Key Information</CardTitle>
            <CardDescription>Important wallet and support details</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 md:grid-cols-2">
            {policyItems.map((item) => (
              <div key={item.title} className="rounded-2xl border border-border/60 bg-muted/20 p-4">
                <div className="flex items-center gap-2 mb-2">
                  <div className="w-8 h-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center">
                    <item.icon className="w-4 h-4" />
                  </div>
                  <p className="font-semibold text-sm">{item.title}</p>
                </div>
                <p className="text-sm text-muted-foreground">{item.text}</p>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card className="border-none shadow-lg">
          <CardHeader>
            <CardTitle>Legal</CardTitle>
            <CardDescription>Open the full policy pages</CardDescription>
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

        {/* ── Live Chat tab ── */}
        {activeTab === "livechat" && (
          <Card className="border-none shadow-lg overflow-hidden">
            {/* Chat header */}
            <div className="flex items-center justify-between px-5 py-4 bg-primary text-primary-foreground">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-full bg-white/20 flex items-center justify-center">
                  <MessageCircle className="w-5 h-5" />
                </div>
                <div>
                  <p className="font-bold text-sm">PayPulse Support</p>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    {error
                      ? <><WifiOff className="w-3 h-3 opacity-60" /><span className="text-[11px] opacity-60">{error}</span></>
                      : connected
                      ? <><span className="w-1.5 h-1.5 rounded-full bg-green-300 animate-pulse" /><span className="text-[11px] opacity-80">Online — we reply instantly</span></>
                      : <><WifiOff className="w-3 h-3 opacity-60" /><span className="text-[11px] opacity-60">Connecting...</span></>
                    }
                  </div>
                </div>
              </div>
            </div>

            {/* Messages area */}
            <div className="flex flex-col bg-muted/20" style={{ height: 420 }}>
              <div className="flex-1 overflow-y-auto p-5 space-y-3">
                {error ? (
                  <div className="flex flex-col items-center justify-center h-full text-center py-8">
                    <div className="w-14 h-14 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center mb-3">
                      <WifiOff className="w-7 h-7 text-red-500" />
                    </div>
                    <p className="font-semibold text-foreground">Unable to connect</p>
                    <p className="text-sm text-muted-foreground mt-1">{error}</p>
                  </div>
                ) : messages.length === 0 && (
                  <div className="flex flex-col items-center justify-center h-full text-center py-8">
                    <div className="w-14 h-14 rounded-full bg-primary/10 flex items-center justify-center mb-3">
                      <MessageCircle className="w-7 h-7 text-primary" />
                    </div>
                    <p className="font-semibold text-foreground">Start a conversation</p>
                    <p className="text-sm text-muted-foreground mt-1">Send a message and an available agent will respond right away.</p>
                  </div>
                )}

                {messages.map((m) => (
                  <div key={m.id} className={`flex ${m.isAdmin ? "justify-start" : "justify-end"}`}>
                    <div className={`max-w-[80%] px-4 py-2.5 rounded-2xl text-sm leading-relaxed ${
                      m.isAdmin
                        ? "bg-card border border-border/60 text-foreground rounded-tl-sm"
                        : "bg-primary text-primary-foreground rounded-tr-sm"
                    }`}>
                      {m.isAdmin && <p className="text-[10px] font-bold text-primary mb-0.5">{m.senderName || "Support Agent"}</p>}
                      {m.message}
                      <p className={`text-[10px] mt-1 ${m.isAdmin ? "text-muted-foreground" : "text-primary-foreground/60"}`}>
                        {new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                      </p>
                    </div>
                  </div>
                ))}

                {adminTyping && (
                  <div className="flex justify-start">
                    <div className="bg-card border border-border/60 px-4 py-2.5 rounded-2xl rounded-tl-sm flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground animate-bounce" style={{ animationDelay: "0ms" }} />
                      <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground animate-bounce" style={{ animationDelay: "150ms" }} />
                      <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground animate-bounce" style={{ animationDelay: "300ms" }} />
                    </div>
                  </div>
                )}

                <div ref={bottomRef} />
              </div>

              {/* Input */}
              <div className="flex items-center gap-3 px-4 py-3 border-t border-border/60 bg-card shrink-0">
                <Input
                  value={chatInput}
                  onChange={e => { setChatInput(e.target.value); if (roomId) sendTyping(roomId); }}
                  onKeyDown={e => e.key === "Enter" && !e.shiftKey && handleSend()}
                  placeholder={error ? "Chat unavailable" : "Type your message..."}
                  disabled={!!error}
                  className="rounded-xl text-sm h-11 flex-1"
                  data-testid="input-livechat-message"
                />
                <Button
                  size="icon"
                  onClick={handleSend}
                  disabled={!chatInput.trim() || !connected || !!error}
                  className="rounded-xl h-11 w-11 shrink-0"
                  data-testid="button-livechat-send"
                >
                  <Send className="w-4 h-4" />
                </Button>
              </div>
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}
