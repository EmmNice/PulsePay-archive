import React, { useEffect, useRef } from 'react';
import {
  Animated,
  Easing,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';
import { ProviderMark } from '@/components/ProviderMark';
import { formatNaira } from '@/lib/api';
import type { BillerKind } from '@/lib/providerBrands';

/**
 * The order-confirmation sheet: what you are about to pay, before the PIN.
 *
 * ## Why this exists
 *
 * Tapping "Continue" used to go straight to a PIN prompt whose only description of
 * the purchase was one sentence of prose ("Buy ₦200 T2 airtime for 0908…"). Every
 * Tier-1 app in this market — OPay, Kuda, Revolut — puts a review step in between,
 * and it is not decoration: the amount, the destination and the funding source are
 * the three things a customer checks before authorising, and a sentence makes them
 * read rather than scan. A structured card lets the eye confirm each in turn.
 *
 * ## Shape
 *
 * Amount first and large, because it is the number somebody sanity-checks. Then a
 * breakdown card — brand logo + product, destination, fee, cashback — then the
 * funding source as its own block, because "which balance is this coming from" is a
 * separate question from "what am I buying". The CTA names the amount again so the
 * commitment is unambiguous at the moment of the tap.
 *
 * ## Presentation
 *
 * A real bottom sheet: it slides up over the screen the customer was on, so the
 * context they came from is still visible behind the scrim and dismissing returns
 * them to it unchanged. `Animated` (RN's own driver) rather than a sheet library —
 * this is a translate and a fade, and a new native dependency could not ship over
 * the air.
 *
 * Nothing is submitted here. `onConfirm` hands control back to the screen, which
 * moves to the PIN step. This sheet cannot spend money, which is why dismissing it
 * is always safe.
 */

export interface CheckoutRow {
  label: string;
  value: string;
  /** Renders in the brand colour — for a discount or a reward. */
  positive?: boolean;
  /** Muted, for a zero fee. */
  muted?: boolean;
}

export function CheckoutSheet({
  visible,
  onClose,
  onConfirm,
  title = 'Confirm payment',
  amount,
  productName,
  brandId,
  brandKind = 'network',
  rows,
  sourceLabel = 'PulsePay wallet',
  sourceBalance,
  confirmLabel,
  busy = false,
}: {
  visible: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title?: string;
  /** The total that will leave the wallet. Drives the headline and the CTA. */
  amount: number;
  /** What is being bought — "Airtime", "1.5GB · 30 days", "DStv Compact". */
  productName: string;
  /** Biller id for the logo tile, e.g. 'MTN', 'IKEJA', 'DSTV'. */
  brandId?: string;
  brandKind?: BillerKind;
  /** Destination and money rows, in display order. */
  rows: CheckoutRow[];
  sourceLabel?: string;
  sourceBalance?: number;
  /** Overrides the CTA text. Defaults to "Confirm & Pay ₦X". */
  confirmLabel?: string;
  busy?: boolean;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();

  /*
   * One driver for both the scrim and the panel: they are the same gesture, and two
   * values could drift out of step on a slow frame. `useNativeDriver` keeps it off
   * the JS thread so it stays smooth while the screen behind is still settling.
   */
  const anim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.timing(anim, {
      toValue: visible ? 1 : 0,
      duration: visible ? 260 : 180,
      // Decelerate on the way in so it reads as arriving rather than snapping.
      easing: visible ? Easing.out(Easing.cubic) : Easing.in(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [visible, anim]);

  const translateY = anim.interpolate({ inputRange: [0, 1], outputRange: [420, 0] });

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={busy ? () => {} : onClose}
    >
      <View style={styles.fill} accessibilityViewIsModal>
        {/*
          The scrim. Tapping it dismisses — nothing has been sent at this point, so
          unlike the processing overlay a dismissal here is free. Guarded while busy
          so the sheet cannot be pulled out from under a confirm that is already in
          flight.
        */}
        <Animated.View style={[styles.scrim, { opacity: anim }]}>
          <Pressable
            style={styles.fill}
            onPress={busy ? undefined : onClose}
            accessibilityLabel="Dismiss"
          />
        </Animated.View>

        <Animated.View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.background,
              paddingBottom: insets.bottom + 16,
              transform: [{ translateY }],
            },
          ]}
        >
          {/* Grabber — the affordance that says "this is a sheet you can dismiss". */}
          <View style={[styles.grabber, { backgroundColor: colors.border }]} />

          <View style={styles.header}>
            <Text style={[styles.title, { color: colors.mutedForeground }]}>{title}</Text>
            <Pressable
              onPress={busy ? undefined : onClose}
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
            {/* The number, given the weight it deserves. */}
            <Text
              style={[styles.amount, { color: colors.foreground }]}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.7}
              testID="checkout-amount"
            >
              {formatNaira(amount)}
            </Text>

            {/* Breakdown */}
            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={styles.productRow}>
                {brandId ? <ProviderMark id={brandId} kind={brandKind} size={38} /> : null}
                <View style={{ flex: 1 }}>
                  <Text style={[styles.productLabel, { color: colors.mutedForeground }]}>Product</Text>
                  <Text style={[styles.productName, { color: colors.foreground }]} numberOfLines={2}>
                    {productName}
                  </Text>
                </View>
              </View>

              {rows.map((row, i) => (
                <View key={`${row.label}-${i}`}>
                  <View style={[styles.divider, { backgroundColor: colors.border }]} />
                  <View style={styles.row}>
                    <Text style={[styles.rowLabel, { color: colors.mutedForeground }]}>{row.label}</Text>
                    <Text
                      style={[
                        styles.rowValue,
                        {
                          color: row.positive
                            ? colors.success
                            : row.muted
                              ? colors.mutedForeground
                              : colors.foreground,
                        },
                      ]}
                      numberOfLines={1}
                    >
                      {row.value}
                    </Text>
                  </View>
                </View>
              ))}
            </View>

            {/*
              Funding source as its own block, not another row in the card above.
              "What am I buying" and "what is paying for it" are different questions,
              and on a wallet product the second one is where a customer checks they
              have the balance.
            */}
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
                  <Text style={[styles.sourceBalance, { color: colors.mutedForeground }]}>
                    {formatNaira(sourceBalance)}
                  </Text>
                ) : null}
              </View>
            </View>
          </ScrollView>

          <View style={styles.footer}>
            <Button
              title={confirmLabel ?? `Confirm & Pay ${formatNaira(amount)}`}
              onPress={onConfirm}
              loading={busy}
              size="lg"
              testID="checkout-confirm"
            />
          </View>
        </Animated.View>
      </View>
    </Modal>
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
    maxHeight: '90%',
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
    fontFamily: 'Outfit_700Bold',
    fontSize: 38,
    letterSpacing: -1,
    textAlign: 'center',
    marginBottom: 2,
  },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 18, overflow: 'hidden' },
  productRow: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  productLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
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
  rowLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  rowValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, flexShrink: 1, textAlign: 'right' },
  sourceLeft: { flexDirection: 'row', alignItems: 'center', gap: 11 },
  sourceIcon: { width: 32, height: 32, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  sourceName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, marginTop: 1 },
  sourceBalance: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  footer: { paddingTop: 14 },
});
