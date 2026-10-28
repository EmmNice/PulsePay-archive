import React from 'react';
import { Linking, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { AppIcon } from '@/components/AppIcon';
import { api } from '@/lib/api';
import { partitionTickets, type SupportTicket } from '@/lib/supportLogic';

/** The support line, set per build. With none set, "Call us" is not offered. */
const SUPPORT_PHONE = (process.env.EXPO_PUBLIC_SUPPORT_PHONE ?? '').trim();

interface HelpRow {
  key: string;
  icon: keyof typeof Feather.glyphMap;
  title: string;
  sub: string;
  onPress: () => void;
  badge?: number;
}

/**
 * Get Help, laid out like Kuda's: chat, call, report history and FAQs. A problem with a payment is
 * reported from the payment itself (Transactions → the payment → Report an issue), so the report
 * carries the transaction and support does not have to ask which one.
 */
export default function GetHelpScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();

  const ticketsQ = useQuery({
    queryKey: ['support', 'tickets'],
    queryFn: () => api.get<{ tickets: SupportTicket[] }>('/api/support/tickets'),
    retry: 1,
    staleTime: 20_000,
  });
  const open = partitionTickets(ticketsQ.data?.tickets ?? []).open.length;

  const rows: HelpRow[] = [
    { key: 'chat', icon: 'message-circle', title: 'Chat with us', sub: 'Send us a message in the app.', onPress: () => router.push('/support/chat') },
    ...(SUPPORT_PHONE
      ? [{ key: 'call', icon: 'phone' as const, title: 'Call us', sub: 'Speak to our team over the phone.', onPress: () => void Linking.openURL(`tel:${SUPPORT_PHONE}`) }]
      : []),
    { key: 'payment', icon: 'alert-triangle', title: 'Report a payment', sub: 'Open the payment and tap Report an issue.', onPress: () => router.push('/transactions') },
    { key: 'history', icon: 'file-text', title: 'Report history', sub: 'Track the issues you have reported.', onPress: () => router.push('/support/tickets'), badge: open },
    { key: 'faqs', icon: 'help-circle', title: 'FAQs', sub: 'Answers to common questions.', onPress: () => router.push('/support/help') },
    { key: 'other', icon: 'edit-3', title: 'Something else', sub: 'Tell us about any other problem.', onPress: () => router.push('/support/create') },
  ];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Get Help" />
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 24 }]}>
        {rows.map((r) => (
          <TouchableOpacity
            key={r.key}
            onPress={r.onPress}
            style={styles.row}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel={r.title}
            testID={`help-${r.key}`}
          >
            <View style={[styles.icon, { backgroundColor: colors.tile }]}>
              <AppIcon name={r.icon} size={18} color={colors.tileInk} />
            </View>
            <View style={styles.body}>
              <Text style={[styles.title, { color: colors.foreground }]}>{r.title}</Text>
              <Text style={[styles.sub, { color: colors.mutedForeground }]}>{r.sub}</Text>
            </View>
            {r.badge ? (
              <View style={[styles.badge, { backgroundColor: colors.primaryFill }]}>
                <Text style={[styles.badgeText, { color: colors.primaryForeground }]}>{r.badge}</Text>
              </View>
            ) : null}
            <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
          </TouchableOpacity>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 8, gap: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 14 },
  icon: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  body: { flex: 1, gap: 2 },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 16 },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  badge: { minWidth: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6 },
  badgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 12 },
});
