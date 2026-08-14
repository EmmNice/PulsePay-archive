import { useState, useEffect, useRef, useCallback } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useChat, type ChatMessage } from "@/hooks/use-chat";
import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MessageCircle, X, Send, Wifi, WifiOff, Minimize2 } from "lucide-react";

export function ChatWidget() {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [roomId, setRoomId] = useState<number | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [unread, setUnread] = useState(0);
  const [adminTyping, setAdminTyping] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const userId = user?.id || "";
  const userName = user?.firstName || user?.email || "User";

  const { connected, error, joinRoom, sendMessage, sendTyping, addHandler } = useChat(userId, userName, false);

  // Get or create room
  useEffect(() => {
    if (!userId) return;
    apiRequest("POST", "/api/chat/room").then(r => r.json()).then(room => {
      setRoomId(room.id);
    });
  }, [userId]);

  // Join room once connected and room is ready
  useEffect(() => {
    if (connected && roomId) joinRoom(roomId);
  }, [connected, roomId, joinRoom]);

  // Handle incoming WS messages
  useEffect(() => {
    return addHandler((msg) => {
      if (msg.type === "history" && msg.roomId === roomId) {
        setMessages(msg.messages);
      }
      if (msg.type === "message" && msg.message.roomId === roomId) {
        setMessages(prev => {
          if (prev.find(m => m.id === msg.message.id)) return prev;
          return [...prev, msg.message];
        });
        if (msg.message.isAdmin && !open) setUnread(u => u + 1);
      }
      if (msg.type === "typing" && msg.isAdmin) {
        setAdminTyping(true);
        if (typingTimer.current) clearTimeout(typingTimer.current);
        typingTimer.current = setTimeout(() => setAdminTyping(false), 2000);
      }
    });
  }, [addHandler, roomId, open]);

  // Scroll to bottom on new messages
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, adminTyping]);

  // Clear unread when opened
  useEffect(() => {
    if (open) setUnread(0);
  }, [open]);

  const handleSend = () => {
    if (!input.trim() || !roomId) return;
    sendMessage(roomId, input.trim());
    setInput("");
  };

  const handleTyping = () => {
    if (roomId) sendTyping(roomId);
  };

  if (!user) return null;

  return (
    <div className="fixed bottom-6 right-6 z-50 flex flex-col items-end gap-3">
      {/* Chat panel */}
      {open && !minimized && (
        <div className="w-80 sm:w-96 bg-card border border-border rounded-2xl shadow-2xl flex flex-col overflow-hidden" style={{ height: 480 }}>
          {/* Header */}
          <div className="flex items-center justify-between px-4 py-3 bg-primary text-primary-foreground">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-full bg-primary-foreground/20 flex items-center justify-center">
                <MessageCircle className="w-4 h-4" />
              </div>
              <div>
                <p className="text-sm font-bold">PulsePay Support</p>
                <div className="flex items-center gap-1.5">
                  {error
                    ? <><WifiOff className="w-3 h-3 opacity-60" /><span className="text-micro opacity-60">Unavailable</span></>
                    : connected
                    ? <><span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse" /><span className="text-micro opacity-80">Online</span></>
                    : <><WifiOff className="w-3 h-3 opacity-60" /><span className="text-micro opacity-60">Connecting...</span></>
                  }
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button onClick={() => setMinimized(true)} className="p-1.5 rounded-lg hover:bg-primary-foreground/20 transition-colors">
                <Minimize2 className="w-4 h-4" />
              </button>
              <button onClick={() => setOpen(false)} className="p-1.5 rounded-lg hover:bg-primary-foreground/20 transition-colors">
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Messages */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-muted/20">
            {error ? (
              <div className="text-center py-8">
                <div className="w-12 h-12 rounded-full bg-destructive-surface flex items-center justify-center mx-auto mb-3">
                  <WifiOff className="w-6 h-6 text-destructive" />
                </div>
                <p className="text-sm font-semibold text-foreground">Unable to connect</p>
                <p className="text-xs text-muted-foreground mt-1">{error}</p>
              </div>
            ) : messages.length === 0 && (
              <div className="text-center py-8">
                <div className="w-12 h-12 rounded-full bg-primary/10 flex items-center justify-center mx-auto mb-3">
                  <MessageCircle className="w-6 h-6 text-primary" />
                </div>
                <p className="text-sm font-semibold text-foreground">How can we help?</p>
                <p className="text-xs text-muted-foreground mt-1">Send a message and an admin will respond shortly.</p>
              </div>
            )}
            {messages.map((m) => (
              <div key={m.id} className={`flex ${m.isAdmin ? "justify-start" : "justify-end"}`}>
                <div className={`max-w-[80%] px-3 py-2 rounded-2xl text-sm leading-relaxed ${
                  m.isAdmin
                    ? "bg-card border border-border/60 text-foreground rounded-tl-sm"
                    : "bg-primary text-primary-foreground rounded-tr-sm"
                }`}>
                  {m.isAdmin && <p className="text-micro font-bold text-primary mb-0.5">Support</p>}
                  {m.message}
                  <p className={`text-micro mt-1 ${m.isAdmin ? "text-muted-foreground" : "text-primary-foreground/60"}`}>
                    {new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </p>
                </div>
              </div>
            ))}
            {adminTyping && (
              <div className="flex justify-start">
                <div className="bg-card border border-border/60 px-3 py-2 rounded-2xl rounded-tl-sm flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground animate-bounce" style={{ animationDelay: "0ms" }} />
                  <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground animate-bounce" style={{ animationDelay: "150ms" }} />
                  <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground animate-bounce" style={{ animationDelay: "300ms" }} />
                </div>
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          {/* Input */}
          <div className="p-3 border-t border-border/60 bg-card flex items-center gap-2">
            <Input
              value={input}
              onChange={e => { setInput(e.target.value); handleTyping(); }}
              onKeyDown={e => e.key === "Enter" && !e.shiftKey && handleSend()}
              placeholder={error ? "Chat unavailable" : "Type a message..."}
              disabled={!!error}
              className="rounded-xl text-sm h-10 flex-1"
              data-testid="input-chat-message"
            />
            <Button
              size="icon"
              onClick={handleSend}
              disabled={!input.trim() || !connected || !!error}
              className="rounded-xl h-10 w-10 shrink-0"
              data-testid="button-chat-send"
            >
              <Send className="w-4 h-4" />
            </Button>
          </div>
        </div>
      )}

      {/* Minimized bar */}
      {open && minimized && (
        <button
          onClick={() => setMinimized(false)}
          className="bg-primary text-primary-foreground px-4 py-2.5 rounded-full shadow-lg flex items-center gap-2 font-semibold text-sm hover:bg-primary/90 transition-colors"
        >
          <MessageCircle className="w-4 h-4" />
          PulsePay Support
          {unread > 0 && <span className="bg-white text-primary text-xs font-bold px-1.5 py-0.5 rounded-full">{unread}</span>}
        </button>
      )}

      {/* Floating button */}
      {!open && (
        <button
          onClick={() => { setOpen(true); setMinimized(false); }}
          className="w-14 h-14 rounded-full bg-primary text-primary-foreground shadow-lg  flex items-center justify-center hover:scale-105 transition-transform relative"
          data-testid="button-open-chat"
        >
          <MessageCircle className="w-6 h-6" />
          {unread > 0 && (
            <span className="absolute -top-1 -right-1 w-5 h-5 bg-destructive text-white text-micro font-bold rounded-full flex items-center justify-center">
              {unread > 9 ? "9+" : unread}
            </span>
          )}
        </button>
      )}
    </div>
  );
}
