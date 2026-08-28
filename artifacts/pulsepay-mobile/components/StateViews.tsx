import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';

/**
 * The three states every data-backed screen has, in one place.
 *
 * Screens were each inventing their own: a bare `ActivityIndicator` here, a grey
 * rectangle there, and in several places no error branch at all — a failed query
 * rendered as a permanently empty screen, which reads as "you have nothing"
 * rather than "we could not load this". Those are opposite messages, and getting
 * them confused on a balance or a transaction list is not a cosmetic problem.
 */

export function LoadingState({ label }: { label?: string }) {
  const colors = useColors();
  return (
    <View style={styles.centred}>
      <ActivityIndicator color={colors.primary} />
      {label ? (
        <Text style={[styles.body, { color: colors.mutedForeground }]}>
          {label}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * A skeleton block, for when the shape of the content is known in advance.
 *
 * Preferred over a spinner for lists and cards: it keeps the layout from jumping
 * when the data lands, which is what makes a screen feel slow even when it isn't.
 */
export function Skeleton({
  height = 72,
  style,
}: {
  height?: number;
  style?: object;
}) {
  const colors = useColors();
  return (
    <View
      style={[
        { height, backgroundColor: colors.muted, borderRadius: colors.radius },
        style,
      ]}
    />
  );
}

export function ErrorState({
  message,
  onRetry,
  retryLabel = 'Try again',
}: {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}) {
  const colors = useColors();
  return (
    <View style={styles.centred}>
      <View
        style={[styles.iconCircle, { backgroundColor: `${colors.destructive}14` }]}
      >
        <Feather name="alert-circle" size={22} color={colors.destructive} />
      </View>
      <Text style={[styles.title, { color: colors.foreground }]}>
        Something went wrong
      </Text>
      <Text style={[styles.body, { color: colors.mutedForeground }]}>
        {message}
      </Text>
      {onRetry ? (
        <Button
          title={retryLabel}
          variant="outline"
          size="sm"
          onPress={onRetry}
          style={styles.action}
        />
      ) : null}
    </View>
  );
}

export function EmptyState({
  icon = 'inbox',
  title,
  message,
  actionLabel,
  onAction,
}: {
  icon?: keyof typeof Feather.glyphMap;
  title: string;
  message?: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  const colors = useColors();
  return (
    <View style={styles.centred}>
      <View style={[styles.iconCircle, { backgroundColor: colors.muted }]}>
        <Feather name={icon} size={22} color={colors.mutedForeground} />
      </View>
      <Text style={[styles.title, { color: colors.foreground }]}>{title}</Text>
      {message ? (
        <Text style={[styles.body, { color: colors.mutedForeground }]}>
          {message}
        </Text>
      ) : null}
      {actionLabel && onAction ? (
        <Button
          title={actionLabel}
          variant="outline"
          size="sm"
          onPress={onAction}
          style={styles.action}
        />
      ) : null}
    </View>
  );
}

/**
 * An inline notice. `tone` maps to the semantic tokens rather than raw colours so
 * it stays correct in dark mode.
 */
export function Banner({
  tone = 'info',
  title,
  message,
  children,
}: {
  tone?: 'info' | 'success' | 'warning' | 'error';
  title?: string;
  message?: string;
  children?: React.ReactNode;
}) {
  const colors = useColors();
  const accent =
    tone === 'success'
      ? colors.success
      : tone === 'warning'
        ? colors.warning
        : tone === 'error'
          ? colors.destructive
          : colors.primary;
  const icon: keyof typeof Feather.glyphMap =
    tone === 'success'
      ? 'check-circle'
      : tone === 'warning'
        ? 'alert-triangle'
        : tone === 'error'
          ? 'alert-circle'
          : 'info';

  return (
    <View
      style={[
        styles.banner,
        {
          backgroundColor: `${accent}12`,
          borderColor: `${accent}40`,
          borderRadius: colors.radius,
        },
      ]}
    >
      <Feather name={icon} size={16} color={accent} style={styles.bannerIcon} />
      <View style={styles.bannerBody}>
        {title ? (
          <Text style={[styles.bannerTitle, { color: colors.foreground }]}>
            {title}
          </Text>
        ) : null}
        {message ? (
          <Text style={[styles.bannerText, { color: colors.mutedForeground }]}>
            {message}
          </Text>
        ) : null}
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  centred: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 36,
    paddingHorizontal: 24,
    gap: 10,
  },
  iconCircle: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: { fontFamily: 'Outfit_600SemiBold', fontSize: 16, textAlign: 'center' },
  body: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
  },
  action: { marginTop: 6, minWidth: 140 },
  banner: {
    flexDirection: 'row',
    gap: 10,
    padding: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  bannerIcon: { marginTop: 1 },
  bannerBody: { flex: 1, gap: 3 },
  bannerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 13.5 },
  bannerText: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12.5,
    lineHeight: 18,
  },
});
