import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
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
import { AttachmentList } from '@/components/AttachmentList';
import { useAttachmentPicker } from '@/hooks/useAttachmentPicker';
import { downloadAndShare } from '@/lib/fileShare';
import { attachmentPath, attachmentProblem, MAX_ATTACHMENTS_PER_REPORT } from '@/lib/supportAttachments';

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
  const { reference, uploadFailed } = useLocalSearchParams<{ reference: string; uploadFailed?: string }>();
  const pickAttachment = useAttachmentPicker();
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [attachNotice, setAttachNotice] = useState<string | null>(
    uploadFailed && Number(uploadFailed) > 0
      ? `${uploadFailed} ${Number(uploadFailed) === 1 ? 'photo' : 'photos'} could not be attached. Your report was sent — attach ${Number(uploadFailed) === 1 ? 'it' : 'them'} again below.`
      : null,
  );

  const [reopenReason, setReopenReason] = useState('');
  const [showReopen, setShowReopen] = useState(false);
  const [reply, setReply] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [saidUnresolved, setSaidUnresolved] = useState(false);

  const queryKey = ['support', 'ticket', reference] as const;
  const { data: ticket, isLoading, isError } = useQuery({
    queryKey,
    queryFn: () => api.get<SupportTicketDetail>(`/api/support/tickets/${reference}`),
    enabled: !!reference,
    refetchInterval: 20_000,
    retry: 1,
  });

  useFocusEffect(
    useCallback(() => {
      void qc.invalidateQueries({ queryKey });
    }, [reference]),
  );

  const refresh = () => qc.invalidateQueries({ queryKey });
  const onError = (e: unknown) =>
    setActionError(e instanceof ApiError ? e.message : 'Something went wrong. Please try again.');

  const answerSatisfaction = useMutation({
    mutationFn: (resolved: boolean) =>
      api.post(`/api/support/tickets/${reference}/confirm`, { resolved }),
    onSuccess: (_data, resolved) => {
      setActionError(null);
      if (!resolved) setSaidUnresolved(true);
      refresh();
      qc.invalidateQueries({ queryKey: ['support', 'tickets'] });
    },
    onError,
  });

  const sendMessage = useMutation({
    mutationFn: () => api.post(`/api/support/tickets/${reference}/messages`, { body: reply.trim() }),
    onSuccess: () => {
      setReply('');
      setActionError(null);
      refresh();
      qc.invalidateQueries({ queryKey: ['support', 'tickets'] });
    },
    onError,
  });

  const addAttachment = useMutation({
    mutationFn: async () => {
      const picked = await pickAttachment();
      if (!picked) return null;
      const problem = attachmentProblem(picked, ticket?.attachments?.length ?? 0);
      if (problem) throw new Error(problem);
      return api.upload(attachmentPath(reference!), 'file', { uri: picked.uri, name: picked.name, type: picked.type });
    },
    onSuccess: (done) => {
      if (!done) return;
      setAttachNotice(null);
      setActionError(null);
      refresh();
    },
    onError: (e) => setActionError(e instanceof Error ? e.message : 'Could not attach that file.'),
  });

  const openAttachment = async (id: string) => {
    const file = ticket?.attachments?.find((a) => String(a.id) === id);
    if (!file || !reference) return;
    setOpeningId(id);
    try {
      const result = await downloadAndShare({
        path: attachmentPath(reference, file.id),
        fallbackName: file.filename,
        dialogTitle: file.filename,
      });
      if (!result.ok) setActionError(result.message);
    } finally {
      setOpeningId(null);
    }
  };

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
  const isResolved = ticket.status === 'resolved';
  const isDeclined = ticket.status === 'declined';
  const isFinished = isResolved || isDeclined;

  const canConfirm = ticket.canConfirm ?? isResolved;
  const isClosed = ticket.isClosed ?? false;
  const reopenLimitReached = ticket.reopenLimitReached ?? false;
  const isTerminal = isClosed || reopenLimitReached;
  const askSatisfaction = isFinished && !isTerminal && !(ticket.satisfactionAnswered ?? false);

  const copy = async (value: string) => {
    await Clipboard.setStringAsync(value);
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title={`Case ${ticket.reference}`} />
      <KeyboardAwareScrollViewCompat
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.headerTop}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.ref, { color: colors.mutedForeground }]}>{ticket.reference}</Text>
              <Text style={[styles.subject, { color: colors.foreground }]}>{ticket.subject}</Text>
              <Text style={[styles.meta, { color: colors.mutedForeground }]}>
                {ticket.categoryLabel} · {ticket.issueLabel} · opened {formatDate(ticket.createdAt)}
              </Text>
            </View>
            {}
            <View
              style={[
                styles.badge,
                { backgroundColor: isClosed ? `${colors.mutedForeground}1A` : `${tone}18` },
              ]}
            >
              <Text style={[styles.badgeLabel, { color: colors.mutedForeground }]}>Case status</Text>
              <Text style={[styles.badgeText, { color: isClosed ? colors.mutedForeground : tone }]}>
                {isClosed ? 'Closed' : ticket.statusLabel}
              </Text>
            </View>
          </View>

          {}
          {!isFinished && (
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

          )}

          {}
          {!isFinished && (
            <Text style={[styles.statusHelp, { color: colors.mutedForeground }]}>{ticket.statusHelp}</Text>
          )}
        </View>

        {}
        {ticket.transaction && (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.cardHeading, { color: colors.foreground }]}>Transaction on this case</Text>
            <View style={styles.txDl}>
              {}
              {ticket.transaction.reference && (
                <TxRow
                  label="Reference"
                  value={ticket.transaction.reference}
                  colors={colors}
                  mono
                  onCopy={() => void copy(ticket.transaction!.reference!)}
                />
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

        {}
        {(ticket.attachments !== undefined || attachNotice) && (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.cardHeading, { color: colors.foreground }]}>Photos on this case</Text>
            {attachNotice ? (
              <Text style={[styles.error, { color: colors.warning }]}>{attachNotice}</Text>
            ) : null}
            <AttachmentList
              items={(ticket.attachments ?? []).map((a) => ({
                key: String(a.id),
                name: a.filename,
                sizeBytes: a.sizeBytes,
                isPdf: a.contentType === 'application/pdf',
              }))}
              onOpen={(key) => void openAttachment(key)}
              busyKey={openingId}
              canAdd={!ticket.isClosed && (ticket.attachments?.length ?? 0) < MAX_ATTACHMENTS_PER_REPORT && !addAttachment.isPending}
              onAdd={() => addAttachment.mutate()}
              addLabel={addAttachment.isPending ? 'Attaching…' : 'Attach a photo'}
            />
          </View>
        )}

        {ticket.resolution && (
          <View
            style={[
              styles.card,
              isDeclined
                ? { backgroundColor: `${colors.warning}10`, borderColor: `${colors.warning}40` }
                : { backgroundColor: `${colors.success}10`, borderColor: `${colors.success}40` },
            ]}
          >
            <View style={styles.resolutionTop}>
              <Feather
                name={isDeclined ? 'info' : 'check-circle'}
                size={18}
                color={isDeclined ? colors.warning : colors.success}
              />
              <Text style={[styles.cardHeading, { color: colors.foreground }]}>
                {isDeclined ? 'Our decision' : 'Resolution'}
              </Text>
            </View>
            <Text style={[styles.resolutionText, { color: colors.foreground }]}>{ticket.resolution}</Text>

            {}
            {isTerminal ? (
              <View style={styles.terminalBlock}>
                <Text style={[styles.terminalText, { color: colors.mutedForeground }]}>
                  {reopenLimitReached
                    ? "You've used all the reopens on this case. Need further help?"
                    : 'This case is closed. Need further help?'}
                </Text>
                <Button
                  title="Create new support ticket"
                  size="sm"
                  onPress={() => router.push('/support/create')}
                  testID="btn-new-ticket-from-closed"
                />
              </View>
            ) : askSatisfaction ? (
              <View style={styles.csat}>
                <Text style={[styles.csatQuestion, { color: colors.foreground }]}>
                  Was your issue resolved?
                </Text>
                <View style={styles.csatRow}>
                  <Button
                    title="Yes"
                    size="sm"
                    onPress={() => answerSatisfaction.mutate(true)}
                    loading={answerSatisfaction.isPending && answerSatisfaction.variables === true}
                    disabled={answerSatisfaction.isPending}
                    style={{ flex: 1 }}
                    testID="btn-csat-yes"
                  />
                  <Button
                    title="No"
                    size="sm"
                    variant="outline"
                    onPress={() => answerSatisfaction.mutate(false)}
                    loading={answerSatisfaction.isPending && answerSatisfaction.variables === false}
                    disabled={answerSatisfaction.isPending}
                    style={{ flex: 1 }}
                    testID="btn-csat-no"
                  />
                </View>
              </View>
            ) : (
              ticket.canReopen && (
                <View style={styles.resolutionActions}>
                  <Button
                    title={isDeclined ? 'I disagree' : 'Still not resolved'}
                    size="sm"
                    variant="outline"
                    onPress={() => setShowReopen((v) => !v)}
                    style={{ flex: 1 }}
                  />
                </View>
              )
            )}
          </View>
        )}

        {}
        {(showReopen || (saidUnresolved && ticket.canReopen)) && (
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

        {}
        {}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, padding: 0 }]}>
          <View style={[styles.convHeader, { borderBottomColor: colors.border }]}>
            <Text style={[styles.cardHeading, { color: colors.foreground }]}>Case history</Text>
          </View>
          <View style={styles.thread}>
            {ticket.messages.map((m) => (
              <MessageBubble key={m.id} message={m} colors={colors} />
            ))}
          </View>

          {}
          {isTerminal ? (
            <View style={[styles.closedNote, { borderTopColor: colors.border, backgroundColor: colors.muted }]}>
              <Text style={[styles.closedText, { color: colors.mutedForeground }]}>
                This case is closed, so this history stays here for your records. To raise something
                new, start a new case from Support.
              </Text>
            </View>
          ) : (
            <View style={[styles.replyRow, { borderTopColor: colors.border }]}>
              <TextInput
                value={reply}
                onChangeText={setReply}
                placeholder="Reply to support…"
                placeholderTextColor={colors.mutedForeground}
                multiline
                editable={!sendMessage.isPending}
                style={[
                  styles.replyInput,
                  { borderColor: colors.border, color: colors.foreground, backgroundColor: colors.background },
                ]}
                testID="input-case-reply"
              />
              <TouchableOpacity
                onPress={() => sendMessage.mutate()}
                disabled={!reply.trim() || sendMessage.isPending}
                style={[
                  styles.sendBtn,
                  {
                    backgroundColor: reply.trim() && !sendMessage.isPending ? colors.primary : colors.muted,
                  },
                ]}
                testID="btn-case-reply"
              >
                {sendMessage.isPending ? (
                  <ActivityIndicator size="small" color={colors.primaryForeground} />
                ) : (
                  <Feather
                    name="send"
                    size={17}
                    color={reply.trim() ? colors.primaryForeground : colors.mutedForeground}
                  />
                )}
              </TouchableOpacity>
            </View>
          )}
        </View>

        {}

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
  onCopy,
}: {
  label: string;
  value: string;
  colors: ReturnType<typeof useColors>;
  mono?: boolean;
  strong?: boolean;
  onCopy?: () => void;
}) {
  return (
    <View style={styles.txRow}>
      <Text style={[styles.txLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <View style={styles.txValueWrap}>
        <Text
          style={[
            styles.txValue,
            {
              color: colors.foreground,
              fontFamily: strong ? 'PlusJakartaSans_600SemiBold' : 'PlusJakartaSans_500Medium',
              fontSize: 13,
              letterSpacing: mono ? 0.3 : 0,
            },
          ]}
        >
          {value}
        </Text>
        {onCopy && (
          <TouchableOpacity onPress={onCopy} hitSlop={10} accessibilityLabel={`Copy ${label}`}>
            <Feather name="copy" size={14} color={colors.mutedForeground} />
          </TouchableOpacity>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 60 },
  content: { paddingHorizontal: 20, paddingTop: 4, gap: 14 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 60, paddingHorizontal: 40 },
  emptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16 },
  headerTop: { flexDirection: 'row', gap: 10 },
  ref: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  subject: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17, marginTop: 2 },
  meta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 4 },
  badge: {
    alignSelf: 'flex-start',
    alignItems: 'flex-end',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
  },
  badgeLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 9, letterSpacing: 0.4 },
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
  cardHeading: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  txDl: { gap: 8, marginTop: 12 },
  txRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  txLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  txValue: { flexShrink: 1, textAlign: 'right' },
  txValueWrap: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, marginLeft: 12 },
  resolutionTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  resolutionText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20, marginTop: 8 },
  resolutionActions: { flexDirection: 'row', gap: 10, marginTop: 14 },
  terminalBlock: { marginTop: 14, gap: 10 },
  terminalText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  csat: { marginTop: 14, gap: 10 },
  csatQuestion: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  csatRow: { flexDirection: 'row', gap: 10 },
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
