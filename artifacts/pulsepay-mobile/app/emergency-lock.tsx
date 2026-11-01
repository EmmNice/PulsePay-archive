import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { useAuth } from '@/context/AuthContext';
import { toUserMessage } from '@/lib/errors';
import { appAlert } from '@/lib/appDialog';
import { PROTECTION_KEY, securityApi } from '@/lib/securityProtection';

/**
 * Emergency lock: stop all money leaving the account at once (lost phone, stolen details, scam).
 * Money can still come in. Every device is signed out. It stays locked until account recovery.
 */
export default function EmergencyLockScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { logout } = useAuth();
  const protection = useQuery({ queryKey: PROTECTION_KEY, queryFn: securityApi.protection, retry: 1 });
  const locked = !!protection.data?.emergencyLock.active;
  const [busy, setBusy] = useState(false);

  const lock = () => {
    appAlert(
      'Lock your account now?',
      'Nothing will be able to leave your account and you will be signed out on every device. Money can still be paid in. To unlock, sign in with your password and take a quick live selfie.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Lock account',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              setBusy(true);
              try {
                const res = await securityApi.emergencyLock();
                appAlert('Account locked', res.message);
                await logout().catch(() => {});
              } catch (e) {
                appAlert('Could not lock your account', toUserMessage(e, 'generic'));
              } finally {
                setBusy(false);
              }
            })();
          },
        },
      ],
    );
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Emergency lock" />
      <ScrollView contentContainerStyle={styles.content}>
        {locked ? (
          <>
            <View style={[styles.banner, { backgroundColor: `${colors.destructive}14`, borderColor: `${colors.destructive}40` }]}>
              <Feather name="lock" size={20} color={colors.destructive} />
              <Text style={[styles.bannerText, { color: colors.foreground }]}>
                {protection.data?.emergencyLock.message ?? 'Your account is locked.'}
              </Text>
            </View>
          </>
        ) : (
          <>
            <Text style={[styles.lede, { color: colors.foreground }]}>
              Lock your account straight away if your phone is lost or stolen, or you think someone else is using your account.
            </Text>
            <Point icon="slash" text="Transfers, bills, card payments, withdrawals, new beneficiaries and account changes stop." colors={colors} />
            <Point icon="credit-card" text="Your cards are frozen." colors={colors} />
            <Point icon="log-out" text="Every device is signed out, including this one." colors={colors} />
            <Point icon="arrow-down-left" text="Money can still be paid in to you." colors={colors} />
            <Point icon="unlock" text="The lock does not expire. To unlock, sign in with your password and take a quick live selfie, on any phone." colors={colors} />
          </>
        )}
      </ScrollView>
      <View style={[styles.footer, { paddingBottom: bottomPad + 16 }]}>
        {locked ? (
          <Button title="Recover account" onPress={() => router.push('/account-recovery')} size="lg" testID="lock-recover" />
        ) : (
          <Button title="Lock my account" onPress={lock} loading={busy} disabled={busy || protection.isLoading} size="lg" variant="destructive" testID="lock-now" />
        )}
      </View>
    </View>
  );
}

function Point({ icon, text, colors }: { icon: keyof typeof Feather.glyphMap; text: string; colors: ReturnType<typeof useColors> }) {
  return (
    <View style={styles.point}>
      <Feather name={icon} size={18} color={colors.primary} style={{ marginTop: 2 }} />
      <Text style={[styles.pointText, { color: colors.foreground }]}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 12, gap: 16 },
  lede: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 16, lineHeight: 23 },
  point: { flexDirection: 'row', gap: 12 },
  pointText: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20 },
  banner: { flexDirection: 'row', gap: 12, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 14 },
  bannerText: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14, lineHeight: 20 },
  footer: { paddingHorizontal: 20, paddingTop: 8 },
});
