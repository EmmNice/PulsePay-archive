import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { useColors } from '@/hooks/useColors';
import { ApiError, api } from '@/lib/api';

/**
 * The form that puts a customer in front of a person — rendered INLINE, as a message
 * in the chat stream.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY IT IS NOT A MODAL ANY MORE
 * ─────────────────────────────────────────────────────────────────────────────
 * It was `TalkToHumanSheet`, a bottom sheet over a dimmed overlay. Three things were
 * wrong with that, and the third is the one that mattered:
 *
 *  1. It covered the conversation it was about. The customer had just been asked to
 *     "confirm a couple of details" and the sheet hid the message making the request.
 *  2. A dimmed overlay reads as an interruption — something to dismiss — when it is
 *     actually the next step in the conversation.
 *  3. **The reference disappeared with it.** The success panel showed `HO-XXXXXX` and
 *     said "keep this reference", then the customer pressed Done and it was gone, in a
 *     product where the chat history is right there and could have kept it.
 *
 * Inline fixes all three: the form is a turn in the conversation, and once submitted it
 * becomes a permanent receipt in the transcript the customer can scroll back to.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT HAD TO BE STRIPPED, AND WHY IT WOULD OTHERWISE CRASH
 * ─────────────────────────────────────────────────────────────────────────────
 * The sheet's chrome is not merely unnecessary here, some of it is actively unsafe:
 *
 *   - the inner `ScrollView` is GONE. This renders inside the chat's `FlatList`, and a
 *     ScrollView nested in a VirtualizedList on the same axis is a React Native error,
 *     not a style problem.
 *   - the inner `KeyboardAvoidingView` is gone: the chat screen already has one, and
 *     two nested handlers fight over the same keyboard inset.
 *   - `Modal`, the dimmed `Pressable`, `accessibilityViewIsModal` and the grabber are
 *     gone — this is not modal, and telling a screen reader it is would trap focus in
 *     the middle of a scrollable conversation.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY IT STILL ASKS FOR DETAILS THE APP ALREADY KNOWS
 * ─────────────────────────────────────────────────────────────────────────────
 * Unchanged from the sheet, and worth restating because it looks like a bug. The
 * account number and email are TYPED, not read from the session. A mismatch between
 * what somebody believes their details are and what is actually on the account is the
 * single most useful thing an agent can be handed, and prefilling erases it — leaving
 * a request that looks fine and an issue nobody can explain. The server records the
 * session's user id alongside what was typed, so the two are compared rather than
 * confused.
 */

export interface HandoffResult {
  reference: string;
  alreadyWaiting: boolean;
  message: string;
}

interface HandoffFormProps {
  /** The conversation so far, already formatted. Sent verbatim as the transcript. */
  transcript?: string;
  /** Prefills the note — usually the message that triggered this. */
  initialReason?: string;
  /**
   * Lifts the result into the message so it survives list virtualisation.
   *
   * `FlatList` unmounts rows that scroll far enough out of view, so a reference held
   * only in this component's state would vanish from a long conversation. The parent
   * stores it on the message and passes it back as `result`.
   */
  onSubmitted: (result: HandoffResult) => void;
  /** Collapses the form back to a line of text, for "keep chatting instead". */
  onCollapse: () => void;
  /** Set once submitted, so a remounted row re-renders the receipt, not the form. */
  result?: HandoffResult | null;
}

