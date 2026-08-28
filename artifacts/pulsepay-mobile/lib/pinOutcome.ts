import { ApiError } from './api';
import { toUserMessage } from './errors';

/**
 * What a failed money-out request means for the PIN keypad that is on screen.
 *
 * ## Why this exists
 *
 * Four purchase screens — airtime, data, electricity, cable — post a debit that
 * `requirePinForDebit` guards, and not one of them collected a PIN. The server
 * answered `PIN_REQUIRED` and each screen printed that sentence into the same red
 * inline slot it uses for "Enter a valid phone number". A mandatory security
 * step-up rendered as a form validation error, with nothing the customer could do
 * to satisfy it, so those four bills could not be paid at all.
 *
 * Adding a keypad to each screen is only half of it: the four codes the gate can
 * return each need different handling, and four copies of that branching would be
 * four chances to get one wrong. Hence one pure function, unit-testable without a
 * renderer, shared by all four screens — which is also how `lib/` is organised in
 * this app generally.
 *
 * ## The four codes
 *
 * From `PIN_GATE_CODES` in the server's `pinGate.ts`:
 *
 *   - `WRONG_PIN` — wrong digits. Stay on the keypad, show how many tries are
 *     left. This is the one case where `attemptsLeft` is meaningful, and it
 *     matters: the account locks for 24 hours after 4.
 *   - `PIN_REQUIRED` — we sent no PIN. Should be unreachable now that the keypad
 *     exists, but if it happens the keypad is the right place to be.
 *   - `PIN_SETUP_REQUIRED` — no PIN has ever been set. The keypad is useless;
 *     the customer needs the setup flow.
 *   - `ACCOUNT_LOCKED` — too many attempts. The keypad is worse than useless,
 *     because every further entry is refused before it is even checked.
 */
export interface PinOutcome {
  /** Sentence to show the customer. Already resolved to customer-facing copy. */
  message: string;
  /** Keep the PIN keypad mounted, with `message` on it. */
  keepPinOpen: boolean;
  /** Tries remaining before the account locks, when the server said. */
  attemptsLeft: number | null;
  /** Send the customer to set a PIN — they have none. */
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
        // Briefly true so the caller can close the pad AND redirect in one branch.
        keepPinOpen: true,
        attemptsLeft: null,
        sendToPinSetup: true,
      };

    case 'ACCOUNT_LOCKED':
      /*
       * Deliberately closes the keypad. Leaving it up invites the customer to keep
       * entering a PIN that is refused before it is compared, which teaches them
       * their correct PIN is wrong.
       */
      return { message, keepPinOpen: false, attemptsLeft: null, sendToPinSetup: false };

    default:
      /*
       * Not a PIN problem — insufficient funds, a KYC limit, a provider outage, a
       * duplicate. These belong on the form, not on the keypad: the PIN was
       * accepted and re-entering it changes nothing.
       */
      return { message, keepPinOpen: false, attemptsLeft: null, sendToPinSetup: false };
  }
}
