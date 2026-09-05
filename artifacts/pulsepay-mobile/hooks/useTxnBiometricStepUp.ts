import { useCallback, useEffect, useRef, useState } from 'react';
import * as Haptics from 'expo-haptics';
import {
  attemptTxnBiometricAuthorization,
  checkTxnBiometricAvailability,
  isTxnBiometricEnrolledHere,
  txnBiometricLabel,
  type TxnBiometricScope,
} from '@/lib/biometricPinAuth';

export type TxnBiometricStepUpState =
  | 'idle'
  | 'checking'
  | 'prompting'
  | 'succeeded'
  | 'unavailable'
  | 'failed';

/**
 * Try Face ID / fingerprint for a money-out step, once, automatically, with the
 * 4-digit transaction PIN always available underneath as the fallback.
 *
 * ## Why this is a hook and not built into PinStepUp / PinPad
 *
 * Three different screens need this behaviour — card funding, card reveal, card
 * termination (via `PinStepUp`) and both transfer flows (via the bare `PinPad`,
 * with their own inline copy). Building it into one component would mean the
 * other had to fake using it. A hook gives every one of them the same sequence —
 * check → prompt once → succeed, go unavailable, or fail — while leaving each
 * screen free to render its own "Confirm with Face ID" affordance in its own
 * layout.
 *
 * ## Why it attempts automatically, once
 *
 * The product ask is "prompt the user with biometrics first" — not "show a
 * button that then prompts". A biometric check that requires an extra tap before
 * even trying is slower than typing four digits, which defeats the point.
 *
 * "Once" matters just as much: the effect guards itself with a ref so a
 * re-render (typing in an unrelated field, a query refetching in the background)
 * cannot re-trigger the OS sheet. Retrying is something the CUSTOMER asks for,
 * via `retry`, never something the render cycle decides on its own.
 *
 * ## Why the result is delivered through a callback, not returned state
 *
 * A single-use grant nonce is exactly the kind of value that must not sit in a
 * React state slot "just in case" — it would still be there, unread, if the
 * component re-rendered for an unrelated reason before consuming it, and there is
 * no correct way to "un-render" a value that already spent itself. `onAuthorized`
 * is called exactly once, at the moment the grant is minted, and the caller is
 * expected to act on it immediately (send the request it was minted for).
 *
 * ## Why "unavailable" and "failed" are different states
 *
 * `unavailable` means there was never anything to try — no hardware, nothing
 * enrolled on this install — and the PIN pad should appear with no biometric
 * chrome at all, exactly as it did before this feature existed.
 *
 * `failed` means an attempt actually happened and did not succeed — cancelled,
 * wrong face, an expired or revoked credential. The PIN pad still appears (it is
 * the fallback the feature promises), but the screen can additionally offer to
 * try again, because there IS a credential worth retrying.
 */
export function useTxnBiometricStepUp(
  scope: TxnBiometricScope,
  promptMessage: string,
  onAuthorized?: (nonce: string) => void,
  /**
   * `enabled: false` makes this a no-op that settles straight to `unavailable`.
   *
   * For callers that must invoke the hook unconditionally — hooks cannot be
   * conditional — but only sometimes want a biometric attempt. `CheckoutSheet`'s PIN
   * step does this: it renders for every payment, and only offers biometrics when the
   * screen supplied a scope and a handler. Without this flag it would throw an OS
   * prompt on flows that never asked for one. Defaults true, so every existing call
   * site is unchanged.
   */
  options: {
    enabled?: boolean;
    /**
     * The amount about to be spent, in naira, so the grant is bound to it.
     *
     * Optional, and omitting it keeps the previous behaviour exactly — the grant is
     * then minted without an amount and the server does not compare one. Supply it
     * from the same value the debit request will send; see
     * `attemptTxnBiometricAuthorization`.
     */
    amount?: number;
  } = {},
): {
  state: TxnBiometricStepUpState;
  /** "Face ID" / "Touch ID" / "fingerprint" — the platform's own term. */
  label: string;
  /** Re-run the attempt. Safe to call from a "Try again" affordance. */
  retry: () => void;
} {
  const [state, setState] = useState<TxnBiometricStepUpState>('idle');
  const [label, setLabel] = useState('biometrics');
  const attempted = useRef(false);
  // Always call the LATEST callback identity without making it a dependency of
  // the effect below — re-running the attempt because a parent re-created an
  // inline function would mean a second OS prompt for no product reason.
  const onAuthorizedRef = useRef(onAuthorized);
  onAuthorizedRef.current = onAuthorized;

  const amount = options.amount;

  const attempt = useCallback(async (): Promise<void> => {
    setState('checking');
    try {
      const [avail, enrolledHere] = await Promise.all([
        checkTxnBiometricAvailability(),
        isTxnBiometricEnrolledHere(),
      ]);
      if (!avail.available || !enrolledHere) {
        setState('unavailable');
        return;
      }
      setLabel(txnBiometricLabel(avail.kind));
      setState('prompting');

      const result = await attemptTxnBiometricAuthorization(scope, promptMessage, amount);
      if (result.ok) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        setState('succeeded');
        onAuthorizedRef.current?.(result.nonce);
        return;
      }
      setState('failed');
    } catch {
      // Never let a biometric plumbing error strand the customer without the PIN
      // pad — the fallback must always be reachable.
      setState('failed');
    }
  }, [scope, promptMessage, amount]);

  const enabled = options.enabled ?? true;

  useEffect(() => {
    if (!enabled) {
      // Nothing to try, and nothing to advertise — same end state as no hardware.
      setState('unavailable');
      return;
    }
    if (attempted.current) return;
    attempted.current = true;
    void attempt();
  }, [attempt, enabled]);

  const retry = useCallback(() => {
    void attempt();
  }, [attempt]);

  return { state, label, retry };
}

export type { TxnBiometricScope };
