import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUpRight,
  ChevronLeft,
  History,
  Loader2,
  Send,
} from "lucide-react";

import { Layout } from "@/components/Layout";
import { FinMark } from "@/components/brand/AssistMark";
import { FinHistorySheet, type FinConversationSummary } from "@/features/fin/FinHistorySheet";
import { FinMessage, type FinMessageModel } from "@/features/fin/FinMessage";
import { queryKeyForAction, type FinAction } from "@/features/fin/FinActions";
import {
  isRenderableFinDestination,
  type FinDestination,
} from "@/features/fin/finDestinations";
import { trendPresentation, type PeriodComparison } from "@/features/fin/finTrend";
import { useAuth } from "@/hooks/use-auth";
import { useWallet } from "@/hooks/use-wallet";
import { formatNaira } from "@/lib/format";
import { apiRequest, ApiError, queryClient } from "@/lib/queryClient";
import { cn } from "@/lib/utils";

import { copyText } from "@/lib/clipboard";
interface MoneySummaryData {
  moneyIn: number;
  moneyOut: number;
  net: number;
  periodLabel: string;
  transactionCount?: number;
  dailyAverage?: number;
  periodComparison?: PeriodComparison;
}

interface SavedTurn {
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  degraded?: boolean;
}

interface SavedConversation {
  id: number | null;
  title: string | null;
  turns: SavedTurn[];
}

const OPENER_GROUPS: Array<{ title: string; prompts: string[] }> = [
  {
    title: "Understand",
    prompts: ["Where is my money going?", "Who did I send money to this month?"],
  },
  {
    title: "Plan",
    prompts: ["Help me save ₦500,000", "What bills do I have coming up?"],
  },
  {
    title: "Decide",
    prompts: ["Can I afford ₦100,000 right now?", "What should I cut back on?"],
  },
  {
    title: "Track",
    prompts: ["How am I doing this month?", "Give me a financial health check"],
  },
  {
    title: "Find",
    prompts: ["Help me find a payment I made", "What happened to my failed payment?"],
  },
];

const AT_BOTTOM_THRESHOLD_PX = 96;

function finFailureReply(err: unknown): string {
  if (err instanceof ApiError) {
    const serverReply = err.data?.reply;
    if (typeof serverReply === "string" && serverReply.trim()) return serverReply;
    if (err.status === 429) return "I’m receiving too many questions right now. Please wait a minute and ask again.";
    if (err.status === 401 || err.status === 403) {
      return "Your session needs to be refreshed before I can read your account. Please sign in again.";
    }
  }
  if (err instanceof Error && (err.name === "AbortError" || /aborted|timeout/i.test(err.message))) {
    return "I took too long to read your account this time. Please try again—your money and account were not changed.";
  }
  return "I couldn’t reach your account data right now. Please check your connection and try again.";
}

function SummaryCell({
  label,
  value,
  divided,
  tone,
  icon,
}: {
  label: string;
  value: string;
  divided?: boolean;
  tone?: "warning" | "success";
  icon?: React.ReactNode;
}) {
  return (
    <div className={cn("min-w-0", divided && "border-l border-border/60 pl-2")}>
      <p className="truncate text-micro uppercase tracking-wider text-muted-foreground">{label}</p>
      <p
        className={cn(
          "mt-0.5 flex items-center gap-0.5 whitespace-nowrap text-label font-bold tabular-nums tracking-tight",
          tone === "warning"
            ? "text-warning"
            : tone === "success"
              ? "text-success"
              : "text-foreground",
        )}
      >
        {icon}
        {value}
      </p>
    </div>
  );
}

