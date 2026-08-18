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
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { BalanceCard } from '@/components/BalanceCard';
import { TransactionItem } from '@/components/TransactionItem';
import { unreadCount, type InboxNotification } from '@/lib/notificationsLogic';
import type { Transaction, Wallet } from '@/lib/types';

interface QuickAction {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  route: string;
  color: string;
}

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

  const quickActions: QuickAction[] = [
    { icon: 'plus-circle', label: 'Add Money', route: '/add-money', color: colors.success },
    { icon: 'send', label: 'Send', route: '/send-internal', color: colors.primary },
    { icon: 'zap', label: 'Bills', route: '/(tabs)/bills', color: '#F59E0B' },
    { icon: 'credit-card', label: 'Cards', route: '/(tabs)/cards', color: '#7C3AED' },
  ];



  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 16 }]}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />
      }
      showsVerticalScrollIndicator={false}
    >
      {/* Header */}
      <View style={styles.header}>
        <View>
          <Text style={[styles.greeting, { color: colors.mutedForeground }]}>
            {getGreeting()}
          </Text>
          <Text style={[styles.name, { color: colors.foreground }]}>
            {user?.firstName} {user?.lastName}
          </Text>
        </View>
        <View style={styles.headerBtns}>
          <TouchableOpacity
            style={[styles.notifBtn, { backgroundColor: colors.muted, borderRadius: 12 }]}
            onPress={() => router.push('/money-ai')}
            accessibilityRole="button"
            accessibilityLabel="Ask Fin, your money assistant"
          >
            <Feather name="zap" size={20} color={colors.mutedForeground} />
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.notifBtn, { backgroundColor: colors.muted, borderRadius: 12 }]}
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
          <TouchableOpacity
            style={[styles.notifBtn, { backgroundColor: colors.muted, borderRadius: 12 }]}
            onPress={() => router.push('/settings')}
            accessibilityRole="button"
            accessibilityLabel="Settings"
          >
            <Feather name="settings" size={20} color={colors.mutedForeground} />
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

      {/* Quick actions */}
      <View style={styles.actions}>
        {quickActions.map((a) => (
          <TouchableOpacity
            key={a.label}
            style={styles.actionItem}
            onPress={() => router.push(a.route as any)}
            activeOpacity={0.75}
          >
            <View style={[styles.actionIcon, { backgroundColor: `${a.color}18`, borderRadius: 14 }]}>
              <Feather name={a.icon} size={22} color={a.color} />
            </View>
            <Text style={[styles.actionLabel, { color: colors.foreground }]}>{a.label}</Text>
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
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  greeting: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  name: { fontFamily: 'Outfit_700Bold', fontSize: 22, letterSpacing: -0.3 },
  headerBtns: { flexDirection: 'row', gap: 10 },
  notifBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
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
  actions: { flexDirection: 'row', justifyContent: 'space-between' },
  actionItem: { alignItems: 'center', gap: 8 },
  actionIcon: { width: 60, height: 60, alignItems: 'center', justifyContent: 'center' },
  actionLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  section: { gap: 4 },
  sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingBottom: 8 },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  seeAll: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  txSkeleton: { height: 56, marginBottom: 4 },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 32 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
});
