import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { HandoffForm, type HandoffResult } from '@/components/HandoffForm';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api } from '@/lib/api';
import { wantsHuman } from '@/lib/humanHandoffIntent';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  ticketReference?: string | null;
  /**
   * What this row IS.
   *
   * Added because the handoff form now lives in the stream rather than in a modal over
   * it. Optional and defaulting to `'text'` so every existing append site is unchanged
   * — a discriminant that had to be set everywhere would be a discriminant somebody
   * forgets.
   */
  kind?: 'text' | 'handoff';
  /** `kind: 'handoff'` only — the transcript frozen at the moment the form appeared. */
  transcript?: string;
  /** `kind: 'handoff'` only — prefills the note. */
  initialReason?: string;
  /**
   * `kind: 'handoff'` only — set once submitted.
   *
   * Held on the MESSAGE, not in the form's own state, because `FlatList` unmounts rows
   * that scroll out of view. A reference living only in the component would disappear
   * from a long conversation, which is the exact failure moving off the modal was meant
   * to fix.
   */
  handoffResult?: HandoffResult | null;
}

interface ChatResponse {
  reply: string;
  handover: boolean;
  ticketReference?: string | null;
}

/**
 * PulseAssist support chat screen.
 *
 * The customer can ask questions before filing a formal case. If the AI
 * determines it cannot resolve the issue, a support ticket is created
 * automatically and escalated to a human agent.
 */
