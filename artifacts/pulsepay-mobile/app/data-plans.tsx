import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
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
import { useQuery } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { api } from '@/lib/api';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';

/*
 * `id` is the BACKEND ENUM VALUE and must stay exactly as the server validates
 * it. `label` is what the customer reads.
 *
 * 9mobile rebranded to T2, so the label is "T2" while the id stays "9mobile" —
 * changing the id would fail server-side validation and break every data
 * purchase on that network. The two are deliberately allowed to differ for
 * exactly this reason.
 */
const NETWORKS = [
  { id: 'MTN', label: 'MTN', color: '#FFCC00' },
  { id: 'Airtel', label: 'Airtel', color: '#E4003A' },
  { id: 'Glo', label: 'Glo', color: '#40B53A' },
  { id: '9mobile', label: 'T2', color: '#00693A' },
];

/**
 * The catalogue comes from the provider, per phone number — mirrors web's
 * DataTopup.tsx exactly (same interfaces, same endpoint, same cadence
 * grouping).
 *
 * This screen previously carried its own hardcoded DATA_PLANS list (six
 * generic bundles — 100MB/1d ₦100 up to 10GB/30d ₦3500 — shown IDENTICALLY
 * for every network, including 9mobile). Those ids ("daily-100mb", etc.) were
 * invented client-side and meant nothing to 9PSB, so a purchase against them
 * could never have priced or fulfilled correctly. Web already replaced its
 * own equivalent hardcoded list with a live per-number catalogue (see the
 * comment on the identical types in DataTopup.tsx) — this brings mobile to
 * the same place, using the same `/api/data/plans?phone=` endpoint, so
 * 9mobile (and every other network) shows its own real, live-priced plans
 * instead of a generic list that happened to also appear under 9mobile's tab.
 */
interface LivePlan {
  planId: string;
  size: string;
  validity: string;
  price: number;
  cadence: 'daily' | 'weekly' | 'monthly' | 'extended';
  label: string;
}

interface PlanCatalogue {
  available: boolean;
  reason?: string;
  network: string | null;
  plans: LivePlan[];
}

const CADENCE_SECTIONS: { key: LivePlan['cadence']; label: string; hint: string }[] = [
  { key: 'daily', label: 'Daily', hint: 'Up to 3 days' },
  { key: 'weekly', label: 'Weekly', hint: 'Up to 10 days' },
  { key: 'monthly', label: 'Monthly', hint: 'About a month' },
  { key: 'extended', label: 'Extended', hint: 'Longer plans' },
];

