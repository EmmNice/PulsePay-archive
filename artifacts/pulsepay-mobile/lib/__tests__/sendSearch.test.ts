import { describe, expect, it } from 'vitest';
import { accountFromQuery, searchRecipients, type Beneficiary } from '../transferLogic';

const LIST: Beneficiary[] = [
  { recipientAccountNumber: '1100012388', recipientAccountName: 'Dan Ola', recipientBankCode: 'PULSEPAY', recipientBankName: 'PulsePay' },
  { recipientAccountNumber: '0008388878', recipientAccountName: 'Aminu Musa Lawal', recipientBankCode: '301', recipientBankName: 'Jaiz Bank' },
];

describe('Send Money search', () => {
  it('shows everyone for an empty query', () => {
    expect(searchRecipients(LIST, '  ')).toEqual(LIST);
  });

  it('finds by name, ignoring case', () => {
    expect(searchRecipients(LIST, 'dan').map((b) => b.recipientAccountName)).toEqual(['Dan Ola']);
  });

  it('finds by bank name', () => {
    expect(searchRecipients(LIST, 'jaiz').map((b) => b.recipientAccountName)).toEqual(['Aminu Musa Lawal']);
  });

  it('finds by part of the account number, with spaces typed in', () => {
    expect(searchRecipients(LIST, '1100 012').map((b) => b.recipientAccountName)).toEqual(['Dan Ola']);
  });

  it('does not match a number against names', () => {
    expect(searchRecipients(LIST, '999')).toEqual([]);
  });

  it('recognises a full account number, and nothing shorter or longer', () => {
    expect(accountFromQuery('0123 456 789')).toBe('0123456789');
    expect(accountFromQuery('012345678')).toBeNull();
    expect(accountFromQuery('01234567890')).toBeNull();
    expect(accountFromQuery('dan')).toBeNull();
  });
});
