import React, { forwardRef, useState } from 'react';
import {
  StyleSheet,
  Text,
  TextInput,
  type TextInputProps,
  TouchableOpacity,
  View,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';

interface FormInputProps extends TextInputProps {
  label?: string;
  error?: string;
  help?: string;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
}

/** Forwards its ref to the TextInput, so a form can move focus to the next field. */
export const FormInput = forwardRef<TextInput, FormInputProps>(function FormInput(
  { label, error, help, leftIcon, rightIcon, secureTextEntry, style, ...props },
  ref,
) {
  const colors = useColors();
  const [secure, setSecure] = useState(secureTextEntry ?? false);
  const [focused, setFocused] = useState(false);

  const borderColor = error
    ? colors.destructive
    : focused
      ? colors.primary
      : colors.border;

  return (
    <View style={styles.wrapper}>
      {label && (
        <Text style={[styles.label, { color: colors.mutedForeground }]}>
          {label}
        </Text>
      )}
      <View
        style={[
          styles.inputRow,
          {
            borderColor,
            backgroundColor: colors.card,
            borderRadius: colors.radius,
          },
        ]}
      >
        {leftIcon && <View style={styles.leftIcon}>{leftIcon}</View>}
        <TextInput
          ref={ref}
          accessibilityLabel={label}
          accessibilityHint={error || help}
          style={[
            styles.input,
            { color: colors.foreground, flex: 1 },
            style,
          ]}
          placeholderTextColor={colors.mutedForeground}
          secureTextEntry={secure}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          autoCapitalize="none"
          {...props}
        />
        {secureTextEntry && (
          <TouchableOpacity
            onPress={() => setSecure((s) => !s)}
            style={styles.rightIcon}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={secure ? 'Show password' : 'Hide password'}
          >
            <Feather
              name={secure ? 'eye' : 'eye-off'}
              size={18}
              color={colors.mutedForeground}
            />
          </TouchableOpacity>
        )}
        {!secureTextEntry && rightIcon && (
          <View style={styles.rightIcon}>{rightIcon}</View>
        )}
      </View>
      {error ? (
        <Text style={[styles.error, { color: colors.destructive }]} accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : help ? (
        <Text style={[styles.help, { color: colors.mutedForeground }]}>{help}</Text>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  wrapper: {
    gap: 6,
  },
  label: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
    letterSpacing: 0.2,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1.5,
    height: 50,
    paddingHorizontal: 14,
  },
  input: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 15,
  },
  leftIcon: {
    marginRight: 10,
  },
  rightIcon: {
    marginLeft: 10,
  },
  error: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
  },
  help: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 17,
  },
});
