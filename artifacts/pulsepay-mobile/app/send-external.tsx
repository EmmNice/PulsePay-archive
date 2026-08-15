import React, { useEffect, useState } from 'react';
import {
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
import { useQuery } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, formatNaira } from '@/lib/api';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { PinPad } from '@/components/PinPad';
import type { Bank } from '@/lib/types';

type Step = 'form' | 'pin' | 'success';

export default function SendExternalScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();

  const [step, setStep] = useState<Step>('form');
  const [bankCode, setBankCode] = useState('');
  const [bankName, setBankName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [accountName, setAccountName] = useState('');
  const [amount, setAmount] = useState('');
  const [narration, setNarration] = useState('');
  const [verifyLoading, setVerifyLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [pinError, setPinError] = useState('');
  const [showBankPicker, setShowBankPicker] = useState(false);

  const banksQ = useQuery({
    queryKey: ['banks'],
    queryFn: () => api.get<Bank[]>('/api/transfers/banks'),
    staleTime: 60 * 60 * 1000,
  });

  const banks = banksQ.data ?? [];

  const verifyAccount = async () => {
    if (accountNumber.length < 10 || !bankCode) return;
    setVerifyLoading(true);
    setAccountName('');
    try {
      const res = await api.post<{ accountName: string }>('/api/transfers/verify-account', {
        accountNumber,
        bankCode,
      });
      setAccountName(res.accountName);
    } catch {
      setAccountName('Could not verify');
    } finally {
      setVerifyLoading(false);
    }
  };

  useEffect(() => {
    if (accountNumber.length === 10 && bankCode) void verifyAccount();
  }, [accountNumber, bankCode]);

  const handleNext = () => {
    if (!bankCode || !accountNumber || !amount) {
      setError('Please fill in all fields');
      return;
    }
    setError('');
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
      await api.post('/api/transfers/external', {
        bankCode,
        accountNumber,
        accountName,
        amount: parseFloat(amount),
        narration: narration || `Transfer to ${accountName}`,
        pin,
      });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setStep('success');
    } catch (err: any) {
      setPinError(err?.message || 'Transfer failed');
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
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Bank Transfer</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {step === 'form' && (
          <View style={styles.section}>
            {/* Bank selector */}
            <View style={{ gap: 6 }}>
              <Text style={[styles.inputLabel, { color: colors.mutedForeground }]}>Bank</Text>
              <TouchableOpacity
                style={[styles.selector, { borderColor: colors.border, backgroundColor: colors.card, borderRadius: colors.radius }]}
                onPress={() => setShowBankPicker(!showBankPicker)}
              >
                <Text style={[{ color: bankCode ? colors.foreground : colors.mutedForeground, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 }]}>
                  {bankName || 'Select bank'}
                </Text>
                <Feather name="chevron-down" size={18} color={colors.mutedForeground} />
              </TouchableOpacity>
              {showBankPicker && (
                <ScrollView style={[styles.bankList, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]} nestedScrollEnabled>
                  {banks.map((b) => (
                    <TouchableOpacity
                      key={b.code}
                      style={[styles.bankItem, { borderBottomColor: colors.border }]}
                      onPress={() => {
                        setBankCode(b.code);
                        setBankName(b.name);
                        setShowBankPicker(false);
                      }}
                    >
                      <Text style={[styles.bankName, { color: colors.foreground }]}>{b.name}</Text>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              )}
            </View>

            <FormInput
              label="Account number"
              placeholder="0000000000"
              value={accountNumber}
              onChangeText={(t) => setAccountNumber(t.replace(/\D/g, '').slice(0, 10))}
              keyboardType="number-pad"
              leftIcon={<Feather name="hash" size={16} color={colors.mutedForeground} />}
              rightIcon={
                verifyLoading ? (
                  <Feather name="loader" size={16} color={colors.mutedForeground} />
                ) : accountName ? (
                  <Feather name="check" size={16} color={colors.success} />
                ) : null
              }
            />

            {accountName ? (
              <View style={[styles.verifiedRow, { backgroundColor: `${colors.success}12`, borderRadius: 8 }]}>
                <Feather name="user-check" size={14} color={colors.success} />
                <Text style={[styles.verifiedText, { color: colors.success }]}>{accountName}</Text>
              </View>
            ) : null}

            <FormInput
              label="Amount (₦)"
              placeholder="0.00"
              value={amount}
              onChangeText={(t) => setAmount(t.replace(/[^0-9.]/g, ''))}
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
            <Button title="Continue" onPress={handleNext} />
          </View>
        )}

        {step === 'pin' && (
          <PinPad
            label={`Send ${formatNaira(parseFloat(amount || '0'))} to ${accountName}`}
            onComplete={handlePin}
            error={pinError}
            loading={loading}
          />
        )}

        {step === 'success' && (
          <View style={styles.successContainer}>
            <View style={[styles.successIcon, { backgroundColor: `${colors.success}18` }]}>
              <Feather name="check-circle" size={48} color={colors.success} />
            </View>
            <Text style={[styles.successTitle, { color: colors.foreground }]}>Transfer Sent!</Text>
            <Text style={[styles.successSub, { color: colors.mutedForeground }]}>
              {formatNaira(parseFloat(amount))} sent to {accountName}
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
  inputLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  selector: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', height: 50, paddingHorizontal: 14, borderWidth: 1.5 },
  bankList: { maxHeight: 200, borderWidth: 1 },
  bankItem: { padding: 14, borderBottomWidth: StyleSheet.hairlineWidth },
  bankName: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  verifiedRow: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10 },
  verifiedText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  successContainer: { alignItems: 'center', gap: 12, paddingTop: 40, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center' },
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});
