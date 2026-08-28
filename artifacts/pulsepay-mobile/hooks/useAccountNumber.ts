import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';

/**
 * The customer's PulsePay account number (NUBAN), and why they don't have one yet.
 *
 * ## What this replaces
 *
 * Four screens read `user.accountNumber`, and the home screen additionally read
 * `wallet.virtualAccount.accountNumber`. **Neither field exists.** The `users`
 * table has no `account_number` column — the only account-related column is
 * `wallet_account_reference` — and `GET /api/wallet` returns the `wallets` row
 * (`id`, `userId`, `balance`, `currency`) with no join to `virtual_accounts` at
 * all. Both reads were `undefined` for every customer, always.
 *
 * The consequence was the reported bug: the balance card's condition is simply
 * `accountNumber ? … : …`, so it always took the else branch and every customer —
 * fully verified or not — was told "Verify to get your account number", with a tap
 * target leading to a KYC flow they had already completed. `account.tsx`,
 * `profile.tsx` and `settings.tsx` rendered a blank or an em dash for the same
 * reason.
 *
 * Those fields were also *declared* in `lib/types.ts`, which is why five wrong
 * reads typechecked cleanly for months. They have been deleted; this hook is the
 * replacement.
 *
 * ## Where the number actually lives
 *
 * `virtual_accounts`, served by `GET /api/virtual-account`. Provisioning is gated
 * (Tier 1, onboarding complete, BVN present, gender resolvable, 9PSB reachable)
 * and happens automatically after `POST /api/kyc/verify-otp` — but that call is
 * deliberately made *outside* the verification transaction, so it can fail without
 * un-verifying the customer. "Verified, but no account number" is therefore a real
 * state that a real customer can sit in, and nothing retries it in the background.
 *
 * ## Why it mirrors `/api/onboarding/status`
 *
 * `buildOnboardingStatus` resolves a single `nextAction` server-side. Reproducing
 * that ladder on the client would let the two disagree, so this hook forwards the
 * server's answer and lets the UI render it. This is exactly what web's
 * `AccountState.tsx` already does; mobile had no equivalent, which is why mobile
 * collapsed four distinct states into one misleading "Verify" pill.
 */
export type AccountNextAction =
  | 'NOTHING'
  | 'COMPLETE_ONBOARDING'
  | 'VERIFY_IDENTITY'
  | 'GENERATE_ACCOUNT'
  | 'RETRY_PROVISIONING';

export interface VirtualAccountInfo {
  accountNumber?: string;
  bankName?: string;
  accountName?: string;
}

export const ONBOARDING_STATUS_KEY = ['onboarding-status'] as const;
export const VIRTUAL_ACCOUNT_KEY = ['virtual-account'] as const;

export function useAccountNumber() {
  const statusQ = useQuery({
    queryKey: ONBOARDING_STATUS_KEY,
    queryFn: () =>
      api.get<{
        account?: {
          provisioned?: boolean;
          nextAction?: AccountNextAction;
          provisioningError?: string | null;
        };
        missing?: string[];
      }>('/api/onboarding/status'),
    staleTime: 60_000,
  });

  const provisioned = !!statusQ.data?.account?.provisioned;

  const accountQ = useQuery({
    queryKey: VIRTUAL_ACCOUNT_KEY,
    queryFn: () => api.get<VirtualAccountInfo>('/api/virtual-account'),
    /*
     * Only ask once the server says a row exists. `GET /api/virtual-account`
     * answers 404 when there is none, and retrying a 404 spends requests to learn
     * something we were already told.
     */
    enabled: provisioned,
    retry: false,
    staleTime: 10 * 60_000,
  });

  return {
    accountNumber: accountQ.data?.accountNumber,
    bankName: accountQ.data?.bankName,
    accountName: accountQ.data?.accountName,
    provisioned,
    /** Server-resolved: what the customer must do to get an account number. */
    nextAction: statusQ.data?.account?.nextAction,
    /** The recorded provider reason, when provisioning has been tried and failed. */
    provisioningError: statusQ.data?.account?.provisioningError ?? null,
    isLoading: statusQ.isLoading || (provisioned && accountQ.isLoading),
    /** True when the status call itself failed — distinct from "no account yet". */
    statusUnavailable: !!statusQ.error && !(statusQ.error instanceof ApiError && statusQ.error.status === 404),
  };
}
