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
  queryKeyForFinActionKind,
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
import {
  isRenderableFinDestination,
  resolveFinDestination,
  type FinDestination,
} from '@/lib/finDestinations';
import { onFinThreadReset } from '@/lib/finThreadReset';
import type { Wallet } from '@/lib/types';
import { FinMark } from '@/components/brand/FinMark';
import { PinSheet } from '@/components/PinSheet';
import { FinLive } from '@/components/FinLive';
import {
  interruptible,
  listen,
  releaseInterruptible,
  requestMicPermission,
  startUtterance,
  stopSpeaking,
  voiceAvailable,
} from '@/lib/finVoice';
import { askFinFromPhone, finStatusLine } from '@/lib/finAsk';
import { remainderToSpeak, type FinChatStatus } from '@workspace/fin-voice';

const AT_BOTTOM_THRESHOLD_PX = 96;

const CONVERSATION_KEY = ['ai', 'fin', 'conversation'] as const;
const CONVERSATIONS_KEY = ['ai', 'fin', 'conversations'] as const;

export interface FinAnswer {
  reply: string;
  sentences: string[];
  ok: boolean;
  /** The question was replaced by a newer one or Fin was stopped. */
  cancelled: boolean;
}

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
  const sendingRef = useRef(false);
  /** The question on its way, so a new spoken question or a stop can cancel it. */
  const activeAsk = useRef<AbortController | null>(null);
  /** Fin's reply as it streams in, shown in the "thinking" row until the full reply arrives. */
  const [streamText, setStreamText] = useState('');
  const [netStatus, setNetStatus] = useState<FinChatStatus | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  /**
   * Which action is waiting on a PIN, if any.
   *
   * Held here rather than on the action itself so the sheet is a single instance: two actions in one
   * reply must not be able to raise two PIN prompts at once.
   */
  const [pinFor, setPinFor] = useState<
    { messageIndex: number; actionIndex: number; label: string } | null
  >(null);
  const [pinError, setPinError] = useState<string | undefined>(undefined);
  const [pinBusy, setPinBusy] = useState(false);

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

  useEffect(() => {
    if (hydrated.current || !savedQ.data) return;
    hydrated.current = true;
    if (savedQ.data.turns?.length) setMessages(turnsToMessages(savedQ.data.turns));
  }, [savedQ.data]);

  useEffect(() => {
    return onFinThreadReset(() => {
      setMessages([]);
      setInput('');
      hydrated.current = false;
      setHistoryOpen(false);
    });
  }, []);

  const scrollToEnd = () => {
    requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated: true }));
  };

  useEffect(() => {
    if (messages.length > 0 && atBottom) scrollToEnd();
  }, [messages.length, sending, atBottom]);

  const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distance = contentSize.height - contentOffset.y - layoutMeasurement.height;
    setAtBottom(distance < AT_BOTTOM_THRESHOLD_PX);
  };

  const sendMessage = async (
    text: string,
    opts: {
      voice?: boolean;
      onSentence?: (sentence: string, index: number) => void;
      onStatus?: (status: FinChatStatus) => void;
    } = {},
  ): Promise<FinAnswer> => {
    const body = text.trim();
    const nothing: FinAnswer = { reply: '', sentences: [], ok: false, cancelled: true };
    if (!body) return nothing;
    if (sendingRef.current) {
      // A typed question waits its turn; a spoken one replaces the question still on its way.
      if (!opts.voice) return nothing;
      activeAsk.current?.abort();
    }
    setInput('');
    const optimistic: FinMessageModel = { role: 'user', text: body, ts: Date.now(), sending: true };
    setMessages((prev) => [...prev, optimistic]);
    sendingRef.current = true;
    setSending(true);
    setStreamText('');
    setNetStatus(null);
    const controller = interruptible();
    activeAsk.current = controller;
    const streamed: string[] = [];
    try {
      const result = await askFinFromPhone(body, {
        voice: opts.voice,
        signal: controller.signal,
        onSentence: (sentence, index) => {
          if (activeAsk.current !== controller) return;
          streamed.push(sentence);
          setStreamText(streamed.join(' '));
          opts.onSentence?.(sentence, index);
        },
        onStatus: (status) => {
          if (activeAsk.current !== controller) return;
          setNetStatus(status);
          opts.onStatus?.(status);
        },
      });
      setMessages((prev) => prev.map((m) => (m === optimistic ? { ...m, sending: false } : m)));
      if (result.failure === 'aborted') return nothing;
      const data = result.data as { actions?: unknown; destinations?: unknown };
      const reply = result.reply || 'I could not answer that just now. Please try again.';
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: reply,
          ts: Date.now(),
          degraded: Boolean(result.degraded),
          actions: Array.isArray(data.actions) && result.ok ? (data.actions as FinAction[]) : undefined,
          // Filtered here rather than at render: an id this build does not know how to open must not
          // become a row that does nothing when tapped.
          destinations: result.ok && Array.isArray(data.destinations)
            ? (data.destinations as FinDestination[]).filter(isRenderableFinDestination)
            : undefined,
        },
      ]);
      if (result.ok) {
        qc.invalidateQueries({ queryKey: CONVERSATION_KEY });
        qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      }
      return { reply, sentences: result.sentences, ok: result.ok, cancelled: false };
    } finally {
      releaseInterruptible(controller);
      if (activeAsk.current === controller) {
        activeAsk.current = null;
        sendingRef.current = false;
        setSending(false);
        setStreamText('');
        setNetStatus(null);
      }
    }
  };

  /**
   * Ask aloud: Fin starts speaking the first checked sentence while the rest is still being written,
   * and the rest follows as it arrives. Resolves when Fin has finished speaking (or was stopped).
   */
  const askAloud = async (
    text: string,
    hooks: { onSpeaking?: () => void; onText?: (text: string) => void; onStatus?: (s: FinChatStatus) => void } = {},
  ): Promise<FinAnswer> => {
    const utterance = startUtterance({ onStart: hooks.onSpeaking });
    const spoken: string[] = [];
    const answer = await sendMessage(text, {
      voice: true,
      onStatus: hooks.onStatus,
      onSentence: (sentence) => {
        spoken.push(sentence);
        utterance.push(sentence);
        hooks.onText?.(spoken.join(' '));
      },
    });
    if (answer.cancelled) {
      utterance.cancel();
      return answer;
    }
    hooks.onText?.(answer.reply);
    for (const s of remainderToSpeak(spoken, answer).sentences) utterance.push(s);
    utterance.end();
    await utterance.done;
    return answer;
  };

  // ── Voice ────────────────────────────────────────────────────────────────────────────────
  // Tap the mic to say one question; Fin answers aloud and in the chat. "Live" is a hands-free
  // conversation. Both need a build with the speech modules; without them neither button shows.
  const canVoice = voiceAvailable();
  const [listening, setListening] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const stopMic = useRef<() => void>(() => {});

  const onMic = async () => {
    if (listening) {
      stopMic.current();
      return;
    }
    stopSpeaking();
    if (!(await requestMicPermission())) {
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', text: 'I need microphone access to hear you. You can turn it on in your phone settings.', ts: Date.now() },
      ]);
      return;
    }
    setListening(true);
    stopMic.current = listen({
      onPartial: (t) => setInput(t),
      onError: (message) => {
        setListening(false);
        setInput('');
        setMessages((prev) => [...prev, { role: 'assistant', text: message, ts: Date.now() }]);
      },
      onFinal: async (t) => {
        setListening(false);
        if (!t) {
          setInput('');
          return;
        }
        void askAloud(t);
      },
    });
  };

  useEffect(() => () => stopSpeaking(), []);

  const confirmAction = async (messageIndex: number, actionIndex: number) => {
    const action = messages[messageIndex]?.actions?.[actionIndex];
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

    /*
     * Nothing Fin offers needs a PIN any more.
     *
     * Setting up automatic saving was the one thing that did, and it moved to the Vault screen for
     * exactly that reason — a standing instruction to take money every week should not be confirmed
     * from a chat bubble. The server's `PIN_REQUIRED_ACTIONS` is empty as a result.
     *
     * This branch stays because a proposal recorded before that change can still be sitting in a
     * customer's open chat with `requiresPin` on it, and the server still checks the stored flag. If
     * one is tapped, the sheet must appear rather than the confirmation failing with a 401 the
     * customer cannot act on.
     */
    if (action.requiresPin) {
      setPinFor({ messageIndex, actionIndex, label: action.label });
      return;
    }

    await runAction(messageIndex, actionIndex, patch);
  };

  /**
   * Send the confirmation and report what the backend actually did.
   *
   * `done` is set only on a 2xx, which the server returns only after the write succeeded. A failure
   * carries the server's own message so the customer is told the real reason rather than a generic
   * one — and never told it worked when it did not.
   */
  const runAction = async (
    messageIndex: number,
    actionIndex: number,
    patch: (next: Partial<FinAction>) => void,
    pin?: string,
  ) => {
    const action = messages[messageIndex]?.actions?.[actionIndex];
    if (!action) return;

    patch({ status: 'running', error: undefined });

    try {
      const body = pin ? { ...action.body, pin } : action.body;
      const result: any =
        action.method === 'PUT'
          ? await api.put(action.endpoint, body)
          : await api.post(action.endpoint, body);

      /*
       * "Done" requires the server to have SAID it is done.
       *
       * A resolved request is not the same thing. This used to mark the button done on any 2xx,
       * which meant anything that answered without throwing — a changed response shape, a proxy
       * page, a future endpoint that accepts and queues — would read as success. A customer told
       * their money is arranged when it is not has been lied to, and they will not find out until
       * the contribution does not happen.
       *
       * So the confirmation is explicit: `success: true`, or `alreadyExecuted` for a replayed tap.
       * Anything else is a failure, and says so.
       */
      const confirmed = result?.success === true || result?.alreadyExecuted === true;
      if (!confirmed) {
        setPinFor(null);
        patch({
          status: 'failed',
          error:
            typeof result?.message === 'string'
              ? result.message
              : 'That did not go through. Please try again.',
        });
        return;
      }

      patch({
        status: 'done',
        error: undefined,
        // The server's own words, so the button reflects what was really recorded.
        result: typeof result?.message === 'string' ? result.message : undefined,
        /*
         * Where to go next, when the server offered somewhere.
         *
         * Creating a Vault is the case: Fin opens it, and the automatic saving on it needs the PIN and
         * so belongs to the Vault screen. Rather than the customer being told to go and find it, the
         * card they just tapped grows a link straight to it.
         */
        destination:
          result?.destination && isRenderableFinDestination(result.destination)
            ? (result.destination as FinDestination)
            : undefined,
      });
      setPinFor(null);
      setPinError(undefined);

      const key = queryKeyForFinActionKind(action.kind) ?? queryKeyForFinAction(action.endpoint);
      if (key) qc.invalidateQueries({ queryKey: [key] });
      // The outcome is appended to the thread server-side, so refresh it rather than inventing a
      // local message that could disagree with what Fin now knows.
      qc.invalidateQueries({ queryKey: CONVERSATION_KEY });
    } catch (e) {
      const message =
        e instanceof ApiError
          ? e.status === 429
            ? 'Too many requests just now. Wait a moment and try again.'
            : e.message
          : 'That did not save. Please try again.';

      // A rejected PIN keeps the sheet open so it can be retried; the action is still pending
      // server-side because the PIN is checked before the action is claimed.
      if (pin && e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        setPinError(message);
        patch({ status: 'idle', error: undefined });
        return;
      }

      setPinFor(null);
      patch({ status: 'failed', error: message });
    }
  };

  const newChat = useMutation({
    mutationFn: () => api.post('/api/ai/fin/conversation/new'),
    onSuccess: () => {
      setMessages([]);
      setInput('');
      hydrated.current = true;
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
      {}
      <View style={[styles.header, { paddingTop: headerTopPad, borderBottomColor: colors.border }]}>
        <View style={styles.headerRow}>
          {}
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

        {}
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
        {}
        <View style={styles.listWrap}>
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(m, i) => `${m.ts}-${i}`}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
          onScroll={handleScroll}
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
                  {}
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
                    {streamText || finStatusLine(netStatus)}
                  </Text>
                </View>
              </View>
            ) : null
          }
        />

        {}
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

        {}
        <View style={[styles.composer, { borderTopColor: colors.border, paddingBottom: tabBarHeight + 8 }]}>
          <TextInput
            value={input}
            onChangeText={setInput}
            placeholder={listening ? 'Listening…' : 'Ask about your finances…'}
            placeholderTextColor={colors.mutedForeground}
            style={[styles.composerInput, { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground }]}
            multiline
          />
          {canVoice && !input.trim() && !listening ? (
            <>
              <TouchableOpacity
                onPress={() => void onMic()}
                disabled={sending}
                style={[styles.sendBtn, { backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, opacity: sending ? 0.4 : 1 }]}
                accessibilityLabel="Speak to Fin"
                testID="fin-mic"
              >
                <Feather name="mic" size={19} color={colors.foreground} />
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => setLiveOpen(true)}
                disabled={sending}
                style={[styles.sendBtn, { backgroundColor: colors.primaryFill, opacity: sending ? 0.4 : 1 }]}
                accessibilityLabel="Start a live voice conversation with Fin"
                testID="fin-live"
              >
                <Feather name="radio" size={19} color={colors.primaryForeground} />
              </TouchableOpacity>
            </>
          ) : listening ? (
            <TouchableOpacity
              onPress={() => void onMic()}
              style={[styles.sendBtn, { backgroundColor: colors.destructive }]}
              accessibilityLabel="Stop listening"
              testID="fin-mic-stop"
            >
              <Feather name="square" size={16} color="#FFFFFF" />
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              onPress={() => sendMessage(input)}
              disabled={!input.trim() || sending}
              style={[styles.sendBtn, { backgroundColor: colors.primaryFill, opacity: !input.trim() || sending ? 0.4 : 1 }]}
              accessibilityLabel="Send"
            >
              <Feather name="send" size={18} color={colors.primaryForeground} />
            </TouchableOpacity>
          )}
        </View>
      </KeyboardAvoidingView>

      {canVoice ? (
        <FinLive
          visible={liveOpen}
          onClose={() => setLiveOpen(false)}
          ask={(text, hooks) => askAloud(text, hooks)}
        />
      ) : null}

      <HistorySheet
        visible={historyOpen}
        onClose={() => setHistoryOpen(false)}
        enabled={historyOpen && !!user}
        onSelect={(id) => openConversation.mutate(id)}
        onNewChat={() => newChat.mutate()}
        busy={newChat.isPending || openConversation.isPending}
      />

      {/*
        The same PIN sheet the Vault and Subscription screens use, for the same reason: an action
        that authorises future debits is a mandate, and Fin does not get a weaker gate than the rest
        of the app. The PIN goes straight out with the confirmation — it is never typed into the
        conversation, never stored with the action, and never logged.
      */}
      <PinSheet
        visible={pinFor !== null}
        onDismiss={() => {
          setPinFor(null);
          setPinError(undefined);
        }}
        onComplete={async (pin) => {
          if (!pinFor) return;
          const { messageIndex, actionIndex } = pinFor;
          setPinBusy(true);
          setPinError(undefined);
          try {
            await runAction(
              messageIndex,
              actionIndex,
              (next) =>
                setMessages((prev) =>
                  prev.map((m, mi) =>
                    mi !== messageIndex || !m.actions
                      ? m
                      : {
                          ...m,
                          actions: m.actions.map((a, ai) =>
                            ai === actionIndex ? { ...a, ...next } : a,
                          ),
                        },
                  ),
                ),
              pin,
            );
          } finally {
            setPinBusy(false);
          }
        }}
        label="Enter your PIN"
        subtitle={pinFor?.label}
        error={pinError}
        loading={pinBusy}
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

