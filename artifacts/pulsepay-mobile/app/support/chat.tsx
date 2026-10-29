import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { AssistMark } from '@/components/brand/AssistMark';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useLiveChat, type LiveChatMessage, type LiveChatSession } from '@/lib/liveChat';
import { HandoverForm } from '@/components/HandoverForm';
import { useAuth } from '@/context/AuthContext';
import { useAccountNumber } from '@/hooks/useAccountNumber';

const GREETING =
  "Hi! You're chatting with PulsePay Support. Ask me anything and I'll do my best to help. " +
  "If it's something the team needs to handle, I'll bring one of them in.";


/**
 * The conversation itself is always on white paper, in every theme, like Kuda's chat: dark text,
 * grey bubbles for us, outlined white bubbles for the customer. Only the screen chrome follows the theme.
 */
const CHAT = {
  paper: '#FFFFFF',
  ink: '#1C1A1F',
  muted: '#6B6870',
  ours: '#F1F0F3',
  theirs: '#FFFFFF',
  line: '#E3E1E6',
} as const;

export default function SupportChatScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const flatListRef = useRef<FlatList>(null);
  const { user } = useAuth();
  const { accountNumber } = useAccountNumber();

  const {
    session,
    sessions,
    messages,
    live,
    loading,
    sending,
    waiting,
    connected,
    closed,
    loadError,
    send,
    startNew,
    reload,
    refreshSessions,
    openSession,
    noteDraftChanged,
  } = useLiveChat();

  // Opened from Messages: a past chat by id, or a fresh one from the new-chat button.
  const params = useLocalSearchParams<{ session?: string; new?: string }>();
  const openedFromParams = useRef(false);
  useEffect(() => {
    if (openedFromParams.current || loading) return;
    openedFromParams.current = true;
    const id = Number(params.session);
    if (Number.isInteger(id) && id > 0 && session?.id !== id) void openSession(id).catch(() => undefined);
    else if (params.new === '1' && session && session.status !== 'HUMAN_ACTIVE') void startNew().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading]);

  // The chat is white in every theme, so the status bar icons are dark here.
  useFocusEffect(
    useCallback(() => {
      const entry = StatusBar.pushStackEntry({ barStyle: 'dark-content', animated: true });
      return () => StatusBar.popStackEntry(entry);
    }, []),
  );

  const [input, setInput] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const draftVersion = useRef(0);

  const subtitle = session?.status === 'HUMAN_ACTIVE'
    ? `${session.agentName || 'A support agent'} is on this chat`
    : session?.status === 'ESCALATION_PENDING'
      ? 'Waiting for a support agent'
      : session?.status === 'RESOLVED'
        ? 'This chat has been resolved'
        : 'Usually replies in a few minutes';

  const onSend = useCallback(async () => {
    const text = input.trim();
    if (!text || sending || closed) return;
    const submittedVersion = draftVersion.current;
    setSendError(null);
    try {
      // Send it, and nothing else. Whether a person is needed is the assistant's call, made from the
      // reply it returns — the customer never escalates themselves. See the [HANDOVER] path server-side.
      await send(text);
      if (draftVersion.current === submittedVersion) setInput('');
    } catch (error) {
      setSendError(error instanceof Error && error.message ? error.message : 'Could not send your message.');
    }
  }, [input, sending, closed, send]);

  const onStartNew = useCallback(async () => {
    setShowHistory(false);
    setSendError(null);
    try {
      await startNew();
      setInput('');
    } catch (error) {
      setSendError(error instanceof Error && error.message ? error.message : 'Could not start a new chat.');
    }
  }, [startNew]);

  const onOpenHistory = useCallback(async () => {
    setShowHistory((v) => !v);
    try {
      await refreshSessions();
    } catch {
      // The hook exposes the load error below while preserving the current conversation.
    }
  }, [refreshSessions]);

  const agentPhoto = session?.agentPhotoUrl ?? null;
  const renderMessage = useCallback(
    ({ item }: { item: LiveChatMessage }) => {
      const isCustomer = item.author === 'customer';

      if (item.author === 'system') {
        return (
          <View style={styles.systemRow}>
            <Text style={[styles.systemText, { color: CHAT.muted }]}>{item.text}</Text>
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
              {isAgent && agentPhoto ? (
                <Image source={{ uri: agentPhoto }} style={styles.avatarPhoto} contentFit="cover" />
              ) : isAgent ? (
                <Feather name="user" size={13} color={colors.success} />
              ) : (
                <AssistMark size={13} color={colors.primary} strokeWidth={2} />
              )}
            </View>
          )}
          <View style={styles.bubbleColumn}>
            {}
            {isAgent && (
              <Text style={[styles.authorName, { color: CHAT.muted }]}>
                {item.authorName ?? 'PulsePay Support'}
              </Text>
            )}
            <View
              style={[
                styles.bubble,
                isCustomer
                  ? { backgroundColor: CHAT.theirs, borderWidth: 1, borderColor: CHAT.line, borderBottomRightRadius: 6 }
                  : { backgroundColor: CHAT.ours, borderBottomLeftRadius: 6 },
              ]}
            >
              <Text style={[styles.bubbleText, { color: CHAT.ink }]}>
                {item.text}
              </Text>
            </View>
          </View>
        </View>
      );
    },
    [colors, agentPhoto],
  );

  const renderHistoryRow = useCallback(
    (s: LiveChatSession) => (
      <TouchableOpacity
        key={s.id}
        onPress={() => {
          setShowHistory(false);
          void openSession(s.id).catch(() => undefined);
        }}
        style={[styles.historyRow, { borderColor: CHAT.line, backgroundColor: CHAT.ours }]}
        testID={`chat-history-${s.id}`}
      >
        <View style={styles.flex}>
          <Text style={[styles.historyTitle, { color: CHAT.ink }]} numberOfLines={1}>
            {s.title || 'Support chat'}
          </Text>
          {!!s.preview && (
            <Text style={[styles.historyPreview, { color: CHAT.muted }]} numberOfLines={1}>
              {s.preview}
            </Text>
          )}
        </View>
        {s.status === 'RESOLVED' ? (
          <Text style={[styles.historyBadge, { color: colors.mutedForeground }]}>Resolved</Text>
        ) : (
          <View style={[styles.openDot, { backgroundColor: colors.success }]} />
        )}
      </TouchableOpacity>
    ),
    [colors, openSession],
  );

  return (
    <View style={[styles.flex, { backgroundColor: CHAT.paper }]}>
      <ChatHeader
        agent={session?.agentName ?? null}
        agentPhoto={agentPhoto}
        title="PulsePay Support"
        subtitle={subtitle}
        right={
          <View style={styles.headerActions}>
            {}
            {!!session && (
              <TouchableOpacity
                onPress={onStartNew}
                accessibilityRole="button"
                accessibilityLabel="Start a new chat"
                testID="button-header-new-chat"
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <Feather name="edit" size={18} color={CHAT.muted} />
              </TouchableOpacity>
            )}
            <TouchableOpacity
              onPress={onOpenHistory}
              accessibilityRole="button"
              accessibilityLabel="Previous chats"
              testID="button-chat-history"
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <Feather name="clock" size={18} color={CHAT.muted} />
            </TouchableOpacity>
          </View>
        }
      />

      {}
      {!!session && !closed && (waiting || !live) && (
        <View style={styles.statusStrip}>
          <View
            style={[
              styles.liveDot,
              { backgroundColor: live ? colors.success : colors.warning },
            ]}
          />
          <Text style={[styles.statusText, { color: CHAT.muted }]} testID="chat-status">
            {waiting
              ? 'Waiting for a support agent'
              : connected
                ? `${session.agentName || 'A support agent'} is connected`
                : 'Reconnecting…'}
          </Text>
          {}
          {}
        </View>
      )}

      {}
      {showHistory && (
        <View style={[styles.historyPanel, { borderColor: CHAT.line, backgroundColor: CHAT.paper }]} testID="chat-history-panel">
          <Text style={[styles.historyHeading, { color: CHAT.muted }]}>Previous chats</Text>
          {sessions.length === 0 ? (
            <Text style={[styles.historyEmpty, { color: CHAT.muted }]}>
              Nothing here yet.
            </Text>
          ) : (
            <ScrollView style={styles.historyScroll} keyboardShouldPersistTaps="handled">
              {sessions.map(renderHistoryRow)}
            </ScrollView>
          )}
        </View>
      )}

      {(loadError || sendError) && (
        <View
          style={[styles.errorBanner, { borderColor: colors.destructive, backgroundColor: `${colors.destructive}12` }]}
          testID="chat-error"
        >
          <Feather name="alert-circle" size={14} color={colors.destructive} />
          <Text style={[styles.errorText, { color: colors.destructive }]}>
            {sendError || loadError}
          </Text>
        </View>
      )}

      <KeyboardAvoidingView
        style={[styles.flex, { backgroundColor: CHAT.paper }]}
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
            style={{ backgroundColor: CHAT.paper }}
            contentContainerStyle={[styles.messagesList, { paddingBottom: 12 }]}
            onContentSizeChange={() => flatListRef.current?.scrollToEnd({ animated: true })}
            ListHeaderComponent={
              <Text style={[styles.intro, { color: CHAT.muted }]}>Ask us anything, or share your feedback.</Text>
            }
            ListEmptyComponent={
              <View style={[styles.messageBubbleWrap, styles.assistantBubbleWrap]}>
                <View style={[styles.avatar, { backgroundColor: `${colors.primary}18` }]}>
                  <AssistMark size={13} color={colors.primary} strokeWidth={2} />
                </View>
                <View style={styles.bubbleColumn}>
                  <View style={[styles.bubble, { backgroundColor: CHAT.ours, borderBottomLeftRadius: 6 }]}>
                    <Text style={[styles.bubbleText, { color: CHAT.ink }]}>{GREETING}</Text>
                  </View>
                </View>
              </View>
            }
            ListFooterComponent={
              session && session.status === 'AI_ACTIVE' && session.triage?.humanRequested && !sending ? (
                <HandoverForm
                  sessionId={session.id}
                  email={user?.email ?? null}
                  accountNumber={accountNumber ?? null}
                  accent={colors.primaryFill}
                  onSubmitted={() => void reload().catch(() => undefined)}
                />
              ) : sending ? (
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
              { backgroundColor: CHAT.paper, borderTopColor: CHAT.line, paddingBottom: bottomPad + 12 },
            ]}
            testID="chat-closed-bar"
          >
            <Text style={[styles.closedText, { color: CHAT.muted }]}>
              This chat has been resolved. Start a new chat if you need anything else.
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
                backgroundColor: CHAT.paper,
                borderTopColor: CHAT.line,
                paddingBottom: bottomPad + 12,
              },
            ]}
          >
            <TextInput
              value={input}
              onChangeText={(value) => {
                ++draftVersion.current;
                noteDraftChanged();
                setSendError(null);
                setInput(value);
              }}
              placeholder={connected || waiting ? 'Message our support team…' : 'Ask PulsePay Support…'}
              placeholderTextColor={CHAT.muted}
              style={[
                styles.input,
                {
                  backgroundColor: CHAT.ours,
                  borderColor: CHAT.line,
                  color: CHAT.ink,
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

/** A white header, like Kuda's chat: back, the support mark, the title and who is on the chat. */
/** The team, as on Kuda: the PulsePay mark, then the agent on this chat, or the team's initials. */
const TEAM = ['S', 'T'];

function ChatHeader({
  title,
  subtitle,
  right,
  agent,
  agentPhoto,
}: {
  title: string;
  subtitle: string;
  right?: React.ReactNode;
  agent: string | null;
  agentPhoto: string | null;
}) {
  const faces = agent ? [agent.charAt(0).toUpperCase()] : TEAM;
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.chatHeader, { paddingTop: insets.top + 8, borderBottomColor: CHAT.line }]}>
      <TouchableOpacity onPress={() => router.back()} hitSlop={12} accessibilityRole="button" accessibilityLabel="Back">
        <Feather name="arrow-left" size={24} color={CHAT.ink} />
      </TouchableOpacity>
      <View style={styles.faces} accessibilityLabel="PulsePay support team">
        <View style={[styles.face, { backgroundColor: CHAT.ours, zIndex: 3 }]}>
          <AssistMark size={16} color={CHAT.ink} strokeWidth={2} />
        </View>
        {agent && agentPhoto ? (
          <View style={[styles.face, styles.faceOverlap, { zIndex: 2, overflow: 'hidden' }]}>
            <Image source={{ uri: agentPhoto }} style={styles.facePhoto} contentFit="cover" />
          </View>
        ) : (
          faces.map((f, i) => (
            <View key={`${f}-${i}`} style={[styles.face, styles.faceOverlap, { backgroundColor: '#D0472F', zIndex: 2 - i }]}>
              <Text style={styles.faceText}>{f}</Text>
            </View>
          ))
        )}
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={[styles.chatHeaderTitle, { color: CHAT.ink }]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.85}>
          {title}
        </Text>
        {/* Two lines allowed, so "Usually replies in a few minutes" is never cut off. */}
        <View style={styles.chatHeaderSubRow}>
          <Feather name="clock" size={12} color={CHAT.muted} style={{ marginTop: 2 }} />
          <Text style={[styles.chatHeaderSub, { color: CHAT.muted }]} numberOfLines={2}>{subtitle}</Text>
        </View>
      </View>
      {right}
    </View>
  );
}