export default function MoneyAI() {
  const { user } = useAuth();
  const { data: walletData } = useWallet();
  const balance = Number((walletData as any)?.balance ?? 0);

  const { data: summaryData } = useQuery<MoneySummaryData>({
    queryKey: ["/api/money/summary?period=this-month"],
    enabled: !!user,
  });

  const { data: saved, isLoading: threadLoading } = useQuery<SavedConversation>({
    queryKey: ["/api/ai/fin/conversation"],
    enabled: !!user,
  });

  const [historyOpen, setHistoryOpen] = useState(false);
  const { data: historyData, isLoading: historyLoading } = useQuery<{
    conversations: FinConversationSummary[];
  }>({
    queryKey: ["/api/ai/fin/conversations"],
    enabled: !!user && historyOpen,
  });

  const [messages, setMessages] = useState<FinMessageModel[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [activeId, setActiveId] = useState<number | null>(null);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const hydrated = useRef(false);

  const toModel = (turns: SavedTurn[]): FinMessageModel[] =>
    turns.map((t) => ({
      role: t.role,
      text: t.text,
      ts: new Date(t.createdAt).getTime(),
      degraded: t.degraded,
    }));

  useEffect(() => {
    if (hydrated.current || !saved) return;
    hydrated.current = true;
    setActiveId(saved.id ?? null);
    if (saved.turns?.length) setMessages(toModel(saved.turns));
  }, [saved]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    bottomRef.current?.scrollIntoView({ behavior, block: "end" });
  }, []);

  useEffect(() => {
    if (atBottom) scrollToBottom(messages.length <= 1 ? "auto" : "smooth");
  }, [messages, sending, atBottom, scrollToBottom]);

  const handleScroll = () => {
    const el = scrollerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setAtBottom(distance < AT_BOTTOM_THRESHOLD_PX);
  };

  const resizeComposer = () => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  };

  useEffect(resizeComposer, [input]);

  const sendMessage = async (text: string) => {
    const body = text.trim();
    if (!body || sending) return;

    setInput("");
    setAtBottom(true);
    const optimistic: FinMessageModel = { role: "user", text: body, ts: Date.now(), sending: true };
    setMessages((prev) => [...prev, optimistic]);
    setSending(true);

    try {
      const res = await apiRequest("POST", "/api/ai/money-chat", { message: body });
      const data = await res.json();

      setMessages((prev) => [
        ...prev.map((m) => (m === optimistic ? { ...m, sending: false } : m)),
        {
          role: "assistant",
          text: data.reply ?? "I could not answer that just now. Please try again.",
          ts: Date.now(),
          degraded: Boolean(data.degraded),
          actions: Array.isArray(data.actions) ? (data.actions as FinAction[]) : undefined,
          // Filtered here rather than at render, so an id this build cannot open never becomes a row
          // that does nothing when clicked.
          destinations: Array.isArray(data.destinations)
            ? (data.destinations as FinDestination[]).filter(isRenderableFinDestination)
            : undefined,
        },
      ]);
      queryClient.invalidateQueries({ queryKey: ["/api/ai/fin/conversation"] });
      queryClient.invalidateQueries({ queryKey: ["/api/ai/fin/conversations"] });
    } catch (err) {
      setMessages((prev) => [
        ...prev.map((m) => (m === optimistic ? { ...m, sending: false } : m)),
        { role: "assistant", text: finFailureReply(err), ts: Date.now() },
      ]);
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  const newChat = useMutation({
    mutationFn: () => apiRequest("POST", "/api/ai/fin/conversation/new", {}).then((r) => r.json()),
    onSuccess: () => {
      setMessages([]);
      setInput("");
      setActiveId(null);
      setAtBottom(true);
      hydrated.current = true;
      queryClient.invalidateQueries({ queryKey: ["/api/ai/fin/conversation"] });
      queryClient.invalidateQueries({ queryKey: ["/api/ai/fin/conversations"] });
      setHistoryOpen(false);
      inputRef.current?.focus();
    },
  });

  const openConversation = useMutation({
    mutationFn: (id: number) =>
      apiRequest("POST", `/api/ai/fin/conversation/${id}/open`, {}).then(
        (r) => r.json() as Promise<SavedConversation>,
      ),
    onSuccess: (conversation) => {
      setActiveId(conversation.id ?? null);
      setMessages(toModel(conversation.turns ?? []));
      setAtBottom(true);
      hydrated.current = true;
      queryClient.invalidateQueries({ queryKey: ["/api/ai/fin/conversation"] });
      queryClient.invalidateQueries({ queryKey: ["/api/ai/fin/conversations"] });
      setHistoryOpen(false);
    },
  });

  const confirmAction = async (messageIndex: number, actionIndex: number) => {
    const action = messages[messageIndex]?.actions?.[actionIndex];
    if (!action || action.status === "running" || action.status === "done") return;

    const patch = (next: Partial<FinAction>) =>
      setMessages((prev) =>
        prev.map((m, mi) =>
          mi !== messageIndex || !m.actions
            ? m
            : {
                ...m,
                actions: m.actions.map((a, ai) => (ai === actionIndex ? { ...a, ...next } : a)),
              },
        ),
      );

    patch({ status: "running", error: undefined });

    try {
      const result: any = await apiRequest(action.method, action.endpoint, action.body);

      /*
       * "Done" requires the server to have SAID it is done — `success: true`, or `alreadyExecuted`
       * for a replayed tap. A request that merely resolved is not a confirmation, and marking the
       * button done on one tells a customer their money is arranged when it may not be.
       */
      const confirmed = result?.success === true || result?.alreadyExecuted === true;
      if (!confirmed) {
        patch({
          status: "failed",
          error:
            typeof result?.message === "string"
              ? result.message
              : "That did not go through. Please try again.",
        });
        return;
      }

      patch({
        status: "done",
        error: undefined,
        /*
         * Where to go next, when the server offered somewhere.
         *
         * A Vault Fin opens is empty and unscheduled: the money going in automatically needs the
         * transaction PIN and belongs to the Vault screen. The card grows a link there rather than the
         * customer being told to go and find it.
         */
        destination:
          result?.destination && isRenderableFinDestination(result.destination)
            ? (result.destination as FinDestination)
            : undefined,
      });

      const key = queryKeyForAction(action.endpoint);
      if (key) queryClient.invalidateQueries({ queryKey: [key] });
    } catch (e: any) {
      patch({
        status: "failed",
        error:
          e?.status === 429
            ? "Too many requests just now. Wait a moment and try again."
            : (e?.message as string | undefined) || "That did not save. Please try again.",
      });
    }
  };

  const copyReply = async (text: string, index: number) => {
    try {
      await copyText(text);
      setCopiedIndex(index);
      window.setTimeout(() => setCopiedIndex((c) => (c === index ? null : c)), 1600);
    } catch {
    }
  };

  const trend = trendPresentation(summaryData?.periodComparison);
  const showWelcome = messages.length === 0 && !threadLoading;
  const busy = newChat.isPending || openConversation.isPending;

  const conversations = useMemo(() => historyData?.conversations ?? [], [historyData]);

  return (
    <Layout fill ownHeader>
      {}
      <div className="shrink-0 border-b border-border/60 bg-background px-4 pb-2.5 pt-[max(0.625rem,env(safe-area-inset-top))]">
        <div className="mx-auto flex max-w-lg items-center gap-1.5">
          <button
            type="button"
            onClick={() => window.history.back()}
            className="-ml-2 flex h-tap w-tap shrink-0 items-center justify-center rounded-xl text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Go back"
            data-testid="button-back"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-primary-surface">
            <FinMark className="h-[18px] w-[18px] text-primary" size={18} />
          </div>
          <div className="min-w-0 flex-1 pl-1.5">
            <h1 className="truncate text-sm font-bold leading-tight text-foreground">Fin</h1>
            {}
            <p className="truncate text-micro text-muted-foreground">Your financial assistant</p>
          </div>
          <button
            type="button"
            onClick={() => setHistoryOpen(true)}
            className="-mr-1 flex h-tap w-tap shrink-0 items-center justify-center rounded-xl border border-border/60 transition-colors hover:border-primary/40 hover:bg-primary-surface/40"
            aria-label="Conversation history"
            data-testid="button-fin-history"
          >
            <History className="h-4 w-4 text-muted-foreground" />
          </button>
        </div>

        {}
        <div className="mx-auto mt-2.5 grid max-w-lg grid-cols-3 rounded-2xl border border-border/60 bg-card px-2.5 py-2">
          <SummaryCell label="Balance" value={formatNaira(balance)} />
          <SummaryCell
            label="Spent"
            value={summaryData ? formatNaira(summaryData.moneyOut) : "—"}
            divided
          />
          <SummaryCell
            label="vs last mo."
            divided
            value={trend.label}
            tone={trend.tone === "muted" ? undefined : trend.tone}
          />
        </div>
      </div>

      {}
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollerRef}
          onScroll={handleScroll}
          className="h-full overflow-y-auto overscroll-contain px-4 py-4"
          data-testid="fin-scroller"
        >
          <div className="mx-auto flex max-w-lg flex-col gap-4">
            {threadLoading && (
              <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Restoring your conversation…
              </div>
            )}

            {showWelcome && (
              <div className="flex flex-col items-center gap-4 py-8">
                <div className="flex h-14 w-14 items-center justify-center rounded-3xl bg-primary-surface">
                  <FinMark className="h-7 w-7 text-primary" size={28} />
                </div>
                <div className="text-center">
                  <h2 className="text-base font-bold text-foreground">Ask about your money</h2>
                  <p className="mx-auto mt-1 max-w-[34ch] text-sm text-muted-foreground">
                    I read your real transactions. Ask about a figure, a category, or a payment you
                    are unsure about.
                  </p>
                </div>
                {}
                <div className="w-full space-y-4">
                  {OPENER_GROUPS.map((group) => (
                    <div key={group.title} className="space-y-2">
                      <p className="text-micro font-bold uppercase tracking-wider text-muted-foreground">
                        {group.title}
                      </p>
                      {group.prompts.map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          onClick={() => sendMessage(prompt)}
                          className="flex min-h-tap w-full items-center justify-between gap-3 rounded-2xl border border-border/60 bg-card px-3.5 py-2.5 text-left text-sm font-medium text-foreground transition-all hover:border-primary/40 hover:bg-primary-surface/40 active:scale-[0.99]"
                        >
                          <span className="min-w-0">{prompt}</span>
                          <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {messages.map((msg, i) => (
              <FinMessage
                key={`${msg.ts}-${i}`}
                message={msg}
                copied={copiedIndex === i}
                onCopy={() => copyReply(msg.text, i)}
                onConfirmAction={(ai) => confirmAction(i, ai)}
              />
            ))}

            {sending && (
              <div className="flex gap-2">
                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary-surface">
                  <FinMark className="h-3.5 w-3.5 animate-pulse text-primary" size={14} />
                </div>
                <div className="flex items-center gap-2 rounded-2xl rounded-bl-md border border-border/60 bg-card px-3.5 py-2.5">
                  <span className="flex items-center gap-1">
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-primary/70 [animation-delay:0ms]" />
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-primary/70 [animation-delay:150ms]" />
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-primary/70 [animation-delay:300ms]" />
                  </span>
                  {}
                  <span className="text-xs text-muted-foreground">Reading your transactions…</span>
                </div>
              </div>
            )}

            <div ref={bottomRef} className="h-px" />
          </div>
        </div>

        {}
        {!atBottom && messages.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setAtBottom(true);
              scrollToBottom();
            }}
            className="absolute bottom-3 left-1/2 flex h-9 -translate-x-1/2 items-center gap-1.5 rounded-full border border-border/60 bg-card px-3 text-caption font-semibold text-foreground shadow-e2 transition-transform active:scale-95"
            data-testid="button-jump-latest"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            Latest
          </button>
        )}
      </div>

      {}
      <div className="shrink-0 border-t border-border/60 bg-background px-4 py-3 mb-[calc(4rem+env(safe-area-inset-bottom))]">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            sendMessage(input);
          }}
          className="mx-auto flex max-w-lg items-end gap-2"
        >
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                sendMessage(input);
              }
            }}
            rows={1}
            placeholder="Ask about your finances..."
            aria-label="Ask about your finances"
            className="max-h-[120px] min-h-tap flex-1 resize-none rounded-2xl border border-border bg-card px-4 py-3 text-sm leading-snug text-foreground transition-all placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
            data-testid="input-fin-message"
          />
          <button
            type="submit"
            disabled={!input.trim() || sending}
            className="flex h-tap w-tap shrink-0 items-center justify-center rounded-2xl bg-primary-fill text-primary-foreground transition-all hover:opacity-90 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
            aria-label="Send"
            data-testid="button-fin-send"
          >
            {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          </button>
        </form>
      </div>

      <FinHistorySheet
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        conversations={conversations}
        loading={historyLoading}
        activeId={activeId}
        onSelect={(id) => openConversation.mutate(id)}
        onNewChat={() => newChat.mutate()}
        busy={busy}
      />
    </Layout>
  );
}
