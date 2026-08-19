import React, { useCallback, useState } from 'react';
import {
  FlatList,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { Image } from 'expo-image';
import { SvgUri } from 'react-native-svg';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { BalanceCard } from '@/components/BalanceCard';
import { TransactionItem } from '@/components/TransactionItem';
import { unreadCount, type InboxNotification } from '@/lib/notificationsLogic';
import { initials } from '@/lib/profileLogic';
import type { Transaction, Wallet } from '@/lib/types';

/** Small header avatar — tapping it opens the account hub, mirroring web's AvatarButton. */
function Avatar({
  url,
  fallback,
  colors,
}: {
  url?: string | null;
  fallback: string;
  colors: ReturnType<typeof useColors>;
}) {
  const isSvg = !!url && url.startsWith('http') && url.includes('dicebear');
  if (url && isSvg) return <SvgUri width={40} height={40} uri={url} />;
  if (url) return <Image source={{ uri: url }} style={{ width: 40, height: 40, borderRadius: 12 }} contentFit="cover" />;
  return (
    <View style={[styles.avatarFallback, { backgroundColor: colors.primaryFill }]}>
      <Text style={[styles.avatarInitials, { color: colors.primaryForeground }]}>{fallback}</Text>
    </View>
  );
}

interface QuickAction {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  route: string;
}

/*
 * Quick actions all wear the brand — mirrors web's Dashboard.tsx exactly.
 *
 * This previously had only 3 actions (Send/Bills/Cards), each a different hue
 * (coral/amber/purple), while web's Home has 7 (Airtime/Data/Transfer/
 * Electricity/Cable TV/Vault/Cards) all sharing one coral surface colour. Two
 * separate mismatches from web's design: fewer shortcuts, AND a colour-per-tile
 * scheme web deliberately removed (see the comment on the identical constant in
 * web's Dashboard.tsx) because colour here carries no meaning — a shortcut is
 * not a state, so tinting it doesn't communicate anything and just makes the
 * row look like unrelated chips instead of one product.
 *
 * All 7 are shown directly rather than behind a "see more" toggle: the mobile
 * screen is a single column with the tab bar for primary navigation, so a 7-item
 * wrap grid still fits without web's argument for progressive disclosure (web
 * is optimising a wider one-page dashboard with more competing content above
 * the fold).
 */
const QUICK_ACTIONS: QuickAction[] = [
  { icon: 'smartphone', label: 'Airtime', route: '/airtime' },
  { icon: 'wifi', label: 'Data', route: '/data-plans' },
  { icon: 'repeat', label: 'Transfer', route: '/(tabs)/transfer' },
  { icon: 'zap', label: 'Electricity', route: '/electricity' },
  { icon: 'tv', label: 'Cable TV', route: '/cable' },
  { icon: 'target', label: 'Vault', route: '/vault-create' },
  { icon: 'credit-card', label: 'Cards', route: '/(tabs)/cards' },
];

export default function HomeScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();
  const { user } = useAuth();
  const [refreshing, setRefreshing] = useState(false);

  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<Wallet>('/api/wallet'),
    retry: 1,
  });

  const txQ = useQuery({
    queryKey: ['transactions'],
    queryFn: () => api.get<Transaction[]>('/api/transactions'),
    retry: 1,
  });

  // Drives the unread badge on the bell. The backend has no count endpoint, so the
  // list is fetched and counted; a short stale window keeps the dashboard from
  // refetching it on every focus.
  const notifQ = useQuery({
    queryKey: ['notifications'],
    queryFn: () => api.get<InboxNotification[]>('/api/notifications'),
    retry: 1,
    staleTime: 30_000,
  });
  const unread = unreadCount(notifQ.data ?? []);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await Promise.all([walletQ.refetch(), txQ.refetch()]);
    setRefreshing(false);
  }, [walletQ, txQ]);

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 16 }]}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />
      }
      showsVerticalScrollIndicator={false}
    >
      {/*
        Header — mirrors web's Layout.tsx home header exactly (avatar LEFT →
        greeting, Support + Bell RIGHT). Previously: no avatar at all, and the
        right side had Fin(zap)/Bell/Settings-gear — none of which is web's
        pattern. Web's header never shows a Settings gear anywhere (on any
        page); Settings is reached via the avatar -> /account hub ->
        Preferences -> "App preferences". Fin is not a header icon on web
        either — it's reached via the Money tab (see navigation.ts's
        TAB_OWNERSHIP comment "Fin belongs to Money").
      */}
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => router.push('/account')}
          accessibilityRole="button"
          accessibilityLabel="My account"
        >
          <Avatar url={user?.profileImageUrl} fallback={initials(user ?? {})} colors={colors} />
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={[styles.greeting, { color: colors.mutedForeground }]}>
            {getGreeting()}
          </Text>
          <Text style={[styles.name, { color: colors.foreground }]} numberOfLines={1}>
            {user?.firstName || 'Welcome'}
          </Text>
        </View>
        <View style={styles.headerBtns}>
          <TouchableOpacity
            style={styles.notifBtn}
            onPress={() => router.push('/support')}
            accessibilityRole="button"
            accessibilityLabel="PulsePay Support"
          >
            <Feather name="headphones" size={20} color={colors.mutedForeground} />
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.notifBtn}
            onPress={() => router.push('/notifications')}
            accessibilityRole="button"
            accessibilityLabel={
              unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'
            }
          >
            <Feather name="bell" size={20} color={colors.mutedForeground} />
            {unread > 0 && (
              <View style={[styles.badge, { backgroundColor: colors.primary, borderColor: colors.background }]}>
                <Text style={styles.badgeText}>{unread > 9 ? '9+' : unread}</Text>
              </View>
            )}
          </TouchableOpacity>
        </View>
      </View>

      {/* Balance card */}
      {walletQ.isLoading ? (
        <View style={[styles.balanceSkeleton, { backgroundColor: colors.muted, borderRadius: 20 }]} />
      ) : (
        <BalanceCard
          balance={walletQ.data?.balance ?? 0}
          name={`${user?.firstName ?? ''} ${user?.lastName ?? ''}`}
          accountNumber={
            walletQ.data?.virtualAccount?.accountNumber || user?.accountNumber
          }
        />
      )}

      {/* Quick actions — wraps to a second row rather than a single scrolling
          line, since there are 7 now instead of 3. */}
      <View style={styles.actions}>
        {QUICK_ACTIONS.map((a) => (
          <TouchableOpacity
            key={a.label}
            style={styles.actionItem}
            onPress={() => router.push(a.route as any)}
            activeOpacity={0.75}
          >
            <View style={[styles.actionIcon, { backgroundColor: `${colors.primary}18`, borderRadius: 14 }]}>
              <Feather name={a.icon} size={22} color={colors.primary} />
            </View>
            <Text style={[styles.actionLabel, { color: colors.foreground }]} numberOfLines={1}>{a.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      {/* Transactions */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Recent activity</Text>
          <TouchableOpacity onPress={() => router.push('/transactions')}>
            <Text style={[styles.seeAll, { color: colors.primary }]}>See all</Text>
          </TouchableOpacity>
        </View>

        {txQ.isLoading ? (
          Array.from({ length: 4 }).map((_, i) => (
            <View key={i} style={[styles.txSkeleton, { backgroundColor: colors.muted, borderRadius: 8 }]} />
          ))
        ) : txQ.data?.length === 0 ? (
          <View style={styles.empty}>
            <Feather name="inbox" size={36} color={colors.mutedForeground} />
            <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
              No transactions yet
            </Text>
          </View>
        ) : (
          (txQ.data ?? []).slice(0, 10).map((tx) => (
            <TransactionItem
              key={tx.id}
              tx={tx}
              myWalletId={walletQ.data?.id ?? null}
              onPress={() =>
                router.push({ pathname: '/transaction-detail', params: { id: String(tx.id) } })
              }
            />
          ))
        )}
      </View>

      <View style={{ height: tabBarClearance }} />
    </ScrollView>
  );
}

function getGreeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 20 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  avatarFallback: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  avatarInitials: { fontFamily: 'Outfit_700Bold', fontSize: 14 },
  greeting: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  name: { fontFamily: 'Outfit_700Bold', fontSize: 22, letterSpacing: -0.3 },
  headerBtns: { flexDirection: 'row', gap: 4 },
  notifBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  badge: {
    position: 'absolute',
    top: 4,
    right: 4,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1.5,
    paddingHorizontal: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 9, color: '#fff' },
  balanceSkeleton: { height: 160 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 16 },
  actionItem: { alignItems: 'center', gap: 8, width: '25%' },
  actionIcon: { width: 56, height: 56, alignItems: 'center', justifyContent: 'center' },
  actionLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  section: { gap: 4 },
  sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingBottom: 8 },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  seeAll: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  txSkeleton: { height: 56, marginBottom: 4 },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 32 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
});
