import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { api } from '@/lib/api';

export type VerifyState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'found'; name: string; detail?: string }
  | { kind: 'not_found' }
  | { kind: 'unavailable' };

const MIN_DIGITS = 10;
const DEBOUNCE_MS = 650;

export function CustomerVerifyBar({
  label,
  placeholder,
  value,
  onChangeText,
  kind,
  productKey,
  itemId,
  onVerified,
  onStateChange,
  leftIcon,
  identifier = 'digits',
  noun,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChangeText: (text: string) => void;
  kind: 'electricity' | 'cable' | 'broadband';
  productKey: string | null;
  identifier?: 'digits' | 'alphanumeric';
  itemId?: string;
  onVerified?: (name: string | null) => void;
  onStateChange?: (state: VerifyState['kind']) => void;
  noun?: string;
  leftIcon?: keyof typeof Feather.glyphMap;
}) {
  const colors = useColors();
  const [state, setState] = useState<VerifyState>({ kind: 'idle' });

  const applyState = (next: VerifyState) => {
    setState(next);
    onStateChange?.(next.kind);
  };

  const token = useRef(0);
  const digits =
    identifier === 'alphanumeric'
      ? value.replace(/[^A-Za-z0-9]/g, '').toUpperCase()
      : value.replace(/\D/g, '');

  useEffect(() => {
    const current = ++token.current;

    if (digits.length < MIN_DIGITS || !productKey) {
      applyState({ kind: 'idle' });
      onVerified?.(null);
      return;
    }

    applyState({ kind: 'checking' });
    onVerified?.(null);

    const timer = setTimeout(async () => {
      try {
        const result = await api.post<{
          status: 'ok' | 'not_found' | 'unsupported' | 'unavailable';
          customerName?: string;
          detail?: string;
        }>('/api/bills/verify-customer', { kind, productKey, customerId: digits, itemId });

        if (token.current !== current) return;

        if (result.status === 'ok' && result.customerName) {
          applyState({ kind: 'found', name: result.customerName, detail: result.detail });
          onVerified?.(result.customerName);
          return;
        }
        if (result.status === 'not_found') {
          applyState({ kind: 'not_found' });
          onVerified?.(null);
          return;
        }
        applyState({ kind: 'unavailable' });
        onVerified?.(null);
      } catch {
        if (token.current !== current) return;
        applyState({ kind: 'unavailable' });
        onVerified?.(null);
      }
    }, DEBOUNCE_MS);

    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [digits, productKey, itemId, kind]);

  return (
    <View style={{ gap: 6 }}>
      <Text style={[styles.label, { color: colors.mutedForeground }]}>{label}</Text>

      <View style={[styles.bar, { backgroundColor: colors.card, borderColor: colors.border }]}>
        {leftIcon ? <Feather name={leftIcon} size={17} color={colors.mutedForeground} /> : null}
        <TextInput
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={colors.mutedForeground}
          keyboardType={identifier === 'alphanumeric' ? 'default' : 'number-pad'}
          autoCapitalize={identifier === 'alphanumeric' ? 'characters' : 'none'}
          autoCorrect={false}
          style={[styles.input, { color: colors.foreground }]}
          maxLength={20}
          accessibilityLabel={label}
          testID="verify-input"
        />
        {state.kind === 'checking' ? (
          <ActivityIndicator size="small" color={colors.mutedForeground} />
        ) : state.kind === 'found' ? (
          <Feather name="check-circle" size={18} color={colors.success} />
        ) : state.kind === 'not_found' ? (
          <Feather name="alert-circle" size={18} color={colors.warning} />
        ) : value.length > 0 ? (
          <Pressable
            onPress={() => onChangeText('')}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Clear"
          >
            <Feather name="x" size={17} color={colors.mutedForeground} />
          </Pressable>
        ) : null}
      </View>

      {}
      {state.kind === 'found' ? (
        <View
          style={[styles.result, { backgroundColor: colors.success, borderColor: colors.success }]}
          testID="verify-found"
        >
          <Feather name="check-circle" size={16} color={colors.successForeground} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.verifiedLabel, { color: colors.successForeground }]} numberOfLines={1}>
              Verified
            </Text>
            <Text style={[styles.name, { color: colors.successForeground }]} numberOfLines={1}>
              {state.name}
            </Text>
            {state.detail ? (
              <Text
                style={[styles.detail, { color: colors.successForeground, opacity: 0.85 }]}
                numberOfLines={1}
              >
                {state.detail}
              </Text>
            ) : null}
          </View>
        </View>
      ) : state.kind === 'not_found' ? (
        <View
          style={[styles.result, { backgroundColor: `${colors.warning}12`, borderColor: `${colors.warning}3D` }]}
          testID="verify-not-found"
        >
          <Feather name="alert-triangle" size={15} color={colors.warning} />
          <Text style={[styles.warn, { color: colors.foreground }]}>
            We could not find this {noun ?? (kind === 'cable' ? 'smartcard' : 'meter')} number. Check
            it before paying — money sent to the wrong one cannot be recovered.
          </Text>
        </View>
      ) : null}
      {}
    </View>
  );
}

const styles = StyleSheet.create({
  label: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    paddingHorizontal: 14,
    height: 58,
  },
  input: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 16, letterSpacing: 0.4, padding: 0 },
  result: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  verifiedLabel: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10.5, letterSpacing: 0.8, textTransform: 'uppercase', opacity: 0.9 },
  name: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15.5 },
  detail: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 1 },
  warn: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, lineHeight: 18 },
});
