import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { formatYmd, lagosToday } from '@workspace/statement-period';
import { groupAmountInput, sanitiseAmountInput } from '@workspace/money-rules';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { DateField } from '@/components/DateField';
import { SelectField } from '@/components/SelectField';
import { PinSheet } from '@/components/PinSheet';
import { PulsePayMark } from '@/components/PulsePayMark';
import { PULSEPAY_BRAND_FILL } from '@/constants/colors';
import { api, ApiError, formatNaira, parseAmount } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import { filterBanks } from '@/lib/transferLogic';
import { BankLogo } from '@/components/CounterpartyLogo';
import type { Bank } from '@/lib/types';
import {
  defaultRunTime,
  describeCadence,
  FREQUENCY_OPTIONS,
  HOUR_OPTIONS,
  isInPast,
  MINUTE_OPTIONS,
  PULSEPAY_BANK,
  startDateProblem,
  startDateNote,
  timeLabel,
  type ScheduleFrequency,
} from '@/lib/scheduledTransfers';

type Mode = 'once' | 'recurring';
type Recurring = Exclude<ScheduleFrequency, 'once'>;

interface Resolved {
  name: string;
  /** Set when the account is on PulsePay: it is paid instantly, by user id. */
  userId: string | null;
}

/**
 * Schedule a transfer, Kuda-style: one-time or recurring, to any bank account. The transaction PIN
 * is asked once, here; it authorises every payment on the schedule.
 */