export function HandoffForm({
  transcript,
  initialReason,
  onSubmitted,
  onCollapse,
  result,
}: HandoffFormProps) {
  const colors = useColors();

  const [accountNumber, setAccountNumber] = useState('');
  const [email, setEmail] = useState('');
  const [reason, setReason] = useState('');
  const [accountError, setAccountError] = useState<string | undefined>();
  const [emailError, setEmailError] = useState<string | undefined>();
  const [formError, setFormError] = useState<string | undefined>();
  const [submitting, setSubmitting] = useState(false);

  /*
   * Seed the note once, on mount.
   *
   * The sheet reset itself whenever `visible` flipped true. There is no `visible` here —
   * appearing IS mounting — so the parent keys this row on the message id and a fresh
   * form is a fresh component. Depending on `initialReason` alone would also stomp on
   * whatever the customer had typed if the parent ever re-rendered with a new value.
   */
  useEffect(() => {
    setReason(initialReason?.trim() ? initialReason.trim().slice(0, 2000) : '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = useCallback(async () => {
    if (submitting) return;
    setAccountError(undefined);
    setEmailError(undefined);
    setFormError(undefined);

    // Checked here as well as on the server so the customer is told which field is wrong
    // without waiting for a round trip. The server remains the authority.
    const digits = accountNumber.replace(/\D/g, '');
    if (digits.length !== 10) {
      setAccountError('Enter your 10-digit PulsePay account number.');
      return;
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) {
      setEmailError('Enter the email address on your PulsePay account.');
      return;
    }

    setSubmitting(true);
    try {
      const data = await api.post<HandoffResult>('/api/support/handoff', {
        accountNumber: digits,
        email: email.trim(),
        reason: reason.trim() || undefined,
        transcript: transcript || undefined,
      });
      onSubmitted(data);
    } catch (err) {
      /*
       * Map the server's codes onto the field they concern. A validation failure shown as
       * a banner makes the customer re-read every field to find the one at fault.
       */
      const code = err instanceof ApiError ? err.code : undefined;
      const message =
        err instanceof Error && err.message
          ? err.message
          : 'We could not send that request. Please try again.';
      if (code === 'ACCOUNT_NUMBER_INVALID') setAccountError(message);
      else if (code === 'EMAIL_INVALID') setEmailError(message);
      else setFormError(message);
    } finally {
      setSubmitting(false);
    }
  }, [accountNumber, email, reason, transcript, submitting, onSubmitted]);

  // ── Submitted: a permanent receipt in the conversation ──────────────────────
  if (result) {
    return (
      <View
        style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
        testID="inline-handoff-receipt"
      >
        <View style={styles.doneHeader}>
          <View style={[styles.doneIcon, { backgroundColor: `${colors.success}18` }]}>
            <Feather name="check" size={16} color={colors.success} />
          </View>
          <Text
            style={[styles.title, { color: colors.foreground }]}
            testID="text-handoff-done-title"
          >
            {result.alreadyWaiting ? "You're already in the queue" : "We've got your request"}
          </Text>
        </View>
        <Text style={[styles.body, { color: colors.mutedForeground }]}>{result.message}</Text>
        <View
          style={[styles.referenceBox, { backgroundColor: colors.background, borderColor: colors.border }]}
        >
          <Text style={[styles.referenceLabel, { color: colors.mutedForeground }]}>
            Your reference
          </Text>
          <Text
            style={[styles.referenceValue, { color: colors.foreground }]}
            testID="text-handoff-reference"
          >
            {result.reference}
          </Text>
        </View>
        {/*
          No "Done" button, and no instruction to write the reference down.
          It is a message in the conversation now — scrolling back to it is the whole
          advantage of having moved this out of a modal.
        */}
        <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
          This stays in your chat, so you can come back to it.
        </Text>
      </View>
    );
  }

  // ── The form ───────────────────────────────────────────────────────────────
  return (
    <View
      style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
      testID="inline-handoff-form"
    >
      <Text style={[styles.title, { color: colors.foreground }]} testID="text-handoff-title">
        Talk to a human
      </Text>
      <Text style={[styles.body, { color: colors.mutedForeground }]}>
        Confirm the details on your PulsePay account and a member of our team will pick this
        up. Your conversation so far is sent with it, so you won&apos;t have to explain it
        again.
      </Text>

      <View style={styles.fields}>
        <FormInput
          label="Account number"
          value={accountNumber}
          onChangeText={(t) => {
            setAccountNumber(t.replace(/\D/g, '').slice(0, 10));
            setAccountError(undefined);
          }}
          error={accountError}
          placeholder="10-digit account number"
          keyboardType="number-pad"
          maxLength={10}
          testID="input-handoff-account-number"
          leftIcon={<Feather name="credit-card" size={16} color={colors.mutedForeground} />}
        />
        <FormInput
          label="Email address"
          value={email}
          onChangeText={(t) => {
            setEmail(t);
            setEmailError(undefined);
          }}
          error={emailError}
          placeholder="you@example.com"
          keyboardType="email-address"
          autoCapitalize="none"
          autoCorrect={false}
          testID="input-handoff-email"
          leftIcon={<Feather name="mail" size={16} color={colors.mutedForeground} />}
        />
        <FormInput
          label="What do you need help with? (optional)"
          value={reason}
          onChangeText={setReason}
          placeholder="A sentence is enough"
          multiline
          numberOfLines={3}
          maxLength={2000}
          style={styles.reasonInput}
          testID="input-handoff-reason"
        />
      </View>

      {formError && (
        <Text style={[styles.formError, { color: colors.destructive }]} testID="text-handoff-error">
          {formError}
        </Text>
      )}

      <Button
        title="Send to our team"
        onPress={submit}
        loading={submitting}
        testID="button-handoff-submit"
      />
      <TouchableOpacity
        onPress={onCollapse}
        disabled={submitting}
        style={styles.cancel}
        accessibilityRole="button"
        testID="button-handoff-cancel"
      >
        <Text style={[styles.cancelText, { color: colors.mutedForeground }]}>
          Keep chatting instead
        </Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  /*
   * Full width, not a 78%-capped bubble. Three inputs inside a chat bubble is unusable,
   * and the form is a step in the flow rather than something somebody said.
   */
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    marginBottom: 12,
    gap: 10,
  },
  doneHeader: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  doneIcon: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15, flexShrink: 1 },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  fields: { gap: 10 },
  reasonInput: { minHeight: 68, textAlignVertical: 'top' },
  formError: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  referenceBox: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 10,
    paddingHorizontal: 14,
    gap: 2,
  },
  referenceLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 10.5, letterSpacing: 0.6 },
  referenceValue: { fontFamily: 'Outfit_700Bold', fontSize: 17, letterSpacing: 1.2 },
  footnote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  cancel: { alignItems: 'center', paddingVertical: 4 },
  cancelText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
});
