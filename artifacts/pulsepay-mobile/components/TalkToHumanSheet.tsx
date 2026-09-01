import React, { useCallback, useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Feather } from '@expo/vector-icons';

import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ApiError, api } from '@/lib/api';

/**
 * The form that puts a customer in front of a person.
 *
 * ## Why it asks for details the app already knows
 *
 * The account number and email are typed by the customer, not read from the session. That
 * looks redundant and is the point: a mismatch between what somebody believes their details
 * are and what is actually on the account is the single most useful diagnostic an agent can
 * be handed, and it is completely invisible if we quietly substitute our own record.
 *
 * Someone typing the wrong account number here has told us something. Prefilling would erase
 * it and leave the agent with a request that looks fine and an issue nobody can explain.
 *
 * The session's user id is recorded server-side alongside what they typed, so the two are
 * compared rather than confused.
 *
 * ## Why the conversation goes with it
 *
 * The transcript is attached, so the agent picks the request up knowing what was already
 * tried. Having to explain the whole thing a second time is the actual complaint people have
 * about being transferred — not the waiting.
 */

interface HandoffResponse {
  reference: string;
  alreadyWaiting: boolean;
  message: string;
}

interface TalkToHumanSheetProps {
  visible: boolean;
  onDismiss: () => void;
  /** The conversation so far, already formatted. Sent verbatim as the transcript. */
  transcript?: string;
  /** Prefills the "what do you need help with" note — usually the message that triggered this. */
  initialReason?: string;
}

export function TalkToHumanSheet({
  visible,
  onDismiss,
  transcript,
  initialReason,
}: TalkToHumanSheetProps) {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();

  const [accountNumber, setAccountNumber] = useState('');
  const [email, setEmail] = useState('');
  const [reason, setReason] = useState('');
  const [accountError, setAccountError] = useState<string | undefined>();
  const [emailError, setEmailError] = useState<string | undefined>();
  const [formError, setFormError] = useState<string | undefined>();
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<HandoffResponse | null>(null);

  /*
   * Reset when the sheet opens, not when it closes.
   *
   * Closing-time resets are visible: the success message and reference vanish while the sheet
   * is still animating away, so the last thing the customer sees is an empty form where their
   * reference used to be.
   */
  useEffect(() => {
    if (!visible) return;
    setAccountError(undefined);
    setEmailError(undefined);
    setFormError(undefined);
    setSubmitting(false);
    setResult(null);
    setReason(initialReason?.trim() ? initialReason.trim().slice(0, 2000) : '');
  }, [visible, initialReason]);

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
      const data = await api.post<HandoffResponse>('/api/support/handoff', {
        accountNumber: digits,
        email: email.trim(),
        reason: reason.trim() || undefined,
        transcript: transcript || undefined,
      });
      setResult(data);
    } catch (err) {
      /*
       * Map the server's codes onto the field they concern. A validation failure shown as a
       * banner above a form makes the customer re-read every field to find the one at fault.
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
  }, [accountNumber, email, reason, transcript, submitting]);

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onDismiss}>
      <View style={styles.overlay}>
        {/* Tapping the dimmed area closes the sheet, which is the gesture people try first. */}
        <Pressable style={styles.overlayFill} onPress={onDismiss} accessibilityLabel="Close" />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.sheetWrap}
        >
          <View
            style={[
              styles.sheet,
              {
                backgroundColor: colors.background,
                borderColor: colors.border,
                paddingBottom: bottomPad + 16,
              },
            ]}
            accessibilityViewIsModal
          >
            <View style={styles.grabberRow}>
              <View style={[styles.grabber, { backgroundColor: colors.border }]} />
            </View>

            {result ? (
              // ── Confirmed ────────────────────────────────────────────────
              <View style={styles.doneWrap}>
                <View style={[styles.doneIcon, { backgroundColor: `${colors.success}18` }]}>
                  <Feather name="check" size={26} color={colors.success} />
                </View>
                <Text
                  style={[styles.title, { color: colors.foreground }]}
                  testID="text-handoff-done-title"
                >
                  {result.alreadyWaiting ? "You're already in the queue" : "We've got your request"}
                </Text>
                <Text style={[styles.body, { color: colors.mutedForeground }]}>
                  {result.message}
                </Text>
                <View
                  style={[
                    styles.referenceBox,
                    { backgroundColor: colors.card, borderColor: colors.border },
                  ]}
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
                <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
                  Keep this reference. Quote it if you need to follow up.
                </Text>
                <Button title="Done" onPress={onDismiss} testID="button-handoff-done" />
              </View>
            ) : (
              // ── The form ─────────────────────────────────────────────────
              <ScrollView
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={styles.formWrap}
                showsVerticalScrollIndicator={false}
              >
                <Text
                  style={[styles.title, { color: colors.foreground }]}
                  testID="text-handoff-title"
                >
                  Talk to a human
                </Text>
                <Text style={[styles.body, { color: colors.mutedForeground }]}>
                  Confirm the details on your PulsePay account and a member of our team will
                  pick this up. Your conversation so far is sent with it, so you won't have to
                  explain it again.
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
                    leftIcon={
                      <Feather name="credit-card" size={16} color={colors.mutedForeground} />
                    }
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
                  <Text
                    style={[styles.formError, { color: colors.destructive }]}
                    testID="text-handoff-error"
                  >
                    {formError}
                  </Text>
                )}

                <Button
                  title="Request a human"
                  onPress={submit}
                  loading={submitting}
                  testID="button-handoff-submit"
                />
                <TouchableOpacity
                  onPress={onDismiss}
                  style={styles.cancel}
                  accessibilityRole="button"
                  testID="button-handoff-cancel"
                >
                  <Text style={[styles.cancelText, { color: colors.mutedForeground }]}>
                    Keep chatting instead
                  </Text>
                </TouchableOpacity>
              </ScrollView>
            )}
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' },
  overlayFill: { ...StyleSheet.absoluteFillObject },
  sheetWrap: { width: '100%' },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    maxHeight: '92%',
  },
  grabberRow: { alignItems: 'center', paddingTop: 10, paddingBottom: 6 },
  grabber: { width: 40, height: 4, borderRadius: 2 },
  formWrap: { paddingTop: 6, gap: 14 },
  title: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 20,
    letterSpacing: -0.3,
  },
  body: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13.5,
    lineHeight: 20,
  },
  fields: { gap: 14 },
  reasonInput: {
    height: 72,
    paddingTop: 12,
    textAlignVertical: 'top',
  },
  formError: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
  },
  cancel: { alignItems: 'center', paddingVertical: 12 },
  cancelText: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13.5,
  },
  doneWrap: { paddingTop: 8, paddingBottom: 4, gap: 12, alignItems: 'center' },
  doneIcon: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 2,
  },
  referenceBox: {
    alignSelf: 'stretch',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: 'center',
    gap: 2,
  },
  referenceLabel: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11.5,
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  referenceValue: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 20,
    letterSpacing: 1.5,
  },
  footnote: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    textAlign: 'center',
  },
});
