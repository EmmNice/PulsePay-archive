/**
 * Pulse Vault — the hub.
 * ─────────────────────────────────────────────────────────────────────────────
 * Services → Pulse Vault → your vaults → one vault.
 *
 * ## Why this screen had to exist
 *
 * There was no Vault screen. The vault LIST was rendered inline on the Services tab, and the
 * only other entry point — Home's "Vault" tile — went straight to `/vault-create`, a form for
 * making a new one. So a customer with three vaults had no screen that was simply "my vaults":
 * one route showed them wedged between a profile card and a settings list, and the other offered
 * to create a fourth.
 *
 * Embedding the list also meant the Services tab grew every time somebody saved. It sliced to
 * `(0, 2)` to stay a sensible height, and because withdrawn vaults were never retired those two
 * slots filled with dead "₦0.00 · Closed" rows and hid the vaults being actively saved into.
 * Truncating a list is the wrong fix for a list that does not belong there.
 *
 * So Services now carries ONE row — the same shape as Airtime, Transactions or Broadband — and
 * everything vault-shaped happens in here, where a list is allowed to be as long as it is.
 *
 * ## What it deliberately does NOT do
 *
 * No withdraw, no deposit, no cancel. Those live on `/vault-detail`, behind a PIN where relevant.
 * This screen navigates and summarises; giving a list row a money button is how a customer taps
 * the wrong one.
 */

import React, { useMemo } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { api, formatNaira } from '@/lib/api';
import { VaultItem } from '@/components/VaultItem';
import { Button } from '@/components/Button';
import {
  payoutEtaLabel,
  pendingPayoutFor,
  toVaultPayouts,
  toVaults,
  withPendingPayouts,
} from '@/lib/vaultLogic';

