import React from 'react';
import { ActivityIndicator, FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { ScreenHeader } from '@/components/ScreenHeader';
import { AssistMark } from '@/components/brand/AssistMark';
import { api } from '@/lib/api';
import type { LiveChatSession } from '@/lib/liveChat';
import type { SupportTicket } from '@/lib/supportLogic';

interface Item {
  key: string;
  initial: string | null;
  title: string;
  by: string;
  at: string;
  unread: boolean;
  open: () => void;
}

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  if (s < 7 * 86_400) return `${Math.round(s / 86_400)}d ago`;
  return `${Math.round(s / (7 * 86_400))}w ago`;
}

/** Messages, as on Kuda: every chat and report, newest first, and a button to start a new chat. */
export default function SupportMessagesScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();

  const chatsQ = useQuery({
    queryKey: ['support', 'chat-sessions'],
    queryFn: () => api.get<{ sessions: LiveChatSession[] }>('/api/support/chat/sessions'),
    retry: 1,
  });
  const ticketsQ = useQuery({
    queryKey: ['support', 'tickets'],
    queryFn: () => api.get<{ tickets: SupportTicket[] }>('/api/support/tickets'),
    retry: 1,
  });

  const items: Item[] = [
    ...(chatsQ.data?.sessions ?? []).map((s) => ({
      key: `chat-${s.id}`,
      initial: s.agentName ? s.agentName.charAt(0).toUpperCase() : null,
      title: s.preview || s.title || 'Support chat',
      by: s.agentName || 'PulsePay Support',
      at: s.updatedAt,
      unread: s.status === 'HUMAN_ACTIVE' || s.status === 'ESCALATION_PENDING',
      open: () => router.push({ pathname: '/support/chat', params: { session: String(s.id) } }),
    })),
    ...(ticketsQ.data?.tickets ?? []).map((t) => ({
      key: `ticket-${t.reference}`,
      initial: 'R',
      title: t.subject || t.issueLabel,
      by: `Report ${t.reference} · ${t.statusLabel}`,
      at: t.updatedAt,
      unread: false,
      open: () => router.push({ pathname: '/support/[reference]', params: { reference: t.reference } }),
    })),
  ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  const loading = (chatsQ.isLoading || ticketsQ.isLoading) && items.length === 0;

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Messages" />
      {loading ? (
        <ActivityIndicator style={{ marginTop: 40 }} color={colors.primary} />
      ) : (
        <FlatList
          data={items}
          keyExtractor={(i) => i.key}
          contentContainerStyle={{ paddingBottom: bottomPad + 96 }}
          ListEmptyComponent={
            <Text style={[styles.empty, { color: colors.mutedForeground }]}>No messages yet. Start a chat and we will help.</Text>
          }
          renderItem={({ item }) => (
            <TouchableOpacity style={[styles.row, { borderBottomColor: colors.border }]} onPress={item.open} accessibilityRole="button">
              <View style={[styles.avatar, { backgroundColor: colors.primaryFill }]}>
                {item.initial ? (
                  <Text style={[styles.avatarText, { color: colors.primaryForeground }]}>{item.initial}</Text>
                ) : (
                  <AssistMark size={16} color={colors.primaryForeground} strokeWidth={2} />
                )}
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={[styles.title, { color: colors.foreground }]} numberOfLines={1}>{item.title}</Text>
                <Text style={[styles.meta, { color: colors.mutedForeground }]} numberOfLines={1}>{item.by} · {ago(item.at)}</Text>
              </View>
              {item.unread ? <View style={[styles.dot, { backgroundColor: colors.destructive }]} /> : (
                <Feather name="chevron-right" size={18} color={colors.primary} />
              )}
            </TouchableOpacity>
          )}
        />
      )}
      <TouchableOpacity
        style={[styles.fab, { backgroundColor: colors.primaryFill, bottom: bottomPad + 24 }]}
        onPress={() => router.push({ pathname: '/support/chat', params: { new: '1' } })}
        accessibilityRole="button"
        accessibilityLabel="Start a new chat"
        testID="messages-new-chat"
      >
        <Feather name="edit-2" size={22} color={colors.primaryForeground} />
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 20, paddingVertical: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  avatar: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15.5 },
  meta: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, marginTop: 2 },
  dot: { width: 9, height: 9, borderRadius: 5 },
  empty: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', padding: 40 },
  fab: { position: 'absolute', right: 20, width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center', elevation: 4 },
});
