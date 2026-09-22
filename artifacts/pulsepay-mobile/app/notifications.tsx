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
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api } from '@/lib/api';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { DASHBOARD_QUERIES } from '@/lib/dashboardQueries';
import { formatRelativeTime } from '@/lib/time';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  categoryForNotification,
  hasCallToAction,
  NOTIFICATION_CATEGORY_LABELS,
  notificationRouteForType,
  resolveCallToAction,
  summaryForNotification,
  unreadCount,
  type InboxNotification,
  type NotificationCategory,
} from '@/lib/notificationsLogic';

const NOTIFICATIONS_KEY = ['notifications'] as const;

/*
 * The bell badge's query key, taken from the dashboard's own spec rather than retyped.
 *
 * It is a SEPARATE query from the list above — `/api/notifications/unread-count`, counted by
 * the server — because the list is capped at 50 rows and a customer can have more unread than
 * that. Retyping the string here is how the two would drift, which is exactly the class of
 * defect that produced the bug fixed below.
 */
const UNREAD_COUNT_KEY = DASHBOARD_QUERIES.unreadCount.key;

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

/**
 * Server-chosen icon keys, mapped onto Feather glyphs.
 *
 * An allowlist rather than passing `iconType` straight to `<Feather name>`: the value is
 * admin-authored, and an unrecognised glyph name renders a blank square where the badge should
 * be. Falling back to the category's own icon means a typo in the composer degrades to the
 * correct-looking default instead of a hole in the feed.
 */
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

  /* The spinner belongs to the pull, not to the 15-second poll. See `lib/useManualRefresh.ts`. */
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

  /*
   * Optimistic mark-read: the tap also navigates away, so waiting for the round trip
   * would either block the navigation or flash the row as unread on the way out. On
   * error the list is refetched, so a failed mark-read self-corrects rather than
   * lying.
   */
  /*
   * ── Why every one of these touches TWO caches ──────────────────────────────
   *
   * The customer's report was "I tap a notification, or press Mark all, and it still looks
   * like I have notifications". Everything on THIS screen was already correct: the row loses
   * its dot, the header flips to "All caught up", the Mark all button disappears. The thing
   * that kept its number was the bell badge on the Home header — a different query.
   *
   * The badge reads `UNREAD_COUNT_KEY`. All three mutations below invalidated only
   * `NOTIFICATIONS_KEY`. React Query matches `invalidateQueries` by array PREFIX, and
   * `['notifications']` is not a prefix of `['notifications-unread-count']` — those are two
   * different first elements, not a parent and a child. So the badge was never invalidated by
   * anything, ever, and only corrected itself when its own 30-second poll next fired. Worse,
   * that poll is `refetchIntervalInBackground: false`, so backgrounding the app froze the
   * stale number in place for as long as the customer was away.
   *
   * `markRead` was the worst of the three: it had no invalidation at all, only an optimistic
   * write to the list.
   *
   * Both caches are now updated on every path — optimistically, so the badge reacts on the
   * tap rather than up to thirty seconds later, and then invalidated so the server's count is
   * the figure that survives. The optimistic step is what makes it feel fixed; the
   * invalidation is what makes it BE fixed, because the list is capped at 50 rows and cannot
   * be used to compute the true count.
   */

  /** Move the badge's cached count without waiting for a refetch. Never below zero. */
  const nudgeUnreadBadge = (next: (current: number) => number) => {
    qc.setQueryData<{ count: number }>(UNREAD_COUNT_KEY, (old) =>
      old ? { count: Math.max(0, next(old.count)) } : old,
    );
  };

  /** Let the server settle the truth for the list AND the badge. */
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
      // Only a row that was actually unread changes the count.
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
      /*
       * Zero, not `count - visible.length`. The server clears every row this customer has,
       * including any beyond the 50 this screen can see, so zero is the honest optimistic
       * figure rather than a subtraction that would leave a phantom number behind.
       */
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
      /*
       * Dismissing is a hard DELETE on the server, so dismissing an UNREAD row lowers the
       * unread count too. That was a second way the badge went stale and it is easy to miss,
       * because the row leaves the list either way.
       */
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

  /**
   * Tapping a row.
   *
   * Rich notifications open a sheet; plain ones navigate as before.
   *
   * The split is deliberate rather than "always open the sheet". A transactional row — "₦5,000
   * debit, Netflix" — has nothing more to read, and a sheet would put an extra tap between the
   * customer and the transaction screen they were heading for. A broadcast is the opposite: its
   * body is long, it may carry a banner and a button, and the old behaviour truncated it at two
   * lines with nowhere to read the rest.
   */
  const openNotification = (n: InboxNotification) => {
    if (!n.isRead) markRead.mutate(n.id);

    const isRich = !!n.imageUrl || hasCallToAction(n) || !!n.broadcastId;
    if (isRich) {
      setDetail(n);
      return;
    }
    router.push(notificationRouteForType(n.type) as never);
  };

  /**
   * Following a call-to-action.
   *
   * `resolveCallToAction` resolves an INTERNAL_ROUTE through the same allowlist the push tap
   * handler uses, so an admin-authored target cannot deep-link customers into an arbitrary
   * screen. An EXTERNAL_URL that is not https resolves to null and the button simply does not
   * act, rather than opening a downgraded link.
   */
  const followAction = (n: InboxNotification) => {
    const action = resolveCallToAction(n);
    setDetail(null);
    if (!action) return;
    if (action.kind === 'internal') {
      router.push(action.route as never);
      return;
    }
    void Linking.openURL(action.url).catch(() => {});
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
          onRefresh={manual.onRefresh}
          refreshing={manual.refreshing}
          ItemSeparatorComponent={() => (
            <View style={[styles.sep, { backgroundColor: colors.border }]} />
          )}
          renderItem={({ item }) => {
            const cat = categoryForNotification(item);
            const meta = CATEGORY_ICON[cat];
            const tone = colors[meta.tone];
            // Server icon when it names one we know, otherwise the category's own.
            const icon = (item.iconType && ICON_BY_TYPE[item.iconType]) || meta.icon;
            return (
              <TouchableOpacity
                style={styles.row}
                onPress={() => openNotification(item)}
                accessibilityRole="button"
              >
                <View style={[styles.rowIcon, { backgroundColor: `${tone}18` }]}>
                  <Feather name={icon} size={18} color={tone} />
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

      {/*
        The detail sheet.
        ─────────────────────────────────────────────────────────────────────────
        A bottom sheet rather than a screen, deliberately. A broadcast is something a customer
        glances at and dismisses; pushing a route puts it in the navigation stack, gives it a
        back button, and makes closing it feel like retreating. `presentationStyle` is left to
        the Modal's slide animation so it behaves like a sheet on both platforms without pulling
        in a gesture library for one surface.

        Rendered only when `detail` is set, so nothing is mounted for the common case of a feed
        full of transactional rows.
      */}
      <Modal
        visible={!!detail}
        animationType="slide"
        transparent
        onRequestClose={() => setDetail(null)}
      >
        {/* Tapping the scrim closes it — the gesture everybody tries first. */}
        <Pressable style={styles.scrim} onPress={() => setDetail(null)} accessibilityLabel="Close">
          {/*
            Swallows the tap so a press INSIDE the sheet does not close it. Without this, every
            attempt to scroll the body dismisses the thing being read.
          */}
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

                {/*
                  The banner, in the sheet only and never in the feed row. A feed of banners is a
                  feed nobody can scan, and the row's job is to let a customer find the one thing
                  they came for.

                  `resizeMode="cover"` with a fixed aspect box, because an admin-supplied image
                  has no guaranteed dimensions and letting it size itself would push the body off
                  the screen.
                */}
                {detail.imageUrl ? (
                  <Image
                    source={{ uri: detail.imageUrl }}
                    style={styles.banner}
                    resizeMode="cover"
                    accessibilityIgnoresInvertColors
                  />
                ) : null}

                {/* The FULL body. The row truncates at two lines; this is where the rest lives. */}
                <Text style={[styles.sheetBody, { color: colors.mutedForeground }]}>
                  {detail.body}
                </Text>

                {hasCallToAction(detail) && resolveCallToAction(detail) ? (
                  <TouchableOpacity
                    style={[styles.cta, { backgroundColor: colors.primary }]}
                    onPress={() => followAction(detail)}
                    accessibilityRole="button"
                  >
                    <Text style={styles.ctaText}>{detail.actionLabel}</Text>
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
  // ── Detail sheet ───────────────────────────────────────────────────────────
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 10,
    // Capped so a long broadcast scrolls inside the sheet rather than covering the whole
    // screen, which would make it indistinguishable from a pushed route.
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
export default function NotificationsScreenRoute() {
  return <NotificationsScreen key={useScreenInstance('/notifications')} />;
}