function FinBubble({
  message,
  colors,
  onConfirmAction,
}: {
  message: FinMessageModel;
  colors: ReturnType<typeof useColors>;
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
          {}
          {message.degraded && (
            <Text style={[styles.msgTime, { color: colors.warning }]}>from your records</Text>
          )}
        </View>

        {}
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
                  {}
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

                  {/*
                    Where to go next, shown only once the action has actually run.

                    A Vault Fin opens is empty and has no schedule — the automatic part needs the
                    transaction PIN and is set on the Vault screen. This is the link there, and it
                    appears on `done` rather than up front because before the tap there is no Vault
                    to open.
                  */}
                  {done && action.destination ? (
                    <DestinationLink destination={action.destination} colors={colors} />
                  ) : null}
                </View>
              );
            })
          : null}

        {/*
          Screens offered alongside the reply itself, for a request Fin cannot carry out.

          Rendered apart from the action cards on purpose. An action card is a thing that HAPPENS
          when tapped and reports back; this only moves the customer to another screen. Making it
          look like a confirm button would promise the first and deliver the second.
        */}
        {!isUser && message.destinations?.length
          ? message.destinations.map((destination, index) => (
              <View
                key={`${destination.destination}-${destination.vaultId ?? 'none'}-${index}`}
                style={[
                  styles.actionCard,
                  { backgroundColor: colors.secondary, borderColor: colors.border },
                ]}
              >
                <Text style={[styles.actionSummary, { color: colors.foreground }]}>
                  {destination.summary}
                </Text>
                <DestinationLink destination={destination} colors={colors} />
              </View>
            ))
          : null}
      </View>
    </View>
  );
}

