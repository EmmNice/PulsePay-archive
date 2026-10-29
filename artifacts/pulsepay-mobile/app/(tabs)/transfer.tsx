import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { AppIcon } from '@/components/AppIcon';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { BankLogo, CounterpartyLogo } from '@/components/CounterpartyLogo';
import {
  accountFromQuery,
  beneficiaryDestination,
  isInternalBeneficiary,
  searchRecipients,
  maskAccountForDisplay,
  recentBeneficiaries,
  recipientShortName,
  type Beneficiary,
} from '@/lib/transferLogic';

interface PayItem {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  /** Short tile label. */
  short: string;
  description: string;
  route: string;
}

interface PayGroup {
  id: string;
  title: string;
  items: PayItem[];
}

const PAYMENT_GROUPS: PayGroup[] = [
  {
    // 'move' is what the recents strip below keys on. It was 'move-money', which matched nothing,
    // so recent recipients never appeared.
    id: 'move',
    title: 'Move money',
    items: [
      {
        icon: 'users',
        label: 'Send to PulsePay',
        short: 'To PulsePay',
        description: 'Instant and free, to any PulsePay user',
        route: '/send-internal',
      },
      {
        icon: 'repeat',
        label: 'Bank Transfer',
        short: 'To Bank',
        description: 'To any Nigerian bank account',
        route: '/send-external',
      },
      {
        icon: 'plus-circle',
        label: 'Add Money',
        short: 'Add Money',
        description: 'Fund your wallet by bank transfer to your account number',
        route: '/add-money',
      },
    ],
  },
  {
    id: 'qr',
    title: 'QR payments',
    items: [
      {
        icon: 'maximize',
        label: 'Scan to pay',
        short: 'Scan to Pay',
        description: 'Pay a PulsePay business by scanning',
        route: '/qr/scan',
      },
      {
        icon: 'grid',
        label: 'Get paid',
        short: 'Get Paid',
        description: 'Show your code and take payments',
        route: '/qr',
      },
    ],
  },
];

