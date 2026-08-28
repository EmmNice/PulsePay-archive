import React, { useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { Button } from '@/components/Button';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { api, ApiError, formatDate, formatNaira } from '@/lib/api';
import {
  computeProgress,
  messageAuthorLabel,
  ticketStatusTone,
  type SupportTicketDetail,
  type TicketMessage,
  type TicketTone,
} from '@/lib/supportLogic';

function toneColor(tone: TicketTone, colors: ReturnType<typeof useColors>): string {
  if (tone === 'success') return colors.success;
  if (tone === 'warning') return colors.warning;
  return colors.primary;
}

function formatMessageTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${formatDate(iso)}, ${d.toLocaleTimeString('en-NG', { hour: 'numeric', minute: '2-digit' })}`;
}

export default function TicketDetailScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const { reference } = useLocalSearchParams<{ reference: string }>();

  const [reply, setReply] = useState('');
  const [assistQuestion, setAssistQuestion] = useState('');
  const [showAssist, setShowAssist] = useState(false);
  const [reopenReason, setReopenReason] = useState('');
  const [showReopen, setShowReopen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const queryKey = ['support', 'ticket', reference] as const;
  const { data: ticket, isLoading, isError } = useQuery({
    queryKey,
    queryFn: () => api.get<SupportTicketDetail>(`/api/support/tickets/${reference}`),
    enabled: !!reference,
    // An agent may reply while the customer is on the page.
    refetchInterval: 20_000,
    retry: 1,
  });

  const refresh = () => qc.invalidateQueries({ queryKey });
  const onError = (e: unknown) =>
    setActionError(e instanceof ApiError ? e.message : 'Something went wrong. Please try again.');

  const sendReply = useMutation({
    mutationFn: () => api.post(`/api/support/tickets/${reference}/messages`, { body: reply.trim() }),
    onSuccess: () => {
      setReply('');
      setActionError(null);
      refresh();
    },
    onError,
  });

  const askAssistant = useMutation({
    mutationFn: () =>
      api.post<{ escalated: boolean; degraded: boolean }>(
        `/api/support/tickets/${reference}/assist`,
        { message: assistQuestion.trim() },
      ),
    onSuccess: () => {
      setAssistQuestion('');
      setShowAssist(false);
      setActionError(null);
      refresh();
    },
    onError,
  });

  const requestHuman = useMutation({
    mutationFn: () => api.post(`/api/support/tickets/${reference}/escalate`),
    onSuccess: () => {
      setActionError(null);
      refresh();
    },
    onError,
  });

  const confirmResolution = useMutation({
    mutationFn: () => api.post(`/api/support/tickets/${reference}/confirm`),
    onSuccess: () => {
      setActionError(null);
      refresh();
      qc.invalidateQueries({ queryKey: ['support', 'tickets'] });
    },
    onError,
  });

  const reopen = useMutation({
    mutationFn: () => api.post(`/api/support/tickets/${reference}/reopen`, { reason: reopenReason.trim() }),
    onSuccess: () => {
      setReopenReason('');
      setShowReopen(false);
      setActionError(null);
      refresh();
    },
    onError,
  });

  if (isLoading) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Support case" />
        <ActivityIndicator style={styles.loader} color={colors.primary} />
      </View>
    );
  }

  if (isError || !ticket) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Support case" />
        <View style={styles.empty}>
          <Feather name="alert-circle" size={38} color={colors.mutedForeground} />
          <Text style={[styles.emptyTitle, { color: colors.foreground }]}>We couldn't find that case</Text>
          <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
            Check the reference, or open your list of cases.
          </Text>
          <Button title="Back to support" onPress={() => router.replace('/support')} style={{ marginTop: 8 }} />
        </View>
      </View>
    );
  }

  const tone = toneColor(ticketStatusTone(ticket.status), colors);
  const progress = computeProgress(ticket.status, ticket.journey);
  const isClosed = ticket.status === 'closed';
  const isResolved = ticket.status === 'resolved';

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title={`Case ${ticket.reference}`} />
      <KeyboardAwareScrollViewCompat
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {/* Header card */}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.headerTop}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.ref, { color: colors.mutedForeground }]}>{ticket.reference}</Text>
              <Text style={[styles.subject, { color: colors.foreground }]}>{ticket.subject}</Text>
              <Text style={[styles.meta, { color: colors.mutedForeground }]}>
                {ticket.categoryLabel} · {ticket.issueLabel} · opened {formatDate(ticket.createdAt)}
              </Text>
            </View>
            <View style={[styles.badge, { backgroundColor: `${tone}18` }]}>
              <Text style={[styles.badgeText, { color: tone }]}>{ticket.statusLabel}</Text>
            </View>
          </View>

          {/* Progress tracker */}
          <View style={styles.progress}>
            {progress.steps.map((s, i) => {
              const dotColor = s.done ? colors.success : s.active ? tone : colors.border;
              return (
                <View key={s.step} style={styles.progressStep}>
                  {i > 0 && (
                    <View
                      style={[
                        styles.progressLine,
                        { backgroundColor: s.done || progress.steps[i - 1].done ? colors.success : colors.border },
                      ]}
                    />
                  )}
                  <View style={[styles.progressDot, { backgroundColor: dotColor, borderColor: dotColor }]}>
                    {s.done && <Feather name="check" size={11} color={colors.successForeground} />}
                  </View>
                  <Text
                    style={[
                      styles.progressLabel,
                      {
                        color: s.active ? colors.foreground : colors.mutedForeground,
                        fontFamily: s.active ? 'PlusJakartaSans_600SemiBold' : 'PlusJakartaSans_400Regular',
                      },
                    ]}
                    numberOfLines={2}
                  >
                    {s.label}
                  </Text>
                </View>
              );
            })}
          </View>

          <Text style={[styles.statusHelp, { color: colors.mutedForeground }]}>{ticket.statusHelp}</Text>
        </View>

        {/* Attached transaction */}
        {ticket.transaction && (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.cardHeading, { color: colors.foreground }]}>Transaction on this case</Text>
            <View style={styles.txDl}>
              {ticket.transaction.reference && (
                <TxRow label="Reference" value={ticket.transaction.reference} colors={colors} mono />
              )}
              {ticket.transaction.amount != null && (
                <TxRow label="Amount" value={formatNaira(Number(ticket.transaction.amount))} colors={colors} strong />
              )}
              {ticket.transaction.type && <TxRow label="Type" value={ticket.transaction.type} colors={colors} />}
              {ticket.transaction.status && <TxRow label="Status" value={ticket.transaction.status} colors={colors} />}
              {ticket.transaction.counterparty && (
                <TxRow label="Other party" value={ticket.transaction.counterparty} colors={colors} />
              )}
            </View>
          </View>
        )}

        {/* Resolution */}
        {ticket.resolution && (
          <View style={[styles.card, { backgroundColor: `${colors.success}10`, borderColor: `${colors.success}40` }]}>
            <View style={styles.resolutionTop}>
              <Feather name="check-circle" size={18} color={colors.success} />
              <Text style={[styles.cardHeading, { color: colors.foreground }]}>Resolution</Text>
            </View>
            <Text style={[styles.resolutionText, { color: colors.foreground }]}>{ticket.resolution}</Text>
            {isResolved && (
              <View style={styles.resolutionActions}>
                <Button
                  title="This is resolved"
                  size="sm"
                  onPress={() => confirmResolution.mutate()}
                  loading={confirmResolution.isPending}
                  style={{ flex: 1 }}
                />
                {ticket.canReopen && (
                  <Button
                    title="Still not resolved"
                    size="sm"
                    variant="outline"
                    onPress={() => setShowReopen((v) => !v)}
                    style={{ flex: 1 }}
                  />
                )}
              </View>
            )}
            {isResolved && !ticket.canReopen && (
              <Text style={[styles.footNote, { color: colors.mutedForeground }]}>
                This case has been reopened the maximum number of times. If it is still wrong, create
                a new ticket and we'll take a fresh look.
              </Text>
            )}
          </View>
        )}

        {/* Reopen form */}
        {showReopen && (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.cardHeading, { color: colors.foreground }]}>What is still wrong?</Text>
            <TextInput
              value={reopenReason}
              onChangeText={setReopenReason}
              placeholder="Tell us what hasn't been fixed."
              placeholderTextColor={colors.mutedForeground}
              multiline
              textAlignVertical="top"
              style={[styles.textarea, { backgroundColor: colors.background, borderColor: colors.border, color: colors.foreground }]}
            />
            <View style={styles.resolutionActions}>
              <Button
                title="Reopen case"
                size="sm"
                onPress={() => reopen.mutate()}
                loading={reopen.isPending}
                disabled={!reopenReason.trim() || reopen.isPending}
                style={{ flex: 1 }}
              />
              <Button title="Cancel" size="sm" variant="ghost" onPress={() => setShowReopen(false)} style={{ flex: 1 }} />
            </View>
            <Text style={[styles.footNote, { color: colors.mutedForeground }]}>
              {ticket.reopensRemaining} reopen{ticket.reopensRemaining === 1 ? '' : 's'} remaining on this case.
            </Text>
          </View>
        )}

        {/* Conversation */}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, padding: 0 }]}>
          <View style={[styles.convHeader, { borderBottomColor: colors.border }]}>
            <Text style={[styles.cardHeading, { color: colors.foreground }]}>Case history</Text>
          </View>
          <View style={styles.thread}>
            {ticket.messages.map((m) => (
              <MessageBubble key={m.id} message={m} colors={colors} />
            ))}
          </View>

          {isClosed ? (
            <View style={[styles.closedNote, { borderTopColor: colors.border, backgroundColor: colors.muted }]}>
              <Text style={[styles.closedText, { color: colors.mutedForeground }]}>
                This case is closed. Its history stays here for your records — create a new ticket if
                you need anything else.
              </Text>
            </View>
          ) : (
            <View style={[styles.replyRow, { borderTopColor: colors.border }]}>
              <TextInput
                value={reply}
                onChangeText={setReply}
                placeholder="Add a message to this case…"
                placeholderTextColor={colors.mutedForeground}
                style={[styles.replyInput, { backgroundColor: colors.background, borderColor: colors.border, color: colors.foreground }]}
                multiline
              />
              <TouchableOpacity
                onPress={() => sendReply.mutate()}
                disabled={!reply.trim() || sendReply.isPending}
                style={[
                  styles.sendBtn,
                  { backgroundColor: colors.primaryFill, opacity: !reply.trim() || sendReply.isPending ? 0.5 : 1 },
                ]}
                accessibilityLabel="Send message"
              >
                {sendReply.isPending ? (
                  <ActivityIndicator size="small" color={colors.primaryForeground} />
                ) : (
                  <Feather name="send" size={18} color={colors.primaryForeground} />
                )}
              </TouchableOpacity>
            </View>
          )}
        </View>

        {/* Assistance */}
        {ticket.assistantAvailable && (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={styles.assistTop}>
              <View style={[styles.assistIcon, { backgroundColor: `${colors.primary}18` }]}>
                <Feather name="message-circle" size={16} color={colors.primary} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.cardHeading, { color: colors.foreground }]}>Need help with this case?</Text>
                <Text style={[styles.assistSub, { color: colors.mutedForeground }]}>
                  PulsePay Support has already read your report{ticket.transaction ? ' and the transaction' : ''}.
                </Text>
              </View>
            </View>

            {showAssist ? (
              <View style={{ gap: 10, marginTop: 12 }}>
                <TextInput
                  value={assistQuestion}
                  onChangeText={setAssistQuestion}
                  placeholder="Ask about this case…"
                  placeholderTextColor={colors.mutedForeground}
                  multiline
                  textAlignVertical="top"
                  style={[styles.textarea, { backgroundColor: colors.background, borderColor: colors.border, color: colors.foreground }]}
                />
                <View style={styles.resolutionActions}>
                  <Button
                    title="Ask PulsePay Support"
                    size="sm"
                    onPress={() => askAssistant.mutate()}
                    loading={askAssistant.isPending}
                    disabled={!assistQuestion.trim() || askAssistant.isPending}
                    style={{ flex: 1 }}
                  />
                  <Button title="Cancel" size="sm" variant="ghost" onPress={() => setShowAssist(false)} style={{ flex: 1 }} />
                </View>
              </View>
            ) : (
              <View style={[styles.resolutionActions, { marginTop: 12 }]}>
                <Button title="Ask PulsePay Support" size="sm" onPress={() => setShowAssist(true)} style={{ flex: 1 }} />
                <Button
                  title="Talk to a human"
                  size="sm"
                  variant="outline"
                  onPress={() => requestHuman.mutate()}
                  loading={requestHuman.isPending}
                  style={{ flex: 1 }}
                />
              </View>
            )}
          </View>
        )}

        {actionError && <Text style={[styles.error, { color: colors.destructive }]}>{actionError}</Text>}

        <View style={styles.securityNote}>
          <Feather name="shield" size={12} color={colors.mutedForeground} />
          <Text style={[styles.securityText, { color: colors.mutedForeground }]}>
            PulsePay staff will never ask for your PIN, password or one-time codes.
          </Text>
        </View>
      </KeyboardAwareScrollViewCompat>
    </View>
  );
}

function MessageBubble({ message: m, colors }: { message: TicketMessage; colors: ReturnType<typeof useColors> }) {
  if (m.author === 'system') {
    return (
      <View style={styles.systemRow}>
        <Text style={[styles.systemText, { color: colors.mutedForeground, borderColor: colors.border, backgroundColor: colors.muted }]}>
          {m.body}
        </Text>
      </View>
    );
  }
  const mine = m.author === 'customer';
  return (
    <View style={[styles.msgRow, mine && styles.msgRowMine]}>
      {!mine && (
        <View style={[styles.msgAvatar, { backgroundColor: colors.primaryFill }]}>
          <Feather name={m.author === 'ai' ? 'message-circle' : 'headphones'} size={13} color={colors.primaryForeground} />
        </View>
      )}
      <View
        style={[
          styles.bubble,
          mine
            ? { backgroundColor: colors.primaryFill, borderTopRightRadius: 4 }
            : { backgroundColor: colors.muted, borderTopLeftRadius: 4 },
        ]}
      >
        <Text style={[styles.bubbleText, { color: mine ? colors.primaryForeground : colors.foreground }]}>
          {m.body}
        </Text>
        <Text
          style={[
            styles.bubbleMeta,
            { color: mine ? `${colors.primaryForeground}B0` : colors.mutedForeground },
          ]}
        >
          {messageAuthorLabel(m.author, m.authorName)} · {formatMessageTime(m.createdAt)}
        </Text>
      </View>
    </View>
  );
}

function TxRow({
  label,
  value,
  colors,
  mono,
  strong,
}: {
  label: string;
  value: string;
  colors: ReturnType<typeof useColors>;
  mono?: boolean;
  strong?: boolean;
}) {
  return (
    <View style={styles.txRow}>
      <Text style={[styles.txLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <Text
        style={[
          styles.txValue,
          {
            color: colors.foreground,
            fontFamily: strong ? 'Outfit_600SemiBold' : 'PlusJakartaSans_500Medium',
            fontSize: mono ? 11.5 : 13,
          },
        ]}
        numberOfLines={2}
      >
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 60 },
  content: { paddingHorizontal: 20, paddingTop: 4, gap: 14 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 60, paddingHorizontal: 40 },
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16 },
  headerTop: { flexDirection: 'row', gap: 10 },
  ref: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  subject: { fontFamily: 'Outfit_700Bold', fontSize: 17, marginTop: 2 },
  meta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 4 },
  badge: { alignSelf: 'flex-start', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 14 },
  badgeText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5 },
  progress: { flexDirection: 'row', marginTop: 18 },
  progressStep: { flex: 1, alignItems: 'center', gap: 6 },
  progressLine: { position: 'absolute', top: 11, right: '50%', left: '-50%', height: 2 },
  progressDot: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1,
  },
  progressLabel: { fontSize: 10.5, textAlign: 'center', lineHeight: 13 },
  statusHelp: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19, marginTop: 16 },
  cardHeading: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  txDl: { gap: 8, marginTop: 12 },
  txRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  txLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  txValue: { flexShrink: 1, textAlign: 'right' },
  resolutionTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  resolutionText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20, marginTop: 8 },
  resolutionActions: { flexDirection: 'row', gap: 10, marginTop: 14 },
  footNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17, marginTop: 10 },
  convHeader: { paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  thread: { padding: 16, gap: 12 },
  systemRow: { alignItems: 'center' },
  systemText: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 11.5,
    textAlign: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 20,
    paddingHorizontal: 12,
    paddingVertical: 6,
    overflow: 'hidden',
  },
  msgRow: { flexDirection: 'row', gap: 8, alignItems: 'flex-end', maxWidth: '100%' },
  msgRowMine: { flexDirection: 'row-reverse' },
  msgAvatar: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  bubble: { maxWidth: '78%', borderRadius: 16, paddingHorizontal: 14, paddingVertical: 10 },
  bubbleText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20 },
  bubbleMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 10.5, marginTop: 4 },
  closedNote: { borderTopWidth: StyleSheet.hairlineWidth, padding: 16 },
  closedText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  replyRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 10, borderTopWidth: StyleSheet.hairlineWidth, padding: 12 },
  replyInput: {
    flex: 1,
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    maxHeight: 100,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14.5,
  },
  sendBtn: { width: 44, height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  assistTop: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  assistIcon: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  assistSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 3, lineHeight: 18 },
  textarea: {
    borderWidth: 1.5,
    borderRadius: 12,
    padding: 12,
    minHeight: 90,
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14.5,
  },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  securityNote: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 4 },
  securityText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, textAlign: 'center' },
});
