import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { TransactionItem } from '@/components/TransactionItem';
import { Button } from '@/components/Button';
import { DateField } from '@/components/DateField';
import {
  STATEMENT_PRESETS,
  formatYmd,
  lagosToday,
  presetRange,
  resolveStatementPeriod,
  statementPeriodLabel,
  type StatementPresetId,
} from '@workspace/statement-period';
import { api, formatNaira } from '@/lib/api';
import { ApiError } from '@/lib/api';
import {
  categoryLabel,
  FILTERABLE_CATEGORIES,
  filterTransactions,
  monthlySummary,
  type TxCategory,
} from '@/lib/transactionsLogic';
import type { Transaction, Wallet } from '@/lib/types';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { TRANSACTIONS_SECTION_ROUTES } from '@/lib/screenInstanceLogic';
import { useManualRefresh } from '@/lib/useManualRefresh';

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

type CategoryFilter = TxCategory | 'all';

function TransactionsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user } = useAuth();

  const now = useMemo(() => new Date(), []);
  const [viewYear, setViewYear] = useState(now.getFullYear());
  const [viewMonth, setViewMonth] = useState(now.getMonth());
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [showStatement, setShowStatement] = useState(false);

  const walletQ = useQuery({
    queryKey: ['wallet'],
    queryFn: () => api.get<Wallet>('/api/wallet'),
    retry: 1,
    staleTime: 60_000,
  });

  const txQ = useQuery({
    queryKey: ['transactions'],
    queryFn: () => api.get<Transaction[]>('/api/transactions'),
    retry: 1,
  });

  /*
   * The spinner belongs to the pull, not to the 15-second poll. See `lib/useManualRefresh.ts`.
   *
   * Both queries, because the running balance on every row is computed against the WALLET — a
   * refresh that reloaded the transactions and left the wallet stale would redraw the list against
   * an old balance.
   */
  const manual = useManualRefresh(txQ.refetch, walletQ.refetch);

  const myWalletId = walletQ.data?.id ?? null;
  const all = useMemo(() => txQ.data ?? [], [txQ.data]);

  const filtered = useMemo(
    () =>
      filterTransactions(all, {
        month: viewMonth,
        year: viewYear,
        category,
        search,
        myWalletId,
      }),
    [all, viewMonth, viewYear, category, search, myWalletId],
  );

  const summary = useMemo(() => monthlySummary(filtered, myWalletId), [filtered, myWalletId]);

  const isCurrentMonth = viewYear === now.getFullYear() && viewMonth === now.getMonth();

  const prevMonth = () => {
    if (viewMonth === 0) {
      setViewMonth(11);
      setViewYear((y) => y - 1);
    } else {
      setViewMonth((m) => m - 1);
    }
  };
  const nextMonth = () => {
    if (isCurrentMonth) return;
    if (viewMonth === 11) {
      setViewMonth(0);
      setViewYear((y) => y + 1);
    } else {
      setViewMonth((m) => m + 1);
    }
  };

  const openDetail = (tx: Transaction) =>
    router.push({ pathname: '/transaction-detail', params: { id: String(tx.id) } });

  const filters: CategoryFilter[] = ['all', ...FILTERABLE_CATEGORIES];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title="Transactions"
        subtitle={`${MONTHS[viewMonth]} ${viewYear}`}
        right={
          <TouchableOpacity
            onPress={() => setShowStatement(true)}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="Get statement"
            style={[styles.stmtBtn, { borderColor: colors.border }]}
          >
            <Feather name="file-text" size={14} color={colors.foreground} />
            <Text style={[styles.stmtBtnText, { color: colors.foreground }]}>Statement</Text>
          </TouchableOpacity>
        }
      />

      <FlatList
        data={filtered}
        keyExtractor={(t) => String(t.id)}
        contentContainerStyle={[styles.list, { paddingBottom: bottomPad + 24 }]}
        onRefresh={manual.onRefresh}
        refreshing={manual.refreshing}
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            {/* Month navigator */}
            <View style={[styles.monthNav, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <TouchableOpacity onPress={prevMonth} hitSlop={8} accessibilityLabel="Previous month">
                <Feather name="chevron-left" size={22} color={colors.foreground} />
              </TouchableOpacity>
              <View style={styles.monthCenter}>
                <Text style={[styles.monthLabel, { color: colors.foreground }]}>
                  {MONTHS[viewMonth]} {viewYear}
                </Text>
                <Text style={[styles.monthCount, { color: colors.mutedForeground }]}>
                  {summary.count} transaction{summary.count !== 1 ? 's' : ''}
                </Text>
              </View>
              <TouchableOpacity
                onPress={nextMonth}
                hitSlop={8}
                disabled={isCurrentMonth}
                accessibilityLabel="Next month"
                style={{ opacity: isCurrentMonth ? 0.3 : 1 }}
              >
                <Feather name="chevron-right" size={22} color={colors.foreground} />
              </TouchableOpacity>
            </View>

            {/* Summary cards */}
            <View style={styles.summaryRow}>
              <SummaryCard label="Spent" value={formatNaira(summary.outflow)} tint={colors.destructive} icon="trending-down" colors={colors} />
              <SummaryCard label="Received" value={formatNaira(summary.inflow)} tint={colors.credit} icon="trending-up" colors={colors} />
              <SummaryCard
                label="Net"
                value={formatNaira(Math.abs(summary.net))}
                tint={summary.net >= 0 ? colors.credit : colors.destructive}
                icon="bar-chart-2"
                colors={colors}
              />
            </View>

            {/* Search */}
            <View style={[styles.searchWrap, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Feather name="search" size={16} color={colors.mutedForeground} />
              <TextInput
                value={search}
                onChangeText={setSearch}
                placeholder="Search transactions"
                placeholderTextColor={colors.mutedForeground}
                style={[styles.searchInput, { color: colors.foreground }]}
                autoCapitalize="none"
                autoCorrect={false}
              />
              {search.length > 0 && (
                <TouchableOpacity onPress={() => setSearch('')} hitSlop={8}>
                  <Feather name="x" size={16} color={colors.mutedForeground} />
                </TouchableOpacity>
              )}
            </View>

            {/* Category chips */}
            <FlatList
              horizontal
              data={filters}
              keyExtractor={(f) => f}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.chipRow}
              renderItem={({ item: f }) => {
                const active = category === f;
                const label = f === 'all' ? 'All' : categoryLabel(f);
                return (
                  <TouchableOpacity
                    onPress={() => setCategory(f)}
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
        }
        renderItem={({ item }) => (
          <TransactionItem tx={item} myWalletId={myWalletId} onPress={() => openDetail(item)} />
        )}
        ListEmptyComponent={
          txQ.isLoading ? (
            <ActivityIndicator style={styles.loader} color={colors.primary} />
          ) : txQ.isError ? (
            <View style={styles.empty}>
              <Feather name="wifi-off" size={40} color={colors.mutedForeground} />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>
                Couldn't load transactions
              </Text>
              <TouchableOpacity onPress={() => txQ.refetch()}>
                <Text style={[styles.retry, { color: colors.primary }]}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.empty}>
              <Feather name="calendar" size={40} color={colors.mutedForeground} />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>No transactions</Text>
              <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                {MONTHS[viewMonth]} {viewYear} has no matching records.
              </Text>
            </View>
          )
        }
      />

      {/*
        No default month/year props: the statement period is its own thing now, and
        defaults to the last 30 days rather than to whichever month the list happens
        to be scrolled to.
      */}
      <StatementModal
        visible={showStatement}
        onClose={() => setShowStatement(false)}
        email={user?.email}
      />
    </View>
  );
}

function SummaryCard({
  label,
  value,
  tint,
  icon,
  colors,
}: {
  label: string;
  value: string;
  tint: string;
  icon: keyof typeof Feather.glyphMap;
  colors: ReturnType<typeof useColors>;
}) {
  return (
    <View style={[styles.summaryCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <View style={styles.summaryTop}>
        <Feather name={icon} size={13} color={tint} />
        <Text style={[styles.summaryLabel, { color: colors.mutedForeground }]}>{label}</Text>
      </View>
      <Text style={[styles.summaryValue, { color: colors.foreground }]} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
    </View>
  );
}

/**
 * Statement request. The web app offers both a direct PDF download and an email
 * option; on the handset only the email path is offered, because saving a
 * fetched blob to device storage needs native file/sharing modules the app does
 * not yet bundle. The PDF still reaches the customer — it is emailed as an
 * attachment — so no capability is lost, only the download location differs.
 */
function StatementModal({
  visible,
  onClose,
  email,
}: {
  visible: boolean;
  onClose: () => void;
  email?: string;
}) {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();

  /*
   * A real date range, not a month.
   *
   * This was two dropdowns — a month, and one of three years — so "15 March to
   * 20 August" was not expressible at all, and a customer who needed six months of
   * history for a visa application had to request six separate documents.
   *
   * The shortcuts, the parsing and the 12-month limit come from
   * @workspace/statement-period, which is the module the server validates with. So the
   * error shown below is the error the API would return, and a range this screen
   * accepts is a range the API accepts.
   */
  const today = useMemo(() => lagosToday(), []);
  const [preset, setPreset] = useState<StatementPresetId>('last_30_days');
  const initial = useMemo(() => presetRange('last_30_days', today)!, [today]);
  const [startDate, setStartDate] = useState(initial.startDate);
  const [endDate, setEndDate] = useState(initial.endDate);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const period = useMemo(() => resolveStatementPeriod({ startDate, endDate }), [startDate, endDate]);
  const periodLabel = period.ok ? statementPeriodLabel(period.from, period.to) : null;

  const applyPreset = (id: StatementPresetId) => {
    setPreset(id);
    const range = presetRange(id, today);
    if (range) {
      setStartDate(range.startDate);
      setEndDate(range.endDate);
    }
  };

  // Editing a date by hand is what "custom" means; without this the chip would keep
  // claiming "Last 30 days" while the fields said something else.
  const editStart = (v: string) => {
    setStartDate(v);
    setPreset('custom');
  };
  const editEnd = (v: string) => {
    setEndDate(v);
    setPreset('custom');
  };

  const mutation = useMutation({
    mutationFn: () =>
      api.post<{ sentTo?: string; period?: { label?: string } }>('/api/transactions/statement', {
        startDate,
        endDate,
      }),
    onSuccess: () => {
      setError(null);
      setDone(true);
    },
    onError: (e) => {
      setError(e instanceof ApiError ? e.message : 'Could not send statement. Please try again.');
    },
  });

  const close = () => {
    setDone(false);
    setError(null);
    onClose();
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={close}>
      <View style={styles.modalBackdrop}>
        <View style={[styles.modalSheet, { backgroundColor: colors.background, paddingBottom: bottomPad + 16 }]}>
          <View style={styles.modalHeader}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.modalTitle, { color: colors.foreground }]}>Bank statement</Text>
              <Text style={[styles.modalSub, { color: colors.mutedForeground }]}>
                Emailed to you as a PDF
              </Text>
            </View>
            <TouchableOpacity onPress={close} hitSlop={10} accessibilityLabel="Close">
              <Feather name="x" size={20} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          {done ? (
            <View style={styles.doneBlock}>
              <View style={[styles.doneIcon, { backgroundColor: `${colors.success}18` }]}>
                <Feather name="check" size={28} color={colors.success} />
              </View>
              <Text style={[styles.doneTitle, { color: colors.foreground }]}>Statement sent</Text>
              <Text style={[styles.doneText, { color: colors.mutedForeground }]}>
                {/* The period the server says it issued, not the one this screen asked for. */}
                Your {mutation.data?.period?.label ?? periodLabel} statement is on its way to{' '}
                {mutation.data?.sentTo ?? email ?? 'your email'}.
              </Text>
              <Button title="Done" onPress={close} />
            </View>
          ) : (
            <>
              <Text style={[styles.periodLabel, { color: colors.mutedForeground }]}>Period</Text>
              <View style={styles.presetRow}>
                {STATEMENT_PRESETS.map((p) => {
                  const active = preset === p.id;
                  return (
                    <TouchableOpacity
                      key={p.id}
                      onPress={() => applyPreset(p.id)}
                      activeOpacity={0.8}
                      testID={`stmt-preset-${p.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      style={[
                        styles.presetChip,
                        {
                          borderColor: active ? colors.primary : colors.border,
                          backgroundColor: active ? `${colors.primary}14` : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.presetChipText,
                          { color: active ? colors.primary : colors.mutedForeground },
                        ]}
                      >
                        {p.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              <View style={styles.periodRow}>
                <View style={{ flex: 1 }}>
                  <DateField
                    label="Start date"
                    value={startDate}
                    max={formatYmd(today)}
                    onChange={editStart}
                    testID="stmt-start-date"
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <DateField
                    label="End date"
                    value={endDate}
                    min={startDate}
                    max={formatYmd(today)}
                    onChange={editEnd}
                    testID="stmt-end-date"
                  />
                </View>
              </View>

              {/* The refusal in the server's own words, before a request is made. */}
              {!period.ok && (
                <Text style={[styles.errorText, { color: colors.destructive }]} testID="stmt-period-error">
                  {period.message}
                </Text>
              )}
              {periodLabel && (
                <Text style={[styles.destHint, { color: colors.mutedForeground }]} testID="stmt-period-summary">
                  Statement for {periodLabel}, attached as a PDF.
                </Text>
              )}

              <View style={[styles.destRow, { backgroundColor: colors.muted }]}>
                <Feather name="mail" size={16} color={colors.mutedForeground} />
                <Text style={[styles.destText, { color: colors.foreground }]} numberOfLines={1}>
                  {email ?? 'No email on your account'}
                </Text>
              </View>
              <Text style={[styles.destHint, { color: colors.mutedForeground }]}>
                To change this address, update your email in Settings.
              </Text>

              {error && <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text>}

              <Button
                title="Email my statement"
                onPress={() => mutation.mutate()}
                loading={mutation.isPending}
                disabled={!email || mutation.isPending || !period.ok}
              />
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  stmtBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    height: 38,
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
  },
  stmtBtnText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  list: { paddingHorizontal: 20, paddingTop: 4 },
  headerBlock: { gap: 14, paddingBottom: 8 },
  monthNav: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 12,
  },
  monthCenter: { alignItems: 'center', gap: 2 },
  monthLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  monthCount: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  summaryRow: { flexDirection: 'row', gap: 10 },
  summaryCard: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 10,
    alignItems: 'center',
    gap: 6,
  },
  summaryTop: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  summaryLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 10.5, textTransform: 'uppercase' },
  summaryValue:{ fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    height: 44,
  },
  searchInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, paddingVertical: 0 },
  chipRow: { gap: 8, paddingVertical: 2 },
  chip: { paddingHorizontal: 14, paddingVertical: 7, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth },
  chipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  loader: { marginTop: 60 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 60, paddingHorizontal: 40 },
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 4 },
  // Statement modal
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  modalSheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 18, gap: 14 },
  modalHeader: { flexDirection: 'row', alignItems: 'flex-start' },
  modalTitle: { fontFamily: 'Outfit_700Bold', fontSize: 19 },
  modalSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: 2 },
  periodRow: { flexDirection: 'row', gap: 12 },
  periodLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
  presetRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  presetChip: {
    borderWidth: 1.5,
    borderRadius: 999,
    paddingHorizontal: 12,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  presetChipText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  destRow: { flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 12, paddingHorizontal: 12, height: 46 },
  destText: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
  destHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17, marginTop: -4 },
  errorText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  doneBlock: { alignItems: 'center', gap: 12, paddingVertical: 16 },
  doneIcon: { width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center' },
  doneTitle: { fontFamily: 'Outfit_700Bold', fontSize: 19 },
  doneText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20, marginBottom: 8 },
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
export default function TransactionsScreenRoute() {
  /*
   * The SECTION, not just this route — so opening a receipt and coming back does not discard the list.
   * It used to reset the scroll position and the month/search/category filters every time, which is
   * punishing when you are scrolling back through months looking for one payment. See
   * TRANSACTIONS_SECTION_ROUTES.
   */
  return <TransactionsScreen key={useScreenInstance(TRANSACTIONS_SECTION_ROUTES)} />;
}
