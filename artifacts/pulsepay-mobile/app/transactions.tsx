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
import { SelectField } from '@/components/SelectField';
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

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

type CategoryFilter = TxCategory | 'all';

export default function TransactionsScreen() {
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
        onRefresh={txQ.refetch}
        refreshing={txQ.isRefetching}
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
              <SummaryCard label="Received" value={formatNaira(summary.inflow)} tint={colors.success} icon="trending-up" colors={colors} />
              <SummaryCard
                label="Net"
                value={formatNaira(Math.abs(summary.net))}
                tint={summary.net >= 0 ? colors.success : colors.destructive}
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

      <StatementModal
        visible={showStatement}
        onClose={() => setShowStatement(false)}
        email={user?.email}
        defaultMonth={viewMonth}
        defaultYear={viewYear}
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
  defaultMonth,
  defaultYear,
}: {
  visible: boolean;
  onClose: () => void;
  email?: string;
  defaultMonth: number;
  defaultYear: number;
}) {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const now = new Date();
  const [month, setMonth] = useState(defaultMonth);
  const [year, setYear] = useState(defaultYear);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: () =>
      api.post<{ sentTo?: string }>('/api/transactions/statement', {
        month: month + 1,
        year,
      }),
    onSuccess: () => {
      setError(null);
      setDone(true);
    },
    onError: (e) => {
      setError(e instanceof ApiError ? e.message : 'Could not send statement. Please try again.');
    },
  });

  const monthOptions = MONTHS.map((m, i) => ({ label: m, value: String(i) }));
  const yearOptions = [now.getFullYear(), now.getFullYear() - 1, now.getFullYear() - 2].map((y) => ({
    label: String(y),
    value: String(y),
  }));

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
                Your {MONTHS[month]} {year} statement is on its way to {email ?? 'your email'}.
              </Text>
              <Button title="Done" onPress={close} />
            </View>
          ) : (
            <>
              <View style={styles.periodRow}>
                <View style={{ flex: 1 }}>
                  <SelectField
                    label="Month"
                    value={String(month)}
                    options={monthOptions}
                    onChange={(v) => setMonth(Number(v))}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <SelectField
                    label="Year"
                    value={String(year)}
                    options={yearOptions}
                    onChange={(v) => setYear(Number(v))}
                  />
                </View>
              </View>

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
                disabled={!email || mutation.isPending}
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
  summaryValue: { fontFamily: 'Outfit_600SemiBold', fontSize: 13 },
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
  destRow: { flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 12, paddingHorizontal: 12, height: 46 },
  destText: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14 },
  destHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17, marginTop: -4 },
  errorText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  doneBlock: { alignItems: 'center', gap: 12, paddingVertical: 16 },
  doneIcon: { width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center' },
  doneTitle: { fontFamily: 'Outfit_700Bold', fontSize: 19 },
  doneText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20, marginBottom: 8 },
});
