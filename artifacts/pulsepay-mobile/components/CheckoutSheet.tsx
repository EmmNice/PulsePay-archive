import React, { useCallback, useEffect, useRef, useState } from 'react';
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
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { SHEET_BOTTOM_BREATHING_ROOM } from '@/lib/layout';
import { Button } from '@/components/Button';
import { ProviderMark } from '@/components/ProviderMark';
import { formatNaira } from '@/lib/api';
import { useTxnBiometricStepUp, type TxnBiometricScope } from '@/hooks/useTxnBiometricStepUp';
import { useDiscountRules } from '@/hooks/useDiscountRules';
import { utilityCharge, utilityFeeRows } from '@/lib/utilityFee';
import { checkAffordability } from '@/lib/affordability';
import { quoteDiscount, type BillKind as DiscountKind } from '@/lib/discountLogic';
import type { BillerKind } from '@/lib/providerBrands';

const PIN_LENGTH = 4;

/**
 * Checkout: review → PIN → processing, all in ONE bottom sheet.
 *
 * ## Why the PIN lives here and not on its own screen
 *
 * Tapping "Confirm & Pay" used to dismiss the sheet and push a full-screen PIN
 * route. That is two navigations for one decision, and it threw away the context the
 * sheet had just established — the customer left a screen showing the amount, the
 * recipient and the source, and arrived at a near-empty page repeating a sentence of
 * it. The sheet now switches modes in place, so authorising is a continuation of the
 * same gesture rather than a trip somewhere else.
 *
 * ## Why the PIN step is deliberately bare
 *
 * No summary card, no reassurance copy, no second heading. The customer read all of
 * that one tap ago and confirmed it; repeating it is noise at the moment they need to
 * concentrate on four digits. Just the boxes and the keypad.
 *
 * ## Why a DRAWN keypad here specifically
 *
 * `PinPad` uses the phone's own number keyboard, which is correct for a full-screen
 * PIN and is unchanged. It cannot be used inside a sheet: the system keyboard would
 * cover the sheet it is meant to be typing into, and its height varies per device and
 * per keyboard app, so the sheet could not be laid out to a fixed height. A sheet
 * needs its keypad drawn — that is why every app that puts a PIN in a sheet draws
 * one. Haptics per digit are ours to control as a result.
 *
 * ## What this component cannot do
 *
 * It does not verify or submit anything. `onAuthorize` hands the PIN to the screen,
 * which owns the request, the idempotency key and the outcome. Dismissal is blocked
 * only while `processing` is true, because that is the one window in which something
 * really is in flight.
 */

