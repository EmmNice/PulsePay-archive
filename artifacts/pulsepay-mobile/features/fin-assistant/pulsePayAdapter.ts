import { CABLE_BRANDS, DISCO_BRANDS, NETWORK_BRANDS } from '@/lib/providerBrands';
import { api, BILL_REQUEST_TIMEOUT_MS, newIdempotencyKey } from '@/lib/api';
import { isIndeterminateOutcome } from '@/lib/errors';
import {
  describePurchaseOutcome,
  type PurchaseResponse,
} from '@/lib/purchaseOutcome';
import type {
  FinAssistantBank,
  FinAssistantBiller,
  FinAssistantBillerVerification,
  FinAssistantOption,
  FinAssistantPaymentResult,
  FinAssistantPlanCatalogue,
  FinAssistantQuote,
  FinAssistantRecipientResolution,
  FinPaymentAdapter,
  FinPaymentDraft,
  FinPaymentKind,
} from './types';

interface ApiDataPlanCatalogue {
  available: boolean;
  reason?: string;
  network?: string | null;
  plans?: Array<{
    planId: string;
    size: string;
    validity: string;
    price: number;
    payable?: number;
  }>;
}

interface ApiBillerCatalogue {
  billers?: Array<{
    id: string;
    name: string;
    packages?: Array<{
      itemId: string;
      planName: string;
      label: string;
      displayName?: string;
      amount: number;
    }>;
  }>;
}

const brandOptions = (brands: readonly { id: string; label: string }[]): FinAssistantOption[] =>
  brands.map(({ id, label }) => ({ id, label }));

