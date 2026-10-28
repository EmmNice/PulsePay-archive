import React, { useEffect, useRef, useState } from 'react';
import {
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
}

export function SelectField({
  label,
  placeholder = 'Select',
  value,
  options,
  onChange,
  error,
  disabled,
}: {
  label?: string;
  placeholder?: string;
  value?: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  error?: string;
  disabled?: boolean;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const selected = options.find((o) => o.value === value);
  const listRef = useRef<FlatList<SelectOption>>(null);
  const selectedIndex = options.findIndex((o) => o.value === value);

  // Open on the current choice, not the top of a long list (24 hours, 37 states, 28 days).
  useEffect(() => {
    if (!open || selectedIndex <= 0) return;
    const timer = setTimeout(() => {
      listRef.current?.scrollToIndex({ index: selectedIndex, viewPosition: 0.4, animated: false });
    }, 50);
    return () => clearTimeout(timer);
  }, [open, selectedIndex]);

  return (
    <View style={styles.wrapper}>
      {label ? (
        <Text style={[styles.label, { color: colors.mutedForeground }]}>
          {label}
        </Text>
      ) : null}

      <TouchableOpacity
        onPress={() => !disabled && setOpen(true)}
        activeOpacity={0.7}
        style={[
          styles.field,
          {
            backgroundColor: colors.card,
            borderColor: error ? colors.destructive : colors.border,
            borderRadius: colors.radius,
            opacity: disabled ? 0.6 : 1,
          },
        ]}
        accessibilityRole="button"
        accessibilityLabel={label ?? placeholder}
      >
        <Text
          style={[
            styles.fieldText,
            { color: selected ? colors.foreground : colors.mutedForeground },
          ]}
          numberOfLines={1}
        >
          {selected?.label ?? placeholder}
        </Text>
        <Feather name="chevron-down" size={18} color={colors.mutedForeground} />
      </TouchableOpacity>

      {error ? (
        <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text>
      ) : null}

      <Modal
        visible={open}
        transparent
        animationType="slide"
        onRequestClose={() => setOpen(false)}
      >
        {}
        <Pressable style={styles.scrim} onPress={() => setOpen(false)} />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.background,
              paddingBottom: insets.bottom + 12,
              borderColor: colors.border,
            },
          ]}
        >
          <View style={styles.sheetHeader}>
            <Text style={[styles.sheetTitle, { color: colors.foreground }]}>
              {label ?? placeholder}
            </Text>
            <TouchableOpacity onPress={() => setOpen(false)} hitSlop={10}>
              <Feather name="x" size={20} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          <FlatList
            ref={listRef}
            data={options}
            onScrollToIndexFailed={(info) =>
              listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false })
            }
            keyExtractor={(o) => o.value}
            style={styles.list}
            renderItem={({ item }) => {
              const active = item.value === value;
              return (
                <TouchableOpacity
                  style={[
                    styles.option,
                    { borderBottomColor: colors.border },
                    active && { backgroundColor: `${colors.primary}10` },
                  ]}
                  onPress={() => {
                    onChange(item.value);
                    setOpen(false);
                  }}
                >
                  <View style={styles.optionBody}>
                    <Text
                      style={[styles.optionLabel, { color: colors.foreground }]}
                    >
                      {item.label}
                    </Text>
                    {item.hint ? (
                      <Text
                        style={[
                          styles.optionHint,
                          { color: colors.mutedForeground },
                        ]}
                      >
                        {item.hint}
                      </Text>
                    ) : null}
                  </View>
                  {active ? (
                    <Feather name="check" size={18} color={colors.primary} />
                  ) : null}
                </TouchableOpacity>
              );
            }}
          />
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: { gap: 6 },
  label: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
    letterSpacing: 0.2,
  },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1.5,
    height: 50,
    paddingHorizontal: 14,
    gap: 8,
  },
  fieldText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, flex: 1 },
  error: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: {
    maxHeight: '70%',
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 6,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 14,
  },
  sheetTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16 },
  list: { paddingHorizontal: 8 },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    gap: 10,
  },
  optionBody: { flex: 1, gap: 2 },
  optionLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  optionHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
});
