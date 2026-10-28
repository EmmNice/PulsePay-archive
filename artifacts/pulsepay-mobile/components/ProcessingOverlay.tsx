import React from 'react';
import { ActivityIndicator, Modal, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';

export function ProcessingOverlay({
  visible,
  summary,
  title = 'Authorising your payment',
}: {
  visible: boolean;
  summary?: string;
  title?: string;
}) {
  const colors = useColors();

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={() => {}}
      statusBarTranslucent
      accessibilityViewIsModal
    >
      <View style={[styles.backdrop, { backgroundColor: `${colors.background}F2` }]}>
        <View
          style={[
            styles.card,
            { backgroundColor: colors.card, borderColor: colors.border },
          ]}
          accessibilityLiveRegion="assertive"
          accessibilityLabel={`${title}. ${summary ?? ''} Please wait.`}
          testID="processing-overlay"
        >
          <View style={[styles.markRing, { borderColor: `${colors.primary}33` }]}>
            <View style={[styles.mark, { backgroundColor: `${colors.primary}1A` }]}>
              <ActivityIndicator size="large" color={colors.primary} />
            </View>
          </View>

          <Text style={[styles.title, { color: colors.foreground }]} testID="processing-title">
            {title}
          </Text>

          {summary ? (
            <Text style={[styles.summary, { color: colors.mutedForeground }]}>{summary}</Text>
          ) : null}

          {}
          <View style={[styles.hold, { backgroundColor: colors.muted, borderColor: colors.border }]}>
            <Feather name="shield" size={13} color={colors.mutedForeground} />
            <Text style={[styles.holdText, { color: colors.mutedForeground }]}>
              This continues even if you leave this screen.
            </Text>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 28 },
  card: {
    width: '100%',
    maxWidth: 340,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 30,
    paddingHorizontal: 24,
    alignItems: 'center',
    gap: 14,
  },
  markRing: {
    width: 84,
    height: 84,
    borderRadius: 42,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 2,
  },
  mark: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 18,
    textAlign: 'center',
  },
  summary: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13.5,
    lineHeight: 19,
    textAlign: 'center',
  },
  hold: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    marginTop: 4,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  holdText: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12,
    flexShrink: 1,
  },
});
