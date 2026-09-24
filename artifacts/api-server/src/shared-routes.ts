import { z } from 'zod/v4';
import { DISCO_ID_TUPLE } from '@workspace/nigeria';

export const errorSchemas = {
  validation: z.object({
    message: z.string(),
    field: z.string().optional(),
  }),
  notFound: z.object({
    message: z.string(),
  }),
  internal: z.object({
    message: z.string(),
  }),
};

export const api = {
  wallet: {
    get: {
      method: 'GET' as const,
      path: '/api/wallet',
      responses: { 200: z.any(), 404: errorSchemas.notFound },
    },
    searchUsers: {
      method: 'GET' as const,
      path: '/api/users/search',
      input: z.object({ q: z.string() }),
      responses: {
        200: z.array(z.object({
          id: z.string(),
          email: z.string().nullable(),
          firstName: z.string().nullable(),
          lastName: z.string().nullable(),
          profileImageUrl: z.string().nullable(),
        })),
      },
    },
  },
  transactions: {
    list: {
      method: 'GET' as const,
      path: '/api/transactions',
      responses: { 200: z.array(z.any()) },
    },
    send: {
      method: 'POST' as const,
      path: '/api/transactions/send',
      input: z.object({
        toEmail: z.string().email(),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
        note: z.string().optional(),
      }),
      responses: { 201: z.any(), 400: errorSchemas.validation },
    },
    request: {
      method: 'POST' as const,
      path: '/api/transactions/request',
      input: z.object({
        fromEmail: z.string().email(),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
        note: z.string().optional(),
      }),
      responses: { 201: z.any(), 400: errorSchemas.validation },
    },
    airtime: {
      method: 'POST' as const,
      path: '/api/airtime/topup',
      input: z.object({
        network: z.enum(['MTN', 'Glo', 'Airtel', '9mobile']),
        phoneNumber: z.string().min(10),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
      }),
      responses: { 201: z.any(), 400: errorSchemas.validation },
    },
    data: {
      method: 'POST' as const,
      path: '/api/data/topup',
      input: z.object({
        network: z.enum(['MTN', 'Glo', 'Airtel', '9mobile']).optional(),
        phoneNumber: z.string().min(10).optional(),
        provider: z.enum(['Smile', 'Spectranet']).optional(),
        customerId: z.string().min(4).max(32).optional(),
        planId: z.string(),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
      }).superRefine((v, ctx) => {
        const mobile = v.network !== undefined || v.phoneNumber !== undefined;
        const broadband = v.provider !== undefined || v.customerId !== undefined;
        if (mobile && broadband) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              'Send either a mobile data purchase (network + phoneNumber) or a broadband one (provider + customerId), not both.',
          });
          return;
        }
        if (broadband) {
          if (!v.provider) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['provider'], message: 'provider is required for a broadband purchase' });
          if (!v.customerId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['customerId'], message: 'customerId is required for a broadband purchase' });
          return;
        }
        if (!v.network) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['network'], message: 'network is required' });
        if (!v.phoneNumber) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['phoneNumber'], message: 'phoneNumber is required' });
      }),
      responses: { 201: z.any(), 400: errorSchemas.validation },
    },
    electricity: {
      method: 'POST' as const,
      path: '/api/electricity/pay',
      input: z.object({
        disco: z.enum(DISCO_ID_TUPLE),
        meterNumber: z.string().min(10),
        type: z.enum(['prepaid', 'postpaid']),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
      }),
      responses: { 201: z.any(), 400: errorSchemas.validation },
    },
    cable: {
      method: 'POST' as const,
      path: '/api/cable/pay',
      input: z.object({
        provider: z.enum(['DSTV', 'GOTV', 'Startimes']),
        smartcardNumber: z.string().min(10),
        planName: z.string(),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
      }),
      responses: { 201: z.any(), 400: errorSchemas.validation },
    },
    fund: {
      method: 'POST' as const,
      path: '/api/wallet/fund',
      input: z.object({
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
        method: z.string(),
      }),
      responses: { 201: z.any(), 400: errorSchemas.validation },
    },
  },
  subscriptions: {
    list: {
      method: 'GET' as const,
      path: '/api/subscriptions',
      responses: { 200: z.array(z.any()) },
    },
    create: {
      method: 'POST' as const,
      path: '/api/subscriptions',
      input: z.object({
        name: z.string().min(1).max(120),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
        frequency: z.enum(['daily', 'weekly', 'every_2_weeks', 'every_3_weeks', 'monthly', 'yearly']),
        nextPaymentDate: z
          .union([z.string().min(1), z.date()])
          .refine((v) => !Number.isNaN(new Date(v as string | Date).getTime()), {
            message: 'nextPaymentDate must be a valid date',
          }),
        billerKind: z.enum(['airtime', 'data', 'cable', 'electricity']),
        billerParams: z.record(z.string(), z.union([z.string(), z.null()])),
      }),
      responses: { 201: z.any(), 400: errorSchemas.validation },
    },
    cancel: {
      method: 'DELETE' as const,
      path: '/api/subscriptions/:id',
      responses: { 200: z.void(), 404: errorSchemas.notFound },
    },
  },
};

export function buildUrl(path: string, params?: Record<string, string | number>): string {
  let url = path;
  if (params) {
    Object.entries(params).forEach(([key, value]) => {
      url = url.replace(`:${key}`, String(value));
    });
  }
  return url;
}