export default function PayScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();

  const beneficiaries = useQuery<Beneficiary[]>({
    queryKey: ['beneficiaries'],
    queryFn: () => api.get<Beneficiary[]>('/api/transfers/beneficiaries'),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  const [query, setQuery] = useState('');
  const typedAccount = accountFromQuery(query);
  const recents = searchRecipients(recentBeneficiaries(beneficiaries.data ?? []), query);
  const searching = query.trim().length > 0;

  const qr = useQuery<{ merchant: { status: string } | null }>({
    queryKey: ['qr-merchant'],
    queryFn: () => api.get('/api/qr/merchant'),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  const qrAvailable = qr.data?.merchant?.status === 'ACTIVE';

  const groups = PAYMENT_GROUPS.filter((g) => g.id !== 'qr' || qrAvailable);

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 12 }]}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.titleRow}>
        <View style={styles.titleSlot} />
        <Text style={[styles.heading, { color: colors.foreground }]}>Send Money</Text>
        {qrAvailable ? (
          <TouchableOpacity
            onPress={() => router.push('/qr/scan')}
            style={[styles.titleBtn, { backgroundColor: colors.card, borderColor: colors.border }]}
            accessibilityRole="button"
            accessibilityLabel="Scan a QR code to pay"
          >
            <Feather name="camera" size={18} color={colors.foreground} />
          </TouchableOpacity>
        ) : (
          <View style={styles.titleSlot} />
        )}
      </View>

      <View style={[styles.search, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <Feather name="search" size={17} color={colors.mutedForeground} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Name or account number"
          placeholderTextColor={colors.mutedForeground}
          style={[styles.searchInput, { color: colors.foreground }]}
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType="search"
          accessibilityLabel="Search recipients or enter an account number"
          testID="send-search"
        />
        {searching ? (
          <TouchableOpacity onPress={() => setQuery('')} hitSlop={8} accessibilityLabel="Clear search">
            <Feather name="x" size={16} color={colors.mutedForeground} />
          </TouchableOpacity>
        ) : null}
      </View>

      {/*
        A full account number typed in: offer both places it could belong. The send screens look
        the name up before anything moves, so choosing the wrong one costs nothing.
      */}
      {typedAccount ? (
        <View style={[styles.groupCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
          {([
            { label: 'PulsePay account', icon: 'users', pathname: '/send-internal' },
            { label: 'Other bank account', icon: 'repeat', pathname: '/send-external' },
          ] as const).map((opt, i) => (
            <TouchableOpacity
              key={opt.pathname}
              style={styles.recent}
              activeOpacity={0.7}
              onPress={() => router.push({ pathname: opt.pathname, params: { account: typedAccount } } as any)}
              accessibilityRole="button"
              accessibilityLabel={`Send to ${opt.label} ${typedAccount}`}
            >
              <View style={[styles.recentAvatar, { backgroundColor: colors.accent }]}>
                <Feather name={opt.icon} size={18} color={colors.accentForeground} />
              </View>
              <View
                style={[
                  styles.recentBody,
                  i === 0 && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
                ]}
              >
                <View style={styles.info}>
                  <Text style={[styles.label, { color: colors.foreground }]}>Send to {typedAccount}</Text>
                  <Text style={[styles.desc, { color: colors.mutedForeground }]}>{opt.label}</Text>
                </View>
                <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
              </View>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}

      {searching && !typedAccount && recents.length === 0 ? (
        <Text style={[styles.noMatch, { color: colors.mutedForeground }]}>
          No recent recipient matches. Type the full 10-digit account number to send to someone new.
        </Text>
      ) : null}

      {groups.map((group) => (
        <React.Fragment key={group.id}>
          {searching ? null : (
          <View style={styles.tiles}>
            {group.items.map((item) => (
              <TouchableOpacity
                key={item.route}
                style={[styles.tile, { backgroundColor: colors.card, borderColor: colors.border }]}
                onPress={() => router.push(item.route as any)}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityLabel={`${item.label}. ${item.description}`}
              >
                <AppIcon name={item.icon} size={21} color={colors.foreground} />
                <Text style={[styles.tileLabel, { color: colors.foreground }]} numberOfLines={1}>
                  {item.short}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          )}

          {group.id === 'move' && recents.length > 0 ? (
            <View style={styles.recentsBlock}>
              <Text style={[styles.groupTitle, { color: colors.foreground }]}>
                {searching ? 'Matching recipients' : 'Recents'}
              </Text>
              <View style={[styles.groupCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
                {recents.map((b, i) => {
                  const destination = beneficiaryDestination(b);
                  const name = b.recipientAccountName.trim();
                  return (
                    <TouchableOpacity
                      key={`${b.recipientAccountNumber}-${b.recipientBankCode}`}
                      style={styles.recent}
                      activeOpacity={0.7}
                      onPress={() => router.push({ pathname: destination.pathname, params: destination.params } as any)}
                      accessibilityRole="button"
                      accessibilityLabel={`Send money to ${name}, account ${maskAccountForDisplay(b.recipientAccountNumber)}`}
                    >
                      {/* The recipient's bank logo, as banking apps show; PulsePay's mark for PulsePay users. */}
                      {isInternalBeneficiary(b) ? (
                        <CounterpartyLogo spec={{ kind: 'pulsepay' }} size={42} />
                      ) : (
                        <BankLogo name={b.recipientBankName} code={b.recipientBankCode} size={42} />
                      )}
                      <View
                        style={[
                          styles.recentBody,
                          i < recents.length - 1 && {
                            borderBottomWidth: StyleSheet.hairlineWidth,
                            borderBottomColor: colors.border,
                          },
                        ]}
                      >
                        <View style={styles.info}>
                          <Text style={[styles.label, { color: colors.foreground }]} numberOfLines={1}>
                            {recipientShortName(name)}
                          </Text>
                          <Text style={[styles.desc, { color: colors.mutedForeground }]} numberOfLines={1}>
                            {(b.recipientBankName || 'Bank').toUpperCase()} · {maskAccountForDisplay(b.recipientAccountNumber)}
                          </Text>
                        </View>
                        <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
                      </View>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>
          ) : null}
        </React.Fragment>
      ))}

      <View style={{ height: tabBarClearance }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 16, gap: 16 },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  titleSlot: { width: 40, height: 40 },
  titleBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heading: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17, textAlign: 'center' },
  search: {
    height: 48,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
  },
  searchInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, paddingVertical: 0 },
  noMatch: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 19, textAlign: 'center', paddingHorizontal: 12 },
  tiles: { flexDirection: 'row', gap: 8 },
  tile: {
    flex: 1,
    height: 86,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 4,
  },
  tileLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  recentsBlock: { gap: 10, marginTop: 4 },
  groupTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  groupCard: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  recent: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingLeft: 14 },
  recentBody: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 14, paddingRight: 14 },
  recentAvatar: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  recentInitials: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  info: { flex: 1, gap: 2 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  desc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
});
