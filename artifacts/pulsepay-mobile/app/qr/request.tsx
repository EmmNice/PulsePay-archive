import { useState } from 'react';
import { Alert, ScrollView, Share, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import QRCode from 'react-native-qrcode-svg';
import { useColors } from '@/hooks/useColors';
import { api, ApiError } from '@/lib/api';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { CurrencyInput } from '@/components/CurrencyInput';
import { parseAmountInput } from '@/lib/amountInput';
import { formatQrAmount, type QrCodeSummary } from '@/lib/qrCode';

/**
 * Ask for a specific amount — a single-order ("dynamic") QR code.
 *
 * The amount is baked into the payload by 9PSB, so the payer cannot change it.
 * That is the difference from the shopfront code, and it is the reason this is a
 * separate screen rather than an amount field on the main one: a code that
 * demands ₦4,500 is a different object with its own lifetime, not a mode.
 */
export default function QrRequestScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const [amount, setAmount] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [created, setCreated] = useState<QrCodeSummary | null>(null);

  /*
   * ── The amount, parsed by the shared helper ────────────────────────────────
   *
   * What was here: `Number(amount.replace(/,/g, ''))` over a field whose `onChangeText` was
   * the bare `setAmount` — no sanitising of any kind. So the field accepted letters, spaces,
   * a currency symbol and any number of decimal points, and everything it accepted that
   * `Number` could not parse became `NaN`, which turned `valid` false and left the button
   * disabled reading "Create request" with nothing anywhere saying why. A merchant who typed
   * "₦4,500" — the form the app itself prints everywhere else — got a dead button.
   *
   * This is the highest-stakes amount field in the app to get wrong, and it was the only one
   * with no formatter at all: the figure is baked into the QR payload BY 9PSB and the payer
   * cannot change it, so a mistyped digit produces a code that demands the wrong money and
   * cannot be edited afterwards. Only cancelled and re-issued.
   */
  const parsed = parseAmountInput(amount);
  const valid = parsed !== null && parsed > 0;

  const create = useMutation({
    mutationFn: () =>
      api.post<QrCodeSummary>('/api/qr/codes/dynamic', {
        amount: parsed,
        customerName: customerName.trim() || undefined,
      }),
    onSuccess: (row) => {
      setCreated(row);
      queryClient.invalidateQueries({ queryKey: ['qr-merchant'] });
    },
    onError: (e: unknown) =>
      Alert.alert(
        'Could not create that request',
        e instanceof ApiError ? e.message : 'Please try again.',
      ),
  });

  const share = async () => {
    if (!created) return;
    try {
      await Share.share({
        message: `Please pay ${formatQrAmount(created.amount)} on PulsePay:\n${created.codeUrl}`,
      });
    } catch {
      /* dismissed */
    }
  };

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title={created ? 'Show this to your customer' : 'Request an amount'}
        subtitle={created ? undefined : 'Creates a code for one exact amount'}
      />

      <ScrollView
        contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + 32 }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {created ? (
          <View style={[styles.qrCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.amount, { color: colors.foreground }]}>
              {formatQrAmount(created.amount)}
            </Text>
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              This code asks for exactly this amount
            </Text>

            <View style={styles.qrPlate}>
              <QRCode value={created.codeUrl} size={208} backgroundColor="#FFFFFF" color="#101418" />
            </View>

            <Button title="Share" variant="outline" size="sm" onPress={share} style={styles.stretch} />
            <Button
              title="New request"
              variant="ghost"
              size="sm"
              onPress={() => {
                setCreated(null);
                setAmount('');
                setCustomerName('');
              }}
              style={styles.stretch}
            />
          </View>
        ) : (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            {/*
              The shared amount field — see components/CurrencyInput.tsx. Grouping as the
              merchant types, and the spelled-out amount underneath, on the one screen where
              the figure becomes immutable the moment the button is pressed.
            */}
            <View style={styles.field}>
              <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>Amount</Text>
              <CurrencyInput
                value={amount}
                onChangeValue={setAmount}
                placeholder="0.00"
                accessibilityLabel="Amount to request"
                testID="qr-request-amount"
              />
            </View>
            <FormInput
              label="Customer name (optional)"
              value={customerName}
              onChangeText={setCustomerName}
              placeholder="Who is paying?"
              autoCapitalize="words"
            />
            <Button
              title={valid ? `Create request for ${formatQrAmount(parsed)}` : 'Create request'}
              loading={create.isPending}
              disabled={!valid}
              onPress={() => create.mutate()}
            />
            <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
              Your customer scans it and the amount is already filled in, so there is nothing for
              them to type wrong.
            </Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  stretch: { alignSelf: 'stretch' },
  card: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 14,
    overflow: 'hidden',
  },
  qrCard: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 22,
    paddingHorizontal: 18,
    alignItems: 'center',
    gap: 10,
    overflow: 'hidden',
  },
  amount: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 28, letterSpacing: -0.5 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, textAlign: 'center' },
  qrPlate: { backgroundColor: '#FFFFFF', padding: 16, borderRadius: 16, marginVertical: 8 },
  footnote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18 },
  /*
   * `FormInput`'s wrapper and label, reproduced so the amount field sits flush with the
   * customer-name `FormInput` directly beneath it.
   */
  field: { gap: 6 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },
});