export default function ScheduleTransferScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const today = formatYmd(lagosToday());

  const [mode, setMode] = useState<Mode>('once');
  const [account, setAccount] = useState('');
  const [bank, setBank] = useState<{ code: string; name: string } | null>(null);
  const [bankOpen, setBankOpen] = useState(false);
  const [bankQuery, setBankQuery] = useState('');
  const [resolved, setResolved] = useState<Resolved | null>(null);
  const [lookupError, setLookupError] = useState('');
  const [looking, setLooking] = useState(false);
  const lookupToken = useRef('');

  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [frequency, setFrequency] = useState<Recurring>('monthly');
  const [startDate, setStartDate] = useState(today);
  const [endDate, setEndDate] = useState('');
  const [time, setTime] = useState<{ hour: number; minute: number } | null>(null);

  const [error, setError] = useState('');
  const [pinOpen, setPinOpen] = useState(false);
  const [pinError, setPinError] = useState('');
  const [saving, setSaving] = useState(false);

  const banksQ = useQuery({
    queryKey: ['banks'],
    queryFn: () => api.get<Bank[]>('/api/transfers/banks'),
    staleTime: 60 * 60 * 1000,
    retry: 2,
  });
  // PulsePay first: instant and free. The provider list may carry its own PulsePay row; drop it.
  const bankList = useMemo(
    () => [PULSEPAY_BANK, ...(banksQ.data ?? []).filter((b) => !/pulsepay/i.test(b.name))],
    [banksQ.data],
  );
  const shownBanks = filterBanks(bankList, bankQuery);

  // Confirm the account holder once there are 10 digits and a bank.
  useEffect(() => {
    const acct = account.replace(/\D/g, '');
    setResolved(null);
    setLookupError('');
    if (acct.length !== 10 || !bank) { lookupToken.current = ''; setLooking(false); return; }
    const token = `${acct}|${bank.code}`;
    lookupToken.current = token;
    const timer = setTimeout(async () => {
      setLooking(true);
      try {
        const res = await api.post<{
          resolved?: boolean;
          isInternal?: boolean;
          isSelf?: boolean;
          userId?: string;
          accountName?: string;
          needsBank?: boolean;
        }>('/api/transfers/resolve-account', bank.code === PULSEPAY_BANK.code ? { accountNumber: acct } : { accountNumber: acct, bankCode: bank.code });
        if (lookupToken.current !== token) return;
        if (res.isSelf) { setLookupError('That is your own account.'); return; }
        const name = String(res.accountName ?? '').trim();
        if (res.resolved && res.isInternal && res.userId) {
          setResolved({ name: name || 'PulsePay user', userId: res.userId });
        } else if (res.resolved && name && bank.code !== PULSEPAY_BANK.code) {
          setResolved({ name, userId: null });
        } else {
          setLookupError(
            bank.code === PULSEPAY_BANK.code
              ? 'This is not a PulsePay account. Choose the bank it belongs to.'
              : 'We could not confirm this account. Check the number and the bank.',
          );
        }
      } catch (e) {
        if (lookupToken.current === token) setLookupError(toUserMessage(e, 'transfer'));
      } finally {
        if (lookupToken.current === token) setLooking(false);
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [account, bank]);

  const effectiveFrequency: ScheduleFrequency = mode === 'once' ? 'once' : frequency;
  const runTime = time ?? defaultRunTime(startDate);
  const parsedAmount = parseAmount(amount) ?? 0;
  const dateProblem = startDateProblem(effectiveFrequency, startDate);
  const dateNote = startDateNote(effectiveFrequency, startDate);
  const ready = !!resolved && parsedAmount > 0 && !saving;

  const review = () => {
    setError('');
    if (!bank) { setError('Choose the bank.'); return; }
    if (!resolved) { setError('Enter an account number we can confirm.'); return; }
    if (!Number.isFinite(parsedAmount) || parsedAmount < 10) { setError('Enter an amount of at least ₦10.'); return; }
    if (dateProblem) { setError(dateProblem); return; }
    if (mode === 'once' && isInPast(startDate, runTime.hour, runTime.minute)) { setError('Choose a time later than now.'); return; }
    if (mode === 'recurring' && endDate && endDate < startDate) { setError('The end date must be after the start date.'); return; }
    setPinError('');
    setPinOpen(true);
  };

  const submit = async (pin: string) => {
    if (!resolved || !bank) return;
    setSaving(true);
    setPinError('');
    const acct = account.replace(/\D/g, '');
    try {
      await api.post('/api/scheduled-transfers', {
        ...(resolved.userId
          ? { toUserId: resolved.userId }
          : { accountNumber: acct, bankCode: bank.code, bankName: bank.name, accountName: resolved.name }),
        amount: parsedAmount,
        note: note.trim() || undefined,
        frequency: effectiveFrequency,
        startDate,
        endDate: mode === 'recurring' && endDate ? endDate : undefined,
        executionHour: runTime.hour,
        executionMinute: runTime.minute,
        pin,
      });
      setPinOpen(false);
      await qc.invalidateQueries({ queryKey: ['scheduled-transfers'] });
      router.replace('/scheduled-transfers');
    } catch (e) {
      const msg = toUserMessage(e, 'transfer');
      if (e instanceof ApiError && (e.status === 401 || /pin/i.test(msg))) {
        setPinError(msg);
      } else {
        setPinOpen(false);
        setError(msg);
      }
    } finally {
      setSaving(false);
    }
  };

  const inputStyle = [styles.input, { backgroundColor: colors.card, borderColor: colors.border, color: colors.foreground }];
  const isPulsePay = bank?.code === PULSEPAY_BANK.code || !!resolved?.userId;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Schedule a Transfer" />
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]} keyboardShouldPersistTaps="handled">
        <View style={[styles.tabs, { backgroundColor: colors.card }]} accessibilityRole="tablist">
          {(['once', 'recurring'] as const).map((m) => {
            const on = mode === m;
            return (
              <TouchableOpacity
                key={m}
                onPress={() => setMode(m)}
                style={[styles.tab, on && { backgroundColor: colors.background, borderColor: colors.border }]}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                testID={`schedule-mode-${m}`}
              >
                <Text style={[styles.tabText, { color: on ? colors.foreground : colors.mutedForeground }]}>
                  {m === 'once' ? 'One-time' : 'Recurring'}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>

        <Text style={[styles.label, { color: colors.mutedForeground }]}>Account number</Text>
        <TextInput
          value={account}
          onChangeText={(t) => setAccount(t.replace(/\D/g, '').slice(0, 10))}
          keyboardType="number-pad"
          maxLength={10}
          placeholder="10-digit account number"
          placeholderTextColor={colors.mutedForeground}
          style={inputStyle}
          testID="schedule-account"
        />

        <Text style={[styles.label, { color: colors.mutedForeground }]}>Bank</Text>
        <TouchableOpacity
          onPress={() => setBankOpen(true)}
          style={[styles.input, styles.select, { backgroundColor: colors.card, borderColor: colors.border }]}
          accessibilityRole="button"
          accessibilityLabel={bank ? `Bank: ${bank.name}` : 'Choose bank'}
          testID="schedule-bank"
        >
          {bank ? <BankTile code={bank.code} name={bank.name} /> : null}
          <Text style={[styles.selectText, { color: bank ? colors.foreground : colors.mutedForeground }]} numberOfLines={1}>
            {bank?.name ?? 'Choose bank'}
          </Text>
          <Feather name="chevron-down" size={18} color={colors.mutedForeground} />
        </TouchableOpacity>

        {looking ? (
          <View style={styles.row}>
            <ActivityIndicator size="small" color={colors.primary} />
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>Confirming account…</Text>
          </View>
        ) : null}
        {resolved ? (
          <View style={[styles.recipient, { backgroundColor: colors.accent }]} testID="schedule-recipient">
            <Feather name="check-circle" size={16} color={colors.accentForeground} />
            <Text style={[styles.recipientText, { color: colors.accentForeground }]} numberOfLines={1}>{resolved.name}</Text>
          </View>
        ) : null}
        {lookupError ? <Text style={[styles.hint, { color: colors.destructive }]}>{lookupError}</Text> : null}

        <Text style={[styles.label, { color: colors.mutedForeground }]}>Amount</Text>
        <TextInput
          value={groupAmountInput(amount)}
          onChangeText={(t) => setAmount(sanitiseAmountInput(t))}
          keyboardType="decimal-pad"
          placeholder="₦0.00"
          placeholderTextColor={colors.mutedForeground}
          style={[inputStyle, styles.amountInput]}
          testID="schedule-amount"
        />

        <Text style={[styles.label, { color: colors.mutedForeground }]}>Narration (optional)</Text>
        <TextInput
          value={note}
          onChangeText={setNote}
          maxLength={100}
          placeholder="What it is for"
          placeholderTextColor={colors.mutedForeground}
          style={inputStyle}
          testID="schedule-note"
        />

        {mode === 'recurring' ? (
          <SelectField
            label="Frequency"
            value={frequency}
            options={FREQUENCY_OPTIONS}
            onChange={(v) => setFrequency(v as Recurring)}
          />
        ) : null}

        <DateField
          label={mode === 'once' ? 'Date' : 'Start date'}
          value={startDate}
          min={today}
          onChange={setStartDate}
          testID="schedule-start"
        />
        {dateProblem ? <Text style={[styles.hint, { color: colors.destructive }]}>{dateProblem}</Text> : null}
        {!dateProblem && dateNote ? <Text style={[styles.hint, { color: colors.mutedForeground }]}>{dateNote}</Text> : null}

        {mode === 'recurring' ? (
          <>
            <DateField label="End date (optional)" value={endDate} min={startDate} onChange={setEndDate} testID="schedule-end" />
            {endDate ? (
              <TouchableOpacity onPress={() => setEndDate('')} accessibilityRole="button">
                <Text style={[styles.hint, { color: colors.primary }]}>Remove end date</Text>
              </TouchableOpacity>
            ) : (
              <Text style={[styles.hint, { color: colors.mutedForeground }]}>Runs until you cancel it.</Text>
            )}
          </>
        ) : null}

        <Text style={[styles.label, { color: colors.mutedForeground }]}>Time (optional)</Text>
        <View style={styles.timeRow}>
          <View style={styles.flex}>
            <SelectField
              placeholder="Hour"
              value={time ? String(time.hour) : undefined}
              options={HOUR_OPTIONS}
              onChange={(v) => setTime({ hour: Number(v), minute: time?.minute ?? 0 })}
            />
          </View>
          <View style={styles.flex}>
            <SelectField
              placeholder="Minute"
              value={time ? String(time.minute) : undefined}
              options={MINUTE_OPTIONS}
              onChange={(v) => setTime({ hour: time?.hour ?? runTime.hour, minute: Number(v) })}
            />
          </View>
        </View>
        {time ? (
          <TouchableOpacity onPress={() => setTime(null)} accessibilityRole="button">
            <Text style={[styles.hint, { color: colors.primary }]}>Clear time ({timeLabel(time.hour, time.minute)})</Text>
          </TouchableOpacity>
        ) : (
          <Text style={[styles.hint, { color: colors.mutedForeground }]}>If you leave it blank, it goes at {timeLabel(runTime.hour, runTime.minute)}.</Text>
        )}

        {resolved && parsedAmount >= 10 && !dateProblem ? (
          <View style={[styles.summary, { backgroundColor: colors.card, borderColor: colors.border }]} testID="schedule-summary">
            <Text style={[styles.summaryText, { color: colors.foreground }]}>
              {formatNaira(parsedAmount)} to {resolved.name}
            </Text>
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              {describeCadence({ frequency: effectiveFrequency, startDate, executionHour: runTime.hour, executionMinute: runTime.minute })}
              {mode === 'recurring' && endDate ? `, until ${endDate}` : ''}.
              {isPulsePay ? ' Instant and free.' : ' The bank transfer fee applies to each payment.'}
              {' '}If your balance is short, we try again 3 hours later.
            </Text>
          </View>
        ) : null}

        {error ? <Text style={[styles.hint, { color: colors.destructive }]}>{error}</Text> : null}
        <Button title="Continue" onPress={review} disabled={!ready} testID="schedule-continue" />
      </ScrollView>

      <Modal visible={bankOpen} transparent animationType="slide" onRequestClose={() => setBankOpen(false)}>
        <Pressable style={styles.scrim} onPress={() => setBankOpen(false)} />
        <View style={[styles.sheet, { backgroundColor: colors.background, borderColor: colors.border, paddingBottom: insets.bottom + 12 }]}>
          <View style={styles.sheetHeader}>
            <Text style={[styles.sheetTitle, { color: colors.foreground }]}>Choose bank</Text>
            <TouchableOpacity onPress={() => setBankOpen(false)} hitSlop={10} accessibilityLabel="Close">
              <Feather name="x" size={20} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>
          <View style={[styles.search, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Feather name="search" size={16} color={colors.mutedForeground} />
            <TextInput
              value={bankQuery}
              onChangeText={setBankQuery}
              placeholder="Search"
              placeholderTextColor={colors.mutedForeground}
              style={[styles.searchInput, { color: colors.foreground }]}
              autoCorrect={false}
              testID="schedule-bank-search"
            />
          </View>
          <ScrollView style={styles.bankList} keyboardShouldPersistTaps="handled">
            {shownBanks.map((b) => (
              <TouchableOpacity
                key={b.code}
                style={[styles.bankItem, { borderBottomColor: colors.border }]}
                onPress={() => { setBank({ code: b.code, name: b.name }); setBankOpen(false); setBankQuery(''); }}
                accessibilityRole="button"
                accessibilityState={{ selected: bank?.code === b.code }}
              >
                <BankTile code={b.code} name={b.name} />
                <Text style={[styles.bankName, { color: colors.foreground }]} numberOfLines={1}>{b.name}</Text>
                {bank?.code === b.code ? <Feather name="check" size={18} color={colors.primary} /> : null}
              </TouchableOpacity>
            ))}
            {banksQ.isLoading ? <ActivityIndicator style={{ marginVertical: 16 }} color={colors.primary} /> : null}
            {banksQ.isError ? (
              <TouchableOpacity onPress={() => void banksQ.refetch()} style={styles.bankItem}>
                <Text style={[styles.hint, { color: colors.primary }]}>Couldn&apos;t load other banks. Try again</Text>
              </TouchableOpacity>
            ) : null}
          </ScrollView>
        </View>
      </Modal>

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

function BankTile({ code, name }: { code: string; name: string }) {
  const colors = useColors();
  if (code === PULSEPAY_BANK.code) {
    return (
      <View style={[styles.bankMark, { backgroundColor: PULSEPAY_BRAND_FILL }]}>
        <PulsePayMark size={18} color="#FFFFFF" />
      </View>
    );
  }
  return <BankLogo name={name} code={code} size={32} />;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 8, gap: 10 },
  tabs: { flexDirection: 'row', borderRadius: 12, padding: 4, marginBottom: 6 },
  tab: { flex: 1, alignItems: 'center', paddingVertical: 10, borderRadius: 9, borderWidth: StyleSheet.hairlineWidth, borderColor: 'transparent' },
  tabText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, marginTop: 6 },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingHorizontal: 14, height: 50, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 16 },
  amountInput: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20 },
  select: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  selectText: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 18 },
  recipient: { flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10 },
  recipientText: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  timeRow: { flexDirection: 'row', gap: 10 },
  summary: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 14, gap: 4, marginTop: 8 },
  summaryText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: { maxHeight: '80%', borderTopLeftRadius: 18, borderTopRightRadius: 18, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 6, paddingHorizontal: 16 },
  sheetHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 12 },
  sheetTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingHorizontal: 12, height: 44 },
  searchInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },
  bankList: { flexGrow: 0, marginTop: 8 },
  bankItem: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  bankMark: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  bankMarkText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10 },
  bankName: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
});
