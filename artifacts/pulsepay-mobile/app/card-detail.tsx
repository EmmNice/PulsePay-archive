import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, formatNaira } from '@/lib/api';
import { CardItem } from '@/components/CardItem';
import { PinPad } from '@/components/PinPad';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import type { Card, CardReveal } from '@/lib/types';

type Mode = 'detail' | 'fund' | 'withdraw' | 'reveal';

export default function CardDetailScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();
  // Receives cardId (external UUID) from cards tab
  const { cardId } = useLocalSearchParams<{ cardId: string }>();

  const [mode, setMode] = useState<Mode>('detail');
  const [fundAmount, setFundAmount] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [pinError, setPinError] = useState('');
  const [loading, setLoading] = useState(false);
  const [reveal, setReveal] = useState<CardReveal | null>(null);

  // GET /api/cards returns the full list; find the selected card by cardId
  const cardsQ = useQuery({
    queryKey: ['cards'],
    queryFn: () => api.get<Card[]>('/api/cards'),
  });

  const card = useMemo(
    () => cardsQ.data?.find((c) => c.cardId === cardId),
    [cardsQ.data, cardId],
  );

  const handleReveal = async () => {
    setLoading(true);
    try {
      // GET /api/cards/:cardId/reveal
      const r = await api.get<CardReveal>(`/api/cards/${cardId}/reveal`);
      setReveal(r);
      setMode('reveal');
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Could not reveal card');
    } finally {
      setLoading(false);
    }
  };

  const handleFundPin = async (pin: string) => {
    const pinCheck = await verifyPin(pin);
    if (!pinCheck.valid) {
      setPinError(pinCheck.message ?? 'Incorrect PIN');
      return;
    }
    const amtNgn = parseFloat(fundAmount);
    if (!amtNgn || amtNgn <= 0) { setPinError('Enter a valid amount'); return; }
    setLoading(true);
    try {
      // POST /api/cards/:cardId/fund  { amountNgn }  — no pin in body
      await api.post(`/api/cards/${cardId}/fund`, { amountNgn: amtNgn });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await cardsQ.refetch();
      setMode('detail');
      setFundAmount('');
    } catch (err: any) {
      setPinError(err?.message || 'Failed to fund card');
    } finally {
      setLoading(false);
    }
  };

  const handleWithdrawPin = async (pin: string) => {
    const pinCheck = await verifyPin(pin);
    if (!pinCheck.valid) {
      setPinError(pinCheck.message ?? 'Incorrect PIN');
      return;
    }
    const amt = parseFloat(withdrawAmount);
    if (!amt || amt <= 0) { setPinError('Enter a valid amount'); return; }
    setLoading(true);
    try {
      // POST /api/cards/:cardId/withdraw  { amount }
      await api.post(`/api/cards/${cardId}/withdraw`, { amount: amt });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await cardsQ.refetch();
      setMode('detail');
      setWithdrawAmount('');
    } catch (err: any) {
      setPinError(err?.message || 'Failed to withdraw');
    } finally {
      setLoading(false);
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => (mode === 'detail' ? router.back() : setMode('detail'))} style={styles.back}>
          <Feather name={mode === 'detail' ? 'x' : 'arrow-left'} size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Card Details</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {cardsQ.isLoading ? (
          <ActivityIndicator color={colors.primary} style={{ marginTop: 40 }} />
        ) : card ? (
          <>
            {mode === 'detail' && (
              <>
                <CardItem card={card} />

                {/* Reveal section */}
                {reveal ? (
                  <View style={[styles.revealCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
                    <Text style={[styles.revealTitle, { color: colors.foreground }]}>Card Details</Text>
                    {/* Backend returns fullCardNumber, not pan */}
                    <RevealRow label="Card Number" value={reveal.fullCardNumber} />
                    <RevealRow label="CVV" value={reveal.cvv} />
                    <RevealRow label="Expiry" value={`${reveal.expiryMonth}/${reveal.expiryYear?.slice(-2)}`} />
                  </View>
                ) : (
                  <Button
                    title="Reveal Card Details"
                    variant="outline"
                    icon={<Feather name="eye" size={16} color={colors.primary} />}
                    onPress={handleReveal}
                    loading={loading}
                  />
                )}

                <View style={styles.actionRow}>
                  <Button title="Fund Card" style={styles.halfBtn} onPress={() => { setPinError(''); setFundAmount(''); setMode('fund'); }} />
                  <Button title="Withdraw" variant="outline" style={styles.halfBtn} onPress={() => { setPinError(''); setWithdrawAmount(''); setMode('withdraw'); }} />
                </View>
              </>
            )}

            {mode === 'fund' && (
              <>
                <FormInput
                  label="Amount to fund (₦)"
                  placeholder="0.00"
                  value={fundAmount}
                  onChangeText={(t) => setFundAmount(t.replace(/[^0-9.]/g, ''))}
                  keyboardType="decimal-pad"
                  leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
                />
                <PinPad
                  label="Enter PIN to confirm"
                  onComplete={handleFundPin}
                  error={pinError}
                  loading={loading}
                />
              </>
            )}

            {mode === 'withdraw' && (
              <>
                <FormInput
                  label="Amount to withdraw"
                  placeholder="0.00"
                  value={withdrawAmount}
                  onChangeText={(t) => setWithdrawAmount(t.replace(/[^0-9.]/g, ''))}
                  keyboardType="decimal-pad"
                  leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
                />
                <PinPad
                  label="Enter PIN to confirm"
                  onComplete={handleWithdrawPin}
                  error={pinError}
                  loading={loading}
                />
              </>
            )}

            {mode === 'reveal' && reveal && (
              <View style={[styles.revealCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
                <Text style={[styles.revealTitle, { color: colors.foreground }]}>Card Details</Text>
                <RevealRow label="Card Number" value={reveal.fullCardNumber} />
                <RevealRow label="CVV" value={reveal.cvv} />
                <RevealRow label="Expiry" value={`${reveal.expiryMonth}/${reveal.expiryYear?.slice(-2)}`} />
                <Button title="Done" onPress={() => setMode('detail')} style={{ marginTop: 12 }} />
              </View>
            )}
          </>
        ) : (
          <Text style={[styles.notFound, { color: colors.mutedForeground }]}>Card not found.</Text>
        )}
      </ScrollView>
    </View>
  );
}

function RevealRow({ label, value }: { label: string; value: string }) {
  return (
    <View style={revealStyles.row}>
      <Text style={revealStyles.label}>{label}</Text>
      <Text style={revealStyles.value}>{value ?? '—'}</Text>
    </View>
  );
}

const revealStyles = StyleSheet.create({
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#E2E8F0' },
  label: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, color: '#64748B' },
  value: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
});

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 16 },
  revealCard: { padding: 16, borderWidth: StyleSheet.hairlineWidth, gap: 2 },
  revealTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, marginBottom: 8 },
  actionRow: { flexDirection: 'row', gap: 12 },
  halfBtn: { flex: 1 },
  notFound: { textAlign: 'center', marginTop: 40, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },
});
