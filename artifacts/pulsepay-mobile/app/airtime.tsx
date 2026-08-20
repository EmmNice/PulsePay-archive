import React, { useState } from 'react';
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
import { useColors } from '@/hooks/useColors';
import { api } from '@/lib/api';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { detectNetwork } from '@workspace/nigeria';

/*
 * `id` is the BACKEND ENUM VALUE and must stay exactly as the server validates
 * it. `label` is what the customer reads.
 *
 * 9mobile rebranded to T2, so the label is "T2" while the id stays "9mobile" —
 * changing the id would fail server-side validation and break every airtime
 * purchase on that network. The two are deliberately allowed to differ for
 * exactly this reason.
 */
const NETWORKS = [
  { id: 'MTN', label: 'MTN', color: '#FFCC00' },
  { id: 'Airtel', label: 'Airtel', color: '#E4003A' },
  { id: 'Glo', label: 'Glo', color: '#40B53A' },
  { id: '9mobile', label: 'T2', color: '#00693A' },
];

const QUICK_AMOUNTS = [100, 200, 500, 1000, 2000, 5000];

export default function AirtimeScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  /*
   * No default network — it used to be `'MTN'`.
   *
   * Airtime is worse than data for this: the chip is the ONLY network signal the server
   * gets (it becomes the provider product key directly), and there is no catalogue
   * lookup to contradict it. A customer who typed a Glo number and did not notice the
   * chip bought MTN airtime. Detected from the prefix as they type instead, and left
   * null when the prefix is unknown so the choice is visibly theirs to make.
   */
  const [network, setNetwork] = useState<string | null>(null);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [amount, setAmount] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  const handlePhoneChange = (text: string) => {
    const cleaned = text.replace(/\D/g, '').slice(0, 11);
    setPhoneNumber(cleaned);
    const detected = detectNetwork(cleaned);
    if (detected) setNetwork(detected);
  };

  const handleBuy = async () => {
    if (!phoneNumber.trim() || phoneNumber.length < 10) { setError('Enter a valid phone number'); return; }
    if (!network) { setError('Choose the network for this number'); return; }
    const amt = parseFloat(amount);
    if (!amt || amt < 50) { setError('Minimum amount is ₦50'); return; }
    setError('');
    setLoading(true);
    try {
      // Backend: { network (enum), phoneNumber (string), amount (string) }
      await api.post('/api/airtime/topup', {
        network,
        phoneNumber: phoneNumber.trim(),
        amount: String(amt),
      });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setSuccess(true);
    } catch (err: any) {
      setError(err?.message || 'Airtime purchase failed');
    } finally {
      setLoading(false);
    }
  };

  if (success) {
    return (
      <View style={[styles.successContainer, { backgroundColor: colors.background, paddingTop: insets.top + 60 }]}>
        <View style={[styles.successIcon, { backgroundColor: `${colors.success}18` }]}>
          <Feather name="check-circle" size={48} color={colors.success} />
        </View>
        <Text style={[styles.successTitle, { color: colors.foreground }]}>Airtime Sent!</Text>
        <Text style={[styles.successSub, { color: colors.mutedForeground }]}>
          ₦{amount} airtime sent to {phoneNumber}
        </Text>
        <Button title="Done" onPress={() => router.replace('/(tabs)')} style={{ marginTop: 16, width: '80%' }} />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={[styles.flex, { backgroundColor: colors.background }]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Buy Airtime</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {/* Network selector */}
        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Network</Text>
          <View style={styles.networkRow}>
            {NETWORKS.map((n) => (
              <TouchableOpacity
                key={n.id}
                style={[
                  styles.networkBtn,
                  {
                    borderColor: network === n.id ? n.color : colors.border,
                    backgroundColor: network === n.id ? `${n.color}18` : colors.card,
                    borderRadius: colors.radius,
                  },
                ]}
                onPress={() => setNetwork(n.id)}
              >
                <View style={[styles.networkDot, { backgroundColor: n.color }]} />
                <Text style={[styles.networkLabel, { color: colors.foreground }]}>{n.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <FormInput
          label="Phone number"
          placeholder="08012345678"
          value={phoneNumber}
          onChangeText={handlePhoneChange}
          keyboardType="phone-pad"
          leftIcon={<Feather name="phone" size={16} color={colors.mutedForeground} />}
        />
        {/*
          Say when we could not tell, rather than leaving a silently unselected row.
          An unrecognised prefix is a real case — a new allocation, or a landline typed
          by mistake — and the customer can still choose.
        */}
        {phoneNumber.length >= 4 && !network && (
          <Text style={[styles.hintText, { color: colors.mutedForeground }]}>
            We could not tell which network this number is on. Please choose it above.
          </Text>
        )}

        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Amount</Text>
          <View style={styles.quickRow}>
            {QUICK_AMOUNTS.map((a) => (
              <TouchableOpacity
                key={a}
                style={[
                  styles.quickBtn,
                  {
                    borderColor: amount === String(a) ? colors.primary : colors.border,
                    backgroundColor: amount === String(a) ? `${colors.primary}12` : colors.card,
                    borderRadius: 8,
                  },
                ]}
                onPress={() => setAmount(String(a))}
              >
                <Text style={[styles.quickText, { color: amount === String(a) ? colors.primary : colors.foreground }]}>
                  ₦{a.toLocaleString()}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <FormInput
            placeholder="Or enter custom amount"
            value={amount}
            onChangeText={(t) => setAmount(t.replace(/[^0-9]/g, ''))}
            keyboardType="number-pad"
            leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
          />
        </View>

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
        <Button title="Buy Airtime" onPress={handleBuy} loading={loading} size="lg" />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 20 },
  sectionLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  networkRow: { flexDirection: 'row', gap: 10, flexWrap: 'wrap' },
  networkBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1.5 },
  networkDot: { width: 10, height: 10, borderRadius: 5 },
  networkLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  quickRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  quickBtn: { paddingHorizontal: 14, paddingVertical: 8, borderWidth: 1 },
  quickText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, color: 'red' },
  hintText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17, marginTop: -8 },
  successContainer: { flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});
