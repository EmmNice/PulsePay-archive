import React, { useState } from 'react';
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
  /**
   * A line of guidance under the field, for when the label cannot carry it.
   *
   * Added for the KYC postcode, which needs to explain itself: no Nigerian bank has ever
   * asked a customer for a postcode, so the field looks like a mistake unless it says who
   * wants it and what it is. Previously the only place to put that was inside the label,
   * which produced labels like "Postcode (needed for a card)" — a sentence pretending to
   * be a label, truncating on narrow screens.
   *
   * Hidden while `error` is showing. Two lines of small grey-and-red text under one input
   * is noise, and the error is the more urgent of the two.
   */
  help?: string;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
}

export function FormInput({
  label,
  error,
  help,
  leftIcon,
  rightIcon,
  secureTextEntry,
  style,
  ...props
}: FormInputProps) {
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
        <Text style={[styles.error, { color: colors.destructive }]}>
          {error}
        </Text>
      ) : help ? (
        <Text style={[styles.help, { color: colors.mutedForeground }]}>{help}</Text>
      ) : null}
    </View>
  );
}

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
  /*
   * Same size as the error so the field does not resize when one replaces the other, and
   * a little extra line height because help text is a sentence rather than a fragment.
   */
  help: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 17,
  },
});
