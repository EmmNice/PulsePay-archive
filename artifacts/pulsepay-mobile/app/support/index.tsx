import React, { useState } from 'react';
import { Linking, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useAuth } from '@/context/AuthContext';
import { PromoBanner } from '@/components/PromoBanner';
import { api } from '@/lib/api';
import { partitionTickets, type SupportTicket } from '@/lib/supportLogic';
import { QUICK_HELP } from '@/lib/supportQuickHelp';

/** The support line, set per build. With none set, "Call us" is not offered. */
const SUPPORT_PHONE = (process.env.EXPO_PUBLIC_SUPPORT_PHONE ?? '').trim();

/** The help people look for most, as links. */
const HELP_LINKS: Array<{ key: string; title: string; route: string }> = [
  { key: 'report', title: 'Report a transaction', route: '/transactions' },
  { key: 'pin', title: 'Change your transaction PIN', route: '/pin-change' },
  { key: 'limits', title: 'Raise your account limits', route: '/limit-upgrade' },
  { key: 'verify', title: 'Verify your identity', route: '/kyc' },
];

/**
 * Support, laid out like Kuda's: a greeting band, Messages, Cases and FAQs, a way to message us, and
 * help links with a search. A problem with a payment is reported from the payment itself, so the
 * report carries the transaction.
 */
