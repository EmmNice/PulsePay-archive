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
      if (wantsHuman(text)) await requestAgent();
    } catch {
    }
  }, [input, sending, closed, send, requestAgent]);

  const onRequestAgent = useCallback(async () => {
    setEscalating(true);
    try {
      await requestAgent();
    } catch {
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
                <AssistMark size={13} color={colors.primary} strokeWidth={2} />
              )}
            </View>
          )}
          <View style={styles.bubbleColumn}>
            {}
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
      {}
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

      {}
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
          {}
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

      {}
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

      {}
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

        {}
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
