import React from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TouchableOpacity,
  type TouchableOpacityProps,
  View,
} from 'react-native';
import { useColors } from '@/hooks/useColors';

interface ButtonProps extends TouchableOpacityProps {
  title: string;
  variant?: 'primary' | 'secondary' | 'outline' | 'ghost' | 'destructive';
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  icon?: React.ReactNode;
  adaptiveHeight?: boolean;
}

export function Button({
  title,
  variant = 'primary',
  size = 'md',
  loading = false,
  icon,
  adaptiveHeight = false,
  style,
  disabled,
  ...props
}: ButtonProps) {
  const colors = useColors();

  const bgColor =
    variant === 'primary'
      ? colors.primaryFill
      : variant === 'destructive'
        ? colors.destructive
        : variant === 'secondary'
          ? colors.secondary
          : 'transparent';

  const textColor =
    variant === 'primary' || variant === 'destructive'
      ? colors.primaryForeground
      : variant === 'secondary'
        ? colors.secondaryForeground
        : variant === 'outline'
          ? colors.primary
          : colors.foreground;

  const borderColor = variant === 'outline' ? colors.primary : 'transparent';

  const height = size === 'sm' ? 40 : size === 'lg' ? 56 : 48;
  const fontSize = size === 'sm' ? 14 : size === 'lg' ? 17 : 15;

  return (
    <TouchableOpacity
      style={[
        styles.base,
        {
          backgroundColor: bgColor,
          borderColor,
          borderWidth: variant === 'outline' ? 1.5 : 0,
          ...(adaptiveHeight
            ? { minHeight: height, paddingVertical: size === 'sm' ? 10 : 12 }
            : { height }),
          borderRadius: colors.radius,
          opacity: disabled || loading ? 0.6 : 1,
        },
        style,
      ]}
      disabled={disabled || loading}
      activeOpacity={0.8}
      {...props}
    >
      {loading ? (
        <ActivityIndicator color={textColor} size="small" />
      ) : (
        <View style={styles.inner}>
          {icon && <View style={styles.icon}>{icon}</View>}
          <Text
            style={[styles.label, adaptiveHeight && styles.adaptiveLabel, { color: textColor, fontSize }]}
            numberOfLines={adaptiveHeight ? undefined : 1}
          >
            {title}
          </Text>
        </View>
      )}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  base: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  inner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  icon: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    letterSpacing: 0.1,
  },
  adaptiveLabel: {
    flexShrink: 1,
    textAlign: 'center',
  },
});
