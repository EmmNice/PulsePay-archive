import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Loader2, Send } from "lucide-react";

import { PulseAssistMark } from "@/components/brand/AssistMark";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiRequest } from "@/lib/queryClient";
import { cn } from "@/lib/utils";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  ticketReference?: string | null;
}

/**
 * Inline PulseAssist chat on the support page.
 *
 * Lets the customer ask a question before filing a formal case. If the AI
 * determines it cannot help, it creates a ticket and hands over to a human.
 */
export function SupportChat() {
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "welcome",
      role: "assistant",
      text: "Hi! You're chatting with PulsePay Support. Ask me anything about PulsePay and I'll do my best to help. If I can't resolve it, I'll create a support case for you.",
    },
  ]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Check if AI is available
  const { data: aiStatus } = useQuery<{
    available: boolean;
    configured: boolean;
  }>({
    queryKey: ["/api/ai/status"],
    queryFn: async () => {
      const res = await fetch("/api/ai/status");
      return res.json();
    },
    staleTime: 60_000,
  });

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages]);

  const send = useCallback(async () => {
    const text = input.trim();
    if (!text || sending) return;

    const userMsg: ChatMessage = { id: `u-${Date.now()}`, role: "user", text };
    setMessages((prev) => [...prev, userMsg]);
    setInput("");
    setSending(true);

    try {
      // Build history from previous messages (excluding welcome)
      const history = messages
        .filter((m) => m.id !== "welcome")
        .map((m) => ({ role: m.role, text: m.text }));

      const res = await apiRequest("POST", "/api/support/chat", { message: text, history });
      const data = (await res.json()) as {
        reply: string;
        handover: boolean;
        ticketReference?: string | null;
      };

      const assistantMsg: ChatMessage = {
        id: `a-${Date.now()}`,
        role: "assistant",
        text: data.handover
          ? `${data.reply}\n\nI've created a support case for you so our team can help directly.`
          : data.reply,
        ticketReference: data.ticketReference ?? null,
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          text: "Sorry, I'm having trouble right now. Please try again or report an issue below.",
        },
      ]);
    } finally {
      setSending(false);
    }
  }, [input, sending, messages]);

  // Don't render if AI is not configured
  if (aiStatus && !aiStatus.configured) return null;

  return (
    <Card className="flex flex-col overflow-hidden" data-testid="support-chat">
      {/* Header */}
      <div className="flex items-center gap-2.5 border-b border-border/60 px-card py-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-surface">
          <PulseAssistMark size={16} className="text-primary" />
        </div>
        <div className="min-w-0">
          {/*
            Named, not described. This said "Chat with support", which is a label for a feature
            rather than the name of who is answering — and it was the one place in the web UI
            that did not call the assistant by its name while its own greeting says "You're
            chatting with PulsePay Support". Mobile already titles the screen this way.

            PulseAssist stays credited exactly once per surface, on the page heading above.
          */}
          <p className="text-sm font-semibold text-foreground">PulsePay Support</p>
          <p className="text-micro text-muted-foreground">Get instant answers or escalate to our team</p>
        </div>
      </div>

      {/* Messages */}
      <div
        ref={scrollRef}
        className="flex max-h-[320px] min-h-[180px] flex-col gap-3 overflow-y-auto px-card py-3"
      >
        {messages.map((msg) => (
          <div
            key={msg.id}
            className={cn("flex gap-2", msg.role === "user" ? "justify-end" : "justify-start")}
          >
            {msg.role === "assistant" && (
              <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary-surface">
                <PulseAssistMark size={12} className="text-primary" />
              </div>
            )}
            <div
              className={cn(
                "max-w-[80%] rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed",
                msg.role === "user"
                  ? "rounded-br-md bg-primary-fill text-primary-foreground"
                  : "rounded-bl-md border border-card-border bg-raised text-raised-foreground shadow-e1",
              )}
            >
              <p className="whitespace-pre-wrap">{msg.text}</p>
              {msg.ticketReference && (
                <Link href={`/support/tickets/${msg.ticketReference}`}>
                  <span className="mt-2 inline-block text-xs font-semibold text-primary underline underline-offset-2">
                    View case {msg.ticketReference} →
                  </span>
                </Link>
              )}
            </div>
          </div>
        ))}
        {sending && (
          <div className="flex items-center gap-2">
            <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary-surface">
              <PulseAssistMark size={12} className="text-primary" />
            </div>
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          </div>
        )}
      </div>

      {/* Input */}
      <div className="flex items-center gap-2 border-t border-border/60 px-card py-3">
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          placeholder="Type your question..."
          className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          disabled={sending}
          data-testid="support-chat-input"
        />
        <Button
          size="icon"
          className="h-9 w-9 shrink-0"
          onClick={send}
          disabled={!input.trim() || sending}
          data-testid="support-chat-send"
        >
          <Send className="h-4 w-4" />
        </Button>
      </div>
    </Card>
  );
}
