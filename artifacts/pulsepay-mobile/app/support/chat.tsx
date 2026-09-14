import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { AssistMark } from '@/components/brand/AssistMark';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api } from '@/lib/api';
import { wantsHuman } from '@/lib/humanHandoffIntent';
import { useLiveChat, type LiveChatMessage, type LiveChatSession } from '@/lib/liveChat';

/**
 * PulsePay Support — one live conversation, kept.
 *
 * ## What changed, and why
 *
 * This screen used to hold the conversation in component state and POST each turn to
 * `/api/support/chat`. Three consequences, all reported:
 *
 *   1. Leaving the screen lost the thread. Nothing was stored, so "what did support tell me" had
 *      no answer.
 *   2. Asking for a person raised a form that opened a CASE and replied by email. A customer
 *      sitting in a chat was told to go and answer an email to carry on the same conversation.
 *   3. Nothing arrived on its own. An agent's reply appeared only if the customer happened to
 *      send something else.
 *
 * The conversation now lives on the server with a gapless `seq` per message, and a WebSocket
 * delivers additions as they happen. A human takes over IN PLACE: the assistant's turns, the
 * customer's, and an agent's are the same thread in the same order, and a takeover is a change of
 * author rather than a move to another surface.
 *
 * ## What the socket is and is not
 *
 * It only delivers. Every send is an ordinary authenticated POST, so a dropped socket costs the
 * customer immediacy and nothing else — they can still send, and anything missed arrives on the
 * next read. The previous live chat on this platform was removed for relaying messages over a
 * socket with nothing checked per message, and that must not come back.
 *
 * ## Closing is terminal
 *
 * When support closes a chat it stays closed: the composer goes away and the customer starts a new
 * one. A reopen would mean an agent who has finished and moved on is silently back on the hook for
 * a thread nobody is watching. The closed thread stays readable in the history list.
 */
/**
 * Shown when a conversation has no turns yet.
 *
 * A plain string rather than JSX text, so the apostrophes are real apostrophes rather than
 * `&apos;` entities — `support-brand.test.ts` pins this wording, and the customer-facing name is
 * PulsePay Support rather than the engine behind it.
 *
 * It is NOT a stored message. The old screen seeded local state with a fake assistant turn, which
 * then had to be filtered out of every transcript and every history payload by id. The thread is
 * server-held now, so a greeting that nobody said stays out of it.
 */
const GREETING =
  "Hi! You're chatting with PulsePay Support. Ask me anything and I'll do my best to help. " +
  "If I can't, I'll pass you to a member of our team.";