export default function SupportChatScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const flatListRef = useRef<FlatList>(null);

  const [aiAvailable, setAiAvailable] = useState<boolean | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      text: "Hi! You're chatting with PulsePay Support. Ask me anything about PulsePay and I'll do my best to help. If I can't resolve it, I'll create a support case for you.",
    },
  ]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);

  /**
   * The conversation, formatted for an agent to read.
   *
   * Sent with a handoff so whoever picks it up already knows what was tried. Being made to
   * explain the whole problem a second time is the actual complaint people have about being
   * transferred; the waiting is secondary.
   */
  const buildTranscript = useCallback(
    (extra?: string) =>
      [
        ...messages
          // `welcome` is our own greeting, and a handoff row is a FORM — neither is
          // something anybody said. Without the second filter the agent's transcript
          // would carry a blank "PulsePay Support:" line where the form sits.
          .filter((m) => m.id !== 'welcome' && m.kind !== 'handoff')
          .map((m) => `${m.role === 'user' ? 'Customer' : 'PulsePay Support'}: ${m.text}`),
        ...(extra ? [`Customer: ${extra}`] : []),
      ].join('\n'),
    [messages],
  );

  /**
   * Put the handoff form into the conversation.
   *
   * Was `openHandoff`, which set `handoffVisible` and raised a bottom sheet over the
   * chat. The form is now a turn in the stream: it appears where the customer is
   * looking, does not cover the message that asked them to confirm their details, and
   * leaves its reference behind in the transcript once submitted.
   *
   * The transcript is frozen HERE, at the moment the form appears, rather than being
   * read when the customer presses send. Otherwise anything typed into the chat while
   * the form sat open would be spliced into the history an agent receives, out of
   * order.
   *
   * Only ever one form at a time — tapping "Talk to a human" twice should not stack two.
   */
  const appendHandoffForm = useCallback(
    (reason?: string) => {
      const transcript = buildTranscript(reason);
      setMessages((prev) => {
        if (prev.some((m) => m.kind === 'handoff' && !m.handoffResult)) return prev;
        return [
          ...prev,
          {
            id: `h-${Date.now()}`,
            role: 'assistant',
            text: '',
            kind: 'handoff',
            transcript,
            initialReason: reason?.trim() ?? '',
            handoffResult: null,
          },
        ];
      });
    },
    [buildTranscript],
  );

  /** Records the reference on the message, so it survives the row being recycled. */
  const completeHandoff = useCallback((id: string, result: HandoffResult) => {
    setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, handoffResult: result } : m)));
  }, []);

  /** "Keep chatting instead" — drop the form back out of the conversation. */
  const dismissHandoff = useCallback((id: string) => {
    setMessages((prev) => prev.filter((m) => m.id !== id));
  }, []);

  // Check AI availability before allowing chat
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

  const send = useCallback(async () => {
    const text = input.trim();
    if (!text || sending) return;

    const userMsg: ChatMessage = { id: `u-${Date.now()}`, role: 'user', text };
    setMessages((prev) => [...prev, userMsg]);
    setInput('');

    /*
     * A request for a person is answered by fetching a person, not by asking the model what
     * it thinks about that.
     *
     * This is checked before the request is sent, and returns without sending it. The old
     * behaviour was to hand "I want to speak to a human" to the assistant and hope it chose
     * to emit [HANDOVER]; when it did not, the customer was given a list of support channels —
     * one of which was this very chat — and no person was ever told.
     *
     * Intercepting is also simply faster and cheaper: no round trip, no model spend, and the
     * form opens in the same frame as the message appears.
     */
    if (wantsHuman(text)) {
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          text: "Of course. I just need to confirm a couple of details and I'll pass you to a member of our team.",
        },
      ]);
      // The form arrives as the next turn, directly under that message — which is why
      // the message can say "a couple of details" and have them be visible.
      appendHandoffForm(text);
      return;
    }

    /*
     * Known to be down: answer locally rather than spending a round trip to be told so.
     *
     * The composer stays enabled on purpose even when the assistant is offline — a disabled
     * text box gives the customer nothing to do and no explanation. Typing still works, and
     * the reply names the escalation that does work.
     */
    if (aiAvailable === false) {
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          text: "I'm offline at the moment, so I can't answer that myself. Tap “Talk to a human” and a member of our team will pick it up.",
        },
      ]);
      return;
    }

    setSending(true);

    try {
      const history = messages
        // Same two exclusions as `buildTranscript`: a handoff row has no text, and
        // sending an empty assistant turn to the model is noise it may try to explain.
        .filter((m) => m.id !== 'welcome' && m.kind !== 'handoff')
        .map((m) => ({ role: m.role, text: m.text }));

      const data = await api.post<ChatResponse>('/api/support/chat', {
        message: text,
        history,
      });

      const assistantMsg: ChatMessage = {
        id: `a-${Date.now()}`,
        role: 'assistant',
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
          role: 'assistant',
          // Names the button directly below this message rather than sending the customer off
          // to another screen to start again.
          text: "Sorry, I'm having trouble right now. Try again in a moment, or tap “Talk to a human” below and our team will pick this up.",
        },
      ]);
    } finally {
      setSending(false);
    }
  }, [input, sending, messages, appendHandoffForm, aiAvailable]);

  const renderMessage = useCallback(
    ({ item }: { item: ChatMessage }) => {
      /*
       * A handoff row is the form, not a bubble.
       *
       * Branching before the bubble styles rather than trying to fit three inputs into a
       * 78%-width speech bubble. `key` is not needed — FlatList supplies it — but the
       * form's own state resets by remounting, which is what `dismissHandoff` then
       * re-adding relies on.
       */
      if (item.kind === 'handoff') {
        return (
          <HandoffForm
            transcript={item.transcript}
            initialReason={item.initialReason}
            result={item.handoffResult ?? null}
            onSubmitted={(result) => completeHandoff(item.id, result)}
            onCollapse={() => dismissHandoff(item.id)}
          />
        );
      }

      const isUser = item.role === 'user';
      return (
        <View
          style={[
            styles.messageBubbleWrap,
            isUser ? styles.userBubbleWrap : styles.assistantBubbleWrap,
          ]}
        >
          {!isUser && (
            <View style={[styles.avatar, { backgroundColor: `${colors.primary}18` }]}>
              <Feather name="message-circle" size={12} color={colors.primary} />
            </View>
          )}
          <View
            style={[
              styles.bubble,
              isUser
                ? { backgroundColor: colors.primary }
                : { backgroundColor: colors.card, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
            ]}
          >
            <Text
              style={[
                styles.bubbleText,
                { color: isUser ? colors.primaryForeground : colors.foreground },
              ]}
            >
              {item.text}
            </Text>
            {item.ticketReference && (
              <TouchableOpacity
                onPress={() =>
                  router.push({
                    pathname: '/support/[reference]',
                    params: { reference: item.ticketReference! },
                  })
                }
                style={styles.ticketLink}
              >
                <Text style={[styles.ticketLinkText, { color: colors.primary }]}>
                  View case {item.ticketReference} →
                </Text>
              </TouchableOpacity>
            )}
          </View>
        </View>
      );
    },
    // completeHandoff/dismissHandoff are stable, but listed so a future change to
    // either cannot silently leave a stale closure behind in a memoised row.
    [colors, completeHandoff, dismissHandoff],
  );

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      {/*
        The customer-facing name is PulsePay Support. PulseAssist is the engine behind
        it and is credited in the subtitle — it is not a product the customer talks to.
      */}
      <ScreenHeader title="PulsePay Support" subtitle="Powered by PulseAssist" />

      {/*
        The chat renders immediately. It is not gated on /api/ai/status.

        It used to be: `aiAvailable === null` painted a full-screen spinner, so opening
        support meant watching a spinner until a network round trip finished before the
        composer even existed. On a slow Nigerian connection that is seconds of nothing on a
        screen somebody has opened because they already have a problem — and the probe is not
        load-bearing. Nothing about typing a question requires knowing the model's health in
        advance; the send itself finds out, and the handoff path needs no model at all.

        When the probe does come back negative it shows as a banner above the conversation
        rather than replacing it, so "the assistant is down" never removes the customer's
        ability to reach a person.
      */}
      {aiAvailable === false && (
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
            onPress={() => appendHandoffForm()}
            accessibilityRole="button"
            testID="button-handoff-from-unavailable"
          >
            <Text style={[styles.offlineBannerAction, { color: colors.primary }]}>Talk to a human</Text>
          </TouchableOpacity>
        </View>
      )}

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 90 : 0}
      >
        <FlatList
          ref={flatListRef}
          data={messages}
          keyExtractor={(m) => m.id}
          renderItem={renderMessage}
          contentContainerStyle={[styles.messagesList, { paddingBottom: 12 }]}
          onContentSizeChange={() =>
            flatListRef.current?.scrollToEnd({ animated: true })
          }
          ListFooterComponent={
            sending ? (
              <View style={[styles.messageBubbleWrap, styles.assistantBubbleWrap]}>
                <View style={[styles.avatar, { backgroundColor: `${colors.primary}18` }]}>
                  <Feather name="message-circle" size={12} color={colors.primary} />
                </View>
                <ActivityIndicator size="small" color={colors.primary} />
              </View>
            ) : null
          }
        />

        {/*
          Always visible, never buried in a menu.
          A customer who wants a person should not have to discover the phrasing that triggers
          escalation, and should not have to ask the assistant for permission first. The
          keyword path in `send` covers people who type the request; this covers everyone else.
        */}
        <TouchableOpacity
          onPress={() => appendHandoffForm()}
          style={[
            styles.handoffBar,
            { backgroundColor: colors.card, borderColor: colors.border },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Talk to a human"
          testID="button-open-handoff"
        >
          <Feather name="user" size={13} color={colors.primary} />
          <Text style={[styles.handoffBarText, { color: colors.primary }]}>
            Talk to a human
          </Text>
        </TouchableOpacity>

        <View
          style={[
            styles.inputRow,
            { backgroundColor: colors.background, borderTopColor: colors.border, paddingBottom: bottomPad + 12 },
          ]}
        >
          <TextInput
            value={input}
            onChangeText={setInput}
            placeholder="Type your question..."
            placeholderTextColor={colors.mutedForeground}
            style={[
              styles.input,
              {
                backgroundColor: colors.card,
                borderColor: colors.border,
                color: colors.foreground,
              },
            ]}
            editable={!sending}
            onSubmitEditing={send}
            returnKeyType="send"
          />
          <TouchableOpacity
            onPress={send}
            disabled={!input.trim() || sending}
            style={[
              styles.sendButton,
              {
                backgroundColor: input.trim() && !sending ? colors.primary : colors.muted,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Send message"
          >
            <Feather
              name="send"
              size={18}
              color={input.trim() && !sending ? colors.primaryForeground : colors.mutedForeground}
            />
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>

    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  messagesList: { paddingHorizontal: 16, paddingTop: 12 },
  messageBubbleWrap: { flexDirection: 'row', marginBottom: 12 },
  userBubbleWrap: { justifyContent: 'flex-end' },
  assistantBubbleWrap: { justifyContent: 'flex-start', alignItems: 'flex-start' },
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
    maxWidth: '78%',
    borderRadius: 18,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  bubbleText: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 20,
  },
  ticketLink: { marginTop: 8 },
  ticketLinkText: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12.5,
    textDecorationLine: 'underline',
  },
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
  /*
   * The full-screen "unavailable" styles that lived here — centered, unavailableTitle,
   * unavailableText, backButton, backButtonText, secondaryAction, secondaryActionText —
   * were removed with the blocking states they belonged to. The chat no longer replaces
   * itself with a spinner or an error page; it renders immediately and degrades to the
   * banner below.
   */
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
  handoffBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 8,
  },
  handoffBarText: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12.5,
  },
});