export default function DataPlansScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [network, setNetwork] = useState('MTN');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [planId, setPlanId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  // Only ask once the number is plausibly complete — see web's identical
  // `phoneReady` gate. Querying on every keystroke would hammer the provider
  // and show a catalogue for the wrong number halfway through typing.
  const digits = phoneNumber.replace(/\D/g, '');
  const phoneReady = digits.length >= 11;

  const catalogueQ = useQuery({
    queryKey: ['data-plans', digits],
    queryFn: () => api.get<PlanCatalogue>(`/api/data/plans?phone=${digits}`),
    enabled: phoneReady,
    staleTime: 15 * 60 * 1000,
  });

  const plans = catalogueQ.data?.available ? catalogueQ.data.plans : [];
  const chosenPlan = plans.find((p) => p.planId === planId);

  const sections = useMemo(
    () =>
      CADENCE_SECTIONS.map((section) => ({
        ...section,
        items: plans.filter((p) => p.cadence === section.key),
      })).filter((section) => section.items.length > 0),
    [plans],
  );

  const handleBuy = async () => {
    if (!phoneNumber || digits.length < 11) { setError('Enter a valid phone number'); return; }
    if (!planId) { setError('Select a data plan'); return; }
    setError('');
    setLoading(true);
    try {
      // No `amount`: the server prices this from the provider's own catalogue
      // for this number — the exact fix web's comment documents, now applied
      // here too. Sending a client-computed amount was the pricing hole.
      await api.post('/api/data/topup', {
        network,
        phoneNumber: phoneNumber.trim(),
        planId,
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
    return (
      <View style={[styles.successContainer, { backgroundColor: colors.background, paddingTop: insets.top + 60 }]}>
        <View style={[styles.successIcon, { backgroundColor: `${colors.success}18` }]}>
          <Feather name="check-circle" size={48} color={colors.success} />
        </View>
        <Text style={[styles.successTitle, { color: colors.foreground }]}>Data Activated!</Text>
        <Text style={[styles.successSub, { color: colors.mutedForeground }]}>
          {chosenPlan ? `${chosenPlan.size} · ${chosenPlan.validity}` : 'Data'} sent to {phoneNumber}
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
              <TouchableOpacity
                key={n.id}
                style={[styles.networkBtn, { borderColor: network === n.id ? n.color : colors.border, backgroundColor: network === n.id ? `${n.color}18` : colors.card, borderRadius: colors.radius }]}
                onPress={() => { setNetwork(n.id); setPlanId(''); }}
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
          onChangeText={(t) => { setPhoneNumber(t.replace(/\D/g, '').slice(0, 11)); setPlanId(''); }}
          keyboardType="phone-pad"
          leftIcon={<Feather name="phone" size={16} color={colors.mutedForeground} />}
        />

        <View style={{ gap: 8 }}>
          <View style={styles.plansHeader}>
            <Text style={[styles.sectionLabel, { color: colors.foreground }]}>Select Plan</Text>
            {catalogueQ.data?.network && (
              <Text style={[styles.plansHint, { color: colors.mutedForeground }]}>
                {catalogueQ.data.network} · live prices
              </Text>
            )}
          </View>

          {!phoneReady && (
            <View style={[styles.notice, { borderColor: colors.border, backgroundColor: colors.muted }]}>
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                Enter the full phone number to see the plans available on that line.
              </Text>
            </View>
          )}

          {phoneReady && catalogueQ.isLoading && (
            <View style={styles.loadingRow}>
              <ActivityIndicator color={colors.primary} />
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>Loading plans…</Text>
            </View>
          )}

          {/*
            Honest unavailability — matches web. When the provider catalogue
            cannot be reached, this says so instead of falling back to a stale
            hardcoded list. Showing prices we cannot honour is how a customer
            gets debited for a bundle that never arrives.
          */}
          {phoneReady && !catalogueQ.isLoading && !catalogueQ.data?.available && (
            <View style={[styles.notice, { borderColor: colors.warning, backgroundColor: `${colors.warning}12` }]}>
              <Text style={[styles.noticeTitle, { color: colors.foreground }]}>Data plans unavailable</Text>
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                {catalogueQ.data?.reason ?? 'We could not load data bundles just now. Please try again shortly.'}
              </Text>
            </View>
          )}

          {phoneReady && !catalogueQ.isLoading && catalogueQ.data?.available && (
            <View style={{ gap: 16 }}>
              {sections.map((section) => (
                <View key={section.key} style={{ gap: 8 }}>
                  <View style={styles.sectionRow}>
                    <Text style={[styles.cadenceLabel, { color: colors.foreground }]}>{section.label}</Text>
                    <Text style={[styles.plansHint, { color: colors.mutedForeground }]}>{section.hint}</Text>
                  </View>
                  <View style={styles.plansGrid}>
                    {section.items.map((p) => (
                      <TouchableOpacity
                        key={p.planId}
                        style={[styles.planCard, { borderColor: planId === p.planId ? colors.primary : colors.border, backgroundColor: planId === p.planId ? `${colors.primary}10` : colors.card, borderRadius: colors.radius }]}
                        onPress={() => setPlanId(p.planId)}
                      >
                        <Text style={[styles.planLabel, { color: planId === p.planId ? colors.primary : colors.foreground }]}>{p.size}</Text>
                        <Text style={[styles.planDesc, { color: colors.mutedForeground }]}>{p.validity}</Text>
                        <Text style={[styles.planAmount, { color: planId === p.planId ? colors.primary : colors.foreground }]}>₦{p.price.toLocaleString()}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </View>
              ))}
            </View>
          )}
        </View>

        {chosenPlan && (
          <View style={[styles.summary, { backgroundColor: colors.muted, borderRadius: colors.radius }]}>
            <Text style={[styles.summaryText, { color: colors.mutedForeground }]}>
              {chosenPlan.size} · {chosenPlan.validity}
            </Text>
            <Text style={[styles.summaryAmount, { color: colors.primary }]}>₦{chosenPlan.price.toLocaleString()}</Text>
          </View>
        )}

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
        <Button title="Buy Data" onPress={handleBuy} loading={loading} size="lg" disabled={!chosenPlan} />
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
  plansHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  plansHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  sectionRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  cadenceLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 14 },
  plansGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  planCard: { width: '30%', padding: 12, borderWidth: 1.5, alignItems: 'center', gap: 4 },
  planLabel: { fontFamily: 'Outfit_700Bold', fontSize: 16 },
  planDesc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  planAmount: { fontFamily: 'Outfit_600SemiBold', fontSize: 13 },
  notice: { padding: 14, borderWidth: StyleSheet.hairlineWidth, gap: 4, borderRadius: 14 },
  noticeTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 },
  summary: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 14 },
  summaryText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  summaryAmount: { fontFamily: 'Outfit_700Bold', fontSize: 15 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  successContainer: { flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});
