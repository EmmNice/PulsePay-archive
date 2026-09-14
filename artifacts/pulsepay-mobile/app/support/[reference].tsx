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


  const [reopenReason, setReopenReason] = useState('');
  const [showReopen, setShowReopen] = useState(false);
  /** What the customer is writing back to support. */
  const [reply, setReply] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  /** Set when the customer answers "No", so the reason box appears with the question answered. */
  const [saidUnresolved, setSaidUnresolved] = useState(false);

  const queryKey = ['support', 'ticket', reference] as const;
  const { data: ticket, isLoading, isError } = useQuery({
    queryKey,
    queryFn: () => api.get<SupportTicketDetail>(`/api/support/tickets/${reference}`),
    enabled: !!reference,
    // An agent may reply while the customer is on the page.
    refetchInterval: 20_000,
    retry: 1,
  });

  /*
   * Also refetch the moment the screen is looked at.
   *
   * The 20-second poll only helps somebody already sitting here. A customer who opens the case
   * after an agent moved it to Under Review was served the cached copy first and then waited up
   * to twenty seconds for the truth — which is the reported "it doesn't show on the app".
   *
   * On focus rather than on mount: expo-router keeps this screen mounted when you navigate away
   * and back, so a mount-only refetch would not fire on the return trip.
   */
  useFocusEffect(
    useCallback(() => {
      void qc.invalidateQueries({ queryKey });
    }, [reference]),
  );

  const refresh = () => qc.invalidateQueries({ queryKey });
  const onError = (e: unknown) =>
    setActionError(e instanceof ApiError ? e.message : 'Something went wrong. Please try again.');


  /*
   * `askAssistant` and `requestHuman` were here and are gone.
   *
   * `askAssistant` posted to /api/support/tickets/:reference/assist, which the server
   * hard-disabled with HTTP 410. So the card offered a text box and a button that could only
   * ever fail — broken UI sitting on top of dead code, on the screen a customer opens when a
   * transfer has already gone wrong.
   *
   * `requestHuman` duplicated the assistant's own escalation. Every case is already routed to
   * a human on creation (the timeline literally reads "Automatically routed to an agent: all
   * tickets go to human support"), so a "Talk to a human" button on a case asked for something
   * the customer already had.
   *
   * A case is a record you follow. The conversation lives in the assistant, which has its own
   * handoff. Keeping both here is what blurred the two support routes.
   */

  /*
   * ── ONE QUESTION, AND THE ANSWER DRIVES THE CASE ────────────────────────────
   *
   * "Was your issue resolved? [Yes / No]" replaces a button labelled "This is resolved" — which a
   * customer presses to make a screen stop asking, and which was therefore the closest thing this
   * platform had to a quality measurement.
   *
   * `resolved: true` confirms the case, exactly as the old button did, and records that they said so.
   * `resolved: false` records the answer and does NOT close anything: the case stays resolved-awaiting,
   * and the reopen box opens underneath with the question already answered. Closing a case because
   * somebody told us it was not fixed would be the precise opposite of what they said.
   */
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

  /*
   * ── THE CUSTOMER CAN ANSWER AGAIN ───────────────────────────────────────────
   *
   * The composer was removed from this screen on the grounds that a case is a record, not a chat,
   * and that somebody typing into a thread nobody watches for new input believes they are being
   * heard while nothing changes.
   *
   * That was true of a thread staff could not reply on. It is not true now: an agent's reply reaches
   * this thread and notifies in-app and by email, so the thread has a live other end — and with no
   * composer the customer had no way to answer a question an agent had asked them. A case sitting in
   * ACTION_REQUIRED ("waiting on the customer") could never leave it.
   *
   * The server does the rest: a customer message sets `lastCustomerReplyAt` and moves an
   * ACTION_REQUIRED case back to UNDER_REVIEW by itself, so replying here puts the case back in
   * front of an agent rather than into a void. A closed case is refused with 409, which is why the
   * box is not offered on one.
   */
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
  // Resolved and declined are both concluded dispositions.
  const isFinished = isResolved || isDeclined;

  /*
   * ── THE STATES THE SCREEN USED TO GUESS ─────────────────────────────────────
   *
   * `ticket.status` is the customer-facing STEP, and the server maps the internal CLOSED onto the step
   * `resolved`. Testing `status === 'resolved'` therefore could not tell a case awaiting confirmation
   * from one already finished — which is what put a live "This is resolved" button on a closed case,
   * where pressing it could only ever return 409.
   *
   * These come from the server now. `?? ` fallbacks keep an older server working: without `canConfirm`
   * the screen falls back to the old behaviour rather than hiding every control.
   */
  const canConfirm = ticket.canConfirm ?? isResolved;
  const isClosed = ticket.isClosed ?? false;
  const reopenLimitReached = ticket.reopenLimitReached ?? false;
  /*
   * Terminal: nothing left to confirm and nothing left to reopen. The two ways to get here are a case
   * that has been closed, and one whose reopens are spent — different sentences, same set of controls.
   */
  const isTerminal = isClosed || reopenLimitReached;
  /* Asked once, and only on a case that is actually finished and not already answered. */
  const askSatisfaction = isFinished && !isTerminal && !(ticket.satisfactionAnswered ?? false);

  /*
   * Tap to copy, because a reference exists to be quoted. Same helper as `transaction-detail.tsx`:
   * clipboard plus a success haptic, which is the only confirmation a copy needs — a toast for a copy
   * is a notification about nothing.
   */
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
            {/*
              ── ONE STATUS BADGE, AND IT SAYS WHAT IT IS ──────────────────────
              
              The screen stated its status SIX times on a finished case: this badge, the progress
              tracker below, the `statusHelp` sentence under it, the tinted Resolution card, the
              read-only note at the foot of Case history, and the max-reopen footnote. Every one of them
              said "resolved", and the resolution card and the footnote actively contradicted each other
              — "here is a button to confirm this" directly above "this case cannot be reopened again".
              
              So this is now the single header statement, labelled, and everything redundant with it is
              conditional on the case still being open. Grey for a closed case, because closed is not a
              success or a failure, it is an absence of further action.
            */}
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

          {/*
            The tracker earns its place only while there is progress left to show. On a finished case
            every dot is done by construction, so it conveys nothing the badge has not already said and
            costs a third of the screen above the fold.
          */}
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

          {/*
            And the help sentence, for the same reason: on a finished case it is a third rendering of
            "resolved". On an open one it is the only thing that says what is actually happening.
          */}
          {!isFinished && (
            <Text style={[styles.statusHelp, { color: colors.mutedForeground }]}>{ticket.statusHelp}</Text>
          )}
        </View>

        {/* Attached transaction */}
        {ticket.transaction && (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.cardHeading, { color: colors.foreground }]}>Transaction on this case</Text>
            <View style={styles.txDl}>
              {/*
                ── A REFERENCE SOMEBODY CAN ACTUALLY USE ─────────────────────────
                
                This showed `ba0b130f-c019-433a-8616-1a4de9b0e38b` — a `gen_random_uuid()` — wrapping
                onto two lines, immediately below a header reading "Case PP-541461". The screen taught
                the customer that PulsePay references look like `PP-######` and then showed them 36
                characters of hex for the transaction the case was about.
                
                The server now sends `REF-PP-<id>`, in the house style used everywhere else
                (`PP-XFER-<id>`, `9P<kind><id>`, the case reference itself). And it is tappable, because
                the entire purpose of a reference is to be handed to somebody else — a value you have to
                transcribe by eye off a phone screen is a reference in name only.
              */}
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

        {/* Resolution / decision */}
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

            {/*
              ── A TERMINAL CASE OFFERS A NEW TICKET, NOT DEAD CONTROLS ──────────
              
              This is the screenshot. A closed case rendered a big primary "This is resolved" button
              AND, directly beneath it, "This case has been reopened the maximum number of times." Two
              contradictory statements stacked, and the button was the more prominent of the two —
              while being the one guaranteed to fail, because `confirmResolution` accepts only an
              internal RESOLVED and answers 409 for anything else.
              
              Both causes were the same missing distinction: the screen only had the customer-facing
              step, which maps CLOSED onto `resolved`. So it could not tell a case awaiting
              confirmation from one already finished, and `canReopen` being false for any closed case
              made the max-reopen sentence fire even at a count of zero.
              
              A terminal case now gets one card with one action: the thing the customer can actually
              do next.
            */}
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
              /*
                ── "WAS YOUR ISSUE RESOLVED?" ────────────────────────────────────
                
                Replaces a button labelled "This is resolved", which is a button a customer presses to
                make a screen stop asking — and was therefore the closest thing this platform had to a
                measure of whether support actually helped anybody.
                
                Yes confirms the case and records that they said so. No records the answer and opens
                the reason box below WITHOUT closing anything, because "no, it isn't fixed" is the
                reopen signal and finishing the case on it would be the opposite of what they said.
                
                Asked once: `satisfactionAnswered` comes back from the server, so it does not reappear
                on every visit like an unread badge.
              */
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
              /*
                Already answered, or a declined case that has nothing to confirm. The only control left
                is the dispute, and it appears only when there is actually a reopen available — the old
                screen showed the max-reopen footnote here instead, whether or not it was true.
              */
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

        {/*
          Reopen form. Opened by the "Still not resolved" button, and also by answering "No" above —
          the customer has just told us it is not fixed, so making them find a second control to say
          the same thing again is asking twice.
        */}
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

        {/*
          The read-only note at the foot of Case history used to add a sixth status statement
          ("We've completed our review of this case…"). On a finished case the badge has already said
          so and the resolution card says what was decided, so what is left here is the one fact
          neither of them covers: this thread is not a chat.
        */}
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

          {/*
            Writable while the case is live, read-only once it is done.

            The composer was removed entirely when staff could not reply here. Now that they can —
            and now that an agent asking for information has no other way to be answered — the box
            comes back, but only where a reply can actually go somewhere: a closed case is refused by
            the server with 409, so offering the box on one would be the same broken promise in the
            other direction.
          */}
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

        {/*
          The "Need help with this case?" card lived here: a text box that posted to a route
          returning HTTP 410, and a "Talk to a human" button asking for the human every case
          already has. Both are gone rather than repaired — see the note by the mutations.
        */}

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
  /** When present, renders a tap-to-copy affordance beside the value. */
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
              fontFamily: strong ? 'Outfit_600SemiBold' : 'PlusJakartaSans_500Medium',
              /*
               * 13, not 11.5, for a mono value now. The smaller size existed to fit a 36-character
               * UUID; `REF-PP-541461` is thirteen characters and does not need shrinking to fit, and
               * a reference set smaller than everything around it reads as a footnote rather than as
               * the thing you are meant to quote.
               */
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
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16 },
  headerTop: { flexDirection: 'row', gap: 10 },
  ref: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  subject: { fontFamily: 'Outfit_700Bold', fontSize: 17, marginTop: 2 },
  meta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 4 },
  /* `alignItems: flex-end` so the label sits directly over the value it labels. */
  badge: {
    alignSelf: 'flex-start',
    alignItems: 'flex-end',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
  },
  /* "Case status", so the badge states what it is rather than leaving one word to be interpreted. */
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
  cardHeading: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  txDl: { gap: 8, marginTop: 12 },
  txRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  txLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  txValue: { flexShrink: 1, textAlign: 'right' },
  /* Row so a copy button can sit beside the value without pushing it onto its own line. */
  txValueWrap: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, marginLeft: 12 },
  resolutionTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  resolutionText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20, marginTop: 8 },
  resolutionActions: { flexDirection: 'row', gap: 10, marginTop: 14 },
  /* The terminal card: one sentence, one action, stacked so the action is unmissable. */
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
