import React, { useCallback, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { Button } from '@/components/Button';
import { api, ApiError, formatDate, formatNaira } from '@/lib/api';
import {
  buildCaseUpdates,
  computeProgress,
  reopenReasonFor,
  ticketStatusTone,
  type CaseUpdate,
  type SupportTicketDetail,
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

function formatUpdateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${formatDate(iso)}, ${d.toLocaleTimeString('en-NG', { hour: 'numeric', minute: '2-digit' })}`;
}

/*
 * The case screen is for tracking. The customer can see where their case is, what support has
 * told them, and the outcome. They cannot write on the case here: when support needs more, they
 * email, and the customer's reply to that email is added to the case. Files are the exception:
 * the upload button shows on a new report, and again when support opens uploads to ask for one.
 */
export default function TicketDetailScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const { reference, uploadFailed } = useLocalSearchParams<{ reference: string; uploadFailed?: string }>();
  const pickAttachment = useAttachmentPicker();
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const failedUploads = Number(uploadFailed ?? 0);
  const [uploadFailedShown, setUploadFailedShown] = useState(failedUploads > 0);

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

  const refresh = () => {
    void qc.invalidateQueries({ queryKey });
    void qc.invalidateQueries({ queryKey: ['support', 'tickets'] });
  };
  const onError = (e: unknown) =>
    setActionError(e instanceof ApiError ? e.message : 'Something went wrong. Please try again.');

  const reopen = useMutation({
    mutationFn: (declined: boolean) =>
      api.post(`/api/support/tickets/${reference}/reopen`, { reason: reopenReasonFor(declined) }),
    onSuccess: () => {
      setActionError(null);
      refresh();
    },
    onError,
  });

  // A "No" is recorded as the answer, then the case goes back to the team. One tap, two calls.
  const answerSatisfaction = useMutation({
    mutationFn: async (resolved: boolean) => {
      await api.post(`/api/support/tickets/${reference}/confirm`, { resolved });
      if (!resolved && ticket?.canReopen) {
        await api.post(`/api/support/tickets/${reference}/reopen`, { reason: reopenReasonFor(false) });
      }
    },
    onSuccess: () => {
      setActionError(null);
      refresh();
    },
    onError: (e) => {
      onError(e);
      refresh();
    },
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
      setUploadFailedShown(false);
      setActionError(null);
      refresh();
    },
    onError: (e) => {
      setActionError(e instanceof Error ? e.message : 'Could not attach that file.');
      refresh();
    },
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
  // Only a resolved case can be confirmed, so only a resolved case asks the question.
  // A declined case offers "I disagree" instead.
  const askSatisfaction = canConfirm && !isTerminal && !(ticket.satisfactionAnswered ?? false);
  const updates = buildCaseUpdates(ticket);
  const attachments = ticket.attachments ?? [];
  const canAddFiles = !!ticket.canAddAttachments && attachments.length < MAX_ATTACHMENTS_PER_REPORT;
  // Support asked for something and opened uploads, so the file button is the action on this case.
  const filesRequested = !!ticket.canAddAttachments && ticket.status === 'waiting_for_you';
  const uploadNotice = uploadFailedShown
    ? `${failedUploads} ${failedUploads === 1 ? 'photo' : 'photos'} could not be attached. Your report was still sent.${
        canAddFiles ? ` Try again below.` : ` If we need ${failedUploads === 1 ? 'it' : 'them'}, we'll email you.`
      }`
    : null;
  const busy = reopen.isPending || answerSatisfaction.isPending;

  const copy = async (value: string) => {
    await Clipboard.setStringAsync(value);
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Support case" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.headerTop}>
            <View style={{ flex: 1 }}>
              <TouchableOpacity
                onPress={() => void copy(ticket.reference)}
                style={styles.refRow}
                accessibilityRole="button"
                accessibilityLabel={`Copy case reference ${ticket.reference}`}
                testID="btn-copy-case-reference"
              >
                <Text style={[styles.ref, { color: colors.mutedForeground }]}>{ticket.reference}</Text>
                <Feather name="copy" size={12} color={colors.mutedForeground} />
              </TouchableOpacity>
              <Text style={[styles.subject, { color: colors.foreground }]}>{ticket.subject}</Text>
              <Text style={[styles.meta, { color: colors.mutedForeground }]}>
                {ticket.categoryLabel} · {ticket.issueLabel}
              </Text>
              <Text style={[styles.meta, { color: colors.mutedForeground }]}>
                Opened {formatDate(ticket.createdAt)}
              </Text>
            </View>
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

          {!isFinished && (
            <Text style={[styles.statusHelp, { color: colors.mutedForeground }]}>{ticket.statusHelp}</Text>
          )}
        </View>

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
                    disabled={busy}
                    style={{ flex: 1 }}
                    testID="btn-csat-yes"
                  />
                  <Button
                    title="No"
                    size="sm"
                    variant="outline"
                    onPress={() => answerSatisfaction.mutate(false)}
                    loading={answerSatisfaction.isPending && answerSatisfaction.variables === false}
                    disabled={busy}
                    style={{ flex: 1 }}
                    testID="btn-csat-no"
                  />
                </View>
                {ticket.canReopen && (
                  <Text style={[styles.footNote, { color: colors.mutedForeground }]}>
                    If you tap No, we'll reopen the case and take another look.
                  </Text>
                )}
              </View>
            ) : (
              ticket.canReopen && (
                <View style={styles.csat}>
                  <Button
                    title={isDeclined ? 'I disagree' : 'Still not resolved'}
                    size="sm"
                    variant="outline"
                    onPress={() => reopen.mutate(isDeclined)}
                    loading={reopen.isPending}
                    disabled={busy}
                    testID="btn-case-reopen"
                  />
                  <Text style={[styles.footNote, { color: colors.mutedForeground }]}>
                    This reopens the case for another look. {ticket.reopensRemaining}{' '}
                    {ticket.reopensRemaining === 1 ? 'reopen' : 'reopens'} left.
                  </Text>
                </View>
              )
            )}
          </View>
        )}

        {actionError && <Text style={[styles.error, { color: colors.destructive }]}>{actionError}</Text>}

        <View
          style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
          testID="case-updates"
        >
          <Text style={[styles.cardHeading, { color: colors.foreground }]}>Case updates</Text>
          <View style={styles.timeline}>
            {updates.map((u, i) => (
              <UpdateRow
                key={u.key}
                update={u}
                latest={i === 0}
                last={i === updates.length - 1}
                tone={tone}
                colors={colors}
              />
            ))}
          </View>
          <Text style={[styles.footNote, { color: colors.mutedForeground }]}>
            {isTerminal
              ? 'This case is closed. Its history stays here for your records.'
              : "If we need anything from you, we'll email you. Your reply to that email is added to this case."}
          </Text>
        </View>

        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Text style={[styles.cardHeading, { color: colors.foreground }]}>Your report</Text>
          {ticket.description ? (
            <Text style={[styles.reportText, { color: colors.foreground }]}>{ticket.description}</Text>
          ) : null}
          {uploadNotice ? <Text style={[styles.notice, { color: colors.warning }]}>{uploadNotice}</Text> : null}
          {filesRequested && (
            <Text style={[styles.notice, { color: colors.foreground }]} testID="files-requested">
              We've asked for more information on this case. You can add photos here.
            </Text>
          )}
          {(attachments.length > 0 || canAddFiles) && (
            <View style={styles.attachments}>
              <AttachmentList
                items={attachments.map((a) => ({
                  key: String(a.id),
                  name: a.filename,
                  sizeBytes: a.sizeBytes,
                  isPdf: a.contentType === 'application/pdf',
                }))}
                onOpen={(key) => void openAttachment(key)}
                busyKey={openingId}
                canAdd={canAddFiles && !addAttachment.isPending}
                onAdd={() => addAttachment.mutate()}
                addLabel={addAttachment.isPending ? 'Attaching…' : 'Add a photo'}
              />
            </View>
          )}
        </View>

        {ticket.transaction && (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.cardHeading, { color: colors.foreground }]}>Transaction on this case</Text>
            <View style={styles.txDl}>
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

        <View style={styles.securityNote}>
          <Feather name="shield" size={12} color={colors.mutedForeground} />
          <Text style={[styles.securityText, { color: colors.mutedForeground }]}>
            PulsePay staff will never ask for your PIN, password or one-time codes.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

function UpdateRow({
  update: u,
  latest,
  last,
  tone,
  colors,
}: {
  update: CaseUpdate;
  latest: boolean;
  last: boolean;
  tone: string;
  colors: ReturnType<typeof useColors>;
}) {
  const dotColor = latest ? tone : colors.border;
  const fromSupport = u.kind === 'support';
  return (
    <View style={styles.updateRow}>
      <View style={styles.rail}>
        <View style={[styles.railDot, { backgroundColor: latest ? dotColor : colors.card, borderColor: dotColor }]}>
          {fromSupport && (
            <Feather
              name="message-square"
              size={9}
              color={latest ? colors.primaryForeground : colors.mutedForeground}
            />
          )}
        </View>
        {!last && <View style={[styles.railLine, { backgroundColor: colors.border }]} />}
      </View>
      <View style={[styles.updateBody, !last && styles.updateGap]}>
        <Text
          style={[
            styles.updateTitle,
            {
              color: colors.foreground,
              fontFamily: latest ? 'PlusJakartaSans_600SemiBold' : 'PlusJakartaSans_500Medium',
            },
          ]}
        >
          {u.title}
        </Text>
        {u.body ? (
          <Text
            style={[
              styles.updateText,
              fromSupport
                ? [styles.updateQuote, { color: colors.foreground, backgroundColor: colors.muted }]
                : { color: colors.mutedForeground },
            ]}
          >
            {u.body}
          </Text>
        ) : null}
        <Text style={[styles.updateTime, { color: colors.mutedForeground }]}>{formatUpdateTime(u.at)}</Text>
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
  refRow: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start' },
  ref: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12, letterSpacing: 0.3 },
  subject: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17, marginTop: 4 },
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
  terminalBlock: { marginTop: 14, gap: 10 },
  terminalText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  csat: { marginTop: 14, gap: 10 },
  csatQuestion: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  csatRow: { flexDirection: 'row', gap: 10 },
  footNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17, marginTop: 12 },
  timeline: { marginTop: 16 },
  updateRow: { flexDirection: 'row', gap: 12 },
  rail: { width: 18, alignItems: 'center' },
  railDot: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  railLine: { width: 2, flex: 1, marginTop: 2 },
  updateBody: { flex: 1 },
  updateGap: { paddingBottom: 18 },
  updateTitle: { fontSize: 14 },
  updateText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19, marginTop: 3 },
  updateQuote: { borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, marginTop: 6, overflow: 'hidden' },
  updateTime: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 4 },
  reportText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20, marginTop: 8 },
  notice: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, lineHeight: 18, marginTop: 10 },
  attachments: { marginTop: 12 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  securityNote: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 4 },
  securityText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, textAlign: 'center' },
});
