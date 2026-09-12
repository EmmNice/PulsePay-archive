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
  /*
   * The lock period. It DID NOT EXIST on this screen.
   *
   * `POST /api/vault/create` accepts `lockDays` and this screen never sent it, so every vault a
   * mobile customer created was flexible — no `lock_until`, `is_locked = false`. Locked savings
   * are the product: the whole reason a Pulse Vault beats leaving money in the wallet is that
   * you cannot casually spend it, and the early-break penalty that enforces that could never
   * apply to anything created here. Web has had the picker all along, which is why the same
   * customer got two different products depending on which app they used.
   */
  const [lockDays, setLockDays] = useState(0);
  /**
   * The custom date, when one was picked.
   *
   * Held alongside `lockDays` rather than derived from it, because two different choices can
   * produce the same number: tapping the "30 days" chip and picking a date thirty days out are
   * indistinguishable once both are `30`. Keeping the date is what lets the chip row show nothing
   * selected while the custom row shows the date the customer actually chose.
   */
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
      // Backend accepts { name, targetAmount, lockDays? }. `lockDays: 0` is a flexible vault,
      // which is what this screen used to produce by omission rather than by choice.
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

      {/*
        A ScrollView, where this was a plain `View`.

        The first field is `autoFocus`, so the keyboard is up before the customer has done
        anything — and with no scroll container there was no way to reach "Create Vault" if the
        panned window put it under the keyboard. That is not a cosmetic complaint like the dead
        air on the transfer screens: at a large font scale, or on a 5.5" device, the button was
        simply unreachable and the vault could not be created at all.

        The rest matches every other pushed form: explicit flex so the container's height is
        stateable, `flexGrow: 1` so a short form fills rather than clusters, and a bottom inset
        so the button clears the Android navigation bar. See
        lib/__tests__/transferLayout.test.ts.
      */}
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
        {/*
          The shared amount field — see components/CurrencyInput.tsx.

          A savings target is the one figure on this screen the customer will be held to for the
          whole lock period, and it was the field most likely to be mistyped: `50000` unGrouped,
          next to a placeholder that showed `50,000` WITH the separator the field would not
          produce. The words preview now says "Fifty thousand naira" beneath it.
        */}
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
              // Not active while a custom date is in force, even when the day counts coincide.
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

            {/*
              The custom date, as one more chip in the same row.

              A separate control below would have read as a different kind of setting; it is the
              same decision as the presets, just expressed as a day rather than a duration — which
              is how people actually hold a deadline ("until school fees are due", not "in 47
              days"). The chip shows the chosen date once there is one, so the row states the
              answer rather than only offering the question.
            */}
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
          {/*
            The penalty is stated BEFORE the vault is created, not discovered at withdrawal. The
            rate itself comes from the shared copy constant so this line, the withdraw screen and
            the server cannot each name a different figure.

            The unlock DATE is stated alongside the period, for both the presets and the custom
            choice. "Locked for 90 days" is the value the API takes; "unlocks on 4 December" is the
            one a customer can check against the thing they are saving for, and it is the difference
            between a considered commitment and a guess that costs 2.5% to undo.
          */}
          <Text style={[styles.lockHint, { color: lockDays === 0 ? colors.mutedForeground : colors.warning }]}>
            {lockDays === 0
              ? 'Flexible. Save or withdraw any time, with no penalty.'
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
            /*
             * Both, from the picker. `days` is what the API takes and `date` is what the screen
             * shows — recomputing either here would be a second implementation of the same
             * arithmetic, free to disagree with the figure the customer just confirmed.
             */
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
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  /* `paddingBottom` comes from the safe-area inset at the call site, not a constant here. */
  content: { paddingHorizontal: 20, paddingTop: 20, gap: 16, flexGrow: 1 },
  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  lockBlock: { gap: 9 },
  lockLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  /*
   * `FormInput`'s own wrapper and label, reproduced exactly — gap 6, the same font and letter
   * spacing, and `mutedForeground` — so the target field sits flush with the name field
   * directly above it. Copying the numbers rather than eyeballing them is the point: the two
   * fields are adjacent, and a 13 vs 13.5 or a foreground vs muted label is visible there.
   */
  field: { gap: 6 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  lockRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  lockChip: { paddingHorizontal: 14, paddingVertical: 9, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  lockChipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  lockHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17 },
  success: { flex: 1, alignItems: 'center', gap: 12, paddingHorizontal: 24 },
  successIcon: { width: 100, height: 100, borderRadius: 50, alignItems: 'center', justifyContent: 'center', marginBottom: 8 },
  successTitle: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  successSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, textAlign: 'center' },
});

/*
 * ── FRESH ON RE-ENTRY ────────────────────────────────────────────────────────
 *
 * The screen above is unchanged; it is simply no longer the default export. The wrapper keys it on
 * `useScreenInstance`, so leaving the route discards the instance and coming back mounts a new one
 * with no leftover error, no half-filled form, no open sheet and no stale spinner.
 *
 * A remount rather than a reset function, because a reset function is a hand-maintained list of
 * fields and the day somebody adds one and forgets the list is the day the bug returns. See the
 * hook's docblock for why the trigger is route departure and not blur.
 */
export default function VaultCreateScreenRoute() {
  return <VaultCreateScreen key={useScreenInstance('/vault-create')} />;
}
