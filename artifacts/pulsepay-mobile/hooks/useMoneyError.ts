import { useCallback } from 'react';
import { router } from 'expo-router';
import { classifyRestriction, type RestrictionAction } from '@/lib/restrictions';
import { toUserMessage, type ErrorContext } from '@/lib/errors';

export interface MoneyErrorView {
  action: RestrictionAction;
  title: string;
  message: string;
  /** Label for the primary button, or null when there is nothing useful to offer. */
  ctaLabel: string | null;
  onCta: (() => void) | null;
  /** Whether a plain "Try again" is safe to show alongside. */
  canRetry: boolean;
  /** Whether to warn that money may already have left. */
  mayHaveMoved: boolean;
}

/**
 * Turns a failed money request into a screen state with the right next step.
 *
 * Every money screen was doing `setError(err?.message)`, which collapses a dozen
 * materially different outcomes into one. The two that matter most are actively
 * dangerous when flattened:
 *
 *   • an unconfirmed outcome rendered as "Transfer failed" with the form still
 *     populated invites the customer to send the same money a second time;
 *   • a `DUPLICATE_TRANSACTION` rendered as a failure makes them chase a transfer
 *     that already succeeded, and often try again after that.
 *
 * So the hook returns a call to action rather than only a string: send them to
 * KYC, to PIN setup, to their transaction history, or nowhere at all.
 */
export function useMoneyError(context: ErrorContext = 'transfer') {
  return useCallback(
    (error: unknown): MoneyErrorView => {
      const { action, requiredTier, retryable, mayHaveMoved } =
        classifyRestriction(error);
      const message = toUserMessage(error, context);

      switch (action) {
        case 'verify-identity':
          return {
            action,
            title: 'Verification needed',
            message: requiredTier
              ? `${message} You need tier ${requiredTier} for this.`
              : message,
            ctaLabel: 'Verify my identity',
            onCta: () => router.push('/kyc'),
            canRetry: false,
            mayHaveMoved: false,
          };

        case 'set-pin':
          return {
            action,
            title: 'Set your Payment PIN',
            message,
            ctaLabel: 'Create PIN',
            onCta: () => router.push('/(auth)/pin-setup'),
            canRetry: false,
            mayHaveMoved: false,
          };

        case 'step-up':
          return {
            action,
            title: 'Confirm it is you',
            message,
            ctaLabel: 'Continue',
            onCta: null,
            canRetry: true,
            mayHaveMoved: false,
          };

        case 'blocked':
          return {
            action,
            title: 'This is not available right now',
            message,
            /*
             * No retry, and no call to action yet. Retrying a risk or compliance
             * hold is counter-productive — repeated attempts are themselves a
             * signal and can harden a temporary restriction into a longer one.
             *
             * A "Contact support" button belongs here and will be added when the
             * in-app support screens land. Pointing it at a route that does not
             * exist would crash the navigator, which is worse than not offering
             * the button, and the backend messages for these codes already say
             * what the customer should do.
             */
            ctaLabel: null,
            onCta: null,
            canRetry: false,
            mayHaveMoved: false,
          };

        case 'wait':
          return {
            action,
            title: 'Limit reached',
            message,
            ctaLabel: null,
            onCta: null,
            canRetry: false,
            mayHaveMoved: false,
          };

        case 'already-done':
          return {
            action,
            title: 'Already processed',
            message,
            ctaLabel: 'View my transactions',
            onCta: () => router.replace('/(tabs)'),
            canRetry: false,
            mayHaveMoved: false,
          };

        case 'unconfirmed':
          return {
            action,
            title: 'We are confirming this',
            message:
              'We did not get a final answer from the bank. Do not send this again — check your transaction history in a few minutes to see whether it went through.',
            ctaLabel: 'View my transactions',
            onCta: () => router.replace('/(tabs)'),
            canRetry: false,
            mayHaveMoved: true,
          };

        case 'not-sent':
          return {
            action,
            title: 'This did not go through',
            /*
             * The server's own words, not a substitute sentence: it is the only party
             * that knows the money did not leave and that the amount is being
             * returned, and it says both. The `unconfirmed` case below replaces the
             * message precisely because there the server cannot know — here it can.
             */
            message,
            ctaLabel: 'View my transactions',
            onCta: () => router.replace('/(tabs)'),
            /*
             * No retry affordance. Not because retrying is unsafe — nothing moved, so
             * it is the one failure where a second attempt cannot double-pay — but
             * because a retry on this screen reuses the idempotency key, and the
             * backend would correctly replay this same refusal for ever. A genuine
             * second attempt is a new payment, started from the beginning with a new
             * key.
             */
            canRetry: false,
            mayHaveMoved: false,
          };

        case 'use-internal-rail':
          return {
            action,
            title: 'This is a PulsePay account',
            message:
              'Send to this account from the PulsePay tab — it arrives instantly and free.',
            ctaLabel: 'Send within PulsePay',
            onCta: () => router.replace('/send-internal'),
            canRetry: false,
            mayHaveMoved: false,
          };

        default:
          return {
            action: 'retry',
            title: 'Something went wrong',
            message,
            ctaLabel: null,
            onCta: null,
            canRetry: retryable,
            mayHaveMoved,
          };
      }
    },
    [context],
  );
}
