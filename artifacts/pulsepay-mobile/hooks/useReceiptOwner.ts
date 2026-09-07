import { useAuth } from '@/context/AuthContext';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { fullName } from '@/lib/profileLogic';
import type { ReceiptOwner } from '@/lib/receiptFromTransaction';

/**
 * The customer's own name and account number — a receipt's "from".
 *
 * Neither is on the transaction row: the ledger records which wallet moved, not who owns it. Every
 * screen that produces a receipt therefore has to assemble the same two fields from the session and
 * the account query, and a screen that forgets produces a document with no sender on it — valid,
 * and noticeably weaker as evidence.
 *
 * One hook so that cannot happen per-screen, and so `buildTransactionReceipt` stays pure: it takes
 * the owner as data rather than reaching for a React context, which is what keeps the fields on a
 * document customers rely on unit-testable.
 */
export function useReceiptOwner(): ReceiptOwner {
  const { user } = useAuth();
  const { accountNumber } = useAccountNumber();
  return {
    accountName: fullName(user ?? {}) || null,
    accountNumber: accountNumber ?? null,
  };
}
