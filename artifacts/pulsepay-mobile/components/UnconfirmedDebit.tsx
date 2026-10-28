import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import { INDETERMINATE_DEBIT_MESSAGE } from '@/lib/errors';

export function UnconfirmedDebit({
  what,
}: {
  what?: string;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[
        styles.content,
        { paddingTop: insets.top + 56, paddingBottom: Math.max(insets.bottom, 12) + 16 },
      ]}
      showsVerticalScrollIndicator={false}
    >
      <View style={[styles.icon, { backgroundColor: `${colors.warning}18` }]}>
        {}
        <Feather name="clock" size={44} color={colors.warning} />
      </View>

      <Text style={[styles.title, { color: colors.foreground }]} testID="text-unconfirmed-title">
        Payment in progress
      </Text>

      {what ? (
        <Text style={[styles.what, { color: colors.foreground }]} numberOfLines={2}>
          {what}
        </Text>
      ) : null}

      <Text style={[styles.body, { color: colors.mutedForeground }]}>
        {INDETERMINATE_DEBIT_MESSAGE}
      </Text>

      <Button
        title="View my transactions"
        onPress={() => router.replace('/transactions')}
        style={styles.cta}
        testID="button-unconfirmed-transactions"
      />

      <TouchableOpacity onPress={() => router.replace('/(tabs)')} style={styles.secondary}>
        <Text style={[styles.secondaryText, { color: colors.mutedForeground }]}>Back to home</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { flexGrow: 1, alignItems: 'center', paddingHorizontal: 28, gap: 12 },
  icon: { width: 76, height: 76, borderRadius: 24, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 23, letterSpacing: 0, textAlign: 'center' },
  what: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, textAlign: 'center' },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 21, textAlign: 'center' },
  cta: { marginTop: 18, width: '100%' },
  secondary: { paddingVertical: 14 },
  secondaryText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});
