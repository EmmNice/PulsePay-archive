import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { api } from '@/lib/api';
import { FormInput } from '@/components/FormInput';
import { CurrencyInput } from '@/components/CurrencyInput';
import { Button } from '@/components/Button';
import { LockDatePicker } from '@/components/LockDatePicker';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { formatVaultDisplayName } from '@/lib/displayFormatters';
import {
  LOCK_OPTIONS,
  EARLY_BREAK_RATE_COPY,
  formatLockDate,
  lockUnlockDate,
  maxLockDate,
  minLockDate,
} from '@/lib/vaultLogic';

function VaultCreateScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [name, setName] = useState('');
  const [target, setTarget] = useState('');
  const [lockDays, setLockDays] = useState(0);
  const [customDate, setCustomDate] = useState<Date | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const [createdName, setCreatedName] = useState('');

  const handleCreate = async () => {
    const displayName = formatVaultDisplayName(name);
    if (!displayName) { setError('Enter a vault name'); return; }
    const t = parseFloat(target);
    if (!t || t < 100) { setError('Target must be at least ₦100'); return; }
    setError('');
    setLoading(true);
    try {
      await api.post('/api/vault/create', { name: name.trim(), targetAmount: t, lockDays });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setCreatedName(displayName);
      setSuccess(true);
    } catch (err: any) {
      setError(err?.message || 'Failed to create vault');
    } finally {
      setLoading(false);
    }
  };

  if (success) {
    return (
      <View style={[styles.success, { backgroundColor: colors.background, paddingTop: insets.top + 60 }]}>
        <View style={[styles.successIcon, { backgroundColor: `${colors.success}18` }]}>
          <Feather name="target" size={48} color={colors.success} />
        </View>
        <Text style={[styles.successTitle, { color: colors.foreground }]}>Vault Created!</Text>
        <Text style={[styles.successSub, { color: colors.mutedForeground }]}>
          Start saving towards "{createdName}"
        </Text>
        <Button title="Go to Vault" onPress={() => router.replace('/(tabs)/more')} style={{ marginTop: 16, width: '80%' }} />
      </View>
    );
  }

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Create Vault</Text>
        <View style={{ width: 32 }} />
      </View>

      {}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, 12) + 16 },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <FormInput
          label="What are you saving for?"
          placeholder="e.g. New phone, Travel, Emergency"
          value={name}
          onChangeText={(t) => { setName(t); setError(''); }}
          autoCapitalize="words"
          autoFocus
          leftIcon={<Feather name="target" size={16} color={colors.mutedForeground} />}
        />
        {}
        <View style={styles.field}>
          <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>
            Savings target (₦)
          </Text>
          <CurrencyInput
            placeholder="50,000"
            value={target}
            onChangeValue={(v) => { setTarget(v); setError(''); }}
            testID="vault-target-amount"
          />
        </View>
        <View style={styles.lockBlock}>
          <Text style={[styles.lockLabel, { color: colors.foreground }]}>Lock period</Text>
          <View style={styles.lockRow}>
            {LOCK_OPTIONS.map((opt) => {
              const active = !customDate && lockDays === opt.days;
              return (
                <TouchableOpacity
                  key={opt.days}
                  onPress={() => { setLockDays(opt.days); setCustomDate(null); setError(''); }}
                  style={[
                    styles.lockChip,
                    {
                      backgroundColor: active ? colors.primary : colors.card,
                      borderColor: active ? colors.primary : colors.border,
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  testID={`option-lock-${opt.days}`}
                >
                  <Text
                    style={[
                      styles.lockChipText,
                      { color: active ? colors.primaryForeground : colors.foreground },
                    ]}
                  >
                    {opt.short}
                  </Text>
                </TouchableOpacity>
              );
            })}

            {}
            <TouchableOpacity
              onPress={() => { setPickerOpen(true); setError(''); }}
              style={[
                styles.lockChip,
                {
                  backgroundColor: customDate ? colors.primary : colors.card,
                  borderColor: customDate ? colors.primary : colors.border,
                },
              ]}
              accessibilityRole="button"
              accessibilityState={{ selected: !!customDate }}
              accessibilityLabel={
                customDate ? `Custom date, ${formatLockDate(customDate)}` : 'Pick a custom date'
              }
              testID="option-lock-custom"
            >
              <Text
                style={[
                  styles.lockChipText,
                  { color: customDate ? colors.primaryForeground : colors.foreground },
                ]}
              >
                {customDate ? formatLockDate(customDate) : 'Pick a date'}
              </Text>
            </TouchableOpacity>
          </View>
          {}
          <Text style={[styles.lockHint, { color: lockDays === 0 ? colors.mutedForeground : colors.warning }]}>
            {lockDays === 0
              ? 'Flexible. Save or withdraw any time, with no penalty. Automatic funding needs a locked vault.'
              : `Locked for ${lockDays} ${lockDays === 1 ? 'day' : 'days'}, until ${
                  formatLockDate(customDate ?? lockUnlockDate(lockDays)!)
                }. Breaking it early costs a ${EARLY_BREAK_RATE_COPY} penalty on your savings.`}
          </Text>
        </View>

        <LockDatePicker
          visible={pickerOpen}
          onClose={() => setPickerOpen(false)}
          min={minLockDate()}
          max={maxLockDate()}
          initial={customDate}
          onConfirm={(date, days) => {
            setCustomDate(date);
            setLockDays(days);
            setPickerOpen(false);
            setError('');
          }}
        />
        {error ? <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text> : null}
        <Button title="Create Vault" onPress={handleCreate} loading={loading} size="lg" />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  content: { paddingHorizontal: 20, paddingTop: 20, gap: 16, flexGrow: 1 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  lockBlock: { gap: 9 },
  lockLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  field: { gap: 6 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  lockRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  lockChip: { paddingHorizontal: 14, paddingVertical: 9, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  lockChipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  lockHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17 },
  success: { flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  successTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 26, letterSpacing: 0 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});

export default function VaultCreateScreenRoute() {
  return <VaultCreateScreen key={useScreenInstance('/vault-create')} />;
}