export default function SupportChatScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const flatListRef = useRef<FlatList>(null);

  const {
    session,
    sessions,
    messages,
    live,
    loading,
    sending,
    withAssistant,
    withAgent,
    closed,
    send,
    requestAgent,
    startNew,
    refreshSessions,
    openSession,
  } = useLiveChat();

  const [input, setInput] = useState('');
  const [aiAvailable, setAiAvailable] = useState<boolean | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [escalating, setEscalating] = useState(false);

  // Check assistant availability. Not gated on — see the banner note below.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const status = await api.get<{ available: boolean }>('/api/ai/status');
        if (!cancelled) setAiAvailable(status.available !== false);
      } catch {
        if (!cancelled) setAiAvailable(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const onSend = useCallback(async () => {
    const text = input.trim();
    if (!text || sending || closed) return;
    setInput('');
    try {
      await send(text);
      /*
       * A request for a person is answered by fetching a person.
       *
       * The message is sent FIRST so it is on the record either way, then the escalation is
       * requested directly rather than being left to the model to notice. The old screen handed
       * "I want to speak to a human" to the assistant and hoped it emitted a handover marker; when
       * it did not, the customer got a list of support channels — one of which was this chat — and
       * no person was ever told.
       *
       * `requestAgent` is idempotent server-side, so this is safe alongside the assistant deciding
       * to escalate the same turn.
       */
      if (wantsHuman(text)) await requestAgent();
    } catch {
      /*
       * Deliberately silent, and deliberately not a bubble.
       *
       * The thread is server-held now, so a failed send has not corrupted anything: the message
       * either exists or it does not, and the next read settles it. Injecting a fake "something
       * went wrong" turn would put a message in the transcript that no participant said, which an
       * agent then has to read past.
       */
    }
  }, [input, sending, closed, send, requestAgent]);

  const onRequestAgent = useCallback(async () => {
    setEscalating(true);
    try {
      await requestAgent();
    } catch {
      /* The status strip reflects the real state on the next read. */
    } finally {
      setEscalating(false);
    }
  }, [requestAgent]);

  const onStartNew = useCallback(async () => {
    setShowHistory(false);
    setInput('');
    await startNew();
  }, [startNew]);

  const onOpenHistory = useCallback(async () => {
    setShowHistory((v) => !v);
    await refreshSessions();
  }, [refreshSessions]);

  const renderMessage = useCallback(
    ({ item }: { item: LiveChatMessage }) => {
      const isCustomer = item.author === 'customer';

      /*
       * A system line is not somebody speaking — it is the thread reporting what happened to it
       * ("connecting you to a person", "this chat was closed"). Centred and quiet so it reads as a
       * state change rather than as a participant with an opinion.
       */
      if (item.author === 'system') {
        return (
          <View style={styles.systemRow}>
            <Text style={[styles.systemText, { color: colors.mutedForeground }]}>{item.text}</Text>
          </View>
        );
      }

      const isAgent = item.author === 'agent';
      return (
        <View
          style={[
            styles.messageBubbleWrap,
            isCustomer ? styles.userBubbleWrap : styles.assistantBubbleWrap,
          ]}
        >
          {!isCustomer && (
            <View
              style={[
                styles.avatar,
                { backgroundColor: isAgent ? `${colors.success}1F` : `${colors.primary}18` },
              ]}
            >
              {isAgent ? (
                <Feather name="user" size={13} color={colors.success} />
              ) : (
                /* The drawn mark, not a stock speech bubble — see components/brand/AssistMark.tsx. */
                <AssistMark size={13} color={colors.primary} strokeWidth={2} />
              )}
            </View>
          )}
          <View style={styles.bubbleColumn}>
            {/*
              Named only for an agent's turn. The assistant does not introduce itself on every
              message, and the agent's REAL name is never sent to the client — the server masks it
              to "PulsePay Support" so staff identities are not handed out.
            */}
            {isAgent && (
              <Text style={[styles.authorName, { color: colors.mutedForeground }]}>
                {item.authorName ?? 'PulsePay Support'}
              </Text>
            )}
            <View
              style={[
                styles.bubble,
                isCustomer
                  ? { backgroundColor: colors.primary }
                  : {
                      backgroundColor: colors.card,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: colors.border,
                    },
              ]}
            >
              <Text
                style={[
                  styles.bubbleText,
                  { color: isCustomer ? colors.primaryForeground : colors.foreground },
                ]}
              >
                {item.text}
              </Text>
            </View>
          </View>
        </View>
      );
    },
    [colors],
  );

  /** One row in the history list. */
  const renderHistoryRow = useCallback(
    (s: LiveChatSession) => (
      <TouchableOpacity
        key={s.id}
        onPress={() => {
          setShowHistory(false);
          void openSession(s.id);
        }}
        style={[styles.historyRow, { borderColor: colors.border, backgroundColor: colors.card }]}
        testID={`chat-history-${s.id}`}
      >
        <View style={styles.flex}>
          <Text style={[styles.historyTitle, { color: colors.foreground }]} numberOfLines={1}>
            {s.title || 'Support chat'}
          </Text>
          {!!s.preview && (
            <Text style={[styles.historyPreview, { color: colors.mutedForeground }]} numberOfLines={1}>
              {s.preview}
            </Text>
          )}
        </View>
        {s.status === 'CLOSED' ? (
          <Text style={[styles.historyBadge, { color: colors.mutedForeground }]}>Closed</Text>
        ) : (
          <View style={[styles.openDot, { backgroundColor: colors.success }]} />
        )}
      </TouchableOpacity>
    ),
    [colors, openSession],
  );

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      {/*
        The customer-facing name is PulsePay Support. PulseAssist is the engine behind it and is
        credited in the subtitle — it is not a product the customer talks to.
      */}
      <ScreenHeader
        title="PulsePay Support"
        subtitle={withAgent ? 'A member of our team is on this chat' : 'Powered by PulseAssist'}
        right={
          <TouchableOpacity
            onPress={onOpenHistory}
            accessibilityRole="button"
            accessibilityLabel="Previous chats"
            testID="button-chat-history"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <Feather name="clock" size={18} color={colors.mutedForeground} />
          </TouchableOpacity>
        }
      />

      {/*
        ── The status strip ──────────────────────────────────────────────────────
        Honest about the connection, because the customer's next move depends on it. "Reconnecting"
        while a person is typing is very different from a silent chat that looks fine — and the old
        screen could not tell the difference because nothing arrived on its own at all.

        Only shown once there is a live conversation; on a closed thread it would describe a socket
        that is deliberately not connected.
      */}
      {!!session && !closed && (
        <View style={styles.statusStrip}>
          <View
            style={[
              styles.liveDot,
              { backgroundColor: live ? colors.success : colors.warning },
            ]}
          />
          <Text style={[styles.statusText, { color: colors.mutedForeground }]} testID="chat-status">
            {live
              ? withAgent
                ? session.status === 'WAITING_AGENT'
                  ? 'Waiting for a member of our team'
                  : 'Connected to a member of our team'
                : 'Live'
              : 'Reconnecting…'}
          </Text>
          {/*
            An explicit way to reach a person, offered only while the assistant is handling it.
            A standing pill was reported as clutter on an assistant-first screen, so this sits in
            the status line instead — present, not shouting, and gone the moment it is redundant.
          */}
          {withAssistant && (
            <TouchableOpacity
              onPress={onRequestAgent}
              disabled={escalating}
              accessibilityRole="button"
              testID="button-request-agent"
            >
              <Text style={[styles.statusAction, { color: colors.primary }]}>
                {escalating ? 'Connecting…' : 'Talk to a person'}
              </Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      {/*
        The chat renders immediately. It is not gated on /api/ai/status.

        It used to be: `aiAvailable === null` painted a full-screen spinner, so opening support meant
        watching one until a network round trip finished before the composer even existed. On a slow
        connection that is seconds of nothing on a screen somebody opened because they already have
        a problem — and the probe is not load-bearing. Nothing about typing a question requires
        knowing the model's health in advance, and reaching a person needs no model at all.
      */}
      {aiAvailable === false && !withAgent && !closed && (
        <View
          style={[
            styles.offlineBanner,
            { backgroundColor: `${colors.warning}14`, borderColor: `${colors.warning}40` },
          ]}
          testID="banner-assistant-offline"
        >
          <Feather name="alert-circle" size={14} color={colors.warning} />
          <Text style={[styles.offlineBannerText, { color: colors.foreground }]}>
            The assistant is offline. You can still reach a member of our team.
          </Text>
          <TouchableOpacity
            onPress={onRequestAgent}
            accessibilityRole="button"
            testID="button-handoff-from-unavailable"
          >
            <Text style={[styles.offlineBannerAction, { color: colors.primary }]}>Talk to a person</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* ── Previous chats ── */}
      {showHistory && (
        <View style={[styles.historyPanel, { borderColor: colors.border }]} testID="chat-history-panel">
          <Text style={[styles.historyHeading, { color: colors.mutedForeground }]}>Previous chats</Text>
          {sessions.length === 0 ? (
            <Text style={[styles.historyEmpty, { color: colors.mutedForeground }]}>
              Nothing here yet.
            </Text>
          ) : (
            <ScrollView style={styles.historyScroll} keyboardShouldPersistTaps="handled">
              {sessions.map(renderHistoryRow)}
            </ScrollView>
          )}
        </View>
      )}

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 90 : 0}
      >
        {loading && messages.length === 0 ? (
          <View style={styles.loadingWrap}>
            <ActivityIndicator size="small" color={colors.primary} />
          </View>
        ) : (
          <FlatList
            ref={flatListRef}
            data={messages}
            keyExtractor={(m) => String(m.seq)}
            renderItem={renderMessage}
            contentContainerStyle={[styles.messagesList, { paddingBottom: 12 }]}
            onContentSizeChange={() => flatListRef.current?.scrollToEnd({ animated: true })}
            ListEmptyComponent={
              <View style={[styles.messageBubbleWrap, styles.assistantBubbleWrap]}>
                <View style={[styles.avatar, { backgroundColor: `${colors.primary}18` }]}>
                  <AssistMark size={13} color={colors.primary} strokeWidth={2} />
                </View>
                <View
                  style={[
                    styles.bubble,
                    {
                      backgroundColor: colors.card,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: colors.border,
                    },
                  ]}
                >
                  <Text style={[styles.bubbleText, { color: colors.foreground }]}>{GREETING}</Text>
                </View>
              </View>
            }
            ListFooterComponent={
              sending ? (
                <View style={[styles.messageBubbleWrap, styles.assistantBubbleWrap]}>
                  <View style={[styles.avatar, { backgroundColor: `${colors.primary}18` }]}>
                    <AssistMark size={13} color={colors.primary} strokeWidth={2} />
                  </View>
                  <ActivityIndicator size="small" color={colors.primary} />
                </View>
              ) : null
            }
          />
        )}

        {/*
          ── Closed is closed ──────────────────────────────────────────────────────
          No composer, and no way to type into a thread nobody is watching. Reopening would put an
          agent who has finished back on the hook silently, so the customer starts a new chat and
          this one stays readable in the history.
        */}
        {closed ? (
          <View
            style={[
              styles.closedBar,
              { borderTopColor: colors.border, paddingBottom: bottomPad + 12 },
            ]}
            testID="chat-closed-bar"
          >
            <Text style={[styles.closedText, { color: colors.mutedForeground }]}>
              This chat was closed by our team.
            </Text>
            <TouchableOpacity
              onPress={onStartNew}
              style={[styles.newChatButton, { backgroundColor: colors.primary }]}
              accessibilityRole="button"
              testID="button-start-new-chat"
            >
              <Feather name="plus" size={15} color={colors.primaryForeground} />
              <Text style={[styles.newChatText, { color: colors.primaryForeground }]}>
                Start a new chat
              </Text>
            </TouchableOpacity>
          </View>
        ) : (
          <View
            style={[
              styles.inputRow,
              {
                backgroundColor: colors.background,
                borderTopColor: colors.border,
                paddingBottom: bottomPad + 12,
              },
            ]}
          >
            <TextInput
              value={input}
              onChangeText={setInput}
              placeholder={withAgent ? 'Message our team…' : 'Type your question...'}
              placeholderTextColor={colors.mutedForeground}
              style={[
                styles.input,
                {
                  backgroundColor: colors.card,
                  borderColor: colors.border,
                  color: colors.foreground,
                },
              ]}
              /*
               * Stays editable while a send is in flight and while the socket is down. A disabled
               * composer gives the customer nothing to do and no explanation, and sending does not
               * depend on the socket — only receiving does.
               */
              onSubmitEditing={onSend}
              returnKeyType="send"
              testID="input-chat-message"
            />
            <TouchableOpacity
              onPress={onSend}
              disabled={!input.trim() || sending}
              style={[
                styles.sendButton,
                { backgroundColor: input.trim() && !sending ? colors.primary : colors.muted },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Send message"
              testID="button-send-message"
            >
              <Feather
                name="send"
                size={18}
                color={input.trim() && !sending ? colors.primaryForeground : colors.mutedForeground}
              />
            </TouchableOpacity>
          </View>
        )}
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loadingWrap: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  messagesList: { paddingHorizontal: 16, paddingTop: 12 },
  messageBubbleWrap: { flexDirection: 'row', marginBottom: 12 },
  userBubbleWrap: { justifyContent: 'flex-end' },
  assistantBubbleWrap: { justifyContent: 'flex-start', alignItems: 'flex-start' },
  bubbleColumn: { maxWidth: '78%' },
  authorName: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11,
    marginBottom: 3,
    marginLeft: 2,
  },
  avatar: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 8,
    marginTop: 2,
  },
  bubble: {
    borderRadius: 18,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  bubbleText: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 20,
  },
  systemRow: { alignItems: 'center', marginBottom: 12, paddingHorizontal: 24 },
  systemText: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 17,
    textAlign: 'center',
  },
  statusStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 16,
    paddingTop: 8,
  },
  liveDot: { width: 7, height: 7, borderRadius: 4 },
  statusText: {
    flex: 1,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
  },
  statusAction: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12,
  },
  historyPanel: {
    marginHorizontal: 16,
    marginTop: 10,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  historyHeading: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 6,
  },
  historyScroll: { maxHeight: 190 },
  historyEmpty: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12.5,
    paddingBottom: 8,
  },
  historyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginBottom: 6,
  },
  historyTitle: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 13,
  },
  historyPreview: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 11.5,
    marginTop: 1,
  },
  historyBadge: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11,
  },
  openDot: { width: 7, height: 7, borderRadius: 4 },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  input: {
    flex: 1,
    height: 44,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
  },
  sendButton: {
    width: 42,
    height: 42,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closedBar: {
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  closedText: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12.5,
    textAlign: 'center',
  },
  newChatButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 11,
  },
  newChatText: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 13.5,
  },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  offlineBannerText: {
    flex: 1,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12.5,
    lineHeight: 17,
  },
  offlineBannerAction: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12.5,
  },
});
