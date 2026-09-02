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

  const parsed = Number(amount.replace(/,/g, ''));
  const valid = Number.isFinite(parsed) && parsed > 0;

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
            <FormInput
              label="Amount"
              value={amount}
              onChangeText={setAmount}
              placeholder="0.00"
              keyboardType="decimal-pad"
            />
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
  amount: { fontFamily: 'Outfit_700Bold', fontSize: 28, letterSpacing: -0.5 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, textAlign: 'center' },
  qrPlate: { backgroundColor: '#FFFFFF', padding: 16, borderRadius: 16, marginVertical: 8 },
  footnote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18 },
});
