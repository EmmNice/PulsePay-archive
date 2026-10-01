import { useCallback } from 'react';
import { router } from 'expo-router';
import { classifyRestriction, type RestrictionAction } from '@/lib/restrictions';
import { toUserMessage, type ErrorContext } from '@/lib/errors';

export interface MoneyErrorView {
  action: RestrictionAction;
  title: string;
  message: string;
  ctaLabel: string | null;
  onCta: (() => void) | null;
  canRetry: boolean;
  mayHaveMoved: boolean;
}

export function useMoneyError(context: ErrorContext = 'transfer') {
  return useCallback(
    (error: unknown, hints: { account?: string | null } = {}): MoneyErrorView => {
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
            message,
            ctaLabel: 'View my transactions',
            onCta: () => router.replace('/(tabs)'),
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
            // Carry the account number across, so the customer is not asked to type it again.
            onCta: () =>
              router.replace(
                hints.account
                  ? { pathname: '/send-internal', params: { account: String(hints.account) } }
                  : '/send-internal',
              ),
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
