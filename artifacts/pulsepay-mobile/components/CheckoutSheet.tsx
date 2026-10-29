import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Easing,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { needsPinSetup } from '@/lib/pinSetupGate';
import { usePinDigits } from '@/hooks/usePinDigits';
import { SHEET_BOTTOM_BREATHING_ROOM } from '@/lib/layout';
import { Button } from '@/components/Button';
import { PinKeypad, PinPromptHeader, PIN_LENGTH as SHARED_PIN_LENGTH } from '@/components/PinKeypad';
import { ProviderMark } from '@/components/ProviderMark';
import { formatNaira } from '@/lib/api';
import { useTxnBiometricStepUp, type TxnBiometricScope } from '@/hooks/useTxnBiometricStepUp';
import { useQuery } from '@tanstack/react-query';
import { Switch } from 'react-native';
import { api } from '@/lib/api';
import { utilityFeeRows } from '@/lib/utilityFee';
import {
  checkAffordability,
  utilityCharge,
  type BillKind as DiscountKind,
} from '@workspace/money-rules';

/** What the server says this purchase earns, and what cashback could pay. See /api/cashback/quote. */
interface CashbackPreview {
  price: number;
  percent: number | null;
  cashback: number;
  balance: number;
  paidWithCashback: number;
  paidFromWallet: number;
}
import type { BillerKind } from '@/lib/providerBrands';

const PIN_LENGTH = SHARED_PIN_LENGTH;

export interface CheckoutRow {
  label: string;
  value: string;
  positive?: boolean;
  muted?: boolean;
  strong?: boolean;
}