export interface CheckoutRow {
  label: string;
  value: string;
  /** Renders in the success colour — for a discount or a reward. */
  positive?: boolean;
  /** Muted, for a zero fee. */
  muted?: boolean;
  /**
   * Emphasised, for the one row that states what leaves the wallet.
   *
   * Used by the utility total. In a list where every row looks the same weight, the total
   * is just another line — and the total is the only figure the customer is actually
   * agreeing to.
   */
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
}: {
  visible: boolean;
  onClose: () => void;
  /** Called with the 4-digit PIN once entry completes. The screen owns the request. */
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
  /** True while the payment request is in flight — drives the in-sheet animation. */
  processing?: boolean;
  /** A rejected PIN. Clears the boxes and returns the customer to entry. */
  error?: string;
  /**
   * Which action a biometric grant would authorise. Set it to offer Face ID /
   * fingerprint on the PIN step; omit it and the step is keypad-only, exactly as
   * before.
   */
  biometricScope?: TxnBiometricScope;
  /**
   * Called with the single-use grant nonce on a successful biometric approval,
   * INSTEAD of `onAuthorize`. Send it as `biometricAuthorization` on the same request
   * the PIN would have gone on — the server accepts either.
   */
  onBiometricAuthorized?: (nonce: string) => void;
  /**
   * Which discount table applies. Omit it and no saving line is shown at all — the
   * sheet behaves exactly as it did before discounts existed.
   */
  discountKind?: DiscountKind;
  /** The network / biller / disco the rule is keyed on. Defaults to `brandId`. */
  discountBiller?: string | null;
  /** The plan id, for the flat per-plan rules (data, cable bouquets). */
  discountPlanId?: string | null;
  /**
   * The convenience fee the server will ADD to `amount`, for utility bills.
   *
   * Mutually exclusive with `discountKind` in practice: cable and electricity carry a fee
   * and no discount, airtime and data carry a discount and no fee. That is not a style
   * choice — the server applies exactly one of the two per product, and the reason this
   * component previously showed a saving on a cable package is that it was given a
   * discount kind for a product that only ever has a fee.
   *
   * `undefined` means this caller has no fee concept (airtime, data, transfers) and the
   * sheet behaves exactly as it did before. A number — including 0 — means itemise.
   */
  utilityFee?: number;
  /**
   * The fee could not be read, so no total can be stated.
   *
   * Blocks the confirm button. That is deliberate and it is the whole point: the server
   * will add the fee whether or not this client managed to fetch it, so quoting `amount`
   * as the total would understate the debit. A payment screen that cannot state the price
   * must not take the money.
   */
  utilityFeeUnavailable?: boolean;
  /** Retry the fee read, offered alongside the blocked confirm button. */
  onRetryUtilityFee?: () => void;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();

  const [mode, setMode] = useState<'review' | 'pin'>('review');
  const [pin, setPin] = useState('');

  /*
   * The instant discount, for DISPLAY.
   *
   * The server quotes and applies the real discount inside the purchase route from the
   * same stored rules — this only decides what the sheet says. See lib/discountLogic.ts
   * for why the two are deliberately separate.
   *
   * `discountKind` omitted means the caller does not participate in discounts, and the
   * sheet renders exactly as it did before: one amount, no saving line.
   */
  const rules = useDiscountRules();
  const quote = discountKind
    ? quoteDiscount({
        kind: discountKind,
        faceValue: amount,
        biller: discountBiller ?? brandId,
        planId: discountPlanId,
        rules,
      })
    : null;
  const discount = quote?.discount ?? 0;
  const percent = quote?.percent ?? null;

  /*
   * The utility convenience fee, ADDED — the opposite direction to the discount above.
   *
   * A product has one or the other, never both: the server applies a discount to airtime
   * and data, and a fee to cable and electricity. Keeping the two arithmetics visibly
   * separate here is deliberate, because collapsing them into one signed "adjustment" is
   * how a fee came to be rendered as a saving in the first place.
   */
  const hasUtilityFee = typeof utilityFee === 'number';
  const charge = hasUtilityFee ? utilityCharge(amount, utilityFee) : null;

  /** What actually leaves the wallet. The headline, and the figure on the CTA. */
  const payable = charge ? charge.total : quote ? quote.payable : amount;

  /*
   * Can this wallet cover it?
   *
   * Checked against `payable` — the total, fee included — not `amount`. A ₦20,750 package
   * with a ₦200 convenience fee needs ₦20,950, and a customer holding ₦20,800 is short even
   * though the package "fits".
   *
   * An unknown balance never blocks. See lib/affordability.ts for why that is a separate
   * state rather than a zero, and why the comparison is done in kobo.
   */
  const affordability = checkAffordability(payable, sourceBalance);
  const cannotAfford = !affordability.affordable;

  /*
   * With a discount, the money lines are inserted after the caller's own rows so the
   * card reads: what it is, where it goes, then original → discount. The total is the
   * headline and the CTA, not a third row here.
   */
  /*
   * The itemised money lines, after the caller's own rows.
   *
   * For a utility bill: package price, service fee, total payable — always all three,
   * even when the fee is zero. The old sheet hardcoded a single `Fee: Free` row, which
   * was true only while the fee was switched off and became a lie the moment it was
   * switched on. A row that is always present and always true teaches the customer where
   * the fee appears, so its absence means something.
   */
  const breakdownRows: CheckoutRow[] = charge
    ? [
        ...rows,
        ...utilityFeeRows(charge, { base: 'Package price', fee: 'Service fee', total: 'Total payable' }),
      ]
    : discount > 0
      ? [
          ...rows,
          { label: 'Original amount', value: formatNaira(amount) },
          {
            label: percent ? `Discount (${percent}%)` : 'Discount applied',
            value: `-${formatNaira(discount)}`,
            positive: true,
          },
        ]
      : rows;

  const anim = useRef(new Animated.Value(0)).current;
  /** Drives the processing ring's rotation. Separate from the sheet's entrance. */
  const spin = useRef(new Animated.Value(0)).current;
  /**
   * Whether this authorisation attempt's failure has already been reacted to.
   *
   * A ref rather than state because reacting must not itself cause a render, and because it is
   * read in the same effect that sets it. See the two effects below the reset.
   */
  const handledFailure = useRef(false);

  useEffect(() => {
    Animated.timing(anim, {
      toValue: visible ? 1 : 0,
      duration: visible ? 260 : 180,
      easing: visible ? Easing.out(Easing.cubic) : Easing.in(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [visible, anim]);

  /*
   * Reset to review whenever the sheet is reopened. Without this a sheet dismissed on
   * the PIN step would reopen straight back onto a keypad, with no chance to check the
   * amount — for a DIFFERENT purchase than the one those digits were meant for.
   */
  useEffect(() => {
    if (!visible) {
      setMode('review');
      setPin('');
      // Otherwise a failure handled just before dismissal would suppress the next one's reaction.
      handledFailure.current = false;
    }
  }, [visible]);

  /*
   * ── A REJECTED PIN, EVERY TIME AND NOT JUST THE FIRST ──────────────────────
   *
   * This was `useEffect(() => { if (error) setPin(''); }, [error])`, which cleared the boxes only
   * when the error STRING changed. For a wrong PIN it does not: `describePinOutcome` resolves
   * `WRONG_PIN` through `CODE_MESSAGES`, which is the same constant sentence on every attempt.
   *
   * So the second consecutive wrong PIN left four filled boxes on screen with `pin` still four
   * digits long — and `handleKey` refuses input at `PIN_LENGTH`. Every key press did nothing. The
   * customer could not retry, could not see why, and had no reason to guess that four presses of
   * the delete key were what stood between them and a second attempt. Reported as the sheet
   * hanging, which is exactly what it looks like.
   *
   * The one screen this never affected is broadband, which appends "2 tries left" to the sentence
   * and therefore changed the string on every attempt. That accident is the proof of the mechanism.
   *
   * Keyed on the ATTEMPT rather than on the message, so it cannot depend on the copy again:
   * `processing` rising marks a new attempt, and the first render after it falls with an error is
   * the failure. It also covers an error raised without any request going out, because the ref
   * starts false.
   */
  useEffect(() => {
    if (processing) handledFailure.current = false;
  }, [processing]);

  useEffect(() => {
    if (processing || !error || handledFailure.current) return;
    handledFailure.current = true;
    setPin('');
    /*
     * The error buzz the brief asked for — and, more to the point, the one that replaces a buzz
     * that actively lied. See `handleKey`: a Success notification used to fire the instant the
     * fourth digit landed, before anything had been sent, so a wrong PIN was confirmed to the
     * customer's hand as a completed payment.
     */
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
  }, [processing, error]);

  /*
   * Leave the keypad if the payment stops being affordable while it is open.
   *
   * Guarding the button that opens the keypad covers the reported case, but not this one: the
   * balance and the fee both arrive from queries that can settle AFTER the sheet has been
   * confirmed, and a concurrent debit elsewhere can move the balance under a customer who is
   * mid-PIN. Any of those leaves someone entering digits to authorise a debit that cannot
   * complete.
   *
   * Sending them back to review rather than closing the sheet: the summary is where the
   * shortfall and the top-up button are, and closing outright would look like a crash.
   */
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

  const handleKey = useCallback(
    (key: string) => {
      if (processing) return;

      if (key === 'del') {
        setPin((p) => {
          if (!p) return p;
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          return p.slice(0, -1);
        });
        return;
      }

      setPin((prev) => {
        if (prev.length >= PIN_LENGTH) return prev;
        const next = prev + key;
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        if (next.length === PIN_LENGTH) {
          /*
           * The fourth digit fires the payment immediately — no extra confirm button.
           * The boxes are left FILLED and the processing state takes over the sheet, so
           * there is never a frame that looks like nothing was entered. A short delay
           * lets the fourth box paint first.
           *
           * ── NO SUCCESS HAPTIC HERE ─────────────────────────────────────────
           *
           * There was one, and it fired on the fourth keystroke — before the request was
           * sent, before the PIN was checked, before anything was known. A wrong PIN and a
           * completed payment produced the identical confirming buzz, so the one channel
           * that reaches a customer who is not looking at the screen was telling them their
           * money had moved when it had not.
           *
           * Success is signalled by the screens, from the provider's actual verdict
           * (`shouldCelebrate` in lib/purchaseOutcome.ts); failure by the error effect
           * above. Both know something. This point in the flow does not, and the Medium impact
           * already fired for this keystroke is the right feedback for "key registered".
           */
          setTimeout(() => onAuthorize(next), 140);
        }
        return next;
      });
    },
    [processing, onAuthorize],
  );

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
              /*
               * `SHEET_BOTTOM_BREATHING_ROOM`, not the 16 that was here.
               *
               * The number itself barely moves — 20 rather than 16 above the system inset. The point
               * is that it is now the SAME expression `PinStepUp`'s sheet uses in a payment context,
               * so the last keypad row sits at an identical height whether the PIN is asked inside
               * this checkout or on the schedule screen. "cant my payment keyboard just be
               * consistent" was reported after four rounds of near-parity, and a 4pt difference
               * nobody can name is exactly how near-parity survives a fix.
               *
               * `insets.bottom` rather than `bottomPad` because this IS a Modal: it covers the tab
               * bar, so the only thing below it is the system navigation. `PinStepUp`'s gate context
               * has to reserve `tabBarClearance` instead, and that remains the one value that must
               * legitimately differ.
               */
              paddingBottom: insets.bottom + SHEET_BOTTOM_BREATHING_ROOM,
              transform: [{ translateY }],
            },
          ]}
        >
          <View style={[styles.grabber, { backgroundColor: colors.border }]} />

          {/* ── Processing: takes over the sheet entirely ────────────────────── */}
          {processing ? (
            <View style={styles.processing}>
              <Animated.View
                style={[
                  styles.spinner,
                  { borderColor: `${colors.primary}26`, borderTopColor: colors.primary, transform: [{ rotate }] },
                ]}
              />
              <Text style={[styles.processingTitle, { color: colors.foreground }]}>
                Paying {formatNaira(amount)}
              </Text>
              <Text style={[styles.processingBody, { color: colors.mutedForeground }]}>
                This continues even if you leave.
              </Text>
            </View>
          ) : mode === 'pin' ? (
            /*
              Its own component so the biometric attempt fires when the PIN STEP
              appears, not when the sheet opens. `useTxnBiometricStepUp` prompts once
              on mount; called from `CheckoutSheet` itself it would throw an OS Face ID
              sheet at the customer while they were still reading the summary.
            */
            <PinStep
              pin={pin}
              error={error}
              colors={colors}
              onKey={handleKey}
              onBack={() => {
                setPin('');
                setMode('review');
              }}
              biometricScope={biometricScope}
              biometricPrompt={confirmLabel ?? `Pay ${formatNaira(amount)}`}
              onBiometricAuthorized={onBiometricAuthorized}
            />
          ) : (
            /* ── Review ────────────────────────────────────────────────────── */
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
                {/*
                  The headline is what LEAVES the wallet. With a discount the face value
                  is shown struck through above it, so the saving is visible at the
                  moment of the decision rather than discovered on the receipt.
                */}
                {discount > 0 ? (
                  <Text style={[styles.faceValue, { color: colors.mutedForeground }]}>
                    {formatNaira(amount)}
                  </Text>
                ) : null}
                <Text
                  style={[styles.amount, { color: colors.foreground }, discount > 0 && { marginTop: 0 }]}
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  minimumFontScale={0.7}
                  testID="checkout-amount"
                >
                  {formatNaira(payable)}
                </Text>
                {discount > 0 ? (
                  <View style={[styles.savePill, { backgroundColor: `${colors.credit}1A` }]}>
                    <Feather name="tag" size={12} color={colors.credit} />
                    <Text style={[styles.saveText, { color: colors.credit }]} testID="checkout-saving">
                      You save {formatNaira(discount)}
                      {percent ? ` (${percent}%)` : ''}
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
                            // The total carries more weight than the lines it sums.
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
                          /*
                            Red when it is the reason the payment cannot proceed. The balance
                            and the total were already both on screen; what was missing was
                            any indication that they were in conflict.
                          */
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
                {/*
                  A total we cannot state is a payment we must not take.

                  The server adds the convenience fee whether or not this client managed
                  to read it, so offering "Confirm & Pay ₦2,150" for a debit of ₦2,350
                  would be the original defect wearing a different hat. Blocked with a
                  retry instead — the fee endpoint is a cached scalar, so this is a rare
                  state, and refusing is the only honest thing to do in it.
                */}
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
                  /*
                    Short of the total, and we KNOW it — so the keypad never opens.

                    The old behaviour was to render an ordinary enabled "Confirm & Pay
                    ₦20,750.00" against a ₦7,310 balance, collect four PIN digits and a
                    fingerprint, and let the server refuse it. That is not merely a wasted
                    tap: every attempt spends a PIN entry against the customer's lockout
                    counter, raises a fraud-control event, and leaves a failed row in their
                    history — for a debit that was arithmetically impossible before they
                    were asked to authorise it.

                    Ordered AFTER `utilityFeeUnavailable` on purpose. If the fee could not be
                    read there is no total, and a shortfall against an unknown total is not a
                    fact — that branch has to win.

                    The shortfall is named. "Insufficient balance" tells a customer to go
                    and work out the difference themselves; "You need ₦13,440.00 more" is
                    the number they are about to type into the top-up screen.
                  */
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
                        /*
                          Close first, then navigate. Pushing a route from underneath an open
                          Modal leaves the modal mounted over the destination on Android.
                        */
                        onClose();
                        router.push('/add-money');
                      }}
                      size="lg"
                      testID="checkout-topup"
                    />
                  </>
                ) : (
                  <Button
                    // Names the amount that will actually be debited, not the face value.
                    title={confirmLabel ?? `Confirm & Pay ${formatNaira(payable)}`}
                    onPress={() => setMode('pin')}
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

/**
 * The PIN step: four boxes, the keypad, and biometrics offered above them.
 *
 * Separate from `CheckoutSheet` so that mounting it IS the trigger for the biometric
 * attempt — `useTxnBiometricStepUp` prompts once when it mounts, which is exactly the
 * moment the customer arrives on this step and never while they are still reading the
 * summary.
 *
 * Biometrics are additive: whatever the outcome, the keypad below is always usable. An
 * account with nothing enrolled sees no biometric chrome at all rather than a control
 * that can only fail.
 */
function PinStep({
  pin,
  error,
  colors,
  onKey,
  onBack,
  biometricScope,
  biometricPrompt,
  onBiometricAuthorized,
}: {
  pin: string;
  error?: string;
  colors: ReturnType<typeof useColors>;
  onKey: (key: string) => void;
  onBack: () => void;
  biometricScope?: TxnBiometricScope;
  biometricPrompt: string;
  onBiometricAuthorized?: (nonce: string) => void;
}) {
  /*
   * Called unconditionally — hooks cannot be conditional — but harmless without a
   * scope: `enabled` is false, so it settles straight to `unavailable` and renders
   * nothing. 'transfer' is only a placeholder to satisfy the signature in that case.
   */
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
      <View style={styles.pinHeader}>
        <Pressable
          onPress={onBack}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel="Back to summary"
          testID="checkout-pin-back"
        >
          <Feather name="arrow-left" size={20} color={colors.mutedForeground} />
        </Pressable>
        <Text style={[styles.title, { color: colors.mutedForeground }]}>Enter PIN</Text>
        <View style={{ width: 20 }} />
      </View>

      <View style={styles.boxes}>
        {Array.from({ length: PIN_LENGTH }).map((_, i) => {
          const filled = i < pin.length;
          return (
            <View
              key={i}
              style={[
                styles.box,
                {
                  borderColor: filled ? colors.primary : colors.border,
                  backgroundColor: filled ? `${colors.primary}14` : colors.card,
                },
              ]}
            >
              {filled ? <View style={[styles.boxDot, { backgroundColor: colors.primary }]} /> : null}
            </View>
          );
        })}
      </View>

      {error ? <Text style={[styles.pinError, { color: colors.destructive }]}>{error}</Text> : null}

      {/*
        Biometric status, between the boxes and the keypad. While the OS sheet is up
        this says so; if it failed or was cancelled it becomes a "try again" the
        customer can press. `unavailable` renders nothing.
      */}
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

      <Keypad onKey={onKey} colors={colors} />
    </View>
  );
}

/** The drawn keypad. In-sheet only — see the component docblock. */
function Keypad({
  onKey,
  colors,
}: {
  onKey: (key: string) => void;
  colors: ReturnType<typeof useColors>;
}) {
  const rows = [
    ['1', '2', '3'],
    ['4', '5', '6'],
    ['7', '8', '9'],
    ['', '0', 'del'],
  ];
  return (
    <View style={styles.keypad}>
      {rows.map((row, ri) => (
        <View key={ri} style={styles.keyRow}>
          {row.map((key, ki) =>
            key === '' ? (
              <View key={ki} style={styles.keySpacer} />
            ) : (
              <Pressable
                key={ki}
                onPress={() => onKey(key)}
                accessibilityRole="button"
                accessibilityLabel={key === 'del' ? 'Delete' : key}
                testID={`checkout-key-${key}`}
                style={({ pressed }) => [
                  styles.key,
                  key !== 'del' && { backgroundColor: colors.card, borderColor: colors.border },
                  pressed && key !== 'del' && { backgroundColor: colors.muted, transform: [{ scale: 0.97 }] },
                ]}
              >
                {key === 'del' ? (
                  <Feather name="delete" size={22} color={colors.mutedForeground} />
                ) : (
                  <Text style={[styles.keyText, { color: colors.foreground }]}>{key}</Text>
                )}
              </Pressable>
            ),
          )}
        </View>
      ))}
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
    letterSpacing: -1,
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
  productName: { fontFamily: 'Outfit_600SemiBold', fontSize: 15.5, marginTop: 1 },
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

  // ── PIN mode ──────────────────────────────────────────────────────────────
  pinWrap: { paddingBottom: 4 },
  pinHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  boxes: { flexDirection: 'row', justifyContent: 'center', gap: 14, marginTop: 26, marginBottom: 10 },
  box: {
    width: 54,
    height: 60,
    borderRadius: 14,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  boxDot: { width: 12, height: 12, borderRadius: 6 },
  pinError: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13,
    textAlign: 'center',
    marginTop: 6,
    paddingHorizontal: 10,
  },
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
  keypad: { gap: 10, marginTop: 18 },
  keyRow: { flexDirection: 'row', justifyContent: 'center', gap: 10 },
  key: {
    width: 92,
    height: 56,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keySpacer: { width: 92, height: 56 },
  keyText: { fontFamily: 'Outfit_600SemiBold', fontSize: 24 },

  // ── Processing ────────────────────────────────────────────────────────────
  processing: { alignItems: 'center', justifyContent: 'center', paddingVertical: 54, gap: 14 },
  spinner: { width: 52, height: 52, borderRadius: 26, borderWidth: 3 },
  processingTitle:{ fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17, marginTop: 6 },
  processingBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, textAlign: 'center' },
});
