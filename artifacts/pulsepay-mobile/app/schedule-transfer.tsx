import React, { useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { formatYmd, lagosToday } from '@workspace/statement-period';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { DateField } from '@/components/DateField';
import { PinSheet } from '@/components/PinSheet';
import { api, ApiError, formatNaira } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import {
  describeCadence,
  FREQUENCY_OPTIONS,
  startDateProblem,
  TIME_OPTIONS,
  type ScheduleFrequency,
} from '@/lib/scheduledTransfers';

interface Recipient {
  id: string;
  name: string;
  accountNumber: string;
}

/**
 * Schedule a PulsePay transfer: who, how much, how often and from when. The transaction PIN is
 * asked once, here; it authorises every payment on the schedule.
 */
export default function ScheduleTransferScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const today = formatYmd(lagosToday());

  const [account, setAccount] = useState('');
  const [recipient, setRecipient] = useState<Recipient | null>(null);
  const [lookupError, setLookupError] = useState('');
  const [looking, setLooking] = useState(false);
  const lookupToken = useRef('');

  const [amount, setAmount] = useState('');
  const [frequency, setFrequency] = useState<ScheduleFrequency>('monthly');
  const [startDate, setStartDate] = useState(today);
  const [endDate, setEndDate] = useState('');
  const [hour, setHour] = useState(9);
  const [note, setNote] = useState('');

  const [error, setError] = useState('');
  const [pinOpen, setPinOpen] = useState(false);
  const [pinError, setPinError] = useState('');
  const [saving, setSaving] = useState(false);

  // Resolve a 10-digit PulsePay account number to its holder, the same way Send to PulsePay does.
  useEffect(() => {
    const acct = account.replace(/\D/g, '');
    setRecipient(null);
    setLookupError('');
    if (acct.length !== 10) { lookupToken.current = ''; return; }
    const token = acct;
    lookupToken.current = token;
    const timer = setTimeout(async () => {
      setLooking(true);
      try {
        const res = await api.post<{ resolved?: boolean; isInternal?: boolean; isSelf?: boolean; userId?: string; accountName?: string; accountNumber?: string }>(
          '/api/transfers/resolve-account',
          { accountNumber: acct },
        );
        if (lookupToken.current !== token) return;
        if (res.resolved && res.isInternal && res.userId) {
          if (res.isSelf) { setLookupError('That is your own account.'); return; }
          setRecipient({ id: res.userId, name: res.accountName ?? 'PulsePay user', accountNumber: res.accountNumber ?? acct });
        } else {
          setLookupError('Scheduled transfers go to PulsePay accounts. This is not one.');
        }
      } catch (e) {
        if (lookupToken.current === token) setLookupError(toUserMessage(e, 'transfer'));
      } finally {
        if (lookupToken.current === token) setLooking(false);
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [account]);

  const parsedAmount = Number(amount.replace(/,/g, ''));
  const dateProblem = startDateProblem(frequency, startDate);

  const review = () => {
    setError('');
    if (!recipient) { setError('Enter the PulsePay account number you want to pay.'); return; }
    if (!Number.isFinite(parsedAmount) || parsedAmount < 10) { setError('Enter an amount of at least ₦10.'); return; }
    if (dateProblem) { setError(dateProblem); return; }
    if (frequency !== 'once' && endDate && endDate < startDate) { setError('The end date must be after the start date.'); return; }
    setPinError('');
    setPinOpen(true);
  };

  const submit = async (pin: string) => {
    if (!recipient) return;
    setSaving(true);
    setPinError('');
    try {
      await api.post('/api/scheduled-transfers', {
        toUserId: recipient.id,
        amount: parsedAmount,
        note: note.trim() || undefined,
        frequency,
        startDate,
        endDate: frequency !== 'once' && endDate ? endDate : undefined,
        executionHour: hour,
        pin,
      });
      setPinOpen(false);
      await qc.invalidateQueries({ queryKey: ['scheduled-transfers'] });
      router.replace('/scheduled-transfers');
    } catch (e) {
      const msg = toUserMessage(e, 'transfer');
      if (e instanceof ApiError && (e.status === 401 || e.status === 403 || /pin/i.test(msg))) {
        setPinError(msg);
      } else {
        setPinOpen(false);
        setError(msg);
      }
    } finally {
      setSaving(false);
    }
  };

  const chip = (active: boolean) => [
    styles.chip,
    { backgroundColor: active ? colors.primaryFill : colors.card, borderColor: active ? colors.primaryFill : colors.border },
  ];
  const chipText = (active: boolean) => [styles.chipText, { color: active ? colors.primaryForeground : colors.foreground }];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Schedule a Transfer" />
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]} keyboardShouldPersistTaps="handled">
        <Text style={[styles.label, { color: colors.mutedForeground }]}>PulsePay account number</Text>
        <TextInput
          value={account}
          onChangeText={setAccount}
          keyboardType="number-pad"
          maxLength={10}
          placeholder="0123456789"
          placeholderTextColor={colors.mutedForeground}
          style={[styles.input, { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground }]}
          testID="schedule-account"
        />
        {looking ? <Text style={[styles.hint, { color: colors.mutedForeground }]}>Checking…</Text> : null}
        {recipient ? (
          <View style={[styles.recipient, { backgroundColor: colors.accent }]}>
            <Feather name="check-circle" size={16} color={colors.accentForeground} />
            <Text style={[styles.recipientText, { color: colors.accentForeground }]}>{recipient.name}</Text>
          </View>
        ) : null}
        {lookupError ? <Text style={[styles.hint, { color: colors.destructive }]}>{lookupError}</Text> : null}

        <Text style={[styles.label, { color: colors.mutedForeground }]}>Amount</Text>
        <TextInput
          value={amount}
          onChangeText={(t) => setAmount(t.replace(/[^\d.]/g, ''))}
          keyboardType="decimal-pad"
          placeholder="₦0.00"
          placeholderTextColor={colors.mutedForeground}
          style={[styles.input, styles.amountInput, { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground }]}
          testID="schedule-amount"
        />

        <Text style={[styles.label, { color: colors.mutedForeground }]}>How often</Text>
        <View style={styles.chips}>
          {FREQUENCY_OPTIONS.map((o) => (
            <TouchableOpacity key={o.value} onPress={() => setFrequency(o.value)} style={chip(frequency === o.value)} accessibilityRole="radio" accessibilityState={{ checked: frequency === o.value }}>
              <Text style={chipText(frequency === o.value)}>{o.label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <DateField label={frequency === 'once' ? 'Date' : 'First payment'} value={startDate} min={today} onChange={setStartDate} testID="schedule-start" />
        {dateProblem ? <Text style={[styles.hint, { color: colors.destructive }]}>{dateProblem}</Text> : null}
        {frequency !== 'once' ? (
          <>
            <DateField label="Last payment (optional)" value={endDate || startDate} min={startDate} onChange={setEndDate} testID="schedule-end" />
            {endDate ? (
              <TouchableOpacity onPress={() => setEndDate('')}><Text style={[styles.hint, { color: colors.primary }]}>No end date</Text></TouchableOpacity>
            ) : (
              <Text style={[styles.hint, { color: colors.mutedForeground }]}>Runs until you cancel it.</Text>
            )}
          </>
        ) : null}

        <Text style={[styles.label, { color: colors.mutedForeground }]}>Time</Text>
        <View style={styles.chips}>
          {TIME_OPTIONS.map((o) => (
            <TouchableOpacity key={o.hour} onPress={() => setHour(o.hour)} style={chip(hour === o.hour)} accessibilityRole="radio" accessibilityState={{ checked: hour === o.hour }}>
              <Text style={chipText(hour === o.hour)}>{o.label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <Text style={[styles.label, { color: colors.mutedForeground }]}>Note (optional)</Text>
        <TextInput
          value={note}
          onChangeText={setNote}
          maxLength={100}
          placeholder="What it is for"
          placeholderTextColor={colors.mutedForeground}
          style={[styles.input, { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground }]}
        />

        {recipient && parsedAmount >= 10 && !dateProblem ? (
          <View style={[styles.summary, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.summaryText, { color: colors.foreground }]}>
              {formatNaira(parsedAmount)} to {recipient.name}
            </Text>
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              {describeCadence({ frequency, startDate, executionHour: hour })}
              {frequency !== 'once' && endDate ? `, until ${endDate}` : ''}. Any PulsePay transfer fee applies to each payment. If your wallet is short, we try again once 3 hours later.
            </Text>
          </View>
        ) : null}

        {error ? <Text style={[styles.hint, { color: colors.destructive }]}>{error}</Text> : null}
        <Button title="Review and confirm" onPress={review} disabled={!recipient || saving} />
      </ScrollView>

      <PinSheet
        visible={pinOpen}
        onDismiss={() => { setPinOpen(false); setPinError(''); }}
        onComplete={submit}
        label="Enter your transaction PIN"
        subtitle="This authorises every payment on this schedule."
        error={pinError}
        loading={saving}
        testID="sheet-schedule-pin"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 8, gap: 10 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, marginTop: 8 },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingHorizontal: 14, height: 50, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 16 },
  amountInput: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 18 },
  recipient: { flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10 },
  recipientText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 9 },
  chipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  summary: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 14, gap: 4, marginTop: 8 },
  summaryText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
});
