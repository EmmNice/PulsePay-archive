import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { formatNaira } from '@/lib/api';
import type { Vault } from '@/lib/types';

interface VaultItemProps {
  vault: Vault;
  onPress?: () => void;
  /** A one-line note under the figures — the "arriving in ~24 minutes" strip. */
  footnote?: string;
}

/**
 * The status word, and the colour it is worth.
 *
 * `vault.status` is derived by `vaultStatus()` and WAS NEVER READ HERE. So a withdrawn vault and
 * a fully funded one rendered identically — "₦0.00 of ₦50,000.00 — 0%" with a coral progress bar,
 * indistinguishable from a vault the customer had just created and not yet funded. Withdrawal is
 * now a thirty-minute hold, which makes that worse rather than better: the row would read as
 * empty with no indication that the money is on its way out.
 *
 * Semantic, not brand: `success` for a matured vault, muted for a closed one. `warning` for a
 * withdrawal in flight, which is the only state that asks the customer to do something.
 */
function statusBadge(status: string | undefined, colors: ReturnType<typeof useColors>) {
  switch (status) {
    case 'withdrawing':
      return { label: 'Withdrawing', fg: colors.warning, bg: `${colors.warning}1F` };
    case 'completed':
      return { label: 'Matured', fg: colors.success, bg: `${colors.success}1F` };
    case 'broken':
      return { label: 'Closed', fg: colors.mutedForeground, bg: colors.muted };
    case 'locked':
      return { label: 'Locked', fg: colors.primary, bg: `${colors.primary}18` };
    default:
      return null;
  }
}

export function VaultItem({ vault, onPress, footnote }: VaultItemProps) {
  const colors = useColors();
  const progress = vault.target > 0 ? Math.min(vault.balance / vault.target, 1) : 0;
  const pct = Math.round(progress * 100);
  const badge = statusBadge(vault.status, colors);

  return (
    <TouchableOpacity
      style={[styles.card, { backgroundColor: colors.card, borderRadius: colors.radius, borderColor: colors.border }]}
      onPress={onPress}
      activeOpacity={0.8}
    >
      <View style={styles.top}>
        <View style={[styles.icon, { backgroundColor: `${colors.primary}18` }]}>
          <Feather name="target" size={18} color={colors.primary} />
        </View>
        <View style={styles.info}>
          <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={1}>
            {vault.name}
          </Text>
          <Text style={[styles.sub, { color: colors.mutedForeground }]}>
            {formatNaira(vault.balance)} of {formatNaira(vault.target)}
          </Text>
        </View>
        {badge ? (
          <View style={[styles.badge, { backgroundColor: badge.bg }]}>
            <Text style={[styles.badgeText, { color: badge.fg }]}>{badge.label}</Text>
          </View>
        ) : (
          <Text style={[styles.pct, { color: colors.primary }]}>{pct}%</Text>
        )}
      </View>

      <View style={[styles.track, { backgroundColor: colors.muted }]}>
        <View
          style={[
            styles.fill,
            { backgroundColor: colors.primary, width: `${pct}%` as `${number}%` },
          ]}
        />
      </View>

      {footnote ? (
        <Text style={[styles.footnote, { color: colors.warning }]} numberOfLines={2}>
          {footnote}
        </Text>
      ) : null}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  card: {
    padding: 16,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  top: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  icon: {
    width: 40,
    height: 40,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  info: {
    flex: 1,
    gap: 2,
  },
  name: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 14,
  },
  sub: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
  },
  pct: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 16,
  },
  badge: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    flexShrink: 0,
  },
  badgeText: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 10.5,
  },
  footnote: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 11.5,
    lineHeight: 16,
  },
  track: {
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  fill: {
    height: '100%',
    borderRadius: 3,
  },
});
