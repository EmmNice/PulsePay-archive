/**
 * Fin — PulsePay's financial assistant.
 *
 * ## Layout
 *
 * The screen is a fixed shell with exactly one scrolling region. The app header, the
 * financial summary, the composer and the bottom navigation must not move while the
 * customer reads back through a conversation — so the page opts into `Layout fill`,
 * which pins the shell to `100dvh` and stops the document scrolling, and the message
 * list is the only element with `overflow-y-auto`.
 *
 * `sticky` positioning cannot achieve this: a sticky composer still travels once its
 * container scrolls past, and on iOS a `100vh` shell is taller than the visible
 * viewport, so the composer sits under the browser chrome. `100dvh` plus an inner
 * scroller is what makes the composer reachable with the keyboard open.
 *
 * ## Conversation state
 *
 * The thread lives on the server. This component holds a working copy so a message
 * can appear the moment it is sent, and reconciles against the server's record. It
 * never treats React state as the source of truth: opening the screen restores the
 * customer's most recent conversation, and leaving does not discard anything.
 */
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
import { trendPresentation, type PeriodComparison } from "@/features/fin/finTrend";
import { useAuth } from "@/hooks/use-auth";
import { useWallet } from "@/hooks/use-wallet";
import { formatNaira } from "@/lib/format";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { cn } from "@/lib/utils";

import { copyText } from "@/lib/clipboard";
interface MoneySummaryData {
  moneyIn: number;
  moneyOut: number;
  net: number;
  periodLabel: string;
  /*
   * Optional, because the server does not always send them and declaring them required made the
   * type a claim the API does not honour. `periodComparison` in particular is absent for an
   * account with no history, which is exactly the case the trend cell has to render.
   */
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

/**
 * The openers, grouped by what the customer is trying to DO.
 *
 * The four this replaces were all the same kind of question — variations on "what did I
 * spend". Accurate, answerable, and collectively an advertisement that describing the past
 * was the whole of what Fin does. Somebody wanting help deciding whether they could afford
 * something had no reason to think to ask.
 *
 * Every prompt has to be answerable. Two of the originals asked about "this week" and "last
 * month" while the prompt had no clock and a rolling 30-day window, so the screen was
 * advertising questions Fin could not answer, which is worse than offering fewer. These map
 * onto what the context now carries: category and merchant totals, the savings planner, the
 * affordability assessment, and the health indicator.
 *
 * Mirrored in artifacts/pulsepay-mobile/lib/aiLogic.ts as FIN_OPENER_GROUPS; there is no
 * shared package between the two clients.
 */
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
  /*
   * Deliberately term-free — see the long note on the same group in mobile's lib/aiLogic.ts.
   * An opener that named a search term would have Fin search for the opener's own wording.
   */
  {
    title: "Find",
    prompts: ["Help me find a payment I made", "What happened to my failed payment?"],
  },
];

/** Below this distance from the bottom, the customer is considered "at the latest". */
const AT_BOTTOM_THRESHOLD_PX = 96;

