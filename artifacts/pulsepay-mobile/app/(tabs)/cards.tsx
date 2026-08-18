import React from 'react';
import {
  ActivityIndicator,
  FlatList,
  RefreshControl,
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
import { api } from '@/lib/api';
import { CardItem } from '@/components/CardItem';
import type { Card } from '@/lib/types';

export default function CardsScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();

  const { data, isLoading, refetch } = useQuery({
    queryKey: ['cards'],
    queryFn: () => api.get<Card[]>('/api/cards'),
    retry: 1,
  });

  const cards = data ?? [];

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <FlatList
        data={cards}
        keyExtractor={(c) => String(c.id)}
        renderItem={({ item }) => (
          <CardItem
            card={item}
            onPress={() =>
              // Pass cardId (external UUID) — used for API subroutes
              router.push({ pathname: '/card-detail', params: { cardId: item.cardId } })
            }
          />
        )}
        ListHeaderComponent={
          <View style={[styles.header, { paddingTop: topPad + 20 }]}>
            <View>
              <Text style={[styles.heading, { color: colors.foreground }]}>Virtual Cards</Text>
              <Text style={[styles.sub, { color: colors.mutedForeground }]}>
                Spend online securely
              </Text>
            </View>
            <TouchableOpacity
              style={[styles.addBtn, { backgroundColor: colors.primary, borderRadius: 12 }]}
              onPress={() => router.push('/create-card')}
            >
              <Feather name="plus" size={20} color="#fff" />
            </TouchableOpacity>
          </View>
        }
        ListEmptyComponent={
          isLoading ? (
            <ActivityIndicator style={styles.loader} color={colors.primary} />
          ) : (
            <View style={styles.empty}>
              <Feather name="credit-card" size={48} color={colors.mutedForeground} />
              <Text style={[styles.emptyTitle, { color: colors.foreground }]}>No cards yet</Text>
              <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
                Create a virtual card to shop online
              </Text>
              <TouchableOpacity
                style={[styles.createBtn, { backgroundColor: colors.primary, borderRadius: colors.radius }]}
                onPress={() => router.push('/create-card')}
              >
                <Text style={styles.createBtnText}>Create Card</Text>
              </TouchableOpacity>
            </View>
          )
        }
        ItemSeparatorComponent={() => <View style={{ height: 12 }} />}
        // The clearance belongs to the list's content, not to a sibling view. As
        // a sibling it shortened the list instead of padding it, so the last card
        // stayed underneath the absolutely-positioned tab bar.
        contentContainerStyle={[styles.list, { paddingBottom: tabBarClearance }]}
        refreshControl={
          <RefreshControl refreshing={false} onRefresh={refetch} tintColor={colors.primary} />
        }
        showsVerticalScrollIndicator={false}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 20, paddingBottom: 20 },
  heading: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14 },
  addBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  list: { paddingHorizontal: 20 },
  loader: { marginTop: 40 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 60, paddingHorizontal: 32 },
  emptyTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 18 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center' },
  createBtn: { marginTop: 8, paddingHorizontal: 24, paddingVertical: 12 },
  createBtnText: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, color: '#fff' },
});
