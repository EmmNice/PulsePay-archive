import React, { useState } from 'react';
import {
  ActivityIndicator,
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
import { api, formatNaira } from '@/lib/api';
import { useManualRefresh } from '@/lib/useManualRefresh';
import { categoryVisual, formatPercentage } from '@/lib/transactionsLogic';
import {
  currentLagosMonth,
  formatMonthKey,
  shiftMonth,
  type MonthKey,
} from '@workspace/statement-period';

/**
 * The month summary, as `/api/money/summary` returns it.
 *
 * Every figure is computed server-side over the WHOLE ledger for the month, in Lagos time.
 * Nothing on this screen sums transactions any more — see the note at the query.
 */
interface MoneySummary {
  moneyIn: number;
  moneyOut: number;
  net: number;
  periodLabel: string;
  /** `"2026-09"`, or null when the window is not a single calendar month. */
  month: string | null;
  canGoForward: boolean;
  transactionCount: number;
  categoryBreakdown: Array<{
    category: string;
    label: string;
    total: number;
    count: number;
    percentage: number;
  }>;
  /** What the totals leave out, so the screen can say so rather than quietly disagree. */
  excluded?: {
    unsettled: number;
    internal: number;
    /**
     * Refund credits whose original charge was never counted, so both legs are absent.
     *
     * Deliberately NOT added to the banner's total. It is not something the customer needs
     * explaining — from their side a refunded bill simply did not happen — and listing it
     * would mean the banner counted the same failed purchase twice, once as unsettled and
     * once as a refund. Carried in the type so the field is visible to anyone reading the
     * response rather than looking like a number the client dropped.
     */
    refunds?: number;
  };
}
import { FinMark } from '@/components/brand/FinMark';
import { useScreenInstance } from '@/hooks/useScreenInstance';

/**
 * Money — where the customer's money went.
 *
 * Mobile had no equivalent of web's `/money` page at all. The tab bar instead
 * carried a "Bills" tab whose four options were already the first four Quick
 * Actions on Home, so a whole tab slot was spent on a duplicate while the one
 * screen a customer opens to answer "what am I spending on?" did not exist.
 *
 * Every figure here is derived from the real `/api/transactions` rows through
 * the shared helpers in `lib/transactionsLogic` — the same helpers web uses, so
 * the two platforms cannot report different spending for the same account.
 * There is no synthetic analytics data anywhere on this screen.
 *
 * The two exclusions (unsettled rows, and internal wallet↔card / wallet↔vault
 * moves) are DISCLOSED on screen rather than silently applied, because a total
 * that quietly disagrees with the transaction list is worse than no total.
 */
/**
 * "September 2026" from a month key, for the ONE frame before the server answers.
 *
 * Local, but only ever a placeholder: once `summary.periodLabel` exists it wins, because a
 * label formatted here and figures computed there could disagree about which month it is for
 * an hour after Lagos midnight on the 1st — which is the exact bug this change fixes on the
 * server side.
 */
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

function monthNameFor(key: MonthKey): string {
  return `${MONTH_NAMES[key.month - 1]} ${key.year}`;
}

function MoneyScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();

  /*
   * ── The month being viewed ─────────────────────────────────────────────────
   *
   * Held as a Lagos month key rather than a `Date`, so stepping between months is integer
   * arithmetic that cannot land on 31 February. `shiftMonth` owns the rollover.
   */
  const [month, setMonth] = useState<MonthKey>(() => currentLagosMonth());
  const monthParam = formatMonthKey(month);

  /*
   * ── One server-computed summary, replacing four client-side sums ────────────
   *
   * What was here: `GET /api/transactions` with NO parameters, then `summariseMoney(txs)` and
   * `spendByCategory(txs)` over every row returned. Two things were wrong with that, and the
   * second is worse than the reported one.
   *
   *  1. **No date window at all.** Money in / Money out / Net change / Spending by category
   *     were cumulative over whatever came back — not this month, as a banking app shows.
   *
   *  2. **And "whatever came back" is 50 rows.** `/api/transactions` is paged
   *     (`TRANSACTION_PAGE_DEFAULT = 50`) and this screen sent no `limit` and never paged. So
   *     the totals were not lifetime either — they were "the last 50 transactions, whenever
   *     they happened", an arbitrary window that silently shrinks in calendar terms the more
   *     the customer transacts. Two customers with identical Septembers saw different
   *     Septembers.
   *
   * `/api/money/summary` already computed this correctly and month-scoped, and this screen
   * simply never called it — while the Fin tab in the same app did. So the same account could
   * report two different figures on two tabs. Now there is one answer, computed once, in
   * Lagos time, from the whole ledger rather than a page of it.
   */
  const summaryQ = useQuery({
    queryKey: ['money-summary', monthParam],
    queryFn: () => api.get<MoneySummary>(`/api/money/summary?month=${monthParam}`),
    retry: 1,
    staleTime: 60_000,
    /*
     * Keeps the previous month's numbers on screen while the next month loads, so stepping
     * between months does not blank the cards and reflow the page on every tap.
     */
    placeholderData: (prev) => prev,
  });

  /* The spinner belongs to the pull, not to the 15-second poll. See `lib/useManualRefresh.ts`. */
  const manual = useManualRefresh(summaryQ.refetch);

  const summary = summaryQ.data;
  const categories = summary?.categoryBreakdown ?? [];
  const excluded = (summary?.excluded?.unsettled ?? 0) + (summary?.excluded?.internal ?? 0);

  /*
   * Forward navigation stops at the current month, and the SERVER decides where that is.
   * A device set to another timezone would get the answer wrong on the 1st — the same class
   * of bug as the boundary this change fixed. Optimistic until the first response so the
   * control is not dead on first paint.
   */
  const canGoForward = summary ? summary.canGoForward : false;

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 20, paddingBottom: tabBarClearance }]}
      refreshControl={
        <RefreshControl
          refreshing={manual.refreshing}
          onRefresh={manual.onRefresh}
          tintColor={colors.primary}
        />
      }
      showsVerticalScrollIndicator={false}
    >
      <View>
        <Text style={[styles.heading, { color: colors.foreground }]}>Money</Text>
        <Text style={[styles.sub, { color: colors.mutedForeground }]}>Where your money went</Text>
      </View>

      {/*
        ── The month navigator ────────────────────────────────────────────────
        
        The screen never said what window it was showing, which was half the reported problem:
        a cumulative total is wrong, but an UNLABELLED total cannot even be checked. Now the
        month is the most prominent thing after the heading, and it is the label the SERVER
        returned for the window it actually queried — not one built here from the device clock,
        which would disagree with the figures for an hour after Lagos midnight on the 1st.
        
        Forward is disabled at the current month rather than hidden. A disabled control says
        "this is the latest month"; a missing one says nothing, and the customer taps where it
        used to be. A future month would render as a confident ₦0.00 for a month that has not
        happened.
        
        There is deliberately no backward limit. An account opened this year has no
        transactions in 2021, and "no transactions in March 2021" is a true answer the screen
        can state — see the empty states below, which are already written for it.
      */}
      <View style={[styles.monthBar, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <TouchableOpacity
          onPress={() => setMonth((m) => shiftMonth(m, -1))}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel="Previous month"
          testID="money-month-prev"
          style={styles.monthArrow}
        >
          <Feather name="chevron-left" size={20} color={colors.foreground} />
        </TouchableOpacity>

        <View style={styles.monthCentre}>
          <Text
            style={[styles.monthLabel, { color: colors.foreground }]}
            numberOfLines={1}
            testID="money-month-label"
          >
            {/*
              The server's label while we have one, the local name only as the first-paint
              placeholder. Never a locally-formatted label sitting over server figures.
            */}
            {summary?.periodLabel ?? monthNameFor(month)}
          </Text>
          {/*
            ── A MARKER FOR A MONTH CHANGE, NOT FOR ANY FETCH ──────────────────
            
            A quiet marker while the next month's figures are in flight. `placeholderData` keeps the
            previous month's numbers on screen, so without something here the customer would see
            September's totals under an October heading for a moment.
            
            The condition was `isFetching && !isLoading`, which is true for EVERY refetch of loaded
            data — including the 15-second background poll. So a spinner appeared at the top of this
            screen four times a minute while somebody was reading it, saying "something is loading"
            when nothing the customer could see was changing. That is the reported *"the app is
            refreshing automatically"*, and the fix is the same one as the pull-to-refresh spinners:
            report the thing the marker actually means.
            
            What it means is "the figures below belong to a different month from the heading". That
            is a comparison, not a fetch state: `summary.month` is the window the SERVER answered
            for, `monthParam` is the one now requested. They differ only between a month tap and its
            response — which is exactly, and only, when this should be visible. A background poll
            re-requests the same month, so the two agree throughout and nothing appears.
          */}
          {summary && summary.month !== null && summary.month !== monthParam ? (
            <ActivityIndicator size="small" color={colors.mutedForeground} />
          ) : null}
        </View>

        <TouchableOpacity
          onPress={() => canGoForward && setMonth((m) => shiftMonth(m, 1))}
          disabled={!canGoForward}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel="Next month"
          accessibilityState={{ disabled: !canGoForward }}
          testID="money-month-next"
          style={[styles.monthArrow, !canGoForward && styles.monthArrowDisabled]}
        >
          <Feather
            name="chevron-right"
            size={20}
            color={canGoForward ? colors.foreground : colors.mutedForeground}
          />
        </TouchableOpacity>
      </View>

      {summaryQ.isLoading ? (
        <ActivityIndicator style={{ marginTop: 40 }} color={colors.primary} />
      ) : summaryQ.isError || !summary ? (
        <View style={[styles.notice, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Text style={[styles.noticeTitle, { color: colors.foreground }]}>Couldn't load your activity</Text>
          <TouchableOpacity onPress={() => summaryQ.refetch()}>
            <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <>
          {/* In / out */}
          <View style={styles.flowRow}>
            <View style={[styles.flowCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={[styles.flowIcon, { backgroundColor: `${colors.credit}18` }]}>
                <Feather name="arrow-down-left" size={15} color={colors.credit} />
              </View>
              <Text style={[styles.flowLabel, { color: colors.mutedForeground }]}>Money in</Text>
              <Text style={[styles.flowValue, { color: colors.foreground }]}>{formatNaira(summary.moneyIn)}</Text>
            </View>
            <View style={[styles.flowCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={[styles.flowIcon, { backgroundColor: `${colors.primary}18` }]}>
                <Feather name="arrow-up-right" size={15} color={colors.primary} />
              </View>
              <Text style={[styles.flowLabel, { color: colors.mutedForeground }]}>Money out</Text>
              <Text style={[styles.flowValue, { color: colors.foreground }]}>{formatNaira(summary.moneyOut)}</Text>
            </View>
          </View>

          {/* Net */}
          <View style={[styles.netCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.netLabel, { color: colors.mutedForeground }]}>Net change</Text>
            <Text
              style={[
                styles.netValue,
                { color: summary.net >= 0 ? colors.credit : colors.foreground },
              ]}
            >
              {summary.net >= 0 ? '+' : '−'}
              {formatNaira(Math.abs(summary.net))}
            </Text>
          </View>

          {/* Spending breakdown */}
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Spending by category</Text>
            {categories.length === 0 ? (
              <View style={[styles.notice, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                  No spending recorded yet. Once you start paying bills or sending money, the breakdown
                  appears here.
                </Text>
              </View>
            ) : (
              <View style={[styles.catCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
                {categories.map((c, i) => (
                  <View
                    key={c.category}
                    style={[
                      styles.catRow,
                      i < categories.length - 1 && {
                        borderBottomWidth: StyleSheet.hairlineWidth,
                        borderBottomColor: colors.border,
                      },
                    ]}
                  >
                    {/*
                      A micro-icon per category, so a row is identifiable before its label
                      is read. The glyph and the tone come from `categoryVisual` — see
                      lib/transactionsLogic.ts for why they are not taken from `TX_META`,
                      whose icons describe the direction of one movement rather than the
                      kind of spending a category heading names.

                      The tone is a palette ROLE, resolved here, so the pure module stays
                      free of `useColors` and the colours stay theme-aware.
                    */}
                    {(() => {
                      const visual = categoryVisual(c.category);
                      const hue =
                        visual.tone === 'success'
                          ? colors.credit
                          : visual.tone === 'warning'
                            ? colors.warning
                            : visual.tone === 'muted'
                              ? colors.mutedForeground
                              : colors.primary;
                      return (
                        <View style={[styles.catIcon, { backgroundColor: `${hue}1F` }]}>
                          <Feather
                            name={visual.icon as keyof typeof Feather.glyphMap}
                            size={16}
                            color={hue}
                          />
                        </View>
                      );
                    })()}
                    <View style={{ flex: 1, gap: 6 }}>
                      <View style={styles.catHead}>
                        <Text style={[styles.catLabel, { color: colors.foreground }]}>{c.label}</Text>
                        <Text style={[styles.catTotal, { color: colors.foreground }]}>{formatNaira(c.total)}</Text>
                      </View>
                      {/* Share of spending, as a bar. Width is the real
                          percentage — never a fixed or decorative value. */}
                      <View style={[styles.barTrack, { backgroundColor: colors.muted }]}>
                        <View
                          style={[styles.barFill, { width: `${c.percentage}%`, backgroundColor: colors.primary }]}
                        />
                      </View>
                      <Text style={[styles.catMeta, { color: colors.mutedForeground }]}>
                        {formatPercentage(c.percentage)}% · {c.count} transaction{c.count === 1 ? '' : 's'}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            )}
          </View>

          {/*
            Disclose the exclusions. A customer comparing these totals against
            their transaction list will find rows that are not counted, and being
            told why is the difference between a trustworthy figure and a
            suspicious one.
          */}
          {excluded > 0 && (
            <View style={[styles.notice, { backgroundColor: colors.muted, borderColor: colors.border }]}>
              <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
                {(summary.excluded?.unsettled ?? 0) > 0 && (
                  <>
                    {(summary.excluded?.unsettled ?? 0)} unsettled transaction
                    {(summary.excluded?.unsettled ?? 0) === 1 ? '' : 's'} not counted — pending, failed or already
                    refunded, so the money has not moved.
                  </>
                )}
                {(summary.excluded?.unsettled ?? 0) > 0 && (summary.excluded?.internal ?? 0) > 0 ? ' ' : ''}
                {(summary.excluded?.internal ?? 0) > 0 && (
                  <>
                    {(summary.excluded?.internal ?? 0)} transfer{(summary.excluded?.internal ?? 0) === 1 ? '' : 's'} between your own
                    wallet, cards and vaults not counted — that money has not left your account.
                  </>
                )}
              </Text>
            </View>
          )}

          {/* Statement / full history */}
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Statement</Text>
            <View style={[styles.catCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <TouchableOpacity
                style={[styles.linkRow, { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border }]}
                onPress={() => router.push('/transactions')}
              >
                <View style={[styles.linkIcon, { backgroundColor: `${colors.primary}15` }]}>
                  <Feather name="list" size={16} color={colors.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.linkLabel, { color: colors.foreground }]}>All transactions</Text>
                  <Text style={[styles.linkDesc, { color: colors.mutedForeground }]}>
                    Full history, searchable and filterable
                  </Text>
                </View>
                <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
              </TouchableOpacity>
              {/*
                Kept even though Fin now has its own tab. This row is contextual — it sits
                under the statement links, at the moment somebody is already looking at
                their spending — which is a different job from the tab, the way "See all"
                on Home is a different job from the Transactions screen in Services.
                The generic `zap` glyph is replaced by Fin's own mark now that one exists.
              */}
              <TouchableOpacity style={styles.linkRow} onPress={() => router.push('/(tabs)/fin')}>
                <View style={[styles.linkIcon, { backgroundColor: `${colors.primary}15` }]}>
                  <FinMark size={16} color={colors.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.linkLabel, { color: colors.foreground }]}>Ask Fin</Text>
                  <Text style={[styles.linkDesc, { color: colors.mutedForeground }]}>
                    Ask questions about your spending
                  </Text>
                </View>
                <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
              </TouchableOpacity>
            </View>
          </View>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  /* ── Month navigator ──────────────────────────────────────────────────────── */
  monthBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 6,
    /*
     * A fixed height, so stepping months cannot change the bar's size — the label is one line
     * and the spinner is inline rather than stacked, for the same reason.
     */
    height: 48,
  },
  /* 40×40 so each arrow clears the 44pt minimum with its hitSlop, without visible chrome. */
  monthArrow: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  monthArrowDisabled: { opacity: 0.4 },
  monthCentre: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  monthLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 16, letterSpacing: -0.2 },
  content: { paddingHorizontal: 20, gap: 18 },
  heading: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, marginTop: 2 },
  flowRow: { flexDirection: 'row', gap: 12 },
  flowCard: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    padding: 14,
    gap: 6,
  },
  flowIcon: { width: 30, height: 30, borderRadius: 15, alignItems: 'center', justifyContent: 'center' },
  flowLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  flowValue: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  netCard: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  netLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  netValue: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  section: { gap: 10 },
  sectionTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  catCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, overflow: 'hidden' },
  catRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 14, paddingVertical: 13 },
  /* `alignItems: flex-start` on the row plus a small top nudge, so the icon sits on the
     LABEL's baseline rather than being centred against a three-line block. */
  catIcon: { width: 32, height: 32, borderRadius: 11, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  catHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  catLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  catTotal: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  barTrack: { height: 5, borderRadius: 3, overflow: 'hidden' },
  barFill: { height: 5, borderRadius: 3 },
  catMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  notice: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14, gap: 6 },
  noticeTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  linkRow: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  linkIcon: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  linkLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  linkDesc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, marginTop: 1 },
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
export default function MoneyScreenRoute() {
  return <MoneyScreen key={useScreenInstance('/money')} />;
}
