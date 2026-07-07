import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { api } from '@/lib/api';
import { Button } from '@/components/Button';

// Backend: POST /api/cards/create { currency }  — nameOnCard derived from user profile
// Requires kycTier >= 2
const CURRENCIES = [
  { id: 'USD', label: 'USD · US Dollar', flag: '🇺🇸' },
];

export default function CreateCardScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [currency, setCurrency] = useState('USD');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  const handleCreate = async () => {
    setError('');
    setLoading(true);
    try {
      // Backend: { currency } — nameOnCard comes from user profile
      await api.post('/api/cards/create', { currency });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setSuccess(true);
    } catch (err: any) {
      // Common failure: kycTier < 2
      setError(err?.message || 'Failed to create card. KYC Tier 2 is required.');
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
          Your virtual {currency} card is ready to use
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
        <View style={[styles.infoBox, { backgroundColor: `${colors.primary}10`, borderRadius: colors.radius }]}>
          <Feather name="info" size={16} color={colors.primary} />
          <Text style={[styles.infoText, { color: colors.foreground }]}>
            Virtual cards are USD-denominated and can be used for online payments worldwide. KYC Tier 2 is required.
          </Text>
        </View>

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
            >
              <Text style={styles.flag}>{c.flag}</Text>
              <Text style={[styles.currencyLabel, { color: colors.foreground }]}>{c.label}</Text>
              {currency === c.id && <Feather name="check-circle" size={18} color={colors.primary} />}
            </TouchableOpacity>
          ))}
        </View>

        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
        <Button title="Create Card" onPress={handleCreate} loading={loading} size="lg" />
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
  infoBox: { flexDirection: 'row', gap: 10, padding: 14, alignItems: 'flex-start' },
  infoText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, flex: 1, lineHeight: 18 },
  label: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  currencyBtn: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderWidth: 1.5 },
  flag: { fontSize: 20 },
  currencyLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15, flex: 1 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  success: { flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});
