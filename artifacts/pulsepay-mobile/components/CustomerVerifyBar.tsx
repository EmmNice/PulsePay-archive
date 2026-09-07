import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { api } from '@/lib/api';

/**
 * A meter / smartcard number, with the account holder's name confirmed under it.
 *
 * ## Why this matters more than it looks
 *
 * A meter number and an IUC number are long digit strings with no checksum. Paying the
 * wrong one is effectively unrecoverable — the value lands on a stranger's meter, and the
 * only remedy is a dispute against a customer nobody can identify. Until now the app
 * asked for eleven-or-so digits and paid whatever was typed.
 *
 * The provider can say whose account a number belongs to. This asks BEFORE the money
 * moves and shows the answer as a name, so the customer confirms something they can
 * actually recognise instead of re-reading digits they have already mistyped once.
 *
 * ## Why "cannot verify" is not "invalid"
 *
 * Three outcomes, three different treatments, and conflating them turns this feature
 * into a false accusation:
 *
 *   - **found** → the name, in the success colour. Confirmation.
 *   - **not found** → a warning, because the number is very probably wrong. This is the
 *     one worth interrupting for.
 *   - **unavailable / unsupported** → NOTHING. Not a warning, not an error. The provider
 *     being unreachable says nothing about the number, and a payment path that fails
 *     closed on a verification outage would take electricity and cable down with it —
 *     bills people pay under time pressure.
 *
 * ## Why it is debounced and keyed
 *
 * Verification is a billable provider call. Firing per keystroke would spend a lookup on
 * every prefix of the number. The request is debounced, and an in-flight response for a
 * number the customer has since changed is discarded rather than shown against the new
 * one — the bug that would otherwise display the previous meter's owner beside the
 * current meter's digits.
 */

export type VerifyState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'found'; name: string; detail?: string }
  | { kind: 'not_found' }
  | { kind: 'unavailable' };

/**
 * Long enough to be worth asking about. Below this it is still being typed.
 *
 * Ten, because that is the shortest identifier any biller on the platform actually
 * issues: DStv and GOtv IUC numbers are 10 digits, prepaid meter numbers are 11 to
 * 13, and a Smile account number is 11. It was 8, which fired the lookup two keystrokes into a number nobody has finished
 * typing — and each attempt is a billable provider call against a rate-limited endpoint,
 * spent on a prefix whose answer is discarded a moment later.
 *
 * The failure mode if a biller ever issues something shorter is deliberately gentle: the
 * bar stays idle, `onVerified` reports null, and the payment is NOT blocked — an
 * unverified number has always been payable. So the cost of this floor being too high for
 * some future biller is a missing confirmation, not a broken screen.
 */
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
  /** The `${provider}:${type}` key the payment will use. Verification needs the same one. */
  productKey: string | null;
  /**
   * What the identifier is made of.
   *
   * Meter and IUC numbers are digits, so `'digits'` is the default and the two bill screens that
   * already use this bar are untouched. Spectranet issues ALPHANUMERIC customer IDs, and stripping
   * non-digits from one of those would send a truncated identifier to the provider and then report
   * the customer's correct ID as not found — a false accusation produced entirely by this component.
   *
   * It also decides the keyboard: a number pad in front of a field that needs letters is a dead end
   * with no visible cause.
   */
  identifier?: 'digits' | 'alphanumeric';
  itemId?: string;
  /**
   * The confirmed name, or null. Passed up so the screen can carry it onto the checkout
   * sheet — the name is the thing worth restating at the moment of payment.
   */
  onVerified?: (name: string | null) => void;
  /**
   * The lookup's state, so the screen can gate its Pay button.
   *
   * Reported separately from `onVerified` because a null name is four different situations —
   * still typing, in flight, genuinely not found, or the provider is unreachable — and only
   * two of them are a reason to stop the customer paying. See the note on gating in
   * app/cable.tsx.
   */
  onStateChange?: (state: VerifyState['kind']) => void;
  /**
   * What to call the thing in the "we could not find this ___" warning.
   *
   * Derived from `kind` when omitted, which covered two kinds and would have called a Smile account
   * number a "meter" the moment a third was added.
   */
  noun?: string;
  /**
   * An optional glyph inside the input. There is deliberately no default: it used to be
   * `'hash'`, which drew a `#` against every meter and smartcard number as if the field
   * expected one — meter numbers do not carry a hash, so it was decoration that read as a
   * required prefix. Screens that genuinely want an icon pass one; the bill screens do not.
   */
  leftIcon?: keyof typeof Feather.glyphMap;
}) {
  const colors = useColors();
  const [state, setState] = useState<VerifyState>({ kind: 'idle' });

  /*
   * One setter, so a branch cannot update the visible state and forget to tell the screen.
   * The screen's Pay button is gated on this, and a missed transition would strand the
   * customer on a disabled button with no way to work out why.
   */
  const applyState = (next: VerifyState) => {
    setState(next);
    onStateChange?.(next.kind);
  };

  /*
   * Identifies the request the customer is currently waiting on. A response whose token
   * no longer matches is dropped — without this, a slow lookup for the previous number
   * lands after a fast one for the new number and names the wrong account holder.
   */
  const token = useRef(0);
  /*
   * What actually gets sent. Digits-only for meters and smartcards; letters and digits kept for a
   * broadband customer ID, which can contain both.
   */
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

        if (token.current !== current) return; // superseded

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
        // unsupported / unavailable — say nothing about validity.
        applyState({ kind: 'unavailable' });
        onVerified?.(null);
      } catch {
        if (token.current !== current) return;
        applyState({ kind: 'unavailable' });
        onVerified?.(null);
      }
    }, DEBOUNCE_MS);

    return () => clearTimeout(timer);
    // `onVerified` is deliberately not a dependency: screens pass an inline function, and
    // depending on it would re-run this effect — and re-spend a provider call — on every
    // unrelated render.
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

      {/*
        The name, INSIDE the flow rather than in an alert. It is a confirmation, not an
        interruption — the customer reads it and carries on.
      */}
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
      {/*
        `unavailable` renders nothing, deliberately. See the docblock: an outage on our
        side must never read as a verdict on the customer's number.
      */}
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
  input: { flex: 1, fontFamily: 'Outfit_600SemiBold', fontSize: 16, letterSpacing: 0.4, padding: 0 },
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
  name: { fontFamily: 'Outfit_700Bold', fontSize: 15.5 },
  detail: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, marginTop: 1 },
  warn: { flex: 1, fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, lineHeight: 18 },
});
