import { ApiError } from './api';
import { toUserMessage } from './errors';

export interface PinOutcome {
  message: string;
  keepPinOpen: boolean;
  attemptsLeft: number | null;
  sendToPinSetup: boolean;
}

export function describePinOutcome(err: unknown, context: 'bill' | 'transfer' | 'card' = 'bill'): PinOutcome {
  const code = err instanceof ApiError ? err.code : undefined;
  const data = err instanceof ApiError ? err.data : {};
  const attemptsLeft = typeof data.attemptsLeft === 'number' ? data.attemptsLeft : null;
  const message = toUserMessage(err, context);

  switch (code) {
    case 'WRONG_PIN':
      return { message, keepPinOpen: true, attemptsLeft, sendToPinSetup: false };

    case 'PIN_REQUIRED':
      return { message, keepPinOpen: true, attemptsLeft: null, sendToPinSetup: false };

    case 'PIN_SETUP_REQUIRED':
      return {
        message,
        keepPinOpen: true,
        attemptsLeft: null,
        sendToPinSetup: true,
      };

    case 'ACCOUNT_LOCKED':
      return { message, keepPinOpen: false, attemptsLeft: null, sendToPinSetup: false };

    default:
      return { message, keepPinOpen: false, attemptsLeft: null, sendToPinSetup: false };
  }
}
