import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { api, ApiError } from '@/lib/api';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { interpretDecode, isLikelyPaymentQr, type QrDecodeResult } from '@/lib/qrCode';

/**
 * Scan a payment QR code.
 *
 * ── WHAT THIS CAN AND CANNOT DO, AND WHY ──────────────────────────────────────
 * 9PSB's WAAS integration exposes six QR endpoints and every one of them creates
 * or describes a code. None of them PAY one. So a third-party merchant's NIBSS
 * code can be read and identified here, but PulsePay cannot settle it — and this
 * screen says exactly that rather than offering a Pay button that fails.
 *
 * A code we issued ourselves is different: both sides are PulsePay wallets, so it
 * settles on our own internal rails. That is the `canPay` branch.
 *
 * Being straight about the limit matters more than it looks. If we told the
 * customer the code was invalid, they would go and argue with a merchant whose
 * code is perfectly fine.
 */
export default function QrScanScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [permission, requestPermission] = useCameraPermissions();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<QrDecodeResult | null>(null);
  const [localError, setLocalError] = useState('');

  /*
   * A camera fires the scan callback continuously while a code is in frame — many
   * times a second. Without this latch each frame would start its own decode
   * request, which would burn the account-lookup rate limit on a single scan and
   * race several responses into the same state.
   */
  const handled = useRef(false);

  const onScanned = useCallback(
    async ({ data }: { data: string }) => {
      if (handled.current || busy) return;

      if (!isLikelyPaymentQr(data)) {
        /*
         * Not latched: a wifi sticker or a poster URL in frame should not lock the
         * scanner. The customer just needs to move the camera.
         */
        setLocalError('That is not a payment code. Point the camera at a QR code for payments.');
        return;
      }

      handled.current = true;
      setLocalError('');
      setBusy(true);
      try {
        const decoded = await api.post<QrDecodeResult>('/api/qr/decode', { codeUrl: data });
        setResult(decoded);
      } catch (e) {
        setLocalError(e instanceof ApiError ? e.message : 'Could not read that code.');
        handled.current = false;
      } finally {
        setBusy(false);
      }
    },
    [busy],
  );

  const reset = () => {
    handled.current = false;
    setResult(null);
    setLocalError('');
  };

  const interpreted = result ? interpretDecode(result) : null;

  if (!permission) {
    return (
      <View style={[styles.screen, styles.centre, { backgroundColor: colors.background }]}>
        <ActivityIndicator color={colors.primary} />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={[styles.screen, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Scan to pay" />
        <View style={styles.permissionWrap}>
          <View style={[styles.tile, { backgroundColor: colors.secondary }]}>
            <Feather name="camera-off" size={20} color={colors.accentForeground} />
          </View>
          <Text style={[styles.title, { color: colors.foreground }]}>Camera access needed</Text>
          <Text style={[styles.body, { color: colors.mutedForeground }]}>
            PulsePay uses your camera only to read payment codes. Nothing is recorded or uploaded.
          </Text>
          <Button title="Allow camera" size="sm" onPress={() => requestPermission()} />
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Scan to pay" />

      {result && interpreted ? (
        <View style={styles.resultWrap}>
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View
              style={[
                styles.tile,
                { backgroundColor: interpreted.canPay ? colors.secondary : colors.muted },
              ]}
            >
              <Feather
                name={interpreted.canPay ? 'user-check' : 'alert-circle'}
                size={20}
                color={interpreted.canPay ? colors.accentForeground : colors.warning}
              />
            </View>
            <Text style={[styles.title, { color: colors.foreground }]}>{interpreted.heading}</Text>
            <Text style={[styles.body, { color: colors.mutedForeground }]}>{interpreted.body}</Text>

            {interpreted.canPay ? (
              <Button
                title="Continue to pay"
                size="sm"
                onPress={() =>
                  /*
                   * Hands off to the existing internal-transfer screen, which
                   * already carries the PIN step-up, the limit checks and the
                   * fraud controls. Settling money here instead would be a second
                   * payment path with its own copy of all of that.
                   */
                  router.push({
                    pathname: '/send-internal',
                    params: {
                      qrCodeId: String(result.codeId ?? ''),
                      ...(interpreted.amount !== null ? { amount: String(interpreted.amount) } : {}),
                    },
                  })
                }
              />
            ) : null}
            <Button title="Scan another" variant="outline" size="sm" onPress={reset} />
          </View>
        </View>
      ) : (
        <>
          <View style={styles.cameraWrap}>
            <CameraView
              style={StyleSheet.absoluteFill}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              onBarcodeScanned={onScanned}
            />
            {/* A frame to aim with. Purely an affordance — the scanner reads the
                whole frame, but people line codes up with corners. */}
            <View style={styles.reticle} pointerEvents="none">
              <View style={[styles.corner, styles.tl, { borderColor: colors.primary }]} />
              <View style={[styles.corner, styles.tr, { borderColor: colors.primary }]} />
              <View style={[styles.corner, styles.bl, { borderColor: colors.primary }]} />
              <View style={[styles.corner, styles.br, { borderColor: colors.primary }]} />
            </View>
            {busy ? (
              <View style={styles.busy}>
                <ActivityIndicator color="#FFFFFF" />
              </View>
            ) : null}
          </View>

          <View style={[styles.hintWrap, { paddingBottom: insets.bottom + 20 }]}>
            {localError ? (
              <Text style={[styles.error, { color: colors.destructive }]}>{localError}</Text>
            ) : (
              <Text style={[styles.body, { color: colors.mutedForeground, textAlign: 'center' }]}>
                Point your camera at a payment QR code.
              </Text>
            )}
          </View>
        </>
      )}
    </View>
  );
}

const RETICLE = 232;

const styles = StyleSheet.create({
  screen: { flex: 1 },
  centre: { alignItems: 'center', justifyContent: 'center' },
  cameraWrap: {
    flex: 1,
    margin: 20,
    borderRadius: 20,
    overflow: 'hidden',
    backgroundColor: '#000000',
  },
  reticle: {
    position: 'absolute',
    top: '50%',
    left: '50%',
    width: RETICLE,
    height: RETICLE,
    marginTop: -RETICLE / 2,
    marginLeft: -RETICLE / 2,
  },
  corner: { position: 'absolute', width: 30, height: 30, borderWidth: 3 },
  tl: { top: 0, left: 0, borderRightWidth: 0, borderBottomWidth: 0, borderTopLeftRadius: 10 },
  tr: { top: 0, right: 0, borderLeftWidth: 0, borderBottomWidth: 0, borderTopRightRadius: 10 },
  bl: { bottom: 0, left: 0, borderRightWidth: 0, borderTopWidth: 0, borderBottomLeftRadius: 10 },
  br: { bottom: 0, right: 0, borderLeftWidth: 0, borderTopWidth: 0, borderBottomRightRadius: 10 },
  busy: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  hintWrap: { paddingHorizontal: 28, paddingTop: 4 },
  permissionWrap: { paddingHorizontal: 20, paddingTop: 24, gap: 12, alignItems: 'flex-start' },
  resultWrap: { paddingHorizontal: 20, paddingTop: 8 },
  card: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 12,
    overflow: 'hidden',
  },
  tile: { width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  body: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20 },
  error: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
  },
});