export default function SupportHubScreen() {
  const colors = useColors();
  const { topPad, bottomPad } = useScreenLayout();
  const { user } = useAuth();
  const [query, setQuery] = useState('');

  const ticketsQ = useQuery({
    queryKey: ['support', 'tickets'],
    queryFn: () => api.get<{ tickets: SupportTicket[] }>('/api/support/tickets'),
    retry: 1,
    staleTime: 20_000,
  });
  const open = partitionTickets(ticketsQ.data?.tickets ?? []).open.length;

  const q = query.trim().toLowerCase();
  const links = q ? HELP_LINKS.filter((l) => l.title.toLowerCase().includes(q)) : HELP_LINKS;
  const faqMatches = q ? QUICK_HELP.filter((f) => f.question.toLowerCase().includes(q)).slice(0, 4) : [];

  const card = [styles.card, { backgroundColor: colors.card, borderColor: colors.border }];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScrollView contentContainerStyle={{ paddingBottom: bottomPad + 24 }} keyboardShouldPersistTaps="handled">
        <View style={[styles.band, { backgroundColor: colors.primaryFill, paddingTop: topPad + 12 }]}>
          <View style={styles.bandTop}>
            <TouchableOpacity onPress={() => router.back()} hitSlop={12} accessibilityRole="button" accessibilityLabel="Close" testID="support-close">
              <Feather name="x" size={24} color={colors.primaryForeground} />
            </TouchableOpacity>
          </View>
          <Text style={[styles.hi, { color: colors.primaryForeground }]}>Hi {user?.firstName || 'there'} 👋</Text>
          <Text style={[styles.howCan, { color: colors.primaryForeground }]}>How can we help?</Text>
        </View>

        <View style={styles.body}>
          <View style={card}>
            <TouchableOpacity style={styles.row} onPress={() => router.push('/support/messages')} accessibilityRole="button" testID="help-messages">
              <Text style={[styles.rowTitle, { color: colors.foreground }]}>Messages</Text>
              <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
            </TouchableOpacity>
            <View style={[styles.rule, { backgroundColor: colors.border }]} />
            <TouchableOpacity
              style={styles.row}
              onPress={() => router.push('/support/tickets')}
              accessibilityRole="button"
              accessibilityLabel={open > 0 ? `Cases, ${open} open` : 'Cases'}
              testID="help-cases"
            >
              <Text style={[styles.rowTitle, { color: colors.foreground }]}>Cases</Text>
              {open > 0 ? (
                <View style={[styles.badge, { backgroundColor: colors.destructive }]}>
                  <Text style={[styles.badgeText, { color: colors.destructiveForeground }]}>{open}</Text>
                </View>
              ) : (
                <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
              )}
            </TouchableOpacity>
            <View style={[styles.rule, { backgroundColor: colors.border }]} />
            <TouchableOpacity style={styles.row} onPress={() => router.push('/support/faqs')} accessibilityRole="button" testID="help-faqs">
              <Text style={[styles.rowTitle, { color: colors.foreground }]}>FAQs</Text>
              <Feather name="help-circle" size={18} color={colors.primary} />
            </TouchableOpacity>
          </View>

          <PromoBanner placement="support" />

          <TouchableOpacity style={card} onPress={() => router.push('/support/chat')} accessibilityRole="button" testID="help-chat">
            <View style={styles.row}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.rowTitle, { color: colors.foreground }]}>Send us a message</Text>
                <Text style={[styles.rowSub, { color: colors.mutedForeground }]}>Our assistant replies straight away, and our team joins when needed</Text>
              </View>
              <Feather name="send" size={18} color={colors.primary} />
            </View>
          </TouchableOpacity>

          {SUPPORT_PHONE ? (
            <TouchableOpacity style={card} onPress={() => void Linking.openURL(`tel:${SUPPORT_PHONE}`)} accessibilityRole="button" testID="help-call">
              <View style={styles.row}>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.rowTitle, { color: colors.foreground }]}>Call us</Text>
                  <Text style={[styles.rowSub, { color: colors.mutedForeground }]}>Speak to our team over the phone</Text>
                </View>
                <Feather name="phone" size={18} color={colors.primary} />
              </View>
            </TouchableOpacity>
          ) : null}

          <View style={card}>
            <View style={[styles.search, { backgroundColor: colors.background }]}>
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder="Search for help"
                placeholderTextColor={colors.mutedForeground}
                style={[styles.searchInput, { color: colors.foreground }]}
                testID="help-search"
              />
              <Feather name="search" size={18} color={colors.primary} />
            </View>
            {links.map((l) => (
              <TouchableOpacity key={l.key} style={styles.linkRow} onPress={() => router.push(l.route as never)} accessibilityRole="button" testID={`help-link-${l.key}`}>
                <Text style={[styles.linkText, { color: colors.foreground }]}>{l.title}</Text>
                <Feather name="chevron-right" size={16} color={colors.primary} />
              </TouchableOpacity>
            ))}
            {faqMatches.map((f) => (
              <TouchableOpacity key={f.id} style={styles.linkRow} onPress={() => router.push('/support/faqs')} accessibilityRole="button">
                <Text style={[styles.linkText, { color: colors.foreground }]}>{f.question}</Text>
                <Feather name="chevron-right" size={16} color={colors.primary} />
              </TouchableOpacity>
            ))}
            {q && links.length === 0 && faqMatches.length === 0 ? (
              <Text style={[styles.rowSub, { color: colors.mutedForeground, paddingHorizontal: 4 }]}>
                Nothing matches. Send us a message and we will help.
              </Text>
            ) : null}
          </View>

          <Text style={[styles.credit, { color: colors.mutedForeground }]}>PulsePay Support · Powered by PulseAssist</Text>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  band: { paddingHorizontal: 20, paddingBottom: 56 },
  bandTop: { flexDirection: 'row', justifyContent: 'flex-end', marginBottom: 18 },
  hi: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 26, opacity: 0.85 },
  howCan: { fontFamily: 'PlusJakartaSans_800ExtraBold', fontSize: 28 },
  body: { paddingHorizontal: 16, gap: 14, marginTop: -40 },
  card: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 16, paddingVertical: 4 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingVertical: 14 },
  rowTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 16 },
  rowSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, marginTop: 2 },
  rule: { height: StyleSheet.hairlineWidth },
  badge: { minWidth: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
  badgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 12 },
  search: { flexDirection: 'row', alignItems: 'center', borderRadius: 10, paddingHorizontal: 14, height: 48, marginTop: 12, marginBottom: 4 },
  searchInput: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  linkRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingVertical: 13 },
  linkText: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  credit: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, textAlign: 'center', marginTop: 6 },
});
