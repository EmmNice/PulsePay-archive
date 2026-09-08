import { z } from 'zod';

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
      responses: {
        200: z.any(),
        404: errorSchemas.notFound,
      },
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
        network: z.enum(['MTN', 'Glo', 'Airtel', '9mobile']),
        phoneNumber: z.string().min(10),
        planId: z.string(),
        /*
         * Optional, and IGNORED by the server.
         *
         * It used to be required and the web client never sent it — so zod
         * rejected every web data purchase before the handler ran. It was also
         * the pricing hole: plan and amount were independent client values, so a
         * caller could pick the 20GB bundle and name their own price.
         *
         * The price now comes from the provider's catalogue for the given number
         * (dataPlans.ts). The field stays accepted so the mobile app, which does
         * send it, keeps working without a coordinated release.
         */
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
      }),
      responses: { 201: z.any(), 400: errorSchemas.validation },
    },
    electricity: {
      method: 'POST' as const,
      path: '/api/electricity/pay',
      input: z.object({
        disco: z.string(),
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
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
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
        name: z.string(),
        amount: z.string(),
        frequency: z.string(),
        /*
         * Kept in step with the api-server contract, where the reasoning lives: this field
         * decides whether the first cycle is billed immediately, so `z.any()` let a null — the
         * Unix epoch once through `new Date()` — read as "charge me now".
         *
         * The web app does not create subscriptions today (this screen is display-only), but a
         * client-side mirror that is laxer than the server is how the next caller written
         * against it inherits the bug.
         */
        nextPaymentDate: z
          .union([z.string().min(1), z.date()])
          .refine((v) => !Number.isNaN(new Date(v as string | Date).getTime()), {
            message: 'nextPaymentDate must be a valid date',
          }),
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
