import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { api } from '@/lib/api';
import { Button } from '@/components/Button';

/*
 * Backend: POST /api/cards/create { currency } — nameOnCard derived from profile.
 *
 * NGN is offered here now. The server has accepted it all along
 * (`normalizedCurrency = currency === "NGN" ? "NGN" : "USD"`, with its own
 * ₦2,000 issuance fee and its own per-currency card limit) and
 * `cards/provider-routing.ts` routes NGN to the working provider. Only this
 * screen's hardcoded single-entry list kept it unreachable, so a customer could
 * not create a naira card even though every layer beneath was ready for one.
 */
const CURRENCIES = [
  { id: 'NGN', label: 'NGN · Nigerian Naira', flag: '🇳🇬', hint: 'Spend in naira on local sites' },
  { id: 'USD', label: 'USD · US Dollar', flag: '🇺🇸', hint: 'Pay international sites, funded from your naira wallet' },
] as const;

const MIN_TIER = 2;

export default function CreateCardScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [currency, setCurrency] = useState<string>('NGN');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  /*
   * The customer's own KYC tier, so the Tier 2 requirement is only mentioned to
   * somebody it actually applies to.
   *
   * It used to be stated unconditionally in the info box. A Tier 2 or Tier 3
   * customer — who has already done the NIN check — was told they still needed
   * it, which reads as either "this will fail" or "my verification did not
   * count". Both discourage the action they are already entitled to take.
   */
  const { data: profile } = useQuery<{ kycTier?: number | null }>({
    queryKey: ['auth', 'user'],
    queryFn: () => api.get('/api/auth/user'),
    staleTime: 60_000,
  });
  const tier = profile?.kycTier ?? 0;
  // Only claim the requirement is unmet once we actually know the tier.
  const tierKnown = profile !== undefined;
  const needsTier = tierKnown && tier < MIN_TIER;

  const handleCreate = async () => {
    setError('');
    setLoading(true);
    try {
      // Backend: { currency } — nameOnCard comes from user profile
      await api.post('/api/cards/create', { currency });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setSuccess(true);
    } catch (err: any) {
      setError(err?.message || 'We could not create your card. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  if (success) {
    return (
      <View style={[styles.success, { backgroundColor: colors.background, paddingTop: insets.top + 60 }]}>
        <View style={[styles.successIcon, { backgroundColor: `${colors.success}18` }]}>
          <Feather name="credit-card" size={48} color={colors.success} />
        </View>
        <Text style={[styles.successTitle, { color: colors.foreground }]}>Card Created!</Text>
        <Text style={[styles.successSub, { color: colors.mutedForeground }]}>
          Your {currency} card is ready to use
        </Text>
        <Button title="View Cards" onPress={() => router.replace('/(tabs)/cards')} style={{ marginTop: 16, width: '80%' }} />
      </View>
    );
  }

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Create Virtual Card</Text>
        <View style={{ width: 32 }} />
      </View>

      <View style={styles.content}>
        {/*
          Shown ONLY to a customer who has not reached Tier 2. Everybody else gets
          the useful sentence instead of a requirement they have already met.
        */}
        {needsTier ? (
          <TouchableOpacity
            style={[styles.infoBox, { backgroundColor: `${colors.warning}14`, borderRadius: colors.radius }]}
            onPress={() => router.push('/kyc')}
            accessibilityRole="button"
          >
            <Feather name="shield" size={16} color={colors.warning} />
            <Text style={[styles.infoText, { color: colors.foreground }]}>
              Tier 2 verification (NIN) is needed before you can create a card. Tap to complete it.
            </Text>
            <Feather name="chevron-right" size={16} color={colors.warning} />
          </TouchableOpacity>
        ) : (
          <View style={[styles.infoBox, { backgroundColor: `${colors.primary}10`, borderRadius: colors.radius }]}>
            <Feather name="info" size={16} color={colors.primary} />
            <Text style={[styles.infoText, { color: colors.foreground }]}>
              Your card is funded from your PulsePay wallet and works for online payments. You can freeze
              or terminate it at any time.
            </Text>
          </View>
        )}

        <View style={{ gap: 8 }}>
          <Text style={[styles.label, { color: colors.foreground }]}>Currency</Text>
          {CURRENCIES.map((c) => (
            <TouchableOpacity
              key={c.id}
              style={[
                styles.currencyBtn,
                {
                  borderColor: currency === c.id ? colors.primary : colors.border,
                  backgroundColor: currency === c.id ? `${colors.primary}10` : colors.card,
                  borderRadius: colors.radius,
                },
              ]}
              onPress={() => setCurrency(c.id)}
              accessibilityRole="radio"
              accessibilityState={{ checked: currency === c.id }}
            >
              <Text style={styles.flag}>{c.flag}</Text>
              <View style={{ flex: 1 }}>
                <Text style={[styles.currencyLabel, { color: colors.foreground }]}>{c.label}</Text>
                <Text style={[styles.currencyHint, { color: colors.mutedForeground }]}>{c.hint}</Text>
              </View>
              {currency === c.id && <Feather name="check-circle" size={18} color={colors.primary} />}
            </TouchableOpacity>
          ))}
        </View>

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
        <Button
          title="Create Card"
          onPress={handleCreate}
          loading={loading}
          size="lg"
          // Disabled rather than allowed to fail at the server: the customer
          // cannot succeed until Tier 2 is done, and the affordance above is the
          // route to doing it.
          disabled={needsTier}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 16 },
  infoBox: { flexDirection: 'row', gap: 10, padding: 14, alignItems: 'center' },
  infoText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, flex: 1, lineHeight: 18 },
  label: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  currencyBtn: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderWidth: 1.5 },
  flag: { fontSize: 20 },
  currencyLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  currencyHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 2 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  success: { flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});
