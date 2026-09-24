import { useAuth } from '@/context/AuthContext';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { fullName } from '@/lib/profileLogic';
import type { ReceiptOwner } from '@/lib/receiptFromTransaction';

export function useReceiptOwner(): ReceiptOwner {
  const { user } = useAuth();
  const { accountNumber } = useAccountNumber();
  return {
    accountName: fullName(user ?? {}) || null,
    accountNumber: accountNumber ?? null,
  };
}