export function CheckoutSheet({
  visible,
  onClose,
  onAuthorize,
  title = 'Confirm payment',
  amount,
  productName,
  brandId,
  brandKind = 'network',
  rows,
  sourceLabel = 'PulsePay wallet',
  sourceBalance,
  confirmLabel,
  processing = false,
  error,
  biometricScope,
  onBiometricAuthorized,
  discountKind,
  discountBiller,
  discountPlanId,
  utilityFee,
  utilityFeeUnavailable = false,
  onRetryUtilityFee,
  feeLabels,
  onUseCashbackChange,
}: {
  visible: boolean;
  onClose: () => void;
  onAuthorize: (pin: string) => void;
  title?: string;
  amount: number;
  productName: string;
  brandId?: string;
  brandKind?: BillerKind;
  rows: CheckoutRow[];
  sourceLabel?: string;
  sourceBalance?: number;
  confirmLabel?: string;
  processing?: boolean;
  error?: string;
  biometricScope?: TxnBiometricScope;
  onBiometricAuthorized?: (nonce: string) => void;
  discountKind?: DiscountKind;
  discountBiller?: string | null;
  discountPlanId?: string | null;
  utilityFee?: number;
  utilityFeeUnavailable?: boolean;
  onRetryUtilityFee?: () => void;
  feeLabels?: { base: string; fee?: string; total?: string };
  /** Airtime and data only: tells the screen whether to spend the cashback balance on this purchase. */
  onUseCashbackChange?: (useCashback: boolean) => void;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { user } = useAuth();

  const [mode, setMode] = useState<'review' | 'pin'>('review');

  const { pin, setPin, reset } = usePinDigits({ busy: processing, error });

  /*
   * Cashback, not a discount: the customer pays the full price and earns cashback once the
   * purchase is confirmed. The figure comes from the server, which recomputes it on purchase;
   * nothing here can change what is earned.
   */
  const [useCashback, setUseCashback] = useState(false);
  const cashbackEligible = discountKind === 'airtime' || discountKind === 'data';
  const biller = discountBiller ?? brandId ?? '';
  const cashbackQ = useQuery<CashbackPreview>({
    queryKey: ['cashback-quote', discountKind, biller, discountPlanId ?? null, amount, useCashback],
    queryFn: () =>
      api.get<CashbackPreview>(
        `/api/cashback/quote?kind=${discountKind}&network=${encodeURIComponent(biller)}&amount=${amount}` +
          `${discountPlanId ? `&planId=${encodeURIComponent(discountPlanId)}` : ''}&useCashback=${useCashback}`,
      ),
    enabled: visible && cashbackEligible && !!biller && amount > 0,
    staleTime: 30_000,
  });
  const preview = cashbackQ.data;
  const cashbackBalance = preview?.balance ?? 0;
  const paidWithCashback = useCashback ? preview?.paidWithCashback ?? 0 : 0;
  const earns = preview?.cashback ?? 0;
  const percent = preview?.percent ?? null;
  useEffect(() => {
    if (!visible) setUseCashback(false);
  }, [visible]);
  useEffect(() => {
    onUseCashbackChange?.(useCashback && paidWithCashback > 0);
  }, [useCashback, paidWithCashback, onUseCashbackChange]);

  const hasUtilityFee = typeof utilityFee === 'number';
  const charge = hasUtilityFee ? utilityCharge(amount, utilityFee) : null;

  // What leaves the wallet: the full price, less any cashback the customer chose to spend.
  const payable = charge ? charge.total : Math.round((amount - paidWithCashback) * 100) / 100;

  const affordability = checkAffordability(payable, sourceBalance);
  const cannotAfford = !affordability.affordable;

  const breakdownRows: CheckoutRow[] = charge
    ? [
        ...rows,
        ...utilityFeeRows(charge, feeLabels ?? {
          base: 'Package price',
          fee: 'Service fee',
          total: 'Total payable',
        }),
      ]
    : cashbackEligible
      ? [
          ...rows,
          { label: 'Purchase amount', value: formatNaira(amount) },
          ...(paidWithCashback > 0
            ? [{ label: 'Paid with cashback', value: `-${formatNaira(paidWithCashback)}`, positive: true }]
            : []),
          ...(earns > 0
            ? [{ label: percent ? `Cashback (${percent}%)` : 'Cashback', value: `+${formatNaira(earns)}`, positive: true }]
            : []),
        ]
      : rows;

  const anim = useRef(new Animated.Value(0)).current;
  const spin = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.timing(anim, {
      toValue: visible ? 1 : 0,
      duration: visible ? 260 : 180,
      easing: visible ? Easing.out(Easing.cubic) : Easing.in(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [visible, anim]);

  useEffect(() => {
    if (!visible) {
      setMode('review');
      reset();
    }
  }, [visible, reset]);

  useEffect(() => {
    if (cannotAfford && mode === 'pin') {
      setMode('review');
      setPin('');
    }
  }, [cannotAfford, mode]);

  useEffect(() => {
    if (!processing) {
      spin.setValue(0);
      return;
    }
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 900,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [processing, spin]);

  const translateY = anim.interpolate({ inputRange: [0, 1], outputRange: [460, 0] });
  const rotate = spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  const dismissable = !processing;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={dismissable ? onClose : () => {}}
    >
      <View style={styles.fill} accessibilityViewIsModal>
        <Animated.View style={[styles.scrim, { opacity: anim }]}>
          <Pressable
            style={styles.fill}
            onPress={dismissable ? onClose : undefined}
            accessibilityLabel="Dismiss"
          />
        </Animated.View>

        <Animated.View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.background,
              paddingBottom: insets.bottom + SHEET_BOTTOM_BREATHING_ROOM,
              transform: [{ translateY }],
            },
          ]}
        >
          <View style={[styles.grabber, { backgroundColor: colors.border }]} />

          {}
          {processing ? (
            <View style={styles.processing}>
              <Animated.View
                style={[
                  styles.spinner,
                  { borderColor: `${colors.primary}26`, borderTopColor: colors.primary, transform: [{ rotate }] },
                ]}
              />
              {}
              <Text style={[styles.processingTitle, { color: colors.foreground }]}>
                Paying {formatNaira(payable)}
              </Text>
              <Text style={[styles.processingBody, { color: colors.mutedForeground }]}>
                This continues even if you leave.
              </Text>
            </View>
          ) : mode === 'pin' ? (
            <PinStep
              pin={pin}
              error={error}
              colors={colors}
              onChangePin={setPin}
              onComplete={onAuthorize}
              disabled={processing}
              onBack={() => {
                setPin('');
                setMode('review');
              }}
              biometricScope={biometricScope}
              biometricPrompt={confirmLabel ?? `Pay ${formatNaira(payable)}`}
              onBiometricAuthorized={onBiometricAuthorized}
            />
          ) : (
            <>
              <View style={styles.header}>
                <Text style={[styles.title, { color: colors.mutedForeground }]}>{title}</Text>
                <Pressable
                  onPress={onClose}
                  hitSlop={12}
                  accessibilityRole="button"
                  accessibilityLabel="Close"
                  testID="checkout-close"
                >
                  <Feather name="x" size={20} color={colors.mutedForeground} />
                </Pressable>
              </View>

              <ScrollView
                contentContainerStyle={styles.body}
                showsVerticalScrollIndicator={false}
                bounces={false}
              >
                {}
                {paidWithCashback > 0 ? (
                  <Text style={[styles.faceValue, { color: colors.mutedForeground }]}>
                    {formatNaira(amount)}
                  </Text>
                ) : null}
                <Text
                  style={[styles.amount, { color: colors.foreground }, paidWithCashback > 0 && { marginTop: 0 }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.7}
                  testID="checkout-amount"
                >
                  {formatNaira(payable)}
                </Text>
                {earns > 0 ? (
                  <View style={[styles.savePill, { backgroundColor: `${colors.credit}1A` }]}>
                    <Feather name="gift" size={12} color={colors.credit} />
                    <Text style={[styles.saveText, { color: colors.credit }]} testID="checkout-cashback">
                      Earn {formatNaira(earns)} cashback{percent ? ` (${percent}%)` : ''} once it's delivered
                    </Text>
                  </View>
                ) : null}

                <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
                  <View style={styles.productRow}>
                    {brandId ? <ProviderMark id={brandId} kind={brandKind} size={38} /> : null}
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.rowLabel, { color: colors.mutedForeground }]}>Product</Text>
                      <Text style={[styles.productName, { color: colors.foreground }]} numberOfLines={2}>
                        {productName}
                      </Text>
                    </View>
                  </View>

                  {breakdownRows.map((row, i) => (
                    <View key={`${row.label}-${i}`}>
                      <View style={[styles.divider, { backgroundColor: colors.border }]} />
                      <View style={styles.row}>
                        <Text style={[styles.rowLabel, { color: colors.mutedForeground }]}>{row.label}</Text>
                        <Text
                          style={[
                            styles.rowValue,
                            {
                              color: row.positive
                                ? colors.credit
                                : row.muted
                                  ? colors.mutedForeground
                                  : colors.foreground,
                            },
                            row.strong && styles.rowValueStrong,
                          ]}
                          numberOfLines={1}
                          testID={row.strong ? 'checkout-total' : undefined}
                        >
                          {row.value}
                        </Text>
                      </View>
                    </View>
                  ))}
                </View>

                {cashbackEligible && cashbackBalance > 0 ? (
                  <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
                    <View style={styles.row}>
                      <View style={styles.sourceLeft}>
                        <View style={[styles.sourceIcon, { backgroundColor: `${colors.credit}1A` }]}>
                          <Feather name="gift" size={15} color={colors.credit} />
                        </View>
                        <View>
                          <Text style={[styles.sourceName, { color: colors.foreground }]}>Use cashback</Text>
                          <Text style={[styles.rowLabel, { color: colors.mutedForeground }]}>
                            {formatNaira(cashbackBalance)} available
                          </Text>
                        </View>
                      </View>
                      <Switch
                        value={useCashback}
                        onValueChange={setUseCashback}
                        trackColor={{ true: colors.primaryFill, false: colors.border }}
                        thumbColor="#FFFFFF"
                        testID="checkout-use-cashback"
                        accessibilityLabel={`Use cashback, ${formatNaira(cashbackBalance)} available`}
                      />
                    </View>
                  </View>
                ) : null}

                <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
                  <View style={styles.row}>
                    <View style={styles.sourceLeft}>
                      <View style={[styles.sourceIcon, { backgroundColor: `${colors.primary}18` }]}>
                        <Feather name="credit-card" size={15} color={colors.primary} />
                      </View>
                      <View>
                        <Text style={[styles.rowLabel, { color: colors.mutedForeground }]}>Paying with</Text>
                        <Text style={[styles.sourceName, { color: colors.foreground }]}>{sourceLabel}</Text>
                      </View>
                    </View>
                    {typeof sourceBalance === 'number' ? (
                      <Text
                        style={[
                          styles.sourceBalance,
                          { color: cannotAfford ? colors.destructive : colors.mutedForeground },
                        ]}
                        testID="checkout-source-balance"
                      >
                        {formatNaira(sourceBalance)}
                      </Text>
                    ) : null}
                  </View>
                </View>
              </ScrollView>

              <View style={styles.footer}>
                {}
                {utilityFeeUnavailable ? (
                  <>
                    <View style={styles.feeErrorRow}>
                      <Feather name="alert-circle" size={14} color={colors.destructive} />
                      <Text style={[styles.feeErrorText, { color: colors.destructive }]} testID="checkout-fee-error">
                        We couldn't load the service fee, so we can't show your total yet.
                      </Text>
                    </View>
                    <Button
                      title="Try again"
                      variant="outline"
                      onPress={() => onRetryUtilityFee?.()}
                      size="lg"
                      testID="checkout-fee-retry"
                    />
                  </>
                ) : cannotAfford ? (
                  <>
                    <View style={styles.feeErrorRow}>
                      <Feather name="alert-circle" size={14} color={colors.destructive} />
                      <Text
                        style={[styles.feeErrorText, { color: colors.destructive }]}
                        testID="checkout-insufficient"
                      >
                        Insufficient wallet balance. You need{' '}
                        {formatNaira(affordability.shortfall)} more to complete this payment.
                      </Text>
                    </View>
                    <Button
                      title="Top up your wallet"
                      onPress={() => {
                        onClose();
                        router.push('/add-money');
                      }}
                      size="lg"
                      testID="checkout-topup"
                    />
                  </>
                ) : (
                  <Button
                    title={confirmLabel ?? `Confirm & Pay ${formatNaira(payable)}`}
                    onPress={() => {
                      if (needsPinSetup(user)) {
                        router.push({
                          pathname: '/(auth)/pin-setup',
                          params: { returnToTransaction: '1' },
                        });
                        return;
                      }
                      setMode('pin');
                    }}
                    size="lg"
                    testID="checkout-confirm"
                  />
                )}
              </View>
            </>
          )}
        </Animated.View>
      </View>
    </Modal>
  );
}

