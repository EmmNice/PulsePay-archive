import { useState, useRef, useEffect } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Send, Loader2, TrendingUp, TrendingDown, ArrowUpRight } from "lucide-react";
import { FinMark } from "@/components/brand/AssistMark";
import { cn } from "@/lib/utils";
import { formatNaira } from "@/lib/format";
import { useAuth } from "@/hooks/use-auth";

interface Message {
  role: "user" | "assistant";
  text: string;
  ts: number;
  /**
   * True when the reply came from the degradation path — the model was
   * unreachable and the figures were computed by PulsePay directly. The customer
   * should be able to tell that apart from a normal answer, and previously the
   * server sent this flag and the UI ignored it.
   */
  degraded?: boolean;
  /** Set when this reply opened a support case. */
  escalatedTicketReference?: string | null;
}

interface MoneySummaryData {
  moneyIn: number;
  moneyOut: number;
  net: number;
  periodLabel: string;
  dailyAverage: number;
  periodComparison: { changePercent: number; direction: string };
}

/*
 * Openers, grouped by what they ask of the data.
 *
 * Two of the previous five ("this week", "last month") asked for exactly what the
 * prompt could not answer, because Fin had no clock and only a rolling 30-day
 * window. Both are now genuinely answerable — the periods are pre-computed in
 * Lagos time and the window reaches back through all of last month — so they stay,
 * and the rest are chosen to be answerable from the same context.
 */
const SUGGESTED_PROMPTS = [
  "How much did I spend this week?",
  "Am I spending more than last month?",
  "What are my top spending categories?",
  "Where is my money actually going?",
  "What was my largest transaction?",
  "How can I save more next month?",
];

/** Follow-ups offered once a conversation is under way. */
const FOLLOW_UP_PROMPTS = [
  "Break that down by category",
  "How does that compare to last month?",
  "What should I cut first?",
];

function timeOfDay(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-NG", { hour: "2-digit", minute: "2-digit" });
}

