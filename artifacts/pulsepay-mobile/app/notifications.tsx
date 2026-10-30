import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { MenuIcon } from '@/components/MenuList';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api } from '@/lib/api';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { DASHBOARD_QUERIES } from '@/lib/dashboardQueries';
import { formatRelativeTime } from '@/lib/time';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  actionForNotification,
  categoryForNotification,
  NOTIFICATION_CATEGORY_LABELS,
  summaryForNotification,
  unreadCount,
  type InboxNotification,
  type NotificationCategory,
} from '@/lib/notificationsLogic';

const NOTIFICATIONS_KEY = ['notifications'] as const;

const UNREAD_COUNT_KEY = DASHBOARD_QUERIES.unreadCount.key;

const CATEGORY_ICON: Record<
  NotificationCategory,
  { icon: keyof typeof Feather.glyphMap; tone: 'primary' | 'success' | 'warning' | 'foreground' }
> = {
  financial: { icon: 'trending-up', tone: 'success' },
  security: { icon: 'shield', tone: 'warning' },
  account: { icon: 'user', tone: 'primary' },
  product: { icon: 'gift', tone: 'foreground' },
};

const ICON_BY_TYPE: Record<string, keyof typeof Feather.glyphMap> = {
  wallet: 'credit-card',
  shield: 'shield',
  bell: 'bell',
  gift: 'gift',
  card: 'credit-card',
  info: 'info',
  alert: 'alert-triangle',
  'trending-up': 'trending-up',
};

type Filter = 'all' | NotificationCategory;

function NotificationsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const qc = useQueryClient();
  const [filter, setFilter] = useState<Filter>('all');

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: NOTIFICATIONS_KEY,
    queryFn: () => api.get<InboxNotification[]>('/api/notifications'),
    retry: 1,
  });

  const manual = useManualRefresh(refetch);

  const items = useMemo(() => data ?? [], [data]);
  const unread = unreadCount(items);

  const visible = useMemo(
    () =>
      filter === 'all'
        ? items
        : items.filter((n) => categoryForNotification(n) === filter),
    [items, filter],
  );

  const nudgeUnreadBadge = (next: (current: number) => number) => {
    qc.setQueryData<{ count: number }>(UNREAD_COUNT_KEY, (old) =>
      old ? { count: Math.max(0, next(old.count)) } : old,
    );
  };

  const resettleFromServer = () => {
    void qc.invalidateQueries({ queryKey: NOTIFICATIONS_KEY });
    void qc.invalidateQueries({ queryKey: UNREAD_COUNT_KEY });
  };

  const markRead = useMutation({
    mutationFn: (id: number) => api.patch(`/api/notifications/${id}/read`),
    onMutate: async (id: number) => {
      await qc.cancelQueries({ queryKey: NOTIFICATIONS_KEY });
      const prev = qc.getQueryData<InboxNotification[]>(NOTIFICATIONS_KEY);
      const prevCount = qc.getQueryData<{ count: number }>(UNREAD_COUNT_KEY);
      const wasUnread = (prev ?? []).some((n) => n.id === id && !n.isRead);
      qc.setQueryData<InboxNotification[]>(NOTIFICATIONS_KEY, (old) =>
        (old ?? []).map((n) => (n.id === id ? { ...n, isRead: true } : n)),
      );
      if (wasUnread) nudgeUnreadBadge((c) => c - 1);
      return { prev, prevCount };
    },
    onError: (_e, _id, ctx) => {
      if (ctx?.prev) qc.setQueryData(NOTIFICATIONS_KEY, ctx.prev);
      if (ctx?.prevCount) qc.setQueryData(UNREAD_COUNT_KEY, ctx.prevCount);
    },
    onSettled: resettleFromServer,
  });

  const markAllRead = useMutation({
    mutationFn: () => api.patch('/api/notifications/read-all'),
    onMutate: async () => {
      const prevCount = qc.getQueryData<{ count: number }>(UNREAD_COUNT_KEY);
      nudgeUnreadBadge(() => 0);
      return { prevCount };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prevCount) qc.setQueryData(UNREAD_COUNT_KEY, ctx.prevCount);
    },
    onSettled: resettleFromServer,
  });

  const dismiss = useMutation({
    mutationFn: (id: number) => api.delete(`/api/notifications/${id}`),
    onMutate: async (id: number) => {
      await qc.cancelQueries({ queryKey: NOTIFICATIONS_KEY });
      const prev = qc.getQueryData<InboxNotification[]>(NOTIFICATIONS_KEY);
      const prevCount = qc.getQueryData<{ count: number }>(UNREAD_COUNT_KEY);
      const wasUnread = (prev ?? []).some((n) => n.id === id && !n.isRead);
      qc.setQueryData<InboxNotification[]>(NOTIFICATIONS_KEY, (old) =>
        (old ?? []).filter((n) => n.id !== id),
      );
      if (wasUnread) nudgeUnreadBadge((c) => c - 1);
      return { prev, prevCount };
    },
    onError: (_e, _id, ctx) => {
      if (ctx?.prev) qc.setQueryData(NOTIFICATIONS_KEY, ctx.prev);
      if (ctx?.prevCount) qc.setQueryData(UNREAD_COUNT_KEY, ctx.prevCount);
    },
    onSettled: resettleFromServer,
  });

  const [detail, setDetail] = useState<InboxNotification | null>(null);

  // Every notification opens in full first, as banking apps do. The button under it, if any,
  // goes on to the screen it is about.
  const openNotification = (n: InboxNotification) => {
    if (!n.isRead) markRead.mutate(n.id);
    setDetail(n);
  };

  const followAction = (n: InboxNotification) => {
    const action = actionForNotification(n);
    setDetail(null);
    if (!action) return;
    if (action.kind === 'internal') {
      router.push(action.route as never);
      return;
    }
    void Linking.openURL(action.url).catch(() => {});
  };

  const detailAction = detail ? actionForNotification(detail) : null;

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

      {}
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
          onRefresh={manual.onRefresh}
          refreshing={manual.refreshing}
          ItemSeparatorComponent={() => (
            <View style={[styles.sep, { backgroundColor: colors.border }]} />
          )}
          renderItem={({ item }) => {
            const cat = categoryForNotification(item);
            const meta = CATEGORY_ICON[cat];
            const tone = colors[meta.tone];
            const icon = (item.iconType && ICON_BY_TYPE[item.iconType]) || meta.icon;
            return (
              <TouchableOpacity
                style={styles.row}
                onPress={() => openNotification(item)}
                accessibilityRole="button"
              >
                <MenuIcon name={icon} />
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
                    {summaryForNotification(item)}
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

      {}
      <Modal
        visible={!!detail}
        animationType="slide"
        transparent
        onRequestClose={() => setDetail(null)}
      >
        {}
        <Pressable style={styles.scrim} onPress={() => setDetail(null)} accessibilityLabel="Close">
          {}
          <Pressable
            style={[styles.sheet, { backgroundColor: colors.background, paddingBottom: bottomPad + 16 }]}
            onPress={() => {}}
          >
            <View style={[styles.grabber, { backgroundColor: colors.border }]} />
            {detail && (
              <ScrollView showsVerticalScrollIndicator={false}>
                <Text style={[styles.sheetTitle, { color: colors.foreground }]}>{detail.title}</Text>
                <Text style={[styles.sheetTime, { color: colors.mutedForeground }]}>
                  {formatRelativeTime(detail.createdAt)}
                </Text>

                {}
                {detail.imageUrl ? (
                  <Image
                    source={{ uri: detail.imageUrl }}
                    style={styles.banner}
                    resizeMode="cover"
                    accessibilityIgnoresInvertColors
                  />
                ) : null}

                {}
                <Text
                  style={[styles.sheetBody, { color: colors.foreground }]}
                  selectable
                  testID="notification-detail-body"
                >
                  {detail.body}
                </Text>

                {detailAction ? (
                  <TouchableOpacity
                    style={[styles.cta, { backgroundColor: colors.primary }]}
                    onPress={() => followAction(detail)}
                    accessibilityRole="button"
                    testID="notification-detail-action"
                  >
                    <Text style={styles.ctaText}>{detailAction.label}</Text>
                  </TouchableOpacity>
                ) : null}

                <TouchableOpacity
                  style={styles.sheetClose}
                  onPress={() => setDetail(null)}
                  accessibilityRole="button"
                >
                  <Text style={[styles.sheetCloseText, { color: colors.mutedForeground }]}>Close</Text>
                </TouchableOpacity>
              </ScrollView>
            )}
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 10,
    maxHeight: '85%',
  },
  grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, marginBottom: 16 },
  sheetTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 20, lineHeight: 27 },
  sheetTime: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12, marginTop: 4 },
  banner: { width: '100%', aspectRatio: 16 / 9, borderRadius: 14, marginTop: 16 },
  sheetBody: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15, lineHeight: 23, marginTop: 16 },
  cta: { marginTop: 24, borderRadius: 14, paddingVertical: 15, alignItems: 'center' },
  ctaText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15, color: '#ffffff' },
  sheetClose: { marginTop: 12, paddingVertical: 12, alignItems: 'center' },
  sheetCloseText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },

  flex: { flex: 1 },
  markAll: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  filterRow: { paddingBottom: 8 },
  filterContent: { paddingHorizontal: 20, gap: 8 },
  chip: { paddingHorizontal: 14, paddingVertical: 7, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth },
  chipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  loader: { marginTop: 60 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 80, paddingHorizontal: 40 },
  emptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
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

export default function NotificationsScreenRoute() {
  return <NotificationsScreen key={useScreenInstance('/notifications')} />;
}
