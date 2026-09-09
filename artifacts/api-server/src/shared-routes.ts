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
        /*
         * MOBILE data: a network and a phone line. Optional only because this route also carries
         * BROADBAND, which has neither — see the refinement below, which requires exactly one of the
         * two shapes. Loosening these to optional without that check would let a caller send
         * nothing identifying at all.
         */
        network: z.enum(['MTN', 'Glo', 'Airtel', '9mobile']).optional(),
        phoneNumber: z.string().min(10).optional(),
        /*
         * BROADBAND: Smile or Spectranet, plus the account number or customer ID.
         *
         * On the same route, deliberately. A broadband bundle is a data purchase — it belongs on the
         * path that already carries the idempotency mutex, PIN step-up, KYC and compliance limits,
         * fraud controls and the `data_enabled` kill switch. A second route would be a second
         * money-moving path for no gain. Broadband is separate in the UI and the catalogue; it is not
         * separate in the ledger.
         */
        provider: z.enum(['Smile', 'Spectranet']).optional(),
        customerId: z.string().min(4).max(32).optional(),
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
      }).superRefine((v, ctx) => {
        /*
         * EXACTLY ONE of the two shapes. Mobile data needs a network and a line; broadband needs a
         * provider and an account. Making all four optional for one route is only safe if something
         * insists on a coherent pair — otherwise `{ planId }` alone would parse, and the handler
         * would be deciding what the customer meant.
         *
         * "Exactly one" rather than "at least one" on purpose: a request carrying both is ambiguous
         * about which product is being bought, and guessing would put the wrong destination on a
         * purchase the customer has already confirmed.
         */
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
        // Default shape: mobile data. Both halves required, as before this route grew broadband.
        if (!v.network) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['network'], message: 'network is required' });
        if (!v.phoneNumber) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['phoneNumber'], message: 'phoneNumber is required' });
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
        /*
         * Kept in step with SUPPORTED_FREQUENCIES in subscriptions/policy.ts, which is what
         * `advanceDueDate` can actually advance. This enum used to be the narrower of the two, so
         * `daily` was advanceable and unrequestable — and the two intervals customers asked for
         * most, every two and every three weeks, existed nowhere.
         *
         * `yearly` stays even though no client offers it: existing rows carry it.
         */
        frequency: z.enum(['daily', 'weekly', 'every_2_weeks', 'every_3_weeks', 'monthly', 'yearly']),
        /*
         * The one field that decides whether the customer is charged NOW.
         *
         * The handler compares it against the clock — `startsNow = nextPaymentDate <= Date.now()`
         * — and bills the first cycle on the spot when it is not in the future. So this is a
         * money-timing input, and it was `z.any()`: `null`, `{}`, `true` and `[]` all parsed,
         * and `new Date(null)` is the Unix epoch, which is comfortably in the past. A client
         * that omitted the field or sent a null therefore asked for "schedule this" and got
         * "charge me immediately" — the shape of the report that this subscription work came
         * from, reachable without any deliberate misuse.
         *
         * `new Date(...)` of a bad string is still caught by the handler's own isNaN check;
         * this closes the cases that parse to a REAL but unintended instant, which that check
         * cannot see. A string or a Date, and it must be a date that exists.
         */
        nextPaymentDate: z
          .union([z.string().min(1), z.date()])
          .refine((v) => !Number.isNaN(new Date(v as string | Date).getTime()), {
            message: 'nextPaymentDate must be a valid date',
          }),
        /*
         * What this subscription BUYS. Required.
         *
         * ── WHY THIS IS NO LONGER OPTIONAL ────────────────────────────────────
         *
         * It was optional, and absent meant "debit only, deliver nothing" — described as the
         * behaviour every subscription had before delivery existed, and as still right for a
         * standing commitment like rent that the customer only wants tracked.
         *
         * That reading does not survive looking at what the debit does. The engine charges
         * `fromWalletId: wallet, toWalletId: null` and, with no target, vends nothing at all.
         * PulsePay does not pay anybody's landlord, so the money leaves the customer's wallet
         * and stops. `engine.ts` states the principle itself, in the branch that refuses an
         * unusable target: "charging on the hope that delivery works anyway would be theft."
         * Charging with no target at all cannot be held to a lower standard than charging with
         * a broken one.
         *
         * And every creation surface pointed at the wrong thing. The mobile modal and the web
         * dialog collected a free-text name — "Netflix, Spotify, rent…" — an amount and a
         * frequency, and no biller fields whatsoever. So every subscription a customer made
         * deliberately, as opposed to by switching on auto-renew while paying a bill, was one
         * that took money every cycle and bought nothing.
         *
         * Tracking a commitment PulsePay does not pay is a reminder. It moves no money, and if
         * that product is wanted it needs its own thing that says so.
         *
         * `billerParams` is a loose record here because its required fields differ per
         * biller; the authority on whether a target is usable is `resolveBillerTarget`
         * (subscriptions/billerTarget.ts), which the create handler calls and which the
         * biller calls again on every cycle. Validating the shape in two places with two
         * different rules is how a target that passes creation fails silently at billing
         * time for ever.
         */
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