/**
 * One figure in the summary strip.
 *
 * Three of these share a 320px-wide row at the narrowest, which is ~100px per cell
 * before padding. `₦2,600.00` in 14px bold does not fit, and truncating it produced
 * "₦2,600...." — so the figure is 13px with tight tracking, and it is the LABEL that
 * carries `truncate`. A shortened label still reads; a shortened amount misleads.
 */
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
    // Only fetched when the sheet is opened: history is not needed to chat.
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

  /*
   * Hydrate from the server once per mount.
   *
   * Guarded so a reply that landed while the query was still in flight is not
   * overwritten by a snapshot taken before it existed.
   */
  useEffect(() => {
    if (hydrated.current || !saved) return;
    hydrated.current = true;
    setActiveId(saved.id ?? null);
    if (saved.turns?.length) setMessages(toModel(saved.turns));
  }, [saved]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    bottomRef.current?.scrollIntoView({ behavior, block: "end" });
  }, []);

  /*
   * Only follow the conversation when the customer is already at the bottom.
   *
   * Yanking someone back down while they are reading an earlier answer is the most
   * irritating thing a chat can do. When they are scrolled up, the Jump to latest
   * control appears instead and they choose.
   */
  useEffect(() => {
    if (atBottom) scrollToBottom(messages.length <= 1 ? "auto" : "smooth");
  }, [messages, sending, atBottom, scrollToBottom]);

  const handleScroll = () => {
    const el = scrollerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setAtBottom(distance < AT_BOTTOM_THRESHOLD_PX);
  };

  /** Grow the composer with its content, up to a cap, then scroll internally. */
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
      // No history in the request: the server reads the thread from its own record,
      // so a client cannot fabricate one to steer the answer.
      const res = await apiRequest("POST", "/api/ai/money-chat", { message: body });
      const data = await res.json();

      setMessages((prev) => [
        ...prev.map((m) => (m === optimistic ? { ...m, sending: false } : m)),
        {
          role: "assistant",
          text: data.reply ?? "I could not answer that just now. Please try again.",
          ts: Date.now(),
          degraded: Boolean(data.degraded),
          /*
           * Things the customer can confirm, straight from the server.
           *
           * The reply itself references these — `buildActionInstruction` tells Fin that "the app
           * is showing the customer a button for each of these" and forbids it from claiming
           * anything was saved. Dropping them on the floor, which is what happened until now,
           * left Fin describing a budget the customer had no way to accept.
           */
          actions: Array.isArray(data.actions) ? (data.actions as FinAction[]) : undefined,
        },
      ]);
      queryClient.invalidateQueries({ queryKey: ["/api/ai/fin/conversation"] });
      queryClient.invalidateQueries({ queryKey: ["/api/ai/fin/conversations"] });
    } catch {
      /*
       * Mark the customer's own message as undelivered rather than adding a fake
       * assistant turn saying so. Their words stay visible and clearly unsent, which
       * is the truthful representation — the server has no record of it either.
       */
      setMessages((prev) =>
        prev.map((m) => (m === optimistic ? { ...m, sending: false, failed: true } : m)),
      );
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
      hydrated.current = true; // nothing to restore; do not re-pull the closed thread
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

  /**
   * Perform a proposal the customer has just accepted.
   *
   * Posts back exactly what the server proposed — its endpoint, its method, its body. The
   * client composes none of it, so the figure that gets stored is the figure that was on screen.
   *
   * Status lives on the message, keyed by both indexes, so two proposals in one reply settle
   * independently and a reply further up the thread is untouched.
   */
  const confirmAction = async (messageIndex: number, actionIndex: number) => {
    const action = messages[messageIndex]?.actions?.[actionIndex];
    // `done` is terminal: POST /api/fin/goals is not idempotent, so a second confirmation
    // would create a second goal.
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
      await apiRequest(action.method, action.endpoint, action.body);
      patch({ status: "done", error: undefined });

      /*
       * Refresh whatever collection this wrote to, so the budgets or goals screen does not show
       * a stale list a moment after Fin confirmed the change.
       */
      const key = queryKeyForAction(action.endpoint);
      if (key) queryClient.invalidateQueries({ queryKey: [key] });
    } catch (e: any) {
      /*
       * Failed means nothing was written, which is why `Try again` is safe to offer. The
       * server's own message is preferred over a generic one: it knows whether the amount was
       * rejected as invalid or the category was not budgetable.
       */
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
      /* clipboard blocked — nothing useful to say about it */
    }
  };

  /*
   * The rendered trend, not the raw comparison.
   *
   * This used to be the comparison itself, and the cell below formatted it inline — which is how
   * "no prior period" and "spent exactly the same" both ended up as a bare em-dash that reads as
   * a bug. `trendPresentation` is the same helper mobile has had since that was reported there.
   */
  const trend = trendPresentation(summaryData?.periodComparison);
  const showWelcome = messages.length === 0 && !threadLoading;
  const busy = newChat.isPending || openConversation.isPending;

  const conversations = useMemo(() => historyData?.conversations ?? [], [historyData]);

  return (
    <Layout fill ownHeader>
      {/*
        * ONE fixed bar, owned by the page.
        *
        * It used to sit BENEATH the shell's own header, which put two bars and the word
        * "Fin" twice at the top of the screen and left a 320×568 phone with 236px for
        * the conversation. The page now takes the bar over (`ownHeader`) and carries the
        * back affordance itself, because the shell no longer supplies one.
        */}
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
            {/*
              * Short enough to fit at 320px beside the back, avatar and history
              * controls. "PulsePay's financial assistant" rendered as "PulsePay's
              * financial assi…" on the narrowest phone, and the brand is already
              * established by the app the customer is inside.
              */}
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

        {/*
          * The financial frame for everything Fin says. Compact, and it never scrolls
          * away.
          *
          * Amounts are NOT truncated. The first version put `truncate` on the value, and
          * on a 320px screen the month's spending rendered as "₦2,600...." — a figure
          * with its own digits cut off is worse than no figure at all. The type steps
          * down instead, and the label is what gets clipped if anything must.
          */}
        <div className="mx-auto mt-2.5 grid max-w-lg grid-cols-3 rounded-2xl border border-border/60 bg-card px-2.5 py-2">
          <SummaryCell label="Balance" value={formatNaira(balance)} />
          <SummaryCell
            label="Spent"
            value={summaryData ? formatNaira(summaryData.moneyOut) : "—"}
            divided
          />
          <SummaryCell
            /*
              "vs last mo." rather than "Trend", matching mobile. "Trend" does not say what is
              being compared, and the cell shows a comparison against the previous period.
            */
            label="vs last mo."
            divided
            value={trend.label}
            tone={trend.tone === "muted" ? undefined : trend.tone}
            /*
              No icon. The arrow is inside the label now, so an icon beside it would say the same
              thing twice — and the label carries the direction without depending on colour.
            */
          />
        </div>
      </div>

      {/* ── The only scrolling region ── */}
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
                {/*
                  Grouped by what the customer is trying to do. The headings are the whole
                  point: four variations on "what did I spend" told people that describing
                  the past was all Fin does, so nobody thought to ask it to plan or decide.
                */}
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
                  {/* Named, not three anonymous dots: it takes a moment because it is
                      reading the ledger, and saying so is the difference between a
                      considered answer and an app that has hung. */}
                  <span className="text-xs text-muted-foreground">Reading your transactions…</span>
                </div>
              </div>
            )}

            <div ref={bottomRef} className="h-px" />
          </div>
        </div>

        {/* Jump to latest, only while it is useful. */}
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

      {/*
        * Composer, pinned above the bottom navigation.
        *
        * The nav is `fixed` and 4rem tall plus the safe-area inset, so the margin
        * below reserves exactly that: without it the composer sits underneath the
        * nav on any device with a home indicator.
        */}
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
              // Enter sends; Shift+Enter is a newline. On a touch keyboard Enter is
              // usually a newline key, which is why the send button is always present.
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                sendMessage(input);
              }
            }}
            rows={1}
            placeholder="Ask about your finances..."
            aria-label="Ask about your finances"
            /*
             * Full-strength border, not `/60`. At 60% opacity on the coral canvas the
             * field had almost no edge and read as a disabled strip rather than
             * somewhere to type.
             */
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
