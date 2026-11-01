import React, { memo, useCallback } from 'react';
import { StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native';
import { amountToWords } from '@workspace/statement-period';

import { useColors } from '@/hooks/useColors';
import { groupAmountInput, parseAmountInput, sanitiseAmountInput } from '@workspace/money-rules';

export interface CurrencyInputProps
  extends Omit<TextInputProps, 'value' | 'onChangeText' | 'keyboardType'> {
  value: string;
  onChangeValue: (clean: string) => void;
  onChangeNumber?: (amount: number | null) => void;
  showWords?: boolean;
  showSymbol?: boolean;
  currency?: 'NGN' | 'USD';
  size?: 'default' | 'hero';
  error?: string;
}

export const CurrencyInput = memo(function CurrencyInput({
  value,
  onChangeValue,
  onChangeNumber,
  showWords = true,
  showSymbol = true,
  currency = 'NGN',
  size = 'default',
  error,
  style,
  placeholder = '0.00',
  testID,
  ...rest
}: CurrencyInputProps) {
  const colors = useColors();

  const handleChange = useCallback(
    (raw: string) => {
      const clean = sanitiseAmountInput(raw);
      onChangeValue(clean);
      onChangeNumber?.(parseAmountInput(clean));
    },
    [onChangeValue, onChangeNumber],
  );

  const words = showWords && currency === 'NGN' ? amountToWords(parseAmountInput(value)) : null;

  const hero = size === 'hero';

  return (
    <View style={styles.root}>
      <View
        style={[
          styles.field,
          hero ? styles.fieldHero : styles.fieldDefault,
          { borderColor: error ? colors.destructive : colors.border, backgroundColor: colors.card },
          style as object,
        ]}
      >
        {showSymbol ? (
          <Text
            style={[
              hero ? styles.symbolHero : styles.symbol,
              { color: value ? colors.foreground : colors.mutedForeground },
            ]}
          >
            {currency === 'USD' ? '$' : '₦'}
          </Text>
        ) : null}
        <TextInput
          {...rest}
          value={groupAmountInput(value)}
          onChangeText={handleChange}
          keyboardType="decimal-pad"
          placeholder={placeholder}
          placeholderTextColor={colors.mutedForeground}
          style={[hero ? styles.inputHero : styles.input, { color: colors.foreground }]}
          testID={testID}
          accessibilityLabel={rest.accessibilityLabel ?? 'Amount'}
          accessibilityValue={words ? { text: words } : undefined}
        />
      </View>

      {}
      {error ? (
        <Text style={[styles.hint, { color: colors.destructive }]} testID={testID ? `${testID}-error` : undefined}>
          {error}
        </Text>
      ) : words ? (
        <Text
          style={[styles.hint, { color: colors.mutedForeground }]}
          numberOfLines={2}
          testID={testID ? `${testID}-words` : undefined}
        >
          {words}
        </Text>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: { gap: 6 },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
  },
  fieldDefault: { paddingHorizontal: 14, height: 54, gap: 8 },
  fieldHero: { paddingHorizontal: 16, height: 68, gap: 10 },
  symbol:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  symbolHero:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 30 },
  input: {
    flex: 1,
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 19,
    padding: 0,
    fontVariant: ['tabular-nums'],
  },
  inputHero: {
    flex: 1,
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 32,
    letterSpacing: 0,
    padding: 0,
    fontVariant: ['tabular-nums'],
  },
  hint: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12.5,
    lineHeight: 17,
    paddingHorizontal: 2,
  },
});
