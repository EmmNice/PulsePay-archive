import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { router } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { api, ApiError, formatNaira } from '@/lib/api';
import {
  conversationGroup,
  FIN_OPENER_GROUPS,
  groupConversations,
  parseFinBlocks,
  queryKeyForFinAction,
  splitBold,
  trendPresentation,
  turnsToMessages,
  type FinAction,
  type FinConversationSummary,
  type FinMessageModel,
  type MoneySummaryData,
  type SavedConversation,
  type TrendTone,
} from '@/lib/aiLogic';
import { onFinThreadReset } from '@/lib/finThreadReset';
import type { Wallet } from '@/lib/types';
import { FinMark } from '@/components/brand/FinMark';

/**
 * How close to the bottom still counts as "at the bottom".
 *
 * The same 96px the web client uses (`AT_BOTTOM_THRESHOLD_PX` in pages/MoneyAI.tsx), so the
 * follow behaviour triggers at the same point on both. A couple of lines of slack means a reader
 * who is essentially at the end is not treated as having scrolled away.
 */
const AT_BOTTOM_THRESHOLD_PX = 96;

const CONVERSATION_KEY = ['ai', 'fin', 'conversation'] as const;
const CONVERSATIONS_KEY = ['ai', 'fin', 'conversations'] as const;

function trendColor(tone: TrendTone, colors: ReturnType<typeof useColors>): string {
  if (tone === 'warning') return colors.warning;
  if (tone === 'success') return colors.success;
  return colors.mutedForeground;
}

function timeLabel(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' });
}

