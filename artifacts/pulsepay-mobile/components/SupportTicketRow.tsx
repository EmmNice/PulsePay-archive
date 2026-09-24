import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { formatDate } from '@/lib/api';
import { ticketStatusTone, type SupportTicket } from '@/lib/supportLogic';

export function SupportTicketRow({
  ticket,
  onPress,
}: {
  ticket: SupportTicket;
  onPress: (reference: string) => void;
}) {
  const colors = useColors();
  const tone = ticketStatusTone(ticket.status);
  const hue =
    tone === 'success' ? colors.success : tone === 'warning' ? colors.warning : colors.primary;

  return (
    <TouchableOpacity
      style={styles.row}
      onPress={() => onPress(ticket.reference)}
      accessibilityRole="button"
      testID={`support-feedback-${ticket.reference}`}
    >
      <View style={{ flex: 1, gap: 5 }}>
        <View style={styles.top}>
          <Text style={[styles.ref, { color: colors.mutedForeground }]} numberOfLines={1}>
            {ticket.reference}
          </Text>
          <View
            style={[styles.badge, { backgroundColor: `${hue}1F`, borderColor: `${hue}47` }]}
            testID={`support-status-${ticket.reference}`}
          >
            <Text style={[styles.badgeText, { color: hue }]} numberOfLines={1}>
              {ticket.statusLabel}
            </Text>
          </View>
        </View>
        <Text style={[styles.subject, { color: colors.foreground }]} numberOfLines={2}>
          {ticket.subject}
        </Text>
        <Text style={[styles.meta, { color: colors.mutedForeground }]} numberOfLines={1}>
          Updated {formatDate(ticket.updatedAt)}
        </Text>
      </View>
      <Feather name="chevron-right" size={17} color={colors.mutedForeground} />
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 14 },
  top: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  ref: { fontSize: 12, fontWeight: '600', letterSpacing: 0.2, flexShrink: 1 },
  badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  badgeText: { fontSize: 11, fontWeight: '700' },
  subject: { fontSize: 15, fontWeight: '600', lineHeight: 20 },
  meta: { fontSize: 12 },
});
