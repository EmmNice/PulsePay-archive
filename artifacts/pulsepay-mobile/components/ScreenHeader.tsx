import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';

export function ScreenHeader({
  title,
  subtitle,
  onBack,
  right,
}: {
  title: string;
  subtitle?: string;
  onBack?: () => void;
  right?: React.ReactNode;
}) {
  const colors = useColors();
  const { headerTopPad } = useScreenLayout();

  const handleBack = () => {
    if (onBack) return onBack();
    if (router.canGoBack()) return router.back();
    router.replace('/(tabs)');
  };

  return (
    <View style={[styles.wrap, { paddingTop: headerTopPad }]}>
      <TouchableOpacity
        onPress={handleBack}
        style={[styles.backBtn, { backgroundColor: colors.card, borderColor: colors.border }]}
        hitSlop={10}
        accessibilityRole="button"
        accessibilityLabel="Go back"
      >
        <Feather name="chevron-left" size={22} color={colors.foreground} />
      </TouchableOpacity>
      <View style={styles.titles}>
        <Text style={[styles.title, { color: colors.foreground }]} numberOfLines={1}>{title}</Text>
        {subtitle ? (
          <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {right ?? <View style={styles.spacer} />}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  backBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  spacer: { width: 40, height: 40 },
  // Centred between the back button and an equal-width slot, so it sits on the screen's midline.
  titles: { flex: 1, alignItems: 'center' },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17, textAlign: 'center' },
  subtitle: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12.5,
    marginTop: 1,
    textAlign: 'center',
  },
});