export default function MoneyAIScreen() {
  const colors = useColors();
  const { headerTopPad, tabBarHeight } = useScreenLayout();
  const { user } = useAuth();
  const qc = useQueryClient();

  const listRef = useRef<FlatList<FinMessageModel>>(null);
  const hydrated = useRef(false);

  const [messages, setMessages] = useState<FinMessageModel[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  /*
   * Whether the reader is already at the bottom of the thread.
   *
   * Mobile followed every new message unconditionally, which is the behaviour the web client's
   * own comment calls "the most irritating thing a chat can do": someone scrolled up re-reading
   * an earlier answer gets thrown back down the moment a reply lands. Web has had the
   * at-bottom check and a Jump to latest control; mobile had neither.
   */
  const [atBottom, setAtBottom] = useState(true);

  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<Wallet>('/api/wallet'),
    retry: 1,
    staleTime: 60_000,
  });
  const balance = walletQ.data?.balance ?? 0;

  const summaryQ = useQuery({
    queryKey: ['money', 'summary', 'this-month'],
    queryFn: () => api.get<MoneySummaryData>('/api/money/summary?period=this-month'),
    retry: 1,
    staleTime: 60_000,
  });

  const savedQ = useQuery({
    queryKey: CONVERSATION_KEY,
    queryFn: () => api.get<SavedConversation>('/api/ai/fin/conversation'),
    retry: 1,
  });

  // Hydrate once per mount, guarded so a reply that arrived mid-flight is kept.
  useEffect(() => {
    if (hydrated.current || !savedQ.data) return;
    hydrated.current = true;
    if (savedQ.data.turns?.length) setMessages(turnsToMessages(savedQ.data.turns));
  }, [savedQ.data]);

  /**
   * The thread was closed elsewhere — clear the screen.
   *
   * ## Why this subscription is what makes the fresh-chat fix visible
   *
   * The reported bug was "after the phone lock expires and I sign in again, Fin should open a new
   * chat instead of the old one". The reset itself worked: the server thread was closed and the
   * conversation query was invalidated. Nothing changed on screen.
   *
   * Because of the latch above. It is right to have — a reply landing mid-flight must not be
   * overwritten by a refetch — but Fin is a TAB, so this component stays mounted for the life of
   * the app. `hydrated.current` was still true and `messages` still held yesterday's turns, so the
   * refetched empty thread hit the early return and the old conversation stayed exactly where it
   * was. An invisible fix is indistinguishable from no fix, which is how this came back twice.
   *
   * So the latch has to be DROPPED as well as the messages: cleared, and re-armed to accept the
   * next hydration. `AuthContext` announces the reset after the server has confirmed it — never
   * before — so this cannot blank a thread that is still open.
   */
  useEffect(() => {
    return onFinThreadReset(() => {
      setMessages([]);
      setInput('');
      /*
       * False, not true. `newChat` above sets it TRUE because it knows there is nothing to
       * restore. Here the refetch is still in flight, so the latch is re-armed to let the (empty)
       * result through — and to let a genuinely resumed thread through if the server had one.
       */
      hydrated.current = false;
      setHistoryOpen(false);
    });
  }, []);

  const scrollToEnd = () => {
    requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
  };

  useEffect(() => {
    // Only follow the conversation when the customer is already at the bottom. When they are
    // scrolled up, the Jump to latest pill appears instead and they choose.
    if (messages.length > 0 && atBottom) scrollToEnd();
  }, [messages.length, sending, atBottom]);

  /**
   * Track whether the thread is scrolled to the bottom.
   *
   * The same 96px threshold the web client uses, so "near enough the bottom" means the same
   * thing on both — a couple of lines of slack, so a reader who is essentially at the end still
   * gets the follow behaviour.
   */
  const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distance = contentSize.height - contentOffset.y - layoutMeasurement.height;
    setAtBottom(distance < AT_BOTTOM_THRESHOLD_PX);
  };

  const sendMessage = async (text: string) => {
    const body = text.trim();
    if (!body || sending) return;
    setInput('');
    const optimistic: FinMessageModel = { role: 'user', text: body, ts: Date.now(), sending: true };
    setMessages((prev) => [...prev, optimistic]);
    setSending(true);
    try {
      // No history in the request: the server reads the thread from its own record.
      const data = await api.post<{ reply?: string; degraded?: boolean; actions?: FinAction[] }>(
        '/api/ai/money-chat',
        { message: body },
      );
      setMessages((prev) => [
        ...prev.map((m) => (m === optimistic ? { ...m, sending: false } : m)),
        {
          role: 'assistant',
          text: data.reply ?? 'I could not answer that just now. Please try again.',
          ts: Date.now(),
          degraded: Boolean(data.degraded),
          /*
           * Things the customer can confirm, straight from the server.
           *
           * The reply itself references these — the server prompt tells Fin "the app is showing
           * the customer a button for each of these" and forbids it from claiming anything was
           * saved. Dropping them, which is what happened until now, left Fin describing a budget
           * the customer had no way to accept.
           */
          actions: Array.isArray(data.actions) ? data.actions : undefined,
        },
      ]);
      qc.invalidateQueries({ queryKey: CONVERSATION_KEY });
      qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
    } catch {
      // Mark the customer's own message undelivered rather than inventing a reply.
      setMessages((prev) =>
        prev.map((m) => (m === optimistic ? { ...m, sending: false, failed: true } : m)),
      );
    } finally {
      setSending(false);
    }
  };

  /**
   * Perform a proposal the customer has just accepted.
   *
   * Posts back exactly what the server proposed — its endpoint, its method, its body. The client
   * composes none of it, so the figure that gets stored is the figure that was on screen.
   *
   * Status lives on the message and is keyed by both indexes, so two proposals in one reply
   * settle independently and a reply further up the thread is untouched.
   */
  const confirmAction = async (messageIndex: number, actionIndex: number) => {
    const action = messages[messageIndex]?.actions?.[actionIndex];
    // `done` is terminal: POST /api/fin/goals is not idempotent, so a second confirmation
    // would create a second goal.
    if (!action || action.status === 'running' || action.status === 'done') return;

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

    patch({ status: 'running', error: undefined });

    try {
      if (action.method === 'PUT') await api.put(action.endpoint, action.body);
      else await api.post(action.endpoint, action.body);
      patch({ status: 'done', error: undefined });

      const key = queryKeyForFinAction(action.endpoint);
      if (key) qc.invalidateQueries({ queryKey: [key] });
    } catch (e) {
      /*
       * Failed means nothing was written, which is why `Try again` is safe to offer. The
       * server's own message is preferred — it knows whether the amount was rejected or the
       * category was not budgetable. `ApiError` was imported and unused before this.
       */
      patch({
        status: 'failed',
        error:
          e instanceof ApiError
            ? e.status === 429
              ? 'Too many requests just now. Wait a moment and try again.'
              : e.message
            : 'That did not save. Please try again.',
      });
    }
  };

  const newChat = useMutation({
    mutationFn: () => api.post('/api/ai/fin/conversation/new'),
    onSuccess: () => {
      setMessages([]);
      setInput('');
      hydrated.current = true; // nothing to restore
      qc.invalidateQueries({ queryKey: CONVERSATION_KEY });
      qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      setHistoryOpen(false);
    },
  });

  const openConversation = useMutation({
    mutationFn: (id: number) => api.post<SavedConversation>(`/api/ai/fin/conversation/${id}/open`),
    onSuccess: (conversation) => {
      setMessages(turnsToMessages(conversation.turns ?? []));
      hydrated.current = true;
      qc.invalidateQueries({ queryKey: CONVERSATION_KEY });
      qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      setHistoryOpen(false);
    },
  });

  const trend = trendPresentation(summaryQ.data?.periodComparison);
  const showWelcome = messages.length === 0 && !savedQ.isLoading;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      {/* Header */}
      <View style={[styles.header, { paddingTop: headerTopPad, borderBottomColor: colors.border }]}>
        <View style={styles.headerRow}>
          {/*
            No back chevron. Fin was a modal pushed on top of another screen, so a way out
            was essential; it is a tab now, and a back arrow on a tab either does nothing or
            throws the customer onto whichever screen happens to be underneath. The tab bar
            is the way out.

            The mark replaces a generic `zap` glyph — Fin has its own logo now, and the
            lightning bolt was the placeholder that stood in for one.
          */}
          <View style={[styles.finMark, { backgroundColor: `${colors.primary}18` }]}>
            <FinMark size={18} color={colors.primary} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.finTitle, { color: colors.foreground }]}>Fin</Text>
            <Text style={[styles.finSub, { color: colors.mutedForeground }]}>Your financial assistant</Text>
          </View>
          <TouchableOpacity
            onPress={() => setHistoryOpen(true)}
            hitSlop={10}
            accessibilityLabel="Conversation history"
            style={[styles.histBtn, { borderColor: colors.border }]}
          >
            <Feather name="clock" size={16} color={colors.mutedForeground} />
          </TouchableOpacity>
        </View>

        {/* Summary strip */}
        <View style={[styles.summary, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <SummaryCell label="Balance" value={formatNaira(balance)} colors={colors} />
          <View style={[styles.summaryDivider, { backgroundColor: colors.border }]} />
          <SummaryCell
            label="Spent"
            value={summaryQ.data ? formatNaira(summaryQ.data.moneyOut) : '—'}
            colors={colors}
          />
          <View style={[styles.summaryDivider, { backgroundColor: colors.border }]} />
          <SummaryCell
            // "vs last mo." rather than the bare "Trend": the value compares this
            // month's spending with last month's, and the old label + a lone "—" left
            // customers asking what it even measured.
            label="vs last mo."
            value={trend.label}
            valueColor={trendColor(trend.tone, colors)}
            colors={colors}
          />
        </View>
      </View>

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 8 : 0}
      >
        {/*
          The list wrapped, so the Jump to latest pill can float over its bottom edge.

          `flex: 1` on the wrapper rather than the list, because an absolutely-positioned child
          needs a positioned parent with a known height — pinning the pill to the FlatList itself
          would put it inside the scrolling content and it would scroll away with the thread.
        */}
        <View style={styles.listWrap}>
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(m, i) => `${m.ts}-${i}`}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
          onScroll={handleScroll}
          // 16 events/second is enough to drive a visibility toggle and far cheaper than the
          // default of one per frame.
          scrollEventThrottle={64}
          renderItem={({ item, index }) => (
            <FinBubble
              message={item}
              colors={colors}
              onConfirmAction={(ai) => confirmAction(index, ai)}
            />
          )}
          ListEmptyComponent={
            savedQ.isLoading ? (
              <View style={styles.restoring}>
                <ActivityIndicator color={colors.primary} />
                <Text style={[styles.restoringText, { color: colors.mutedForeground }]}>
                  Restoring your conversation…
                </Text>
              </View>
            ) : showWelcome ? (
              <View style={styles.welcome}>
                <View style={[styles.welcomeMark, { backgroundColor: `${colors.primary}18` }]}>
                  <FinMark size={26} color={colors.primary} />
                </View>
                <Text style={[styles.welcomeTitle, { color: colors.foreground }]}>Ask about your money</Text>
                <Text style={[styles.welcomeText, { color: colors.mutedForeground }]}>
                  I read your real transactions. Ask about a figure, a category, or a payment you are
                  unsure about.
                </Text>
                <View style={styles.openers}>
                  {/*
                    Grouped by what the customer is trying to do. The headings are the whole
                    point: four variations on "what did I spend" told people that describing
                    the past was all Fin does, so nobody thought to ask it to plan or decide.
                  */}
                  {FIN_OPENER_GROUPS.map((group) => (
                    <View key={group.title} style={styles.openerGroup}>
                      <Text style={[styles.openerGroupTitle, { color: colors.mutedForeground }]}>
                        {group.title.toUpperCase()}
                      </Text>
                      {group.prompts.map((prompt) => (
                        <TouchableOpacity
                          key={prompt}
                          onPress={() => sendMessage(prompt)}
                          style={[styles.opener, { backgroundColor: colors.card, borderColor: colors.border }]}
                        >
                          <Text style={[styles.openerText, { color: colors.foreground }]}>{prompt}</Text>
                          <Feather name="arrow-up-right" size={14} color={colors.mutedForeground} />
                        </TouchableOpacity>
                      ))}
                    </View>
                  ))}
                </View>
              </View>
            ) : null
          }
          ListFooterComponent={
            sending ? (
              <View style={styles.typingRow}>
                <View style={[styles.finMarkSmall, { backgroundColor: `${colors.primary}18` }]}>
                  <FinMark size={12} color={colors.primary} />
                </View>
                <View style={[styles.typingBubble, { backgroundColor: colors.secondary, borderColor: colors.border }]}>
                  <ActivityIndicator size="small" color={colors.primary} />
                  <Text style={[styles.typingText, { color: colors.mutedForeground }]}>
                    Reading your transactions…
                  </Text>
                </View>
              </View>
            ) : null
          }
        />

        {/*
          Jump to latest, shown only when the reader has scrolled away from the bottom.

          Web has had this; mobile followed every message instead, so there was nothing to
          return to because the reader was never allowed to leave. Tapping it restores the
          follow behaviour as well as scrolling, so the next reply lands in view.
        */}
        {!atBottom && messages.length > 0 ? (
          <TouchableOpacity
            onPress={() => {
              setAtBottom(true);
              scrollToEnd();
            }}
            accessibilityRole="button"
            accessibilityLabel="Jump to latest message"
            testID="button-jump-latest"
            style={[
              styles.jumpLatest,
              { backgroundColor: colors.card, borderColor: colors.border },
            ]}
          >
            <Feather name="arrow-down" size={13} color={colors.foreground} />
            <Text style={[styles.jumpLatestText, { color: colors.foreground }]}>Latest</Text>
          </TouchableOpacity>
        ) : null}
        </View>

        {/*
          Composer.

          `tabBarHeight`, not `bottomPad`. As a modal there was no tab bar below this and
          clearing the home indicator was enough. As a tab there is one, it is absolutely
          positioned so it overlays content, and `bottomPad` would have left the text input
          underneath it — the single most important control on the screen, permanently
          covered. `tabBarHeight` already includes the bottom inset.
        */}
        <View style={[styles.composer, { borderTopColor: colors.border, paddingBottom: tabBarHeight + 8 }]}>
          <TextInput
            value={input}
            onChangeText={setInput}
            placeholder="Ask about your finances…"
            placeholderTextColor={colors.mutedForeground}
            style={[styles.composerInput, { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground }]}
            multiline
          />
          <TouchableOpacity
            onPress={() => sendMessage(input)}
            disabled={!input.trim() || sending}
            style={[styles.sendBtn, { backgroundColor: colors.primaryFill, opacity: !input.trim() || sending ? 0.4 : 1 }]}
            accessibilityLabel="Send"
          >
            <Feather name="send" size={18} color={colors.primaryForeground} />
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>

      <HistorySheet
        visible={historyOpen}
        onClose={() => setHistoryOpen(false)}
        enabled={historyOpen && !!user}
        onSelect={(id) => openConversation.mutate(id)}
        onNewChat={() => newChat.mutate()}
        busy={newChat.isPending || openConversation.isPending}
      />
    </View>
  );
}

