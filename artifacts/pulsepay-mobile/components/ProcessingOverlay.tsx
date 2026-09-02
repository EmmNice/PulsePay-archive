import React from 'react';
import { ActivityIndicator, Modal, StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * The screen a customer sees while their money is moving.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The bug this exists to fix
 *
 * A customer bought data, typed their PIN, and then typed it a second time — because
 * nothing on screen changed. `PinPad` used its `loading` prop for exactly one thing:
 * `if (loading) return;` at the top of the key handler. No spinner, no dimming, no text.
 * And on the fourth digit it called `setPin('')`, which cleared the dots.
 *
 * So the moment the request went out, the screen showed four EMPTY dots and a keypad that
 * looked tappable and silently was not. That is not "missing feedback" — the app actively
 * signalled that nothing had been entered, then ignored every key. Retyping the PIN is the
 * only reasonable response to that, and on a slower connection it is how somebody ends up
 * authorising twice.
 *
 * ## Why an overlay rather than a spinner on the button
 *
 * Because the honest message is not "working" but "do not leave this screen". Between the
 * debit and the confirmation there is a window where the money has left and the outcome is
 * not yet known — the same window `UnconfirmedDebit` exists to explain. A small spinner
 * invites somebody to press back and try again; a full-screen state that names the amount and
 * asks them to wait does not.
 *
 * ## Why it lives in PinStepUp, not in each screen
 *
 * All six PIN-authorised flows already render `PinStepUp` and already pass `loading`. Putting
 * it there means airtime, data, electricity, cable and both transfer paths get it without a
 * per-screen change, and no future flow can forget it. A convention that depends on six
 * callers remembering is a convention that decays.
 *
 * Deliberately has no cancel button. A submitted debit cannot be called back, and offering a
 * button that implies otherwise would be a lie at the worst possible moment.
 */
export function ProcessingOverlay({
  visible,
  /** What is being authorised, e.g. "Buy 1GB (Special Plan) for 09152482522." */
  summary,
  /** Overrides the heading when a flow needs different wording. */
  title = 'Authorising your payment',
}: {
  visible: boolean;
  summary?: string;
  title?: string;
}) {
  const colors = useColors();

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      // Android's hardware back must not dismiss this: the request is already in flight and
      // there is nothing to go back to. Passing an empty handler swallows it.
      onRequestClose={() => {}}
      statusBarTranslucent
      accessibilityViewIsModal
    >
      <View style={[styles.backdrop, { backgroundColor: `${colors.background}F2` }]}>
        <View
          style={[
            styles.card,
            { backgroundColor: colors.card, borderColor: colors.border },
          ]}
          accessibilityLiveRegion="assertive"
          accessibilityLabel={`${title}. ${summary ?? ''} Please wait.`}
          testID="processing-overlay"
        >
          <View style={[styles.markRing, { borderColor: `${colors.primary}33` }]}>
            <View style={[styles.mark, { backgroundColor: `${colors.primary}1A` }]}>
              <ActivityIndicator size="large" color={colors.primary} />
            </View>
          </View>

          <Text style={[styles.title, { color: colors.foreground }]} testID="processing-title">
            {title}
          </Text>

          {summary ? (
            <Text style={[styles.summary, { color: colors.mutedForeground }]}>{summary}</Text>
          ) : null}

          {/*
            Reassurance, not an instruction.
            
            This read "Please keep this screen open until it finishes." The intent was
            good — a customer who wanders off mid-flight does not see the outcome — but
            the premise was wrong: the debit and the vend both complete server-side and
            the request carries an idempotency key, so leaving cannot lose the payment.
            
            Asking somebody to hold still for something they cannot affect makes a
            normal two-second wait feel precarious, and on a payment screen that reads
            as "this might break". Stating what is actually true removes the anxiety and
            keeps the useful half of the original message.
            
            The genuine "we do not know what happened" case is a transport failure, and
            UnconfirmedDebit handles that honestly and separately.
          */}
          <View style={[styles.hold, { backgroundColor: colors.muted, borderColor: colors.border }]}>
            <Feather name="shield" size={13} color={colors.mutedForeground} />
            <Text style={[styles.holdText, { color: colors.mutedForeground }]}>
              This continues even if you leave this screen.
            </Text>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 28 },
  card: {
    width: '100%',
    maxWidth: 340,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 30,
    paddingHorizontal: 24,
    alignItems: 'center',
    gap: 14,
  },
  markRing: {
    width: 84,
    height: 84,
    borderRadius: 42,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 2,
  },
  mark: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 18,
    textAlign: 'center',
  },
  summary: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13.5,
    lineHeight: 19,
    textAlign: 'center',
  },
  hold: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    marginTop: 4,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  holdText: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 12,
    flexShrink: 1,
  },
});
