import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api } from '@/lib/api';
import { formatRelativeTime } from '@/lib/time';
import {
  categorizeNotification,
  NOTIFICATION_CATEGORY_LABELS,
  notificationRouteForType,
  unreadCount,
  type InboxNotification,
  type NotificationCategory,
} from '@/lib/notificationsLogic';

const NOTIFICATIONS_KEY = ['notifications'] as const;

/** Icon + tone per category. Tone is a token key resolved against the palette. */
const CATEGORY_ICON: Record<
  NotificationCategory,
  { icon: keyof typeof Feather.glyphMap; tone: 'primary' | 'success' | 'warning' | 'foreground' }
> = {
  financial: { icon: 'trending-up', tone: 'success' },
  security: { icon: 'shield', tone: 'warning' },
  account: { icon: 'user', tone: 'primary' },
  product: { icon: 'gift', tone: 'foreground' },
};

type Filter = 'all' | NotificationCategory;

export default function NotificationsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const [filter, setFilter] = useState<Filter>('all');

  const { data, isLoading, isError, refetch, isRefetching } = useQuery({
    queryKey: NOTIFICATIONS_KEY,
    queryFn: () => api.get<InboxNotification[]>('/api/notifications'),
    retry: 1,
  });

  const items = useMemo(() => data ?? [], [data]);
  const unread = unreadCount(items);

  const visible = useMemo(
    () =>
      filter === 'all'
        ? items
        : items.filter((n) => categorizeNotification(n.type) === filter),
    [items, filter],
  );

  /*
   * Optimistic mark-read: the tap also navigates away, so waiting for the round trip
   * would either block the navigation or flash the row as unread on the way out. On
   * error the list is refetched, so a failed mark-read self-corrects rather than
   * lying.
   */
  const markRead = useMutation({
    mutationFn: (id: number) => api.patch(`/api/notifications/${id}/read`),
    onMutate: async (id: number) => {
      await qc.cancelQueries({ queryKey: NOTIFICATIONS_KEY });
      const prev = qc.getQueryData<InboxNotification[]>(NOTIFICATIONS_KEY);
      qc.setQueryData<InboxNotification[]>(NOTIFICATIONS_KEY, (old) =>
        (old ?? []).map((n) => (n.id === id ? { ...n, isRead: true } : n)),
      );
      return { prev };
    },
    onError: (_e, _id, ctx) => {
      if (ctx?.prev) qc.setQueryData(NOTIFICATIONS_KEY, ctx.prev);
    },
  });

  const markAllRead = useMutation({
    mutationFn: () => api.patch('/api/notifications/read-all'),
    onSuccess: () => qc.invalidateQueries({ queryKey: NOTIFICATIONS_KEY }),
  });

  const dismiss = useMutation({
    mutationFn: (id: number) => api.delete(`/api/notifications/${id}`),
    onMutate: async (id: number) => {
      await qc.cancelQueries({ queryKey: NOTIFICATIONS_KEY });
      const prev = qc.getQueryData<InboxNotification[]>(NOTIFICATIONS_KEY);
      qc.setQueryData<InboxNotification[]>(NOTIFICATIONS_KEY, (old) =>
        (old ?? []).filter((n) => n.id !== id),
      );
      return { prev };
    },
    onError: (_e, _id, ctx) => {
      if (ctx?.prev) qc.setQueryData(NOTIFICATIONS_KEY, ctx.prev);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: NOTIFICATIONS_KEY }),
  });

  const openNotification = (n: InboxNotification) => {
    if (!n.isRead) markRead.mutate(n.id);
    const dest = notificationRouteForType(n.type);
    router.push(dest as never);
  };

  const filters: Filter[] = ['all', 'financial', 'security', 'account', 'product'];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title="Notifications"
        subtitle={unread > 0 ? `${unread} unread` : 'All caught up'}
        right={
          unread > 0 ? (
            <TouchableOpacity
              onPress={() => markAllRead.mutate()}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Mark all as read"
            >
              <Text style={[styles.markAll, { color: colors.primary }]}>Mark all</Text>
            </TouchableOpacity>
          ) : undefined
        }
      />

      {/* Category filter */}
      <View style={styles.filterRow}>
        <FlatList
          horizontal
          data={filters}
          keyExtractor={(f) => f}
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterContent}
          renderItem={({ item: f }) => {
            const active = filter === f;
            const label = f === 'all' ? 'All' : NOTIFICATION_CATEGORY_LABELS[f];
            return (
              <TouchableOpacity
                onPress={() => setFilter(f)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: active ? colors.primary : colors.card,
                    borderColor: active ? colors.primary : colors.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.chipText,
                    { color: active ? colors.primaryForeground : colors.mutedForeground },
                  ]}
                >
                  {label}
                </Text>
              </TouchableOpacity>
            );
          }}
        />
      </View>

      {isLoading ? (
        <ActivityIndicator style={styles.loader} color={colors.primary} />
      ) : isError ? (
        <View style={styles.empty}>
          <Feather name="wifi-off" size={40} color={colors.mutedForeground} />
          <Text style={[styles.emptyTitle, { color: colors.foreground }]}>
            Couldn't load notifications
          </Text>
          <TouchableOpacity onPress={() => refetch()}>
            <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
          </TouchableOpacity>
        </View>
      ) : visible.length === 0 ? (
        <View style={styles.empty}>
          <Feather name="bell" size={40} color={colors.mutedForeground} />
          <Text style={[styles.emptyTitle, { color: colors.foreground }]}>
            {filter === 'all' ? 'No notifications yet' : 'Nothing here'}
          </Text>
          <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
            {filter === 'all'
              ? "We'll let you know when something happens on your account."
              : 'No notifications in this category.'}
          </Text>
        </View>
      ) : (
        <FlatList
          data={visible}
          keyExtractor={(n) => String(n.id)}
          contentContainerStyle={[styles.list, { paddingBottom: bottomPad + 24 }]}
          onRefresh={refetch}
          refreshing={isRefetching}
          ItemSeparatorComponent={() => (
            <View style={[styles.sep, { backgroundColor: colors.border }]} />
          )}
          renderItem={({ item }) => {
            const cat = categorizeNotification(item.type);
            const meta = CATEGORY_ICON[cat];
            const tone = colors[meta.tone];
            return (
              <TouchableOpacity
                style={styles.row}
                onPress={() => openNotification(item)}
                accessibilityRole="button"
              >
                <View style={[styles.rowIcon, { backgroundColor: `${tone}18` }]}>
                  <Feather name={meta.icon} size={18} color={tone} />
                </View>
                <View style={styles.rowBody}>
                  <View style={styles.rowTop}>
                    <Text
                      style={[
                        styles.rowTitle,
                        {
                          color: colors.foreground,
                          fontFamily: item.isRead
                            ? 'PlusJakartaSans_500Medium'
                            : 'PlusJakartaSans_700Bold',
                        },
                      ]}
                      numberOfLines={1}
                    >
                      {item.title}
                    </Text>
                    <Text style={[styles.rowTime, { color: colors.mutedForeground }]}>
                      {formatRelativeTime(item.createdAt)}
                    </Text>
                  </View>
                  <Text
                    style={[styles.rowText, { color: colors.mutedForeground }]}
                    numberOfLines={2}
                  >
                    {item.body}
                  </Text>
                </View>
                {!item.isRead && <View style={[styles.dot, { backgroundColor: colors.primary }]} />}
                <TouchableOpacity
                  onPress={() => dismiss.mutate(item.id)}
                  hitSlop={10}
                  style={styles.dismiss}
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss notification"
                >
                  <Feather name="x" size={16} color={colors.mutedForeground} />
                </TouchableOpacity>
              </TouchableOpacity>
            );
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  markAll: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  filterRow: { paddingBottom: 8 },
  filterContent: { paddingHorizontal: 20, gap: 8 },
  chip: { paddingHorizontal: 14, paddingVertical: 7, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth },
  chipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  loader: { marginTop: 60 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 80, paddingHorizontal: 40 },
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 4 },
  list: { paddingHorizontal: 20, paddingTop: 4 },
  sep: { height: StyleSheet.hairlineWidth, marginVertical: 2 },
  row: { flexDirection: 'row', alignItems: 'flex-start', paddingVertical: 14, gap: 12 },
  rowIcon: { width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  rowBody: { flex: 1, gap: 3 },
  rowTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  rowTitle: { flex: 1, fontSize: 14.5 },
  rowTime: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  rowText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 18 },
  dot: { width: 8, height: 8, borderRadius: 4, marginTop: 6 },
  dismiss: { padding: 2, marginTop: 2 },
});