function SummaryCell({
  label,
  value,
  valueColor,
  colors,
}: {
  label: string;
  value: string;
  valueColor?: string;
  colors: ReturnType<typeof useColors>;
}) {
  return (
    <View style={styles.summaryCell}>
      <Text style={[styles.summaryLabel, { color: colors.mutedForeground }]} numberOfLines={1}>
        {label}
      </Text>
      <Text style={[styles.summaryValue, { color: valueColor ?? colors.foreground }]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

/** Renders one Fin turn, using parseFinBlocks for the amount-table formatting. */
function FinBubble({
  message,
  colors,
  onConfirmAction,
}: {
  message: FinMessageModel;
  colors: ReturnType<typeof useColors>;
  /** Confirm the action at this index. Omitted where confirmation is not offered. */
  onConfirmAction?: (index: number) => void;
}) {
  const isUser = message.role === 'user';
  const blocks = parseFinBlocks(message.text);

  const copy = () => Clipboard.setStringAsync(message.text);

  return (
    <View style={[styles.msgRow, isUser && styles.msgRowUser]}>
      {!isUser && (
        <View style={[styles.finMarkSmall, { backgroundColor: `${colors.primary}18` }]}>
          <FinMark size={12} color={colors.primary} />
        </View>
      )}
      <View style={[styles.msgCol, isUser && { alignItems: 'flex-end' }]}>
        <View
          style={[
            styles.bubble,
            isUser
              ? { backgroundColor: colors.primaryFill, borderTopRightRadius: 4 }
              : { backgroundColor: colors.secondary, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth, borderTopLeftRadius: 4 },
            message.sending && { opacity: 0.7 },
            message.failed && { borderColor: colors.destructive, borderWidth: 1 },
          ]}
        >
          {blocks.map((block, bi) => {
            if (block.kind === 'rows') {
              return (
                <View key={bi} style={[styles.rowsBlock, { borderColor: isUser ? `${colors.primaryForeground}30` : colors.border }]}>
                  {block.rows.map((r, ri) => (
                    <View
                      key={ri}
                      style={[
                        styles.amountRow,
                        ri < block.rows.length - 1 && {
                          borderBottomWidth: StyleSheet.hairlineWidth,
                          borderBottomColor: isUser ? `${colors.primaryForeground}30` : colors.border,
                        },
                      ]}
                    >
                      <Text style={[styles.rowLabel, { color: isUser ? `${colors.primaryForeground}D0` : colors.mutedForeground }]} numberOfLines={1}>
                        {r.label}
                      </Text>
                      <Text style={[styles.rowAmount, { color: isUser ? colors.primaryForeground : colors.foreground }]}>
                        {r.amount}
                      </Text>
                    </View>
                  ))}
                </View>
              );
            }
            if (block.kind === 'bullets') {
              return (
                <View key={bi} style={styles.bulletBlock}>
                  {block.items.map((item, ii) => (
                    <View key={ii} style={styles.bulletRow}>
                      <View style={[styles.bulletDot, { backgroundColor: isUser ? colors.primaryForeground : colors.foreground }]} />
                      <Text style={[styles.bubbleText, { color: isUser ? colors.primaryForeground : colors.foreground, flex: 1 }]}>
                        <BoldText text={item} />
                      </Text>
                    </View>
                  ))}
                </View>
              );
            }
            return (
              <View key={bi}>
                {block.lines.map((line, li) =>
                  line ? (
                    <Text key={li} style={[styles.bubbleText, { color: isUser ? colors.primaryForeground : colors.foreground }]}>
                      <BoldText text={line} />
                    </Text>
                  ) : null,
                )}
              </View>
            );
          })}
        </View>

        <View style={[styles.msgMeta, isUser && { flexDirection: 'row-reverse' }]}>
          <Text style={[styles.msgTime, { color: colors.mutedForeground }]}>
            {message.sending ? 'Sending…' : timeLabel(message.ts)}
          </Text>
          {message.failed && <Text style={[styles.msgTime, { color: colors.destructive }]}>Not delivered</Text>}
          {/*
            No copy affordance on Fin's replies.

            It sat under every single message, doubling the height of the meta row and putting
            a control next to a timestamp on a screen whose whole job is to be read. Nobody
            copies financial advice out of a chat — and if they want to, the text is
            `selectable`, which is the platform's own answer to this and costs no pixels.
            Removed on request.
          */}
          {message.degraded && (
            <Text style={[styles.msgTime, { color: colors.warning }]}>from your records</Text>
          )}
        </View>

        {/*
          Below the reply and the meta row, inside the message column so the cards align with
          the bubble rather than the full width of the list.

          Only for assistant turns, and only when a handler was supplied — a read-only rendering
          of a past thread has no business offering to write records.
        */}
        {!isUser && onConfirmAction && message.actions?.length
          ? message.actions.map((action, index) => {
              const done = action.status === 'done';
              const running = action.status === 'running';
              const failed = action.status === 'failed';
              return (
                <View
                  key={`${action.kind}-${action.endpoint}-${index}`}
                  style={[
                    styles.actionCard,
                    {
                      backgroundColor: done ? `${colors.success}14` : colors.secondary,
                      borderColor: done ? `${colors.success}55` : colors.border,
                    },
                  ]}
                >
                  {/*
                    The summary above the button. Checking the figure is the whole point of a
                    confirmation, so the amount is read before the control is reachable.
                  */}
                  <Text style={[styles.actionSummary, { color: colors.foreground }]}>
                    {action.summary}
                  </Text>

                  {failed && action.error ? (
                    <Text style={[styles.actionError, { color: colors.destructive }]}>
                      {action.error}
                    </Text>
                  ) : null}

                  <TouchableOpacity
                    onPress={() => onConfirmAction(index)}
                    // Disabled while running and permanently once done — a `done` button that
                    // still responds is how a customer gets two identical savings goals.
                    disabled={done || running}
                    accessibilityRole="button"
                    accessibilityLabel={done ? 'Already saved' : action.label}
                    style={[
                      styles.actionButton,
                      {
                        backgroundColor: done ? `${colors.success}22` : colors.primary,
                        opacity: running ? 0.6 : 1,
                      },
                    ]}
                  >
                    {running ? <ActivityIndicator size="small" color={colors.primaryForeground} /> : null}
                    {done ? <Feather name="check" size={13} color={colors.success} /> : null}
                    <Text
                      style={[
                        styles.actionButtonText,
                        { color: done ? colors.success : colors.primaryForeground },
                      ]}
                    >
                      {done ? 'Done' : running ? 'Saving…' : failed ? 'Try again' : action.label}
                    </Text>
                  </TouchableOpacity>
                </View>
              );
            })
          : null}
      </View>
    </View>
  );
}

function BoldText({ text }: { text: string }) {
  return (
    <>
      {splitBold(text).map((seg, i) =>
        seg.bold ? (
          <Text key={i} style={{ fontFamily: 'PlusJakartaSans_700Bold' }}>
            {seg.text}
          </Text>
        ) : (
          <Text key={i}>{seg.text}</Text>
        ),
      )}
    </>
  );
}

function HistorySheet({
  visible,
  onClose,
  enabled,
  onSelect,
  onNewChat,
  busy,
}: {
  visible: boolean;
  onClose: () => void;
  enabled: boolean;
  onSelect: (id: number) => void;
  onNewChat: () => void;
  busy: boolean;
}) {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();

  const { data, isLoading } = useQuery({
    queryKey: CONVERSATIONS_KEY,
    queryFn: () => api.get<{ conversations: FinConversationSummary[] }>('/api/ai/fin/conversations'),
    enabled,
    retry: 1,
  });

  const conversations = data?.conversations ?? [];
  const grouped = groupConversations(conversations);

  const stamp = (iso: string) => {
    const d = new Date(iso);
    return conversationGroup(iso) === 'Earlier'
      ? d.toLocaleDateString('en-NG', { day: 'numeric', month: 'short' })
      : d.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' });
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.sheetBackdrop}>
        <View style={[styles.sheet, { backgroundColor: colors.background, paddingBottom: bottomPad + 12 }]}>
          <View style={styles.sheetHeader}>
            <Text style={[styles.sheetTitle, { color: colors.foreground }]}>Your conversations</Text>
            <TouchableOpacity onPress={onClose} hitSlop={10} accessibilityLabel="Close">
              <Feather name="x" size={20} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          <TouchableOpacity
            onPress={onNewChat}
            disabled={busy}
            style={[styles.newChat, { borderColor: colors.border, opacity: busy ? 0.5 : 1 }]}
          >
            <Feather name="plus" size={16} color={colors.foreground} />
            <Text style={[styles.newChatText, { color: colors.foreground }]}>New chat</Text>
          </TouchableOpacity>

          {isLoading ? (
            <ActivityIndicator style={{ marginVertical: 24 }} color={colors.primary} />
          ) : conversations.length === 0 ? (
            <View style={styles.sheetEmpty}>
              <Text style={[styles.sheetEmptyTitle, { color: colors.foreground }]}>No conversations yet</Text>
              <Text style={[styles.sheetEmptyText, { color: colors.mutedForeground }]}>
                Ask Fin about your money and the conversation will be saved here.
              </Text>
            </View>
          ) : (
            <FlatList
              data={grouped}
              keyExtractor={(g) => g.group}
              style={{ maxHeight: 420 }}
              renderItem={({ item: section }) => (
                <View style={styles.sheetGroup}>
                  <Text style={[styles.sheetGroupLabel, { color: colors.mutedForeground }]}>
                    {section.group}
                  </Text>
                  {section.items.map((c) => (
                    <TouchableOpacity
                      key={c.id}
                      onPress={() => onSelect(c.id)}
                      disabled={busy}
                      style={[
                        styles.convRow,
                        {
                          backgroundColor: c.active ? `${colors.primary}12` : colors.card,
                          borderColor: c.active ? `${colors.primary}55` : colors.border,
                        },
                      ]}
                    >
                      <View style={{ flex: 1 }}>
                        <View style={styles.convTop}>
                          <Text style={[styles.convTitle, { color: colors.foreground }]} numberOfLines={1}>
                            {c.title ?? 'Untitled conversation'}
                          </Text>
                          <Text style={[styles.convStamp, { color: colors.mutedForeground }]}>
                            {stamp(c.updatedAt)}
                          </Text>
                        </View>
                        {!!c.preview && (
                          <Text style={[styles.convPreview, { color: colors.mutedForeground }]} numberOfLines={2}>
                            {c.preview}
                          </Text>
                        )}
                        {c.active && <Text style={[styles.convCurrent, { color: colors.primary }]}>Current</Text>}
                      </View>
                    </TouchableOpacity>
                  ))}
                </View>
              )}
            />
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { paddingHorizontal: 16, paddingBottom: 10, borderBottomWidth: StyleSheet.hairlineWidth, gap: 10 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  finMark: { width: 34, height: 34, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  finTitle: { fontFamily: 'Outfit_700Bold', fontSize: 15 },
  finSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  histBtn: { width: 38, height: 38, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  summary: { flexDirection: 'row', alignItems: 'center', borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, paddingVertical: 8, paddingHorizontal: 6 },
  summaryCell: { flex: 1, paddingHorizontal: 6, gap: 2 },
  summaryDivider: { width: StyleSheet.hairlineWidth, alignSelf: 'stretch' },
  summaryLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.4 },
  summaryValue: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 13.5 },
  list: { padding: 16, gap: 14, flexGrow: 1 },
  restoring: { alignItems: 'center', gap: 10, paddingTop: 60 },
  restoringText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  welcome: { alignItems: 'center', gap: 12, paddingTop: 24 },
  welcomeMark: { width: 56, height: 56, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  welcomeTitle: { fontFamily: 'Outfit_700Bold', fontSize: 17 },
  welcomeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20, paddingHorizontal: 12 },
  openers: { width: '100%', gap: 8, marginTop: 6 },
  // Grouped openers: a small heading, then the prompts belonging to it.
  openerGroup: { gap: 8 },
  openerGroupTitle: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 10,
    letterSpacing: 0.9,
  },
  opener: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  openerText: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
  msgRow: { flexDirection: 'row', gap: 8, alignItems: 'flex-end' },
  msgRowUser: { flexDirection: 'row-reverse' },
  finMarkSmall: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  msgCol: { flex: 1, maxWidth: '84%' },
  bubble: { borderRadius: 16, paddingHorizontal: 14, paddingVertical: 10 },
  bubbleText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14.5, lineHeight: 21 },
  rowsBlock: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, marginVertical: 6, overflow: 'hidden' },
  amountRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingHorizontal: 12, paddingVertical: 8 },
  rowLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, flex: 1 },
  rowAmount: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  bulletBlock: { gap: 5, marginVertical: 3 },
  bulletRow: { flexDirection: 'row', gap: 8, alignItems: 'flex-start' },
  bulletDot: { width: 4, height: 4, borderRadius: 2, marginTop: 9, opacity: 0.5 },
  msgMeta: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4, paddingHorizontal: 4 },
  listWrap: { flex: 1, position: 'relative' },
  jumpLatest: {
    position: 'absolute',
    bottom: 12,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 36,
    paddingHorizontal: 12,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    // Lifted off the thread so it reads as a control over the content, not part of it.
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.12,
    shadowRadius: 6,
    elevation: 3,
  },
  jumpLatestText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
  // ── Confirmable actions ────────────────────────────────────────────────────
  actionCard: {
    marginTop: 8,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  actionSummary: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  actionError: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11, marginTop: 6 },
  actionButton: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 12,
    paddingHorizontal: 16,
    // 44 so the control meets the tap-target guideline without the card growing around it.
    minHeight: 44,
  },
  actionButtonText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  msgTime: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 10.5 },
  typingRow: { flexDirection: 'row', gap: 8, alignItems: 'flex-end' },
  typingBubble: { flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 10 },
  typingText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 10, paddingHorizontal: 16, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth },
  composerInput: {
    flex: 1,
    borderWidth: 1.5,
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 10,
    maxHeight: 120,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 15,
  },
  sendBtn: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  // History sheet
  sheetBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 16, gap: 12 },
  sheetHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sheetTitle: { fontFamily: 'Outfit_700Bold', fontSize: 17 },
  newChat: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderRadius: 14,
    paddingVertical: 12,
  },
  newChatText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  sheetEmpty: { alignItems: 'center', gap: 6, paddingVertical: 30, paddingHorizontal: 20 },
  sheetEmptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  sheetEmptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, textAlign: 'center', lineHeight: 19 },
  sheetGroup: { marginBottom: 14 },
  sheetGroupLabel: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10.5, textTransform: 'uppercase', letterSpacing: 0.6, marginBottom: 6, paddingHorizontal: 2 },
  convRow: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 12, marginBottom: 8 },
  convTop: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  convTitle: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  convStamp: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  convPreview: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 3, lineHeight: 17 },
  convCurrent: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 10.5, marginTop: 4 },
});
