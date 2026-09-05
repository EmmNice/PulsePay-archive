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
        /*
         * An ENUM, not a free string.
         *
         * This was `z.string()`, and that is how a real bug shipped. The route builds
         * its provider product key as `${disco}:${type}` and looks it up in
         * `bills_product_map_9psb`, whose keys are exactly these eight ids — but the
         * web app was sending its own labels, `"IKEDC (Ikeja)"` and friends, which
         * shared no value with this set at all. Nothing rejected them, so the wallet
         * was DEBITED and only then did delivery discover there was no mapping.
         *
         * Validated from the shared list so an unknown DISCO is a 400 before any money
         * moves, and so adding a DISCO is one edit rather than three.
         */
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
        /*
         * Optional, and NEVER charged — exactly like `amount` on data above.
         *
         * The price comes from the provider's catalogue for `planName`
         * (`resolveCataloguePrice`). This field used to be required AND used as a fallback
         * when the catalogue could not price a package, which made it the last path by
         * which a client-supplied figure could reach a debit. It is now read only to
         * compare against the catalogue and raise `cable_price_mismatch` telemetry when a
         * client is quoting a price it will not charge.
         *
         * Still accepted rather than rejected so the shipped mobile build, which sends it,
         * keeps working without a coordinated release.
         */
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
        /*
         * The same money contract every other route uses.
         *
         * This was a bare `z.string()` — the one monetary field on the platform
         * with no format at all. The handler then did `parseFloat(input.amount)`
         * and debited `balance - amount::numeric`, so:
         *
         *   "-500000"  → the guard `currentBalance < amountNum` is
         *                `0 < -500000` = false, so it passed, and subtracting a
         *                negative number CREDITED the wallet. Verified against
         *                Postgres: ₦1,000 became ₦501,000.
         *   "abc"      → NaN. Every NaN comparison is false, so the guard passed
         *                again, and `(NaN).toFixed(2)` is the string "NaN", which
         *                Postgres ACCEPTS as a numeric. Worse, Postgres orders NaN
         *                above every number, so `balance >= amount` is then true
         *                for any amount — every sufficiency check on the account
         *                passes forever.
         *
         * Both were reachable by any KYC-verified customer with one request, and
         * the amount was stored on the subscription row, so the recurring cron
         * repeated it every cycle.
         */
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
        frequency: z.enum(['weekly', 'monthly', 'yearly']),
        nextPaymentDate: z.any(),
        /*
         * What this subscription BUYS, when it buys anything.
         *
         * Optional, and absent means "debit only, deliver nothing" — the behaviour every
         * subscription had before delivery existed, and still the right one for a standing
         * commitment like rent that the customer only wants tracked.
         *
         * `billerParams` is a loose record here because its required fields differ per
         * biller; the authority on whether a target is usable is `resolveBillerTarget`
         * (subscriptions/billerTarget.ts), which the create handler calls and which the
         * biller calls again on every cycle. Validating the shape in two places with two
         * different rules is how a target that passes creation fails silently at billing
         * time for ever.
         */
        billerKind: z.enum(['airtime', 'data', 'cable', 'electricity']).optional(),
        billerParams: z.record(z.string(), z.union([z.string(), z.null()])).optional(),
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
