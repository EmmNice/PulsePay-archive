import React, { createContext, useContext, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { AppIcon } from '@/components/AppIcon';

/**
 * List primitives for the menu-style screens (Services, Account details, Help, Security, Limits).
 *
 * Two layouts, both flat (no shadows):
 * - Rows inside a <MenuGroup> sit on one rounded card, padded to its edges, with hairlines between
 *   them. Used where a screen groups related links, like Services.
 * - Rows outside a group sit straight on the screen background, the way a settings list does.
 *
 * Rows read whether they are inside a group from context, so a screen only says "group these".
 */

const InGroup = createContext(false);

export function MenuGroup({ children, testID }: { children: React.ReactNode; testID?: string }) {
  const colors = useColors();
  return (
    <View
      style={[styles.group, { backgroundColor: colors.card, borderColor: colors.border }]}
      testID={testID}
    >
      <InGroup.Provider value>{children}</InGroup.Provider>
    </View>
  );
}

export function MenuSectionHeader({ title }: { title: string }) {
  const colors = useColors();
  return <Text style={[styles.header, { color: colors.mutedForeground }]}>{title}</Text>;
}

export type MenuIconStyle = 'tile' | 'subtle';

export function MenuIcon({
  name,
  look = 'tile',
  tone = 'default',
}: {
  name: keyof typeof Feather.glyphMap;
  look?: MenuIconStyle;
  tone?: 'default' | 'destructive';
}) {
  const colors = useColors();
  const destructive = tone === 'destructive';
  // Solid pastel tile with a dark filled glyph, as the reference app draws its menu icons.
  const ground = destructive
    ? `${colors.destructive}1F`
    : look === 'tile'
      ? colors.tile
      : colors.secondary;
  const ink = destructive ? colors.destructive : look === 'tile' ? colors.tileInk : colors.foreground;
  return (
    <View style={[look === 'tile' ? styles.tile : styles.subtle, { backgroundColor: ground }]}>
      <AppIcon name={name} size={look === 'tile' ? 18 : 15} color={ink} />
    </View>
  );
}

export function MenuRow({
  icon,
  iconLook = 'tile',
  label,
  description,
  value,
  onPress,
  right,
  last = false,
  tone = 'default',
  testID,
}: {
  icon?: keyof typeof Feather.glyphMap;
  iconLook?: MenuIconStyle;
  label: string;
  description?: string;
  /** Right-aligned value shown before the arrow, e.g. a tier or a status. */
  value?: string;
  /** Without onPress the row is static (e.g. a toggle row, which passes its control as `right`). */
  onPress?: () => void;
  /** Replaces the arrow, e.g. with a Switch. */
  right?: React.ReactNode;
  last?: boolean;
  tone?: 'default' | 'destructive';
  testID?: string;
}) {
  const colors = useColors();
  const grouped = useContext(InGroup);
  const ink = tone === 'destructive' ? colors.destructive : colors.foreground;
  const Container: React.ComponentType<any> = onPress ? TouchableOpacity : View;
  return (
    <Container
      onPress={onPress}
      activeOpacity={0.6}
      accessibilityRole={onPress ? 'button' : undefined}
      accessibilityLabel={description ? `${label}. ${description}` : label}
      style={[styles.row, grouped && styles.rowGrouped]}
      testID={testID}
    >
      {icon ? <MenuIcon name={icon} look={iconLook} tone={tone} /> : null}
      <View
        style={[
          styles.body,
          !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
        ]}
      >
        <View style={styles.text}>
          <Text style={[styles.label, { color: ink }]} numberOfLines={1}>{label}</Text>
          {description ? (
            <Text style={[styles.description, { color: colors.mutedForeground }]} numberOfLines={2}>
              {description}
            </Text>
          ) : null}
        </View>
        {value ? (
          <Text style={[styles.value, { color: colors.mutedForeground }]} numberOfLines={1}>{value}</Text>
        ) : null}
        {right ??
          (onPress && tone === 'default' ? (
            <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
          ) : null)}
      </View>
    </Container>
  );
}

/**
 * A stacked value-over-label row, as on an account details page: the value is what the customer
 * came to read, so it leads; the label underneath says what it is.
 */
export function InfoRow({
  label,
  value,
  onPress,
  muted = false,
  last = false,
  testID,
}: {
  label: string;
  value: string;
  onPress?: () => void;
  /** A value the customer cannot change here, drawn quieter. */
  muted?: boolean;
  last?: boolean;
  testID?: string;
}) {
  const colors = useColors();
  const Container: React.ComponentType<any> = onPress ? TouchableOpacity : View;
  return (
    <Container
      onPress={onPress}
      activeOpacity={0.6}
      accessibilityRole={onPress ? 'button' : undefined}
      accessibilityLabel={`${label}: ${value}`}
      style={[
        styles.info,
        !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
      ]}
      testID={testID}
    >
      <View style={styles.text}>
        <Text style={[styles.infoValue, { color: muted ? colors.mutedForeground : colors.foreground }]}>
          {value}
        </Text>
        <Text style={[styles.infoLabel, { color: colors.mutedForeground }]}>{label}</Text>
      </View>
      {onPress ? <Feather name="chevron-right" size={18} color={colors.mutedForeground} /> : null}
    </Container>
  );
}

/** A boxed value with a COPY action, for the numbers people read out or paste elsewhere. */
export function CopyField({ label, value, testID }: { label: string; value: string; testID?: string }) {
  const colors = useColors();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await Clipboard.setStringAsync(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  return (
    <TouchableOpacity
      onPress={copy}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={`${label} ${value}. Double tap to copy.`}
      style={[styles.copyField, { backgroundColor: colors.card, borderColor: colors.border }]}
      testID={testID}
    >
      <View style={styles.text}>
        <Text style={[styles.copyLabel, { color: colors.mutedForeground }]}>{label}</Text>
        <Text style={[styles.copyValue, { color: colors.foreground }]} selectable numberOfLines={1}>
          {value}
        </Text>
      </View>
      <View style={styles.copyAction}>
        <Text style={[styles.copyActionText, { color: copied ? colors.primary : colors.foreground }]}>
          {copied ? 'COPIED' : 'COPY'}
        </Text>
        <Feather name={copied ? 'check' : 'copy'} size={14} color={copied ? colors.primary : colors.foreground} />
      </View>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  group: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  header: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 12,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    marginTop: 28,
    marginBottom: 4,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 60 },
  rowGrouped: { paddingLeft: 16, paddingRight: 14 },
  tile: { width: 38, height: 38, borderRadius: 4, alignItems: 'center', justifyContent: 'center' },
  subtle: { width: 28, height: 28, borderRadius: 5, alignItems: 'center', justifyContent: 'center' },
  body: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, alignSelf: 'stretch', paddingVertical: 15 },
  text: { flex: 1, gap: 2 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  description: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 18 },
  value: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, maxWidth: 160 },
  info: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 14 },
  infoValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15.5, lineHeight: 21 },
  infoLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  copyField: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  copyLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  copyValue: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 16, marginTop: 2 },
  copyAction: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  copyActionText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 13, letterSpacing: 0.3 },
});
