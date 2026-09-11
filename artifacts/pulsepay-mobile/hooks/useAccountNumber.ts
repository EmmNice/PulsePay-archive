import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import { combineAccountFacts } from '@/lib/dashboardState';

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
    refetchInterval: false,
  });

  const provisioned = !!statusQ.data?.account?.provisioned;

  const accountQ = useQuery({
    queryKey: VIRTUAL_ACCOUNT_KEY,
    queryFn: () => api.get<VirtualAccountInfo>('/api/virtual-account'),
    /*
     * ── Not gated on `provisioned` any more ───────────────────────────────────
     *
     * This carried `enabled: provisioned`, so it waited for `/api/onboarding/status` to
     * come back first. Reasonable-looking, and it made the account number on the balance
     * card the end of a THREE-hop serial chain:
     *
     *     /api/auth/me  →  /api/onboarding/status  →  /api/virtual-account
     *
     * Three round trips before a NUBAN can render, on a Nigerian mobile connection. That is
     * why the number arrived last, appearing inside a card that had already been on screen
     * for a second — the second of the two visible "pops" in the report.
     *
     * The original justification was that a 404 costs a wasted request for a customer with
     * no account yet. True, and it is the cheaper side of the trade: one 404 with
     * `retry: false`, in parallel, versus adding a whole round trip to the critical path of
     * every customer who DOES have an account — which is most of them, and all of the ones
     * looking at a balance.
     *
     * Nothing downstream changes: a 404 leaves `accountQ.data` undefined, so `accountNumber`
     * is undefined and the card renders the server's `nextAction` pill from `statusQ`,
     * exactly as before.
     */
    retry: false,
    staleTime: 10 * 60_000,
    refetchInterval: false,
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
    /*
     * Both run together now, so this is a plain disjunction rather than the previous
     * `provisioned && accountQ.isLoading` — that clause existed only because the second query
     * could not start until the first had answered.
     */
    isLoading: statusQ.isLoading || accountQ.isLoading,
    /**
     * The pair as one answer, for the dashboard's paint gate.
     *
     * Exposed as facts rather than as booleans the screen has to recombine, because getting the
     * combination wrong is what left the account number outside the gate in the first place: the
     * hook already offered `isLoading`, and the screen simply never read it.
     *
     * A 404 — a customer with no account number yet — settles `accountQ` as an error, which
     * counts as answered. That is the point: they have no NUBAN, the card must say so, and
     * waiting longer will not produce one.
     */
    facts: combineAccountFacts(
      { hasData: statusQ.data !== undefined, isPending: statusQ.isPending, isError: statusQ.isError },
      { hasData: accountQ.data !== undefined, isPending: accountQ.isPending, isError: accountQ.isError },
    ),
    /** True when the status call itself failed — distinct from "no account yet". */
    statusUnavailable: !!statusQ.error && !(statusQ.error instanceof ApiError && statusQ.error.status === 404),
  };
}
