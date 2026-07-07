import { z } from 'zod';
import { insertTransactionSchema, insertSubscriptionSchema, wallets, transactions, subscriptions, users } from './schema';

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
        200: z.custom<typeof wallets.$inferSelect & { user: typeof users.$inferSelect }>(),
        404: errorSchemas.notFound,
      },
    },
    searchUsers: {
      method: 'GET' as const,
      path: '/api/users/search',
      input: z.object({
        q: z.string()
      }),
      responses: {
        200: z.array(z.object({
          id: z.string(),
          email: z.string().nullable(),
          firstName: z.string().nullable(),
          lastName: z.string().nullable(),
          profileImageUrl: z.string().nullable()
        })),
      },
    },
  },
  transactions: {
    list: {
      method: 'GET' as const,
      path: '/api/transactions',
      responses: {
        200: z.array(z.custom<typeof transactions.$inferSelect & { 
          fromWallet?: { user: typeof users.$inferSelect },
          toWallet?: { user: typeof users.$inferSelect } 
        }>()),
      },
    },
    send: {
      method: 'POST' as const,
      path: '/api/transactions/send',
      input: z.object({
        toEmail: z.string().email(),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount"),
        note: z.string().optional(),
      }),
      responses: {
        201: z.custom<typeof transactions.$inferSelect>(),
        400: errorSchemas.validation,
      },
    },
    request: {
      method: 'POST' as const,
      path: '/api/transactions/request',
      input: z.object({
        fromEmail: z.string().email(),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount"),
        note: z.string().optional(),
      }),
      responses: {
        201: z.custom<typeof transactions.$inferSelect>(),
        400: errorSchemas.validation,
      },
    },
    airtime: {
      method: 'POST' as const,
      path: '/api/airtime/topup',
      input: z.object({
        network: z.enum(['MTN', 'Glo', 'Airtel', '9mobile']),
        phoneNumber: z.string().min(10),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount"),
      }),
      responses: {
        201: z.custom<typeof transactions.$inferSelect>(),
        400: errorSchemas.validation,
      },
    },
    data: {
      method: 'POST' as const,
      path: '/api/data/topup',
      input: z.object({
        network: z.enum(['MTN', 'Glo', 'Airtel', '9mobile']),
        phoneNumber: z.string().min(10),
        planId: z.string(),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount"),
      }),
      responses: {
        201: z.custom<typeof transactions.$inferSelect>(),
        400: errorSchemas.validation,
      },
    },
    electricity: {
      method: 'POST' as const,
      path: '/api/electricity/pay',
      input: z.object({
        disco: z.string(),
        meterNumber: z.string().min(10),
        type: z.enum(['prepaid', 'postpaid']),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount"),
      }),
      responses: {
        201: z.custom<typeof transactions.$inferSelect>(),
        400: errorSchemas.validation,
      },
    },
    cable: {
      method: 'POST' as const,
      path: '/api/cable/pay',
      input: z.object({
        provider: z.enum(['DSTV', 'GOTV', 'Startimes']),
        smartcardNumber: z.string().min(10),
        planName: z.string(),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount"),
      }),
      responses: {
        201: z.custom<typeof transactions.$inferSelect>(),
        400: errorSchemas.validation,
      },
    },
    fund: {
      method: 'POST' as const,
      path: '/api/wallet/fund',
      input: z.object({
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Invalid amount"),
        method: z.string(),
      }),
      responses: {
        201: z.custom<typeof transactions.$inferSelect>(),
        400: errorSchemas.validation,
      },
    }
  },
  subscriptions: {
    list: {
      method: 'GET' as const,
      path: '/api/subscriptions',
      responses: {
        200: z.array(z.custom<typeof subscriptions.$inferSelect>()),
      },
    },
    create: {
      method: 'POST' as const,
      path: '/api/subscriptions',
      input: insertSubscriptionSchema.pick({
        name: true,
        amount: true,
        frequency: true,
        nextPaymentDate: true,
      }),
      responses: {
        201: z.custom<typeof subscriptions.$inferSelect>(),
        400: errorSchemas.validation,
      },
    },
    cancel: {
      method: 'DELETE' as const,
      path: '/api/subscriptions/:id',
      responses: {
        200: z.void(),
        404: errorSchemas.notFound,
      },
    }
  }
};

export function buildUrl(path: string, params?: Record<string, string | number>): string {
  let url = path;
  if (params) {
    Object.entries(params).forEach(([key, value]) => {
      if (url.includes(`:${key}`)) {
        url = url.replace(`:${key}`, String(value));
      }
    });
  }
  return url;
}
