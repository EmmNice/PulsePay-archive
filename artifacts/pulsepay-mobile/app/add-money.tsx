import React, { useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { api } from '@/lib/api';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';

export default function AddMoneyScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<'bank' | 'card'>('bank');
  const [copied, setCopied] = useState(false);
  const [cardAmount, setCardAmount] = useState('');
  const [cardLoading, setCardLoading] = useState(false);
  const [cardError, setCardError] = useState('');

  /*
   * The one shared account hook, not a second query on the same key.
   *
   * This screen used to declare its own `useQuery({ queryKey: ['virtual-account'] })`
   * with a DIFFERENT `queryFn` from `useAccountNumber`'s. Two fetchers sharing one cache
   * entry meant whichever mounted first won and the other silently read its payload —
   * so opening Add Money rewrote the entry the dashboard's balance card renders from,
   * and vice versa, with different `staleTime`, `retry` and `enabled` settings applied
   * depending on the order the customer happened to navigate in.
   *
   * Worse, its `queryFn` was:
   *
   *     try { return await api.get('/api/virtual-account'); }
   *     catch { return await api.post('/api/virtual-account/create'); }
   *
   * A blanket catch, so ANY failure — a 401, a 500, a dropped connection, or the 404
   * that legitimately means "not provisioned yet" — silently issued a POST that opens a
   * real bank account at 9PSB. Reading a screen is not consent to provision. It also
   * defeated the provider isolation added elsewhere: the create endpoint's response was
   * written straight into the cache without going through the checks the hook applies.
   *
   * Provisioning is now only ever triggered by the explicit control on the home screen.
   */
  const account = useAccountNumber();

  const handleCopy = async () => {
    const acct = account.accountNumber;
    if (!acct) return;
    try {
      const Clipboard = await import('expo-clipboard');
      await Clipboard.setStringAsync(acct);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  const handleCardFund = async () => {
    const amt = parseFloat(cardAmount);
    if (!amt || amt < 100) { setCardError('Minimum amount is ₦100'); return; }
    setCardError('');
    setCardLoading(true);
    try {
      const res = await api.post<{ authorizationUrl?: string; reference: string }>(
        '/api/wallet/fund-card/initialize',
        { amount: amt }
      );
      if (res.authorizationUrl) {
        const WebBrowser = await import('expo-web-browser');
        await WebBrowser.openBrowserAsync(res.authorizationUrl);
        // verify after browser closes
        try {
          await api.post('/api/wallet/fund-card/verify', { reference: res.reference });
        } catch {}
      }
    } catch (err: any) {
      setCardError(err?.message || 'Failed to initialize card payment');
    } finally {
      setCardLoading(false);
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Add Money</Text>
        <View style={{ width: 32 }} />
      </View>

      {/* Tabs */}
      <View style={[styles.tabRow, { backgroundColor: colors.muted }]}>
        {(['bank', 'card'] as const).map((t) => (
          <TouchableOpacity
            key={t}
            style={[styles.tabBtn, tab === t && { backgroundColor: colors.card, borderRadius: 10 }]}
            onPress={() => setTab(t)}
          >
            <Feather
              name={t === 'bank' ? 'arrow-down-circle' : 'credit-card'}
              size={16}
              color={tab === t ? colors.primary : colors.mutedForeground}
            />
            <Text style={[styles.tabText, { color: tab === t ? colors.primary : colors.mutedForeground }]}>
              {t === 'bank' ? 'Bank Transfer' : 'Debit Card'}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {tab === 'bank' && (
          <View style={styles.section}>
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              Transfer any amount to the account below. Your wallet is credited instantly.
            </Text>
            {account.isLoading ? (
              <ActivityIndicator color={colors.primary} style={{ marginTop: 20 }} />
            ) : account.accountNumber ? (
              <>
                {/* Bank name, account name and number all come from the SAME record via the
                    shared hook, so they cannot describe different accounts. */}
                <DetailRow label="Bank" value={account.bankName ?? ''} colors={colors} />
                <DetailRow label="Account name" value={account.accountName ?? ''} colors={colors} />
                <View style={[styles.acctRow, { backgroundColor: `${colors.primary}10`, borderRadius: colors.radius }]}>
                  <View>
                    <Text style={[styles.acctLabel, { color: colors.mutedForeground }]}>Account number</Text>
                    <Text style={[styles.acctNum, { color: colors.primary }]}>{account.accountNumber}</Text>
                  </View>
                  <TouchableOpacity
                    style={[styles.copyBtn, { backgroundColor: colors.primary, borderRadius: 8 }]}
                    onPress={handleCopy}
                  >
                    <Feather name={copied ? 'check' : 'copy'} size={16} color="#fff" />
                    <Text style={styles.copyText}>{copied ? 'Copied' : 'Copy'}</Text>
                  </TouchableOpacity>
                </View>
              </>
            ) : (
              /*
                No account yet. This used to be a dead end — the words "No virtual
                account yet" with nothing to press — because provisioning happened as a
                silent side effect of the removed `catch` above. Now it says which state
                the customer is in and sends them to the control that acts on it.
              */
              <View style={{ gap: 10, alignItems: 'center' }}>
                <Text style={{ color: colors.mutedForeground, textAlign: 'center' }}>
                  {account.nextAction === 'RETRY_PROVISIONING'
                    ? "We couldn't create your account number. You can try again from the home screen."
                    : account.nextAction === 'VERIFY_IDENTITY'
                      ? 'Verify your identity to get an account number for funding.'
                      : "You don't have an account number yet."}
                </Text>
                <Button title="Go to home screen" variant="outline" onPress={() => router.replace('/(tabs)')} />
              </View>
            )}
          </View>
        )}

        {tab === 'card' && (
          <View style={styles.section}>
            {/* No gateway named — the customer is paying PulsePay, not our processor. */}
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              Fund your wallet instantly using a Nigerian debit card.
            </Text>
            <FormInput
              label="Amount (₦)"
              placeholder="1000"
              value={cardAmount}
              onChangeText={(t) => { setCardAmount(t.replace(/[^0-9.]/g, '')); setCardError(''); }}
              keyboardType="decimal-pad"
              leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
            />
            {cardError ? <Text style={[styles.errorText, { color: colors.destructive }]}>{cardError}</Text> : null}
            <Button title="Pay with Card" onPress={handleCardFund} loading={cardLoading} />
          </View>
        )}
      </ScrollView>
    </View>
  );
}

function DetailRow({ label, value, colors }: { label: string; value: string; colors: any }) {
  return (
    <View style={detailStyles.row}>
      <Text style={[detailStyles.label, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={[detailStyles.value, { color: colors.foreground }]}>{value}</Text>
    </View>
  );
}

const detailStyles = StyleSheet.create({
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 10 },
  label: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  value: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  tabRow: { flexDirection: 'row', margin: 16, borderRadius: 12, padding: 4 },
  tabBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 10 },
  tabText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  content: { paddingHorizontal: 20, gap: 12 },
  section: { gap: 14 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20 },
  acctRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 14 },
  acctLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginBottom: 4 },
  acctNum: { fontFamily: 'Outfit_700Bold', fontSize: 20, letterSpacing: 2 },
  copyBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8 },
  copyText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, color: '#fff' },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
});
