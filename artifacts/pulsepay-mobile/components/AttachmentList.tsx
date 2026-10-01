import React from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { formatFileSize } from '@/lib/supportAttachments';

export interface AttachmentRow {
  key: string;
  name: string;
  sizeBytes?: number | null;
  isPdf?: boolean;
}

/** The files on a report, with an add button. Tapping a saved file opens it; a pending one can be removed. */
export function AttachmentList({
  items,
  onAdd,
  onOpen,
  onRemove,
  canAdd,
  busyKey,
  addLabel = 'Attach a photo',
}: {
  items: AttachmentRow[];
  onAdd?: () => void;
  onOpen?: (key: string) => void;
  onRemove?: (key: string) => void;
  canAdd: boolean;
  busyKey?: string | null;
  addLabel?: string;
}) {
  const colors = useColors();
  return (
    <View style={styles.wrap} testID="report-attachments">
      {items.map((item) => (
        <View
          key={item.key}
          style={[styles.row, { borderColor: colors.border, backgroundColor: colors.card }]}
        >
          <Feather name={item.isPdf ? 'file-text' : 'image'} size={16} color={colors.mutedForeground} />
          <TouchableOpacity
            style={styles.name}
            disabled={!onOpen}
            onPress={() => onOpen?.(item.key)}
            accessibilityRole={onOpen ? 'button' : undefined}
            accessibilityLabel={onOpen ? `Open ${item.name}` : item.name}
          >
            <Text style={[styles.nameText, { color: onOpen ? colors.primary : colors.foreground }]} numberOfLines={1}>
              {item.name}
            </Text>
            {item.sizeBytes ? (
              <Text style={[styles.size, { color: colors.mutedForeground }]}>{formatFileSize(item.sizeBytes)}</Text>
            ) : null}
          </TouchableOpacity>
          {busyKey === item.key ? <ActivityIndicator size="small" color={colors.primary} /> : null}
          {onRemove ? (
            <TouchableOpacity onPress={() => onRemove(item.key)} hitSlop={8} accessibilityLabel={`Remove ${item.name}`}>
              <Feather name="x" size={16} color={colors.mutedForeground} />
            </TouchableOpacity>
          ) : null}
        </View>
      ))}
      {canAdd && onAdd ? (
        <TouchableOpacity
          onPress={onAdd}
          style={[styles.add, { borderColor: colors.border }]}
          accessibilityRole="button"
          testID="button-add-attachment"
        >
          <Feather name="paperclip" size={15} color={colors.primary} />
          <Text style={[styles.addText, { color: colors.primary }]}>{addLabel}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 8 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  name: { flex: 1, gap: 2 },
  nameText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  size: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  add: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderRadius: 12,
    paddingVertical: 11,
  },
  addText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
});
