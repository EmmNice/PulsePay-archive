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
import { TalkToHumanSheet } from '@/components/TalkToHumanSheet';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api } from '@/lib/api';
import { wantsHuman } from '@/lib/humanHandoffIntent';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  ticketReference?: string | null;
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
  const [handoffVisible, setHandoffVisible] = useState(false);
  const [handoffReason, setHandoffReason] = useState('');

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
          .filter((m) => m.id !== 'welcome')
          .map((m) => `${m.role === 'user' ? 'Customer' : 'PulsePay Support'}: ${m.text}`),
        ...(extra ? [`Customer: ${extra}`] : []),
      ].join('\n'),
    [messages],
  );

  /** Opens the handoff form, recording what prompted it. */
  const openHandoff = useCallback((reason?: string) => {
    setHandoffReason(reason?.trim() ?? '');
    setHandoffVisible(true);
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
      openHandoff(text);
      return;
    }

    setSending(true);

    try {
      const history = messages
        .filter((m) => m.id !== 'welcome')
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
  }, [input, sending, messages, openHandoff]);

  const renderMessage = useCallback(
    ({ item }: { item: ChatMessage }) => {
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
    [colors],
  );

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      {/*
        The customer-facing name is PulsePay Support. PulseAssist is the engine behind
        it and is credited in the subtitle — it is not a product the customer talks to.
      */}
      <ScreenHeader title="PulsePay Support" subtitle="Powered by PulseAssist" />

      {aiAvailable === null ? (
        // Loading AI status
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : aiAvailable === false ? (
        // AI unavailable state
        <View style={styles.centered}>
          <Feather name="alert-circle" size={40} color={colors.mutedForeground} />
          <Text style={[styles.unavailableTitle, { color: colors.foreground }]}>
            Support chat is unavailable
          </Text>
          {/*
            This used to offer "Go back" and nothing else — a dead end at the one moment a
            person is most clearly needed. The assistant being down is not a reason to make
            the customer go and find another way in; it is the strongest possible reason to
            hand them straight to somebody.
          */}
          <Text style={[styles.unavailableText, { color: colors.mutedForeground }]}>
            The assistant is offline right now. You can still reach a member of our team.
          </Text>
          <TouchableOpacity
            onPress={() => openHandoff()}
            style={[styles.backButton, { backgroundColor: colors.primary }]}
            accessibilityRole="button"
            testID="button-handoff-from-unavailable"
          >
            <Text style={[styles.backButtonText, { color: colors.primaryForeground }]}>
              Talk to a human
            </Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => router.back()} style={styles.secondaryAction}>
            <Text style={[styles.secondaryActionText, { color: colors.mutedForeground }]}>
              Go back
            </Text>
          </TouchableOpacity>
        </View>
      ) : (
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
          onPress={() => openHandoff()}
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
      )}

      <TalkToHumanSheet
        visible={handoffVisible}
        onDismiss={() => setHandoffVisible(false)}
        transcript={buildTranscript()}
        initialReason={handoffReason}
      />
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
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  unavailableTitle: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 17,
    marginTop: 16,
    marginBottom: 8,
    textAlign: 'center',
  },
  unavailableText: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    marginBottom: 20,
  },
  backButton: {
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 10,
  },
  backButtonText: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 14,
  },
  secondaryAction: { paddingVertical: 12, marginTop: 4 },
  secondaryActionText: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13.5,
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
