import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, formatNaira, newIdempotencyKey } from '@/lib/api';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { PinPad } from '@/components/PinPad';
import { Banner } from '@/components/StateViews';
import { useMoneyError, type MoneyErrorView } from '@/hooks/useMoneyError';

type Step = 'recipient' | 'amount' | 'pin' | 'success' | 'outcome';

interface RecipientInfo {
  id: string;
  accountNumber: string;
  name: string;
  firstName?: string;
  lastName?: string;
  tag?: string;
  email?: string;
}

export default function SendInternalScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();

  const [step, setStep] = useState<Step>('recipient');
  const [identifier, setIdentifier] = useState('');
  const [recipient, setRecipient] = useState<RecipientInfo | null>(null);
  const [amount, setAmount] = useState('');
  const [narration, setNarration] = useState('');
  const [loading, setLoading] = useState(false);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [error, setError] = useState('');
  const [pinError, setPinError] = useState('');
  const [txRef, setTxRef] = useState('');
  const [outcome, setOutcome] = useState<MoneyErrorView | null>(null);
  const describeError = useMoneyError('transfer');

  // One key per transfer intent, so a retry of this transfer cannot become a
  // second transfer. See the note in send-external.tsx.
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);

  const handleLookup = async () => {
    if (!identifier.trim()) { setError('Enter account number, tag, or email'); return; }
    setLookupLoading(true);
    setError('');
    try {
      // Backend search endpoint: GET /api/users/search?q=
      const results = await api.get<RecipientInfo[]>(
        `/api/users/search?q=${encodeURIComponent(identifier.trim())}`
      );
      const found = Array.isArray(results) ? results[0] : results;
      if (!found) { setError('User not found'); return; }
      setRecipient(found);
      setStep('amount');
    } catch (err: any) {
      setError(err?.message || 'User not found');
    } finally {
      setLookupLoading(false);
    }
  };

  const handleAmountNext = () => {
    const num = parseFloat(amount.replace(/,/g, ''));
    if (!num || num <= 0) { setError('Enter a valid amount'); return; }
    setError('');
    setIdempotencyKey(newIdempotencyKey());
    setStep('pin');
  };

  const handlePin = async (pin: string) => {
    setPinError('');
    setLoading(true);
    try {
      const pinCheck = await verifyPin(pin);
      if (!pinCheck.valid) {
        // Surface the backend's own message: it carries the remaining attempts and,
        // on the fourth failure, the 24-hour money-out restriction.
        setPinError(pinCheck.message ?? 'Incorrect PIN');
        setLoading(false);
        return;
      }
      const num = parseFloat(amount.replace(/,/g, ''));
      // Backend requires: toUserId, amount, note (opt), pin (opt)
      await api.post(
        '/api/transfers/internal',
        {
          toUserId: recipient?.id,
          amount: num,
          note: narration || `Transfer to ${recipient?.name ?? recipient?.firstName}`,
          pin,
        },
        { idempotencyKey: idempotencyKey ?? newIdempotencyKey() },
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setStep('success');
    } catch (err: unknown) {
      const view = describeError(err);
      // A wrong PIN stays on the pad; anything else is a decision about the
      // transfer and needs its own screen.
      if (view.action === 'retry' || view.action === 'step-up') {
        setPinError(view.message);
      } else {
        setOutcome(view);
        setStep('outcome');
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => (step === 'recipient' ? router.back() : setStep(step === 'amount' ? 'recipient' : step === 'pin' ? 'amount' : 'recipient'))} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Send to PulsePay</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {step === 'recipient' && (
          <View style={styles.section}>
            <Text style={[styles.label, { color: colors.foreground }]}>Who are you sending to?</Text>
            <FormInput
              placeholder="Account number, @tag, or email"
              value={identifier}
              onChangeText={(t) => { setIdentifier(t); setError(''); }}
              autoFocus
              autoCapitalize="none"
              leftIcon={<Feather name="search" size={16} color={colors.mutedForeground} />}
            />
            {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
            <Button title="Look up" onPress={handleLookup} loading={lookupLoading} />
          </View>
        )}

        {step === 'amount' && recipient && (
          <View style={styles.section}>
            <View style={[styles.recipientCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <View style={[styles.recipientAvatar, { backgroundColor: `${colors.primary}18` }]}>
                <Text style={[styles.recipientInitial, { color: colors.primary }]}>
                  {recipient.name?.[0] ?? '?'}
                </Text>
              </View>
              <View>
                <Text style={[styles.recipientName, { color: colors.foreground }]}>{recipient.name}</Text>
                <Text style={[styles.recipientId, { color: colors.mutedForeground }]}>{recipient.accountNumber}</Text>
              </View>
            </View>
            <FormInput
              label="Amount (₦)"
              placeholder="0.00"
              value={amount}
              onChangeText={(t) => { setAmount(t.replace(/[^0-9.]/g, '')); setError(''); }}
              keyboardType="decimal-pad"
              leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
            />
            <FormInput
              label="Narration (optional)"
              placeholder="What's this for?"
              value={narration}
              onChangeText={setNarration}
              leftIcon={<Feather name="message-square" size={16} color={colors.mutedForeground} />}
            />
            {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
            <Button title={`Send ${amount ? formatNaira(parseFloat(amount)) : ''}`} onPress={handleAmountNext} />
          </View>
        )}

        {step === 'pin' && (
          <PinPad
            label={`Confirm: Send ${formatNaira(parseFloat(amount))} to ${recipient?.name}`}
            onComplete={handlePin}
            error={pinError}
            loading={loading}
          />
        )}

        {step === 'outcome' && outcome && (
          <View style={styles.section}>
            <Banner
              tone={
                outcome.action === 'already-done'
                  ? 'success'
                  : outcome.mayHaveMoved
                    ? 'warning'
                    : 'error'
              }
              title={outcome.title}
              message={outcome.message}
            />

            {outcome.ctaLabel && outcome.onCta ? (
              <Button title={outcome.ctaLabel} onPress={outcome.onCta} size="lg" />
            ) : null}

            {outcome.mayHaveMoved ? (
              <Button
                title="Back to home"
                variant="outline"
                onPress={() => router.replace('/(tabs)')}
              />
            ) : (
              <Button
                title="Change the details"
                variant="ghost"
                onPress={() => {
                  setOutcome(null);
                  setIdempotencyKey(null);
                  setStep('amount');
                }}
              />
            )}
          </View>
        )}

        {step === 'success' && (
          <View style={styles.successContainer}>
            <View style={[styles.successIcon, { backgroundColor: `${colors.success}18` }]}>
              <Feather name="check-circle" size={48} color={colors.success} />
            </View>
            <Text style={[styles.successTitle, { color: colors.foreground }]}>Transfer Sent!</Text>
            <Text style={[styles.successSub, { color: colors.mutedForeground }]}>
              {formatNaira(parseFloat(amount))} sent to {recipient?.name}
            </Text>
            <Button title="Done" onPress={() => router.replace('/(tabs)')} style={{ marginTop: 16 }} />
          </View>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 16 },
  section: { gap: 14 },
  label: { fontFamily: 'Outfit_600SemiBold', fontSize: 18 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  recipientCard: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderWidth: StyleSheet.hairlineWidth },
  recipientAvatar: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  recipientInitial: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
  recipientName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  recipientId: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  successContainer: { alignItems: 'center', gap: 12, paddingTop: 40, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center' },
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});
