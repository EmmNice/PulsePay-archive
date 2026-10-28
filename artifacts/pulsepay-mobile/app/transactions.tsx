import React, { useEffect, useMemo, useRef, useState } from 'react';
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
import { router, useLocalSearchParams } from 'expo-router';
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
  statementFilename,
  statementPeriodLabel,
  type StatementPresetId,
} from '@workspace/statement-period';
import { api, formatNaira } from '@/lib/api';
import { ApiError } from '@/lib/api';
import { downloadAndShare } from '@/lib/fileShare';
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

function dayLabel(iso: string): string {
  return new Date(iso).toLocaleDateString('en-NG', { month: 'short', day: '2-digit', year: 'numeric' });
}

function TransactionsScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { user } = useAuth();

  const now = useMemo(() => new Date(), []);
  const [viewYear, setViewYear] = useState(now.getFullYear());
  const [viewMonth, setViewMonth] = useState(now.getMonth());
  // Home's search bar opens this screen with ?focus=search; Send Money can pass ?q=.
  const params = useLocalSearchParams<{ focus?: string; q?: string }>();
  const [search, setSearch] = useState(params.q ?? '');
  const searchRef = useRef<TextInput>(null);
  const searching = params.focus === 'search' || search.trim().length > 0;
  useEffect(() => {
    if (params.focus !== 'search') return;
    const t = setTimeout(() => searchRef.current?.focus(), 350);
    return () => clearTimeout(t);
  }, [params.focus]);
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

  const manual = useManualRefresh(txQ.refetch, walletQ.refetch);

  const myWalletId = walletQ.data?.id ?? null;
  const all = useMemo(() => txQ.data ?? [], [txQ.data]);

  const filtered = useMemo(
    () =>
      filterTransactions(all, {
        // A search looks across every month; browsing shows one month at a time.
        month: searching ? undefined : viewMonth,
        year: searching ? undefined : viewYear,
        category,
        search,
        myWalletId,
      }),
    [all, viewMonth, viewYear, category, search, myWalletId, searching],
  );

  const summary = useMemo(() => monthlySummary(filtered, myWalletId), [filtered, myWalletId]);

  const recentMonths = useMemo(() => {
    const out: { year: number; month: number }[] = [];
    for (let i = 0; i < 12; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      out.push({ year: d.getFullYear(), month: d.getMonth() });
    }
    return out;
  }, [now]);

  const openDetail = (tx: Transaction) =>
    router.push({ pathname: '/transaction-detail', params: { id: String(tx.id) } });

  const filters: CategoryFilter[] = ['all', ...FILTERABLE_CATEGORIES];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title="Transaction History"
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
            {/* The last twelve months as tabs, newest first. */}
            <FlatList
              horizontal
              data={recentMonths}
              keyExtractor={(m) => `${m.year}-${m.month}`}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.monthTabs}
              renderItem={({ item: m }) => {
                const active = m.year === viewYear && m.month === viewMonth;
                return (
                  <TouchableOpacity
                    onPress={() => {
                      setViewYear(m.year);
                      setViewMonth(m.month);
                    }}
                    style={[styles.monthTab, active && { borderBottomColor: colors.primary }]}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={`${MONTHS[m.month]} ${m.year}, ${active ? `${summary.count} transactions` : 'show'}`}
                  >
                    <Text
                      style={[
                        styles.monthTabText,
                        { color: active ? colors.foreground : colors.mutedForeground },
                      ]}
                    >
                      {MONTHS[m.month]} {m.year}
                    </Text>
                  </TouchableOpacity>
                );
              }}
            />

            {}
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

            {}
            <View style={[styles.searchWrap, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Feather name="search" size={16} color={colors.mutedForeground} />
              <TextInput
                ref={searchRef}
                value={search}
                onChangeText={setSearch}
                returnKeyType="search"
                placeholder="Search by name, amount or type"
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

            {}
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
        renderItem={({ item, index }) => {
          // A full-width date band above the first payment of each day.
          const day = dayLabel(item.createdAt);
          const startsDay = index === 0 || dayLabel(filtered[index - 1].createdAt) !== day;
          return (
            <View>
              {startsDay ? (
                <View style={[styles.dayBand, { backgroundColor: colors.card }]}>
                  <Text style={[styles.dayBandText, { color: colors.mutedForeground }]}>{day}</Text>
                </View>
              ) : null}
              <TransactionItem tx={item} myWalletId={myWalletId} onPress={() => openDetail(item)} inset />
            </View>
          );
        }}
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
                {search.trim()
                  ? `Nothing matches “${search.trim()}”.`
                  : `${MONTHS[viewMonth]} ${viewYear} has no matching records.`}
              </Text>
            </View>
          )
        }
      />

      {}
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

  /*
   * Download, on the phone. The PDF is the server's own — the same document the email carries and
   * the web downloads, from GET /api/transactions/statement.pdf, with its opening and closing
   * balances read from the ledger and its verification reference and QR. The app sends only the
   * dates; it computes nothing.
   */
  const [downloading, setDownloading] = useState(false);
  const download = async () => {
    if (!period.ok || downloading) return;
    setError(null);
    setDownloading(true);
    try {
      const result = await downloadAndShare({
        path: `/api/transactions/statement.pdf?startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}`,
        fallbackName: statementFilename(period.from, period.to),
        expectPdf: true,
        dialogTitle: 'Save or share your statement',
      });
      if (!result.ok) setError(result.message);
    } finally {
      setDownloading(false);
    }
  };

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
                Download it, or have it emailed — as a PDF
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
                {}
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

              {}
              {!period.ok && (
                <Text style={[styles.errorText, { color: colors.destructive }]} testID="stmt-period-error">
                  {period.message}
                </Text>
              )}
              {periodLabel && (
                <Text style={[styles.destHint, { color: colors.mutedForeground }]} testID="stmt-period-summary">
                  Statement for {periodLabel}, as a PDF.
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
                title="Download PDF"
                onPress={download}
                loading={downloading}
                disabled={downloading || mutation.isPending || !period.ok}
                testID="button-download-statement"
              />
              <Button
                title="Email my statement"
                variant="outline"
                onPress={() => mutation.mutate()}
                loading={mutation.isPending}
                disabled={!email || mutation.isPending || downloading || !period.ok}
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
  list: { paddingTop: 4 },
  headerBlock: { gap: 14, paddingBottom: 12, paddingHorizontal: 16 },
  monthTabs: { gap: 22 },
  monthTab: { paddingVertical: 8, borderBottomWidth: 2, borderBottomColor: 'transparent' },
  monthTabText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14 },
  dayBand: { paddingHorizontal: 16, paddingVertical: 8 },
  dayBandText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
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
  emptyTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 4 },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  modalSheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingHorizontal: 20, paddingTop: 18, gap: 14 },
  modalHeader: { flexDirection: 'row', alignItems: 'flex-start' },
  modalTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 19 },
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
  doneTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 19 },
  doneText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20, marginBottom: 8 },
});

export default function TransactionsScreenRoute() {
  return <TransactionsScreen key={useScreenInstance(TRANSACTIONS_SECTION_ROUTES)} />;
}