function PinStep({
  pin,
  error,
  colors,
  onChangePin,
  onComplete,
  disabled,
  onBack,
  biometricScope,
  biometricPrompt,
  onBiometricAuthorized,
}: {
  pin: string;
  error?: string;
  colors: ReturnType<typeof useColors>;
  onChangePin: (next: string) => void;
  onComplete: (pin: string) => void;
  disabled?: boolean;
  onBack: () => void;
  biometricScope?: TxnBiometricScope;
  biometricPrompt: string;
  onBiometricAuthorized?: (nonce: string) => void;
}) {
  const biometric = useTxnBiometricStepUp(
    biometricScope ?? 'transfer',
    biometricPrompt,
    onBiometricAuthorized,
    { enabled: !!biometricScope && !!onBiometricAuthorized },
  );

  const showBiometric = !!biometricScope && !!onBiometricAuthorized;
  const busy = biometric.state === 'checking' || biometric.state === 'prompting';

  return (
    <View style={styles.pinWrap}>
      {}
      <PinPromptHeader onBack={onBack} testID="checkout-pin-back" />

      {}
      {showBiometric && busy ? (
        <View style={styles.bioRow} testID="checkout-biometric-busy">
          <ActivityIndicator size="small" color={colors.primary} />
          <Text style={[styles.bioText, { color: colors.foreground }]}>
            Confirm with {biometric.label}…
          </Text>
        </View>
      ) : showBiometric && biometric.state === 'failed' ? (
        <Pressable
          onPress={biometric.retry}
          accessibilityRole="button"
          style={[styles.bioRetry, { borderColor: colors.border, backgroundColor: colors.card }]}
          testID="checkout-biometric-retry"
        >
          <Feather name="smartphone" size={15} color={colors.primary} />
          <Text style={[styles.bioRetryText, { color: colors.primary }]}>
            Use {biometric.label} instead
          </Text>
        </Pressable>
      ) : null}

      {}
      <PinKeypad
        value={pin}
        onChange={onChangePin}
        onComplete={onComplete}
        disabled={disabled}
        error={error}
        testIDPrefix="checkout"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    maxHeight: '92%',
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    paddingHorizontal: 20,
    paddingTop: 10,
  },
  grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, marginBottom: 10 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13, letterSpacing: 0.3, textTransform: 'uppercase' },
  body: { paddingTop: 14, gap: 14 },
  amount: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 38,
    letterSpacing: 0,
    textAlign: 'center',
    marginBottom: 2,
  },
  faceValue: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 15,
    textAlign: 'center',
    textDecorationLine: 'line-through',
  },
  savePill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
    marginTop: -2,
  },
  saveText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 18, overflow: 'hidden' },
  productRow: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  productName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15.5, marginTop: 1 },
  divider: { height: StyleSheet.hairlineWidth },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 13,
    gap: 12,
  },
  rowLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  rowValueStrong: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  feeErrorRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 7, marginBottom: 10 },
  feeErrorText: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12, lineHeight: 17 },
  rowValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, flexShrink: 1, textAlign: 'right' },
  sourceLeft: { flexDirection: 'row', alignItems: 'center', gap: 11 },
  sourceIcon: { width: 32, height: 32, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  sourceName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, marginTop: 1 },
  sourceBalance: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  footer: { paddingTop: 14 },

  pinWrap: { paddingBottom: 4 },
  bioRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9, marginTop: 12 },
  bioText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  bioRetry: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    gap: 8,
    marginTop: 12,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  bioRetryText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },

  processing: { alignItems: 'center', justifyContent: 'center', paddingVertical: 54, gap: 14 },
  spinner: { width: 52, height: 52, borderRadius: 26, borderWidth: 3 },
  processingTitle:{ fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17, marginTop: 6 },
  processingBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, textAlign: 'center' },
});