const styles = StyleSheet.create({
  chatHeader: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingBottom: 12, backgroundColor: '#FFFFFF', borderBottomWidth: StyleSheet.hairlineWidth },
  faces: { flexDirection: 'row', alignItems: 'center' },
  face: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center', borderWidth: 2, borderColor: '#FFFFFF' },
  faceOverlap: { marginLeft: -10 },
  facePhoto: { width: '100%', height: '100%' },
  avatarPhoto: { width: '100%', height: '100%', borderRadius: 999 },
  faceText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 13, color: '#FFFFFF' },
  chatHeaderTitle: { fontFamily: 'PlusJakartaSans_800ExtraBold', fontSize: 17 },
  chatHeaderSubRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 5, marginTop: 1 },
  chatHeaderSub: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, flexShrink: 1, lineHeight: 16 },
  flex: { flex: 1 },
  loadingWrap: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  messagesList: { paddingHorizontal: 16, paddingTop: 12 },
  messageBubbleWrap: { flexDirection: 'row', marginBottom: 12, paddingRight: 4 },
  userBubbleWrap: { justifyContent: 'flex-end' },
  assistantBubbleWrap: { justifyContent: 'flex-start', alignItems: 'flex-start' },
  bubbleColumn: { maxWidth: '78%', flexShrink: 1 },
  authorName: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11,
    marginBottom: 3,
    marginLeft: 2,
  },
  avatar: {
    overflow: 'hidden',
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
    flexShrink: 1,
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
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 14 },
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
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    marginHorizontal: 16,
    marginTop: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  errorText: {
    flex: 1,
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  intro: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, textAlign: 'center', marginBottom: 16, marginTop: 4 },
  input: {
    flex: 1,
    height: 50,
    borderRadius: 25,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
  },
  sendButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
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
});