export default function VaultScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();

  const vaultQ = useQuery({
    queryKey: ['vaults'],
    // Normalised at the boundary — see lib/vaultLogic.ts for why the raw row's
    // `savedAmount`/`targetAmount` cannot be read directly.
    queryFn: async () => toVaults(await api.get<unknown>('/api/vault')),
    retry: 1,
  });

  /*
   * Withdrawals in flight.
   *
   * A vault mid-withdrawal reads ₦0.00 with `is_broken = true`, which is byte-for-byte what a
   * vault that has already been paid out looks like. Without this the list would show the
   * customer's savings as gone for thirty minutes before the money arrives, with no explanation.
   *
   * `refetchInterval` because the only thing that changes during the hold is the countdown, and
   * a stale "arriving in 28 minutes" on a screen the customer is watching is its own small lie.
   */
  const payoutsQ = useQuery({
    queryKey: ['vault-payouts'],
    queryFn: async () => toVaultPayouts(await api.get<unknown>('/api/vault/payouts')),
    retry: 1,
    refetchInterval: 30_000,
  });

  const payouts = payoutsQ.data ?? [];
  /*
   * EVERY vault, not `.slice(0, 2)`. The truncation existed because this list was a guest on
   * another screen; here it is the point of the screen.
   */
  const vaults = useMemo(
    () => withPendingPayouts(vaultQ.data ?? [], payouts),
    [vaultQ.data, payouts],
  );

  /** What the customer has saved, across everything. The one figure a hub owes them. */
  const totalSaved = useMemo(
    () => vaults.reduce((sum, v) => sum + (Number.isFinite(v.balance) ? v.balance : 0), 0),
    [vaults],
  );

  const loading = vaultQ.isLoading;
  /*
   * Only a genuine failure, and only when there is nothing to show. A failed payouts query with
   * vaults present is a missing countdown, not a broken screen — the vaults still render.
   */
  const failed = vaultQ.isError && !vaultQ.data;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back} testID="vault-close">
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Pulse Vault</Text>
        <TouchableOpacity
          onPress={() => router.push('/vault-create')}
          style={styles.back}
          testID="vault-new-icon"
          accessibilityLabel="Create a new vault"
        >
          <Feather name="plus" size={22} color={colors.primary} />
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {loading ? (
          <View style={styles.centre}>
            <ActivityIndicator color={colors.primary} />
          </View>
        ) : failed ? (
          /*
           * Named honestly rather than shown as an empty state. "You have no vaults" and "we
           * could not load your vaults" are different sentences, and telling a customer who has
           * been saving for months that they have nothing saved is the worse of the two errors.
           */
          <View style={[styles.notice, { borderColor: colors.warning, backgroundColor: `${colors.warning}12`, borderRadius: colors.radius }]}>
            <Text style={[styles.noticeTitle, { color: colors.foreground }]}>Could not load your vaults</Text>
            <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
              Check your connection and try again. Nothing has changed with your vaults.
            </Text>
            <Button title="Try again" variant="outline" onPress={() => void vaultQ.refetch()} />
          </View>
        ) : vaults.length === 0 ? (
          <View style={styles.empty}>
            <View style={[styles.emptyIcon, { backgroundColor: `${colors.primary}18` }]}>
              <Feather name="target" size={40} color={colors.primary} />
            </View>
            <Text style={[styles.emptyTitle, { color: colors.foreground }]}>No vaults yet</Text>
            <Text style={[styles.emptyBody, { color: colors.mutedForeground }]}>
              {/*
                This read "…and earns interest while it sits there", which the Vault does not
                do and `Terms.tsx` disclaims in as many words: "Funds held on PulsePay or
                locked inside the PulsePay Vault do not accumulate interest, yields, or
                financial profit." It was the first sentence a customer read before creating
                their first vault, so it set the expectation that the product then broke.

                The Vault is a discipline tool. Every other surface says so — "no interest, no
                returns, just control" — and this one now agrees with them.
              */}
              A vault locks money away towards a goal and keeps it out of easy reach until you
              release it. No interest, no returns — the lock is the point.
            </Text>
            <Button
              title="Create a vault"
              onPress={() => router.push('/vault-create')}
              testID="vault-create-empty"
              style={styles.emptyCta}
            />
          </View>
        ) : (
          <>
            {/* The total, so the hub answers "how much have I saved?" without arithmetic. */}
            <View style={[styles.summary, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
              <Text style={[styles.summaryLabel, { color: colors.mutedForeground }]}>Total saved</Text>
              <Text style={[styles.summaryValue, { color: colors.foreground }]}>{formatNaira(totalSaved)}</Text>
              <Text style={[styles.summaryHint, { color: colors.mutedForeground }]}>
                across {vaults.length} {vaults.length === 1 ? 'vault' : 'vaults'}
              </Text>
            </View>

            <View style={styles.list}>
              {vaults.map((v) => (
                <VaultItem
                  key={v.id}
                  vault={v}
                  /*
                    The countdown on the row itself. Tapping through to find out why a vault reads
                    zero is one tap too many when the answer is "your money arrives in 12 minutes",
                    and the row is also where the customer is told they can still call it back.
                  */
                  footnote={(() => {
                    const p = pendingPayoutFor(payouts, v.id);
                    return p ? `${payoutEtaLabel(p)} — tap to cancel` : undefined;
                  })()}
                  onPress={() =>
                    router.push({ pathname: '/vault-detail', params: { id: String(v.id) } })
                  }
                />
              ))}
            </View>

            <Button
              title="New vault"
              variant="outline"
              onPress={() => router.push('/vault-create')}
              testID="vault-create-cta"
            />
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: {
    paddingHorizontal: 20,
    paddingBottom: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 16, flexGrow: 1 },
  centre: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingTop: 60 },
  summary: { padding: 18, borderWidth: StyleSheet.hairlineWidth, gap: 4 },
  summaryLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  summaryValue:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 28, letterSpacing: -0.6 },
  summaryHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  list: { gap: 10 },
  notice: { padding: 18, borderWidth: 1, gap: 10 },
  noticeTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 12, paddingTop: 40 },
  emptyIcon: { width: 84, height: 84, borderRadius: 42, alignItems: 'center', justifyContent: 'center', marginBottom: 6 },
  emptyTitle: { fontFamily: 'Outfit_700Bold', fontSize: 20, letterSpacing: -0.3 },
  emptyBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 21, textAlign: 'center' },
  emptyCta: { marginTop: 16, width: '100%' },
});
