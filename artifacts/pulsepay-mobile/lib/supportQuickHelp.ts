export type QuickHelpGroup = 'hot' | 'transaction' | 'account';

export interface QuickHelpItem {
  id: string;
  question: string;
  answer: string;
  groups: readonly QuickHelpGroup[];
}

export const QUICK_HELP: readonly QuickHelpItem[] = [
  {
    id: 'increase-limit',
    question: 'How do I increase my limit?',
    answer:
      'Your limits depend on your verification tier. Open Verification (KYC) and complete your ' +
      'BVN, NIN and any requested documents — each tier you clear raises your daily transfer and ' +
      'wallet balance limits.',
    groups: ['hot', 'account'],
  },
  {
    id: 'failed-transfer',
    question: 'My transfer has not arrived',
    answer:
      'Most transfers land within minutes. Open the transfer in your transaction history to see ' +
      'its status: if it shows failed, the money is returned to your wallet automatically. If it ' +
      "shows successful but hasn't arrived after 30 minutes, start a live chat with the reference " +
      'and we will trace it.',
    groups: ['hot', 'transaction'],
  },
  {
    id: 'change-phone',
    question: 'How do I change my phone number?',
    answer:
      'Open your Profile to request a phone-number change. For your security we may ask you to ' +
      'verify the request. If you have lost access to your old number, start a live chat and we ' +
      'will verify you another way.',
    groups: ['hot', 'account'],
  },
  {
    id: 'wrong-recipient',
    question: 'I sent money to the wrong account',
    answer:
      'Act quickly. A recall is not guaranteed once the money has landed, but the sooner you ' +
      'report it the better the chance. Start a live chat with the transaction reference and we ' +
      'will contact the receiving bank to request a reversal.',
    groups: ['transaction'],
  },
  {
    id: 'pending-transaction',
    question: 'Why is my transaction still pending?',
    answer:
      'A pending transaction is still being confirmed by the network and usually clears within a ' +
      'few minutes. Do not repeat it — if it ultimately fails you are refunded automatically. You ' +
      'can watch its status in your transaction history.',
    groups: ['transaction'],
  },
  {
    id: 'reset-pin',
    question: 'I forgot my transaction PIN',
    answer:
      'For your security a forgotten PIN cannot be shown to you — it has to be reset. Open Security ' +
      'to reset your transaction PIN. You may be asked to confirm your identity first.',
    groups: ['account'],
  },
  {
    id: 'statement',
    question: 'How do I get my statement?',
    answer:
      'You can review every transaction in your history at any time. For an official statement ' +
      'covering a specific period, start a live chat and we will send it to you.',
    groups: ['account'],
  },
  {
    id: 'business-account',
    question: 'How do I register my business?',
    answer:
      'Open the Business section to start registering your business. Have your business name and ' +
      'any registration documents ready, and we will guide you through the steps.',
    groups: ['account'],
  },
] as const;

export const QUICK_HELP_TABS: readonly { id: QuickHelpGroup; label: string }[] = [
  { id: 'hot', label: 'Hot issues' },
  { id: 'transaction', label: 'Transaction' },
  { id: 'account', label: 'Account' },
] as const;

export function quickHelpFor(group: QuickHelpGroup): QuickHelpItem[] {
  return QUICK_HELP.filter((item) => item.groups.includes(group));
}