/**
 * A row that opens a screen. Deliberately not styled as a confirm button.
 *
 * Tapping it performs no request and changes nothing — the chevron and the outlined, unfilled
 * treatment are the visual difference between "this will do something to your money" and "this takes
 * you somewhere". A customer who cannot tell those apart taps the wrong one.
 */
function DestinationLink({
  destination,
  colors,
}: {
  destination: FinDestination;
  colors: ReturnType<typeof useColors>;
}) {
  const href = resolveFinDestination(destination);
  if (!href) return null;

  return (
    <TouchableOpacity
      onPress={() => router.push(href)}
      accessibilityRole="link"
      accessibilityLabel={destination.label}
      style={[styles.destinationLink, { borderColor: colors.primary }]}
    >
      <Text style={[styles.destinationLinkText, { color: colors.primary }]}>
        {destination.label}
      </Text>
      <Feather name="chevron-right" size={15} color={colors.primary} />
    </TouchableOpacity>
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
  finTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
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
  welcomeTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17 },
  welcomeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20, paddingHorizontal: 12 },
  openers: { width: '100%', gap: 8, marginTop: 6 },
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
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.12,
    shadowRadius: 6,
    elevation: 3,
  },
  jumpLatestText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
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
    minHeight: 44,
  },
  actionButtonText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  /*
   * Outlined, not filled. A filled button in this chat means "confirm and something happens to your
   * money"; this only opens a screen, and the two must not look alike.
   */
  destinationLink: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    borderRadius: 12,
    borderWidth: 1.5,
    paddingHorizontal: 16,
    minHeight: 44,
  },
  destinationLinkText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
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
  sheetBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 16, gap: 12 },
  sheetHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sheetTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17 },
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
  sheetEmptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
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
