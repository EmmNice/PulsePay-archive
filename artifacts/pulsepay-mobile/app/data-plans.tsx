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

// Backend enum values (exact casing)
const NETWORKS = [
  { id: 'MTN', label: 'MTN', color: '#FFCC00' },
  { id: 'Airtel', label: 'Airtel', color: '#E4003A' },
  { id: 'Glo', label: 'Glo', color: '#40B53A' },
  { id: '9mobile', label: '9mobile', color: '#00693A' },
];

const DATA_PLANS = [
  { id: 'daily-100mb', label: '100MB', desc: '1 Day', amount: 100 },
  { id: 'daily-500mb', label: '500MB', desc: '1 Day', amount: 200 },
  { id: 'weekly-1gb', label: '1GB', desc: '7 Days', amount: 500 },
  { id: 'monthly-2gb', label: '2GB', desc: '30 Days', amount: 1000 },
  { id: 'monthly-5gb', label: '5GB', desc: '30 Days', amount: 2000 },
  { id: 'monthly-10gb', label: '10GB', desc: '30 Days', amount: 3500 },
];

export default function DataPlansScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [network, setNetwork] = useState('MTN');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [planId, setPlanId] = useState('');
  const [planAmount, setPlanAmount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  const handleBuy = async () => {
    if (!phoneNumber || phoneNumber.length < 10) { setError('Enter a valid phone number'); return; }
    if (!planId) { setError('Select a data plan'); return; }
    setError('');
    setLoading(true);
    try {
      // Backend: { network (enum), phoneNumber, planId, amount (string) }
      await api.post('/api/data/topup', {
        network,
        phoneNumber: phoneNumber.trim(),
        planId,
        amount: String(planAmount),
      });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setSuccess(true);
    } catch (err: any) {
      setError(err?.message || 'Data purchase failed');
    } finally {
      setLoading(false);
    }
  };

  if (success) {
    const plan = DATA_PLANS.find((p) => p.id === planId);
    return (
      <View style={[styles.successContainer, { backgroundColor: colors.background, paddingTop: insets.top + 60 }]}>
        <View style={[styles.successIcon, { backgroundColor: `${colors.success}18` }]}>
          <Feather name="check-circle" size={48} color={colors.success} />
        </View>
        <Text style={[styles.successTitle, { color: colors.foreground }]}>Data Activated!</Text>
        <Text style={[styles.successSub, { color: colors.mutedForeground }]}>
          {plan?.label} data sent to {phoneNumber}
        </Text>
        <Button title="Done" onPress={() => router.replace('/(tabs)')} style={{ marginTop: 16, width: '80%' }} />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView style={[styles.flex, { backgroundColor: colors.background }]} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Buy Data</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Network</Text>
          <View style={styles.networkRow}>
            {NETWORKS.map((n) => (
              <TouchableOpacity key={n.id} style={[styles.networkBtn, { borderColor: network === n.id ? n.color : colors.border, backgroundColor: network === n.id ? `${n.color}18` : colors.card, borderRadius: colors.radius }]} onPress={() => setNetwork(n.id)}>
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
          onChangeText={(t) => setPhoneNumber(t.replace(/\D/g, '').slice(0, 11))}
          keyboardType="phone-pad"
          leftIcon={<Feather name="phone" size={16} color={colors.mutedForeground} />}
        />

        <View style={{ gap: 8 }}>
          <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Select Plan</Text>
          <View style={styles.plansGrid}>
            {DATA_PLANS.map((p) => (
              <TouchableOpacity
                key={p.id}
                style={[styles.planCard, { borderColor: planId === p.id ? colors.primary : colors.border, backgroundColor: planId === p.id ? `${colors.primary}10` : colors.card, borderRadius: colors.radius }]}
                onPress={() => { setPlanId(p.id); setPlanAmount(p.amount); }}
              >
                <Text style={[styles.planLabel, { color: planId === p.id ? colors.primary : colors.foreground }]}>{p.label}</Text>
                <Text style={[styles.planDesc, { color: colors.mutedForeground }]}>{p.desc}</Text>
                <Text style={[styles.planAmount, { color: planId === p.id ? colors.primary : colors.foreground }]}>₦{p.amount.toLocaleString()}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
        <Button title="Buy Data" onPress={handleBuy} loading={loading} size="lg" />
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
  plansGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  planCard: { width: '30%', padding: 12, borderWidth: 1.5, alignItems: 'center', gap: 4 },
  planLabel: { fontFamily: 'Outfit_700Bold', fontSize: 16 },
  planDesc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  planAmount: { fontFamily: 'Outfit_600SemiBold', fontSize: 13 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  successContainer: { flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});
