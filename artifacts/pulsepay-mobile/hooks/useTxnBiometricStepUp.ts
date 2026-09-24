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

export function useTxnBiometricStepUp(
  scope: TxnBiometricScope,
  promptMessage: string,
  onAuthorized?: (nonce: string) => void,
  options: {
    enabled?: boolean;
    amount?: number;
  } = {},
): {
  state: TxnBiometricStepUpState;
  label: string;
  retry: () => void;
} {
  const [state, setState] = useState<TxnBiometricStepUpState>('idle');
  const [label, setLabel] = useState('biometrics');
  const attempted = useRef(false);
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
      setState('failed');
    }
  }, [scope, promptMessage, amount]);

  const enabled = options.enabled ?? true;

  useEffect(() => {
    if (!enabled) {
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