export default function MoneyAI() {
  const { user } = useAuth();
  const { data: walletData } = useWallet();
  const balance = Number((walletData as any)?.balance ?? 0);

  const { data: summaryData } = useQuery<MoneySummaryData>({
    queryKey: ["/api/money/summary?period=this-month"],
    enabled: !!user,
  });

  /*
   * The thread is loaded from the server, not held only in React state.
   *
   * It used to live in component state and nowhere else, so leaving the screen,
   * refreshing, or opening the app on another device wiped it — and the turns were
   * never sent back either, so Fin answered every question with no memory of the
   * one before it.
   */
  const { data: saved, isLoading: threadLoading } = useQuery<{
    turns: { role: "user" | "assistant"; text: string; createdAt: string; degraded?: boolean }[];
    escalatedTicketReference: string | null;
  }>({
    queryKey: ["/api/ai/fin/conversation"],
    enabled: !!user,
  });

  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  /*
   * Hydrate from the server exactly once per load.
   *
   * Guarded on an empty local thread so a reply that arrived while the query was
   * still in flight is not overwritten by a snapshot taken before it.
   */
  const hydrated = useRef(false);
  useEffect(() => {
    if (hydrated.current || !saved?.turns) return;
    hydrated.current = true;
    if (!saved.turns.length) return;
    setMessages(
      saved.turns.map((t) => ({
        role: t.role,
        text: t.text,
        ts: new Date(t.createdAt).getTime(),
        degraded: t.degraded,
      })),
    );
  }, [saved]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  const sendMessage = async (text: string) => {
    if (!text.trim() || loading) return;
    setInput("");

    const userMsg: Message = { role: "user", text: text.trim(), ts: Date.now() };
    setMessages((prev) => [...prev, userMsg]);
    setLoading(true);

    try {
      /*
       * No history in the request.
       *
       * The server reads the thread from its own record, which is both simpler and
       * safer: a client cannot fabricate a history to steer the answer, and the same
       * conversation is available on another device.
       */
      const res = await apiRequest("POST", "/api/ai/money-chat", { message: text.trim() });
      const data = await res.json();
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          text: data.reply ?? "Sorry, I couldn't respond right now.",
          ts: Date.now(),
          // Surfaced in the bubble: the server distinguishes "the model was
          // unreachable, here are your real figures" from a normal answer, and the
          // customer should be able to tell which one they are reading.
          degraded: Boolean(data.degraded),
          escalatedTicketReference: data.escalatedTicketReference ?? null,
        },
      ]);
      // The server appended both turns; keep the cached thread in step so a
      // remount does not show a stale conversation.
      queryClient.invalidateQueries({ queryKey: ["/api/ai/fin/conversation"] });
    } catch {
      setMessages((prev) => [
        ...prev,
        { role: "assistant", text: "I'm having trouble connecting. Please try again.", ts: Date.now(), degraded: true },
      ]);
    } finally {
      setLoading(false);
    }
  };

  /** Copy one of Fin's answers. Figures are the thing people want to keep. */
  const copyReply = async (text: string, index: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIndex(index);
      window.setTimeout(() => setCopiedIndex((c) => (c === index ? null : c)), 1600);
    } catch {
      /* clipboard blocked — nothing useful to say about it */
    }
  };

  /** Close the current thread server-side and clear the view. */
  const newConversation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/ai/fin/conversation/new", {}).then((r) => r.json()),
    onSuccess: () => {
      setMessages([]);
      setInput("");
      hydrated.current = true; // nothing to hydrate; do not re-pull the old thread
      queryClient.invalidateQueries({ queryKey: ["/api/ai/fin/conversation"] });
      inputRef.current?.focus();
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    sendMessage(input);
  };

  const handleKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage(input);
    }
  };

  /** Render text with markdown-like formatting: bold, bullet points, line breaks */
  const renderText = (text: string) => {
    return text.split("\n").map((line, i) => {
      const trimmed = line.trim();
      // Bullet point lines
      const isBullet = trimmed.startsWith("- ") || trimmed.startsWith("* ") || /^\d+\.\s/.test(trimmed);
      const content = isBullet
        ? trimmed.replace(/^[-*]\s|^\d+\.\s/, "")
        : line;

      // Process bold markers
      const parts = content.split(/\*\*(.+?)\*\*/g);
      const rendered = parts.map((part, j) =>
        j % 2 === 1 ? <strong key={j}>{part}</strong> : part,
      );

      if (isBullet) {
        return (
          <span key={i} className="flex gap-2 py-0.5">
            <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-50" />
            <span>{rendered}</span>
          </span>
        );
      }

      return (
        <span key={i} className="block">
          {rendered}
        </span>
      );
    });
  };

  const showWelcome = messages.length === 0;

  return (
    /*
     * No page title beside the back arrow.
     *
     * The word "Fin" appeared twice within 80px of itself — once in the nav bar and
     * again in the header card immediately below it. The nav keeps the back arrow
     * and the bell; the identity lives in the header where the description and the
     * figures give it context.
     */
    <Layout>
      <div className="flex flex-col h-[calc(100vh-8rem)] max-h-[calc(100vh-8rem)]">
        {/*
          * Fixed header, directly beneath the nav bar.
          *
          * `shrink-0` keeps it off the scroll: the balance and the period spend are
          * the frame for everything Fin says, so they should not scroll away the
          * moment a conversation gets going.
          */}
        <div className="shrink-0 border-b border-border/50 px-4 pt-3 pb-3">
          <div className="flex items-center gap-3 mb-3">
            <div className="w-10 h-10 rounded-2xl bg-primary/10 flex items-center justify-center">
              <FinMark className="w-5 h-5 text-primary" />
            </div>
            <div className="min-w-0 flex-1">
              <h1 className="text-lg font-bold text-foreground">Fin</h1>
              <p className="text-xs text-muted-foreground">PulsePay's financial assistant</p>
            </div>
            {/*
              * New Conversation.
              *
              * Only offered once there is something to clear. It closes the thread
              * server-side rather than deleting it — a customer who escalates
              * tomorrow may need what they said today.
              */}
            {messages.length > 0 && (
              <button
                type="button"
                onClick={() => newConversation.mutate()}
                disabled={newConversation.isPending}
                className="shrink-0 min-h-[36px] rounded-xl border border-border/60 px-3 text-xs font-semibold text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground disabled:opacity-50"
                data-testid="button-new-conversation"
              >
                {newConversation.isPending ? "…" : "New"}
              </button>
            )}
          </div>

          {/* Financial Summary Card */}
          <div className="rounded-2xl bg-primary-surface border border-primary/10 p-3.5">
            <div className="grid grid-cols-3 gap-3">
              {/* Balance */}
              <div>
                <p className="text-micro uppercase tracking-wider text-muted-foreground">Balance</p>
                <p className="text-sm font-bold text-foreground mt-0.5">{formatNaira(balance)}</p>
              </div>
              {/* This month spent */}
              <div>
                <p className="text-micro uppercase tracking-wider text-muted-foreground">Spent</p>
                <p className="text-sm font-bold text-foreground mt-0.5">
                  {summaryData ? formatNaira(summaryData.moneyOut) : "--"}
                </p>
              </div>
              {/* Change indicator */}
              <div>
                <p className="text-micro uppercase tracking-wider text-muted-foreground">Trend</p>
                {summaryData?.periodComparison ? (
                  <div className="flex items-center gap-1 mt-0.5">
                    {summaryData.periodComparison.direction === "up" ? (
                      <TrendingUp className="h-3 w-3 text-warning" />
                    ) : summaryData.periodComparison.direction === "down" ? (
                      <TrendingDown className="h-3 w-3 text-success" />
                    ) : (
                      <ArrowUpRight className="h-3 w-3 text-muted-foreground" />
                    )}
                    <span
                      className={cn(
                        "text-sm font-bold",
                        summaryData.periodComparison.direction === "up"
                          ? "text-warning"
                          : summaryData.periodComparison.direction === "down"
                            ? "text-success"
                            : "text-muted-foreground",
                      )}
                    >
                      {summaryData.periodComparison.changePercent > 0 ? "+" : ""}
                      {summaryData.periodComparison.changePercent}%
                    </span>
                  </div>
                ) : (
                  <p className="text-sm font-bold text-muted-foreground mt-0.5">--</p>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Messages area */}
        <div className="flex-1 overflow-y-auto px-4 py-2">
          {showWelcome && (
            <div className="flex flex-col items-center justify-center h-full gap-4">
              <div className="w-16 h-16 rounded-3xl bg-primary/10 flex items-center justify-center">
                <FinMark className="w-8 h-8 text-primary" />
              </div>
              <div className="text-center">
                <h2 className="text-base font-bold text-foreground mb-1">Ask about your finances</h2>
                <p className="text-sm text-muted-foreground">
                  I can analyze your spending, track income, and provide insights based on your real transaction data.
                </p>
              </div>

              {/* Suggested prompts */}
              {/*
                * Openers as full-width rows rather than a wrapped pill cloud.
                * On a phone a 6-item wrap becomes an unreadable block; rows are
                * scannable, have a real touch target, and read as suggestions
                * rather than as tags.
                */}
              <div className="w-full max-w-sm space-y-2 mt-1">
                {SUGGESTED_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    onClick={() => sendMessage(prompt)}
                    className="w-full min-h-[44px] flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-2xl bg-card border border-border/60 text-left text-sm font-medium text-foreground hover:border-primary/40 hover:bg-primary-surface/40 active:scale-[0.99] transition-all"
                  >
                    <span>{prompt}</span>
                    <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  </button>
                ))}
              </div>
            </div>
          )}

          {!showWelcome && (
            <div className="space-y-3">
              {messages.map((msg, i) => (
                <div
                  key={i}
                  className={cn(
                    "flex gap-2 max-w-[90%] animate-in fade-in slide-in-from-bottom-1 duration-300",
                    msg.role === "user" ? "ml-auto flex-row-reverse" : "",
                  )}
                >
                  {msg.role === "assistant" && (
                    <div className="w-7 h-7 rounded-full bg-primary/10 flex items-center justify-center shrink-0 mt-0.5">
                      <FinMark className="w-3.5 h-3.5 text-primary" />
                    </div>
                  )}
                  <div className={cn("min-w-0", msg.role === "user" ? "items-end" : "")}>
                    <div
                      className={cn(
                        "px-3.5 py-2.5 rounded-2xl text-sm leading-relaxed shadow-sm",
                        msg.role === "user"
                          ? "bg-primary-fill text-primary-foreground rounded-tr-sm"
                          : "bg-card text-foreground rounded-tl-sm border border-border/60",
                      )}
                    >
                      {renderText(msg.text)}
                    </div>
                    {/*
                      * A footer line per message: the time, and — for Fin's own
                      * replies — a copy action and an honest marker when the answer
                      * came from the degradation path rather than the model.
                      */}
                    <div
                      className={cn(
                        "mt-1 flex items-center gap-2 px-1",
                        msg.role === "user" ? "justify-end" : "justify-start",
                      )}
                    >
                      <span className="text-micro text-muted-foreground/70">{timeOfDay(msg.ts)}</span>
                      {msg.role === "assistant" && (
                        <>
                          <button
                            type="button"
                            onClick={() => copyReply(msg.text, i)}
                            className="text-micro text-muted-foreground/70 hover:text-foreground transition-colors"
                            aria-label="Copy Fin's reply"
                          >
                            {copiedIndex === i ? "Copied" : "Copy"}
                          </button>
                          {msg.degraded && (
                            <span className="text-micro text-warning">
                              figures from your records
                            </span>
                          )}
                          {/*
                            * When Fin escalated, name the case reference.
                            *
                            * Fin says a review has been opened; without the
                            * reference the customer has nothing to quote and no way
                            * to check it, which makes the reassurance hollow.
                            */}
                          {msg.escalatedTicketReference && (
                            <span className="text-micro font-semibold text-primary">
                              case {msg.escalatedTicketReference}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ))}

              {/*
                * Thinking state.
                *
                * Named rather than three anonymous dots: Fin takes a few seconds
                * because it is reading the customer's ledger, and saying so is the
                * difference between a considered answer and an app that has hung.
                */}
              {loading && (
                <div className="flex gap-2 animate-in fade-in duration-200">
                  <div className="w-7 h-7 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
                    <FinMark className="w-3.5 h-3.5 text-primary animate-pulse" />
                  </div>
                  <div className="bg-card border border-border/60 rounded-2xl rounded-tl-sm px-3.5 py-2.5 flex items-center gap-2">
                    <span className="flex items-center gap-1">
                      <span className="w-1.5 h-1.5 bg-primary/70 rounded-full animate-bounce [animation-delay:0ms]" />
                      <span className="w-1.5 h-1.5 bg-primary/70 rounded-full animate-bounce [animation-delay:150ms]" />
                      <span className="w-1.5 h-1.5 bg-primary/70 rounded-full animate-bounce [animation-delay:300ms]" />
                    </span>
                    <span className="text-xs text-muted-foreground">Reading your transactions…</span>
                  </div>
                </div>
              )}
              <div ref={bottomRef} />
            </div>
          )}
        </div>

        {/* Input area */}
        <div className="shrink-0 px-4 py-3 border-t border-border/50">
          {/*
            * No quick-reply chips above the composer.
            *
            * Three suggestions sat between the last answer and the input, pushing the
            * conversation up and competing with the thing the customer came to do,
            * which is type. The openers on the empty state are enough: they exist to
            * get a first question out of someone who does not know what to ask, and
            * once a thread is running that job is done.
            */}
          <form onSubmit={handleSubmit} className="flex gap-2">
            <input
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKey}
              placeholder="Ask about your finances..."
              className="flex-1 px-4 py-2.5 rounded-xl border border-border/60 bg-card text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary transition-all"
              disabled={loading}
            />
            <button
              type="submit"
              disabled={!input.trim() || loading}
              className="w-10 h-10 rounded-xl bg-primary-fill text-primary-foreground flex items-center justify-center shrink-0 hover:opacity-90 active:scale-[0.95] transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            </button>
          </form>
        </div>
      </div>
    </Layout>
  );
}