function amountOf(value: unknown): number {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

function kindDescription(draft: FinPaymentDraft): string {
  switch (draft.kind) {
    case 'transfer':
      return `₦${draft.amount.toLocaleString('en-NG')} to ${draft.recipient?.accountName ?? 'recipient'}`;
    case 'airtime':
      return `₦${draft.amount.toLocaleString('en-NG')} ${draft.network} airtime to ${draft.phoneNumber}`;
    case 'data':
      return `${draft.planName ?? 'Data bundle'} for ${draft.phoneNumber}`;
    case 'electricity':
      return `₦${draft.amount.toLocaleString('en-NG')} ${draft.provider} electricity`;
    case 'cable':
      return `${draft.provider} ${draft.planName} subscription`;
  }
}

function purchaseResult(
  response: PurchaseResponse,
  draft: FinPaymentDraft,
): FinAssistantPaymentResult {
  const outcome = describePurchaseOutcome(response, kindDescription(draft));
  if (outcome.delivered) return { status: 'completed', message: outcome.body };
  if (String(response.status ?? '').toLowerCase() === 'refunded' ||
      String(response.status ?? '').toLowerCase() === 'failed') {
    return { status: 'refunded', message: outcome.body };
  }
  return { status: 'pending', message: outcome.body };
}

export const pulsePayFinPaymentAdapter: FinPaymentAdapter = {
  options: {
    networks: brandOptions(NETWORK_BRANDS),
    cableProviders: brandOptions(CABLE_BRANDS),
    electricityProviders: brandOptions(DISCO_BRANDS),
  },

  async getBanks() {
    const banks = await api.get<Array<{ code: string; name: string }>>('/api/transfers/banks');
    return banks.map((bank) => ({ code: bank.code, id: bank.code, label: bank.name }));
  },

  newIdempotencyKey,

  async resolveRecipient(accountNumber, bankCode) {
    const result = await api.post<{
      resolved?: boolean;
      isInternal?: boolean;
      isSelf?: boolean;
      userId?: string;
      accountNumber?: string;
      accountName?: string;
      bankCode?: string;
      bankName?: string | null;
      needsBank?: boolean;
      message?: string;
    }>('/api/transfers/resolve-account', {
      accountNumber,
      ...(bankCode ? { bankCode } : {}),
    });

    if (result.isSelf) {
      return { status: 'self', message: 'That is your own account. Choose another recipient.' };
    }
    if (result.needsBank) return { status: 'needs_bank' };
    if (!result.resolved || !result.accountName) {
      return {
        status: 'unresolved',
        message: result.message ?? "We couldn't verify that account. Check the details and try again.",
      };
    }

    if (result.isInternal && result.userId) {
      return {
        status: 'resolved',
        recipient: {
          kind: 'internal',
          accountNumber: result.accountNumber ?? accountNumber,
          accountName: result.accountName,
          bankName: result.bankName || 'PulsePay',
          bankCode: 'pulsepay',
          userId: result.userId,
        },
      };
    }

    if (!result.bankCode && !bankCode) {
      return { status: 'needs_bank' };
    }

    return {
      status: 'resolved',
      recipient: {
        kind: 'external',
        accountNumber: result.accountNumber ?? accountNumber,
        accountName: result.accountName,
        bankName: result.bankName ?? '',
        bankCode: result.bankCode ?? bankCode,
      },
    };
  },

  async getDataPlans(phoneNumber) {
    const data = await api.get<ApiDataPlanCatalogue>(
      `/api/data/plans?phone=${encodeURIComponent(phoneNumber.replace(/\D/g, ''))}`,
    );
    return {
      available: data.available === true,
      network: data.network ?? null,
      reason: data.reason,
      plans: (data.plans ?? []).map((plan) => ({
        id: plan.planId,
        label: `${plan.size} · ${plan.validity} · ₦${(plan.payable ?? plan.price).toLocaleString('en-NG')}`,
        price: plan.price,
        payable: plan.payable,
      })),
    };
  },

  async getBillers(kind) {
    const data = await api.get<ApiBillerCatalogue>(`/api/bills/catalogue?kind=${kind}`);
    return (data.billers ?? []).map((biller) => ({
      id: biller.id,
      label: biller.name,
      packages: (biller.packages ?? []).map((item) => ({
        id: item.planName,
        label: item.displayName?.trim() || item.label?.trim() || item.planName,
        price: item.amount,
        itemId: item.itemId,
        purchasable: Number.isFinite(item.amount) && item.amount > 0,
      })),
    }));
  },

  async verifyBiller(input) {
    const result = await api.post<{
      status: 'ok' | 'not_found' | 'unsupported' | 'unavailable';
      customerName?: string;
      reason?: string;
    }>('/api/bills/verify-customer', input);
    if (result.status === 'ok' && result.customerName) {
      return { status: 'ok', customerName: result.customerName };
    }
    if (result.status === 'not_found') {
      return { status: 'not_found', message: 'We could not find that customer number. Check it before paying.' };
    }
    return {
      status: 'unavailable',
      message: result.reason ?? 'Customer verification is unavailable. Please try again.',
    };
  },

  async quote({ kind, amount, billerId }): Promise<FinAssistantQuote> {
    let response: { fee?: number; total?: number; summary?: string };
    if (kind === 'electricity' || kind === 'cable') {
      if (!billerId) throw new Error('Choose a biller before continuing.');
      response = await api.get(
        `/api/bills/utility-fee?kind=${kind}&biller=${encodeURIComponent(billerId)}`,
      );
      const fee = amountOf(response.fee);
      return { amount, fee, total: amount + fee };
    }
    if (kind === 'transfer') {
      const type = billerId === 'pulsepay' ? '&type=pulsepay' : '';
      response = await api.get(
        `/api/pricing/fee-preview?${type ? `${type.slice(1)}&` : ''}amount=${encodeURIComponent(String(amount))}`,
      );
      const fee = amountOf(response.fee);
      return {
        amount,
        fee,
        total: amountOf(response.total) || amount + fee,
        note: response.summary,
      };
    }
    return { amount, fee: 0, total: amount };
  },

  async submitPayment({ draft, pin, idempotencyKey }) {
    const post = <T,>(path: string, body: Record<string, unknown>, timeoutMs?: number) =>
      api.post<T>(
        path,
        { ...body, pin },
        { idempotencyKey, ...(timeoutMs ? { timeoutMs } : {}) },
      );

    try {
      if (draft.kind === 'transfer') {
        const recipient = draft.recipient;
        if (!recipient) throw new Error('Choose and verify a recipient first.');
        if (recipient.kind === 'internal') {
          await post('/api/transfers/internal', {
            toUserId: recipient.userId,
            amount: draft.amount,
            note: draft.note?.trim() || undefined,
          });
          return {
            status: 'completed',
            message: `Your transfer to ${recipient.accountName} was submitted. Check your transaction history for the receipt.`,
          };
        }
        const result = await post<{
          success?: boolean;
          status?: 'completed' | 'pending' | 'failed';
          outcome?: 'completed' | 'pending_confirmation' | 'failed';
        }>('/api/transfers/external', {
          bankCode: recipient.bankCode,
          bankName: recipient.bankName,
          accountNumber: recipient.accountNumber,
          accountName: recipient.accountName,
          amount: draft.amount,
          narration: draft.note?.trim() || `Transfer to ${recipient.accountName}`,
        });
        if (result.status === 'pending' || result.outcome === 'pending_confirmation') {
          return {
            status: 'pending',
            message: 'Your bank transfer is being processed. Check your transaction history before trying again.',
          };
        }
        if (result.success === true && result.status === 'completed') {
          return {
            status: 'completed',
            message: `Your transfer to ${recipient.accountName} was completed.`,
          };
        }
        return {
          status: 'unknown',
          message: 'We could not confirm the transfer outcome. Check your transaction history before trying again.',
        };
      }

      let response: PurchaseResponse;
      if (draft.kind === 'airtime') {
        response = await post<PurchaseResponse>('/api/airtime/topup', {
          network: draft.network,
          phoneNumber: draft.phoneNumber,
          amount: String(draft.amount),
        }, BILL_REQUEST_TIMEOUT_MS);
      } else if (draft.kind === 'data') {
        response = await post<PurchaseResponse>('/api/data/topup', {
          network: draft.network,
          phoneNumber: draft.phoneNumber,
          planId: draft.planId,
        }, BILL_REQUEST_TIMEOUT_MS);
      } else if (draft.kind === 'electricity') {
        response = await post<PurchaseResponse>('/api/electricity/pay', {
          disco: draft.provider,
          meterNumber: draft.meterNumber,
          type: draft.meterType,
          amount: String(draft.amount),
        }, BILL_REQUEST_TIMEOUT_MS);
      } else {
        response = await post<PurchaseResponse>('/api/cable/pay', {
          provider: draft.provider,
          smartcardNumber: draft.smartcardNumber,
          planName: draft.planName,
          amount: String(draft.amount),
          ...(draft.itemId ? { itemId: draft.itemId } : {}),
        }, BILL_REQUEST_TIMEOUT_MS);
      }
      return purchaseResult(response, draft);
    } catch (error) {
      if (isIndeterminateOutcome(error)) {
        return {
          status: 'unknown',
          message: 'We could not confirm whether this payment went through. Check your transaction history before trying again.',
        };
      }
      throw error;
    }
  },
};

export function finPaymentAmount(value: string): number {
  const amount = Number(value.replace(/,/g, ''));
  return Number.isFinite(amount) ? amount : 0;
}

export function isFinPaymentKind(value: string): value is FinPaymentKind {
  return ['transfer', 'airtime', 'data', 'electricity', 'cable'].includes(value);
}
