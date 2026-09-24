import { useQuery } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import { combineAccountFacts } from '@/lib/dashboardState';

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
    retry: false,
    staleTime: 10 * 60_000,
    refetchInterval: false,
  });

  return {
    accountNumber: accountQ.data?.accountNumber,
    bankName: accountQ.data?.bankName,
    accountName: accountQ.data?.accountName,
    provisioned,
    nextAction: statusQ.data?.account?.nextAction,
    provisioningError: statusQ.data?.account?.provisioningError ?? null,
    isLoading: statusQ.isLoading || accountQ.isLoading,
    facts: combineAccountFacts(
      { hasData: statusQ.data !== undefined, isPending: statusQ.isPending, isError: statusQ.isError },
      { hasData: accountQ.data !== undefined, isPending: accountQ.isPending, isError: accountQ.isError },
    ),
    statusUnavailable: !!statusQ.error && !(statusQ.error instanceof ApiError && statusQ.error.status === 404),
  };
}
