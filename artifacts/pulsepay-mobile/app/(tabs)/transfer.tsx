import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import {
  beneficiaryDestination,
  maskAccountForDisplay,
  recentBeneficiaries,
  recipientInitials,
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
        icon: 'credit-card',
        label: 'Add money',
        short: 'Add Money',
        description: 'Fund your wallet',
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
  const recents = recentBeneficiaries(beneficiaries.data ?? []);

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

      <Pressable
        onPress={() => router.push('/send-external')}
        style={[styles.search, { backgroundColor: colors.card, borderColor: colors.border }]}
        accessibilityRole="button"
        accessibilityLabel="Send to an account number"
      >
        <Feather name="search" size={17} color={colors.mutedForeground} />
        <Text style={[styles.searchText, { color: colors.mutedForeground }]} numberOfLines={1}>
          Account number or bank
        </Text>
      </Pressable>

      {groups.map((group) => (
        <React.Fragment key={group.id}>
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
                <Feather name={item.icon} size={21} color={colors.primary} />
                <Text style={[styles.tileLabel, { color: colors.foreground }]} numberOfLines={1}>
                  {item.short}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          {group.id === 'move' && recents.length > 0 ? (
            <View style={styles.recentsBlock}>
              <Text style={[styles.groupTitle, { color: colors.foreground }]}>Recents</Text>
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
                      <View style={[styles.recentAvatar, { backgroundColor: colors.accent }]}>
                        <Text style={[styles.recentInitials, { color: colors.accentForeground }]}>
                          {recipientInitials(name)}
                        </Text>
                      </View>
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
  searchText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },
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
  recentInitials: { fontFamily: 'Outfit_700Bold', fontSize: 15 },
  info: { flex: 1, gap: 2 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  desc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
});
