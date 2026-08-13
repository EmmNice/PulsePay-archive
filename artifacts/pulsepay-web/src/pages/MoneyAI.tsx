import { useState, useRef, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Layout } from "@/components/Layout";
import { useWallet } from "@/hooks/use-wallet";
import { apiRequest } from "@/lib/queryClient";
import { Brain, Send, Loader2, Sparkles, TrendingUp, TrendingDown, ArrowUpRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatNaira } from "@/lib/format";
import { useAuth } from "@/hooks/use-auth";

interface Message {
  role: "user" | "assistant";
  text: string;
  ts: number;
}

interface MoneySummaryData {
  moneyIn: number;
  moneyOut: number;
  net: number;
  periodLabel: string;
  dailyAverage: number;
  periodComparison: { changePercent: number; direction: string };
}

const SUGGESTED_PROMPTS = [
  "How much did I spend this week?",
  "What are my top spending categories?",
  "Am I spending more than last month?",
  "Show my income vs expenses",
  "Any unusual spending?",
];

export default function MoneyAI() {
  const { user } = useAuth();
  const { data: walletData } = useWallet();
  const balance = Number((walletData as any)?.balance ?? 0);

  const { data: summaryData } = useQuery<MoneySummaryData>({
    queryKey: ["/api/money/summary?period=this-month"],
    enabled: !!user,
  });

  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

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
      const res = await apiRequest("POST", "/api/ai/money-chat", { message: text.trim() });
      const data = await res.json();
      setMessages((prev) => [
        ...prev,
        { role: "assistant", text: data.reply ?? "Sorry, I couldn't respond right now.", ts: Date.now() },
      ]);
    } catch {
      setMessages((prev) => [
        ...prev,
        { role: "assistant", text: "I'm having trouble connecting. Please try again.", ts: Date.now() },
      ]);
    } finally {
      setLoading(false);
    }
  };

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
    <Layout title="Money AI">
      <div className="flex flex-col h-[calc(100vh-8rem)] max-h-[calc(100vh-8rem)]">
        {/* Header */}
        <div className="shrink-0 px-4 pt-4 pb-3">
          <div className="flex items-center gap-3 mb-3">
            <div className="w-10 h-10 rounded-2xl bg-primary/10 flex items-center justify-center">
              <Brain className="w-5 h-5 text-primary" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-foreground">Money AI</h1>
              <p className="text-xs text-muted-foreground">Your personal financial intelligence</p>
            </div>
          </div>

          {/* Financial Summary Card */}
          <div className="rounded-2xl bg-gradient-to-br from-primary/8 via-primary/4 to-transparent border border-primary/10 p-3.5">
            <div className="grid grid-cols-3 gap-3">
              {/* Balance */}
              <div>
                <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Balance</p>
                <p className="text-sm font-bold text-foreground mt-0.5">{formatNaira(balance)}</p>
              </div>
              {/* This month spent */}
              <div>
                <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Spent</p>
                <p className="text-sm font-bold text-foreground mt-0.5">
                  {summaryData ? formatNaira(summaryData.moneyOut) : "--"}
                </p>
              </div>
              {/* Change indicator */}
              <div>
                <p className="text-[10px] uppercase tracking-wider text-muted-foreground">Trend</p>
                {summaryData?.periodComparison ? (
                  <div className="flex items-center gap-1 mt-0.5">
                    {summaryData.periodComparison.direction === "up" ? (
                      <TrendingUp className="h-3 w-3 text-red-500" />
                    ) : summaryData.periodComparison.direction === "down" ? (
                      <TrendingDown className="h-3 w-3 text-green-500" />
                    ) : (
                      <ArrowUpRight className="h-3 w-3 text-muted-foreground" />
                    )}
                    <span
                      className={cn(
                        "text-sm font-bold",
                        summaryData.periodComparison.direction === "up"
                          ? "text-red-500"
                          : summaryData.periodComparison.direction === "down"
                            ? "text-green-500"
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
                <Brain className="w-8 h-8 text-primary" />
              </div>
              <div className="text-center">
                <h2 className="text-base font-bold text-foreground mb-1">Ask about your finances</h2>
                <p className="text-sm text-muted-foreground">
                  I can analyze your spending, track income, and provide insights based on your real transaction data.
                </p>
              </div>

              {/* Suggested prompts */}
              <div className="flex flex-wrap gap-2 justify-center mt-2 max-w-sm">
                {SUGGESTED_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    onClick={() => sendMessage(prompt)}
                    className="px-3 py-1.5 rounded-xl bg-muted text-xs text-foreground font-medium hover:bg-muted/80 active:scale-[0.97] transition-all border border-border/50"
                  >
                    {prompt}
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
                    "flex gap-2 max-w-[88%]",
                    msg.role === "user" ? "ml-auto flex-row-reverse" : "",
                  )}
                >
                  {msg.role === "assistant" && (
                    <div className="w-7 h-7 rounded-full bg-primary/10 flex items-center justify-center shrink-0 mt-0.5">
                      <Brain className="w-3.5 h-3.5 text-primary" />
                    </div>
                  )}
                  <div
                    className={cn(
                      "px-3 py-2 rounded-2xl text-sm leading-relaxed",
                      msg.role === "user"
                        ? "bg-primary text-primary-foreground rounded-tr-sm"
                        : "bg-muted text-foreground rounded-tl-sm",
                    )}
                  >
                    {renderText(msg.text)}
                  </div>
                </div>
              ))}

              {/* Typing indicator with bouncing dots */}
              {loading && (
                <div className="flex gap-2">
                  <div className="w-7 h-7 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
                    <Brain className="w-3.5 h-3.5 text-primary" />
                  </div>
                  <div className="bg-muted rounded-2xl rounded-tl-sm px-4 py-3 flex items-center gap-1.5">
                    <span className="w-2 h-2 bg-muted-foreground/60 rounded-full animate-bounce [animation-delay:0ms]" />
                    <span className="w-2 h-2 bg-muted-foreground/60 rounded-full animate-bounce [animation-delay:150ms]" />
                    <span className="w-2 h-2 bg-muted-foreground/60 rounded-full animate-bounce [animation-delay:300ms]" />
                  </div>
                </div>
              )}
              <div ref={bottomRef} />
            </div>
          )}
        </div>

        {/* Input area */}
        <div className="shrink-0 px-4 py-3 border-t border-border/50">
          {!showWelcome && (
            <div className="flex flex-wrap gap-1.5 mb-2">
              {SUGGESTED_PROMPTS.slice(0, 3).map((prompt) => (
                <button
                  key={prompt}
                  onClick={() => sendMessage(prompt)}
                  disabled={loading}
                  className="px-2.5 py-1 rounded-lg bg-muted/60 text-xs text-muted-foreground hover:bg-muted active:scale-[0.97] transition-all"
                >
                  {prompt}
                </button>
              ))}
            </div>
          )}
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
              className="w-10 h-10 rounded-xl bg-primary text-primary-foreground flex items-center justify-center shrink-0 hover:opacity-90 active:scale-[0.95] transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            </button>
          </form>
        </div>
      </div>
    </Layout>
  );
}
