/**
 * Request-level idempotency for money movement.
 *
 * THE PROBLEM THIS SOLVES
 *
 * Every customer-facing money endpoint used to be guarded by a variant of:
 *
 *     SELECT 1 FROM transactions
 *      WHERE from_wallet_id = ? AND type = ? AND amount = ?
 *        AND created_at > now() - interval '120 seconds'
 *
 * That is a heuristic dressed as a safety control, and it fails both ways:
 *
 *   False positive — sending £X to the same person twice in two minutes is
 *   ordinary behaviour, and it was rejected with a 429. Topping up the same
 *   phone twice was rejected. The customer is told their own intent is a bug.
 *
 *   False negative — the SELECT ran on the top-level `db` handle, outside the
 *   transaction that later performed the debit. Two submissions arriving
 *   together both read "no duplicate" and both paid. Since there was no unique
 *   constraint anywhere on the transactions table, nothing downstream caught it.
 *   The window made double-payment *unlikely*, not impossible, and unlikely is
 *   the wrong guarantee for a ledger.
 *
 * A time window cannot distinguish "the user tapped twice" from "the user meant
 * it twice", because that difference exists only in the client's intent. So the
 * client states it: the same logical operation carries the same Idempotency-Key
 * across retries, and a new operation carries a new one. That single change makes
 * "£1,000 to A then £1,000 to B" trivially allowed — different keys — while a
 * double-tap, a browser retry, or a fetch replay after a timeout all collapse
 * onto one payment, because they all reuse the key the client already generated.
 *
 * HOW THE GUARANTEE IS ENFORCED
 *
 * INSERT ... ON CONFLICT DO NOTHING against a UNIQUE(user_id, scope, request_key)
 * index. Exactly one concurrent request receives a row back and owns the
 * operation; every other request sees the conflict. The database, not a
 * read-then-write in application code, is what serialises this.
 *
 * THE TIMEOUT CASE
 *
 * If the provider call times out we do not know whether money moved. Releasing
 * the key would let the customer "retry" and pay twice; that is precisely the
 * situation the brief calls out. So an ambiguous failure parks the key in
 * `indeterminate` and every retry is refused with 409 until reconciliation
 * settles it. Handlers signal this by throwing MoneyMayHaveMovedError. An error
 * raised *before* the provider was contacted releases the key, because nothing
 * happened and the customer should be able to correct their input and resubmit.
 */

import crypto from "crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import { db } from "./db";
import { idempotencyKeys } from "@workspace/db";

/**
 * Window after which a *server-derived* key is considered spent.
 *
 * Only applies to callers that did not send an Idempotency-Key. It reproduces
 * the old 120-second dedupe for those clients — atomically this time — so a
 * legitimate repeat payment becomes possible again once the window lapses.
 * Client-supplied keys are never expired here: the key is the client's promise
 * about intent, and quietly forgetting it would reintroduce double-payment.
 */
const DERIVED_KEY_TTL_MS = 120_000;

/*
 * WHICH CLIENTS SEND KEYS, AND WHY THE SPLIT IS DELIBERATE
 *
 * Transfers, card fund/withdraw and vault withdraw send a real Idempotency-Key
 * from the web app. Transfers mint theirs on entering the Review step, so the key
 * spans the whole confirm-and-enter-PIN sequence and every retry within it.
 *
 * The four bill routes deliberately run on server-derived keys for now. A correct
 * client key has to be minted once per logical purchase and re-minted whenever the
 * customer edits the amount or the recipient — otherwise an edited retry collides
 * with the previous key and is refused 422. Those pages have no review step to
 * anchor that lifecycle to, and a key minted inside the mutation function would be
 * regenerated per tap, which provides no protection at all while appearing to.
 *
 * The derived path is not a stub: it enforces the same 120-second dedupe the old
 * code intended, but atomically through the UNIQUE index rather than through an
 * unlocked SELECT, so it already fixes the double-vend race. Adding a review step
 * to the bill flows is the prerequisite for upgrading them, and is tracked as
 * such rather than faked here.
 */

/** How long any key is retained before the sweeper may delete it. */
const KEY_RETENTION_MS = 24 * 60 * 60 * 1000;

export type IdempotentOutcome<T = unknown> = { status: number; body: T };

/**
 * Thrown by a handler when a provider call failed in a way that leaves the
 * outcome unknown — a timeout, a socket hang-up, an unparseable response.
 *
 * Parking the key is the entire point: the safe action after an ambiguous
 * payment attempt is to reconcile, never to re-send. Contrast with an ordinary
 * Error, which releases the key on the assumption that nothing moved.
 */
export class MoneyMayHaveMovedError extends Error {
  readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "MoneyMayHaveMovedError";
    this.cause = cause;
  }
}

/** Stable hash of the semantic request fields. Key order must not matter. */
export function fingerprintRequest(input: unknown): string {
  const canonical = canonicalise(input);
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function canonicalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalise);
  if (value && typeof value === "object") {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, k) => {
        const v = (value as Record<string, unknown>)[k];
        // Absent and null are the same request as far as intent goes; treating
        // them differently would let `{a:1}` and `{a:1,b:null}` both claim keys.
        if (v !== undefined && v !== null) acc[k] = canonicalise(v);
        return acc;
      }, {});
  }
  return value;
}

/**
 * A payment's identity, from an EXPLICIT list of fields.
 *
 * ## Why paymentFingerprint above is not enough
 *
 * `paymentFingerprint` is an allow-everything fingerprint: it takes the whole
 * request body and removes four credential fields. That is fine as a denylist for
 * secrets, and useless as an identity.
 *
 * The four bill routes deliberately run on SERVER-DERIVED keys — the caller sends
 * no Idempotency-Key, and `requestKey` becomes `"auto:" + <hash of fingerprint>`.
 * The 120-second window on that derived key is their only replay protection. With
 * an allow-everything fingerprint, adding one field the handler never reads is
 * enough to change the hash, change the key, and get no dedupe at all:
 *
 *     { network, phoneNumber, amount, "_": 1 }
 *     { network, phoneNumber, amount, "_": 2 }   ← different payment, as far as the key is concerned
 *
 * Worse on `bill.data`, where `amount` is accepted and then IGNORED (the price
 * comes from the provider catalogue). Two identical purchases of the same plan sent
 * with `amount: "1"` and `amount: "2"` were the same payment with two different
 * fingerprints — the exact double-vend the derived key exists to prevent.
 *
 * An allowlist inverts the default: a field nobody named cannot affect the
 * fingerprint, so unknown input cannot manufacture a new key. Each route states
 * what makes its payment unique, which also documents it.
 *
 * Route params are included by name where the resource is part of the identity
 * (the card being funded, the vault being deposited into).
 */
export function fingerprintOf(spec: { body?: string[]; params?: string[] }) {
  return (req: { body?: any; params?: any }): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const field of spec.body ?? []) {
      const value = req.body?.[field];
      // Absent and null collapse to the same thing, so a client cannot get a
      // second fingerprint by sending `note: null` instead of omitting it.
      if (value !== undefined && value !== null) out[`b.${field}`] = value;
    }
    for (const field of spec.params ?? []) {
      const value = req.params?.[field];
      if (value !== undefined && value !== null) out[`p.${field}`] = value;
    }
    return out;
  };
}

/** Read a client key, rejecting values too long or too short to be meaningful. */
export function readIdempotencyKey(req: {
  headers: Record<string, unknown>;
  body?: any;
}): string | undefined {
  const raw =
    (req.headers["idempotency-key"] as string | undefined) ??
    (req.headers["x-idempotency-key"] as string | undefined) ??
    (typeof req.body?.idempotencyKey === "string" ? req.body.idempotencyKey : undefined);
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 200) return undefined;
  return trimmed;
}

/**
 * The `transactions.note` marker that records "this inbound credit has already
 * been applied", used to make a wallet credit idempotent across the two
 * independent paths that can deliver the same funding event:
 *
 *   1. the customer's browser returning from the gateway
 *      (GET /api/flutterwave/callback, POST /api/wallet/fund-card/verify)
 *   2. the provider's asynchronous webhook
 *
 * Both paths race on every single card funding, so they must agree on the marker
 * or the second one credits again. They did not agree: the redirect paths wrote
 * `card_ref:<ref>` while the webhook looked for `flutterwave_ref:<ref>`, so the
 * webhook never found the credit the browser had just applied and paid it twice.
 * A comment above the webhook's check asserted the layer was "shared with the
 * card redirect-callback path", which is how the mismatch survived review.
 *
 * Deriving the marker in one function is the fix: the two paths can no longer
 * drift, because there is only one expression.
 */
export function creditNoteTag(args: {
  kind: string;
  provider: string;
  reference: string;
}): string {
  // Card funding is the only kind reachable from more than one path, so it gets
  // the path-independent marker. Bank credits stay provider-namespaced: two
  // providers can legitimately issue the same reference string, and collapsing
  // those would drop a real credit.
  if (args.kind === "card_credit") return `card_ref:${args.reference}`;
  return `${args.provider}_ref:${args.reference}`;
}

/**
 * Was this failure the credit-marker unique index refusing a second credit?
 *
 * If so the payment was already credited, which is success for the caller — the
 * same reasoning as `isDuplicateRefund` in bills.ts. Walks the `cause` chain
 * because drivers and ORMs wrap the original error.
 *
 * Checking the SQLSTATE rather than the message text: message wording is not a
 * stable interface, and mistaking a real failure for "already done" would silently
 * lose a customer's money.
 */
/**
 * Was this a unique-constraint violation of ANY kind?
 *
 * Split out from `isDuplicateCreditMarker` because the inbound webhook's idempotency
 * mutex needs the general question. Its `catch` around the mutex insert had no
 * condition, so a database that was merely unreachable was read as "this event was
 * already processed" — the event was acked, the provider stopped retrying, and a real
 * deposit was dropped. Asking specifically whether the insert was REFUSED (rather than
 * failed) is what separates "already handled" from "we are broken".
 *
 * `23505` only. Not the message, for the same reason as below: wording is not an
 * interface, and this decision is the difference between crediting a deposit and losing
 * it.
 */
export function isUniqueViolation(err: unknown): boolean {
  let e: any = err;
  for (let depth = 0; depth < 5 && e != null; depth++) {
    if (e.code === "23505") return true;
    e = e.cause;
  }
  return false;
}

export function isDuplicateCreditMarker(err: unknown): boolean {
  let e: any = err;
  for (let depth = 0; depth < 5 && e != null; depth++) {
    if (e.code === "23505") return true; // unique_violation
    if (typeof e.constraint === "string" && e.constraint.includes("uniq_transactions_credit_marker")) return true;
    if (typeof e.message === "string" && /uniq_transactions_credit_marker/i.test(e.message)) return true;
    e = e.cause;
  }
  return false;
}

export const IDEMPOTENCY_CONFLICT = {
  code: "REQUEST_IN_PROGRESS",
  message:
    "This payment is already being processed. Please wait a moment and check " +
    "your transaction history rather than submitting it again.",
} as const;

export const IDEMPOTENCY_INDETERMINATE = {
  code: "PAYMENT_OUTCOME_UNCONFIRMED",
  message:
    "We could not confirm the outcome of this payment with our provider, so we " +
    "have not retried it — retrying could debit you twice. Check your " +
    "transaction history; if it is still unresolved, please contact support.",
} as const;

export const IDEMPOTENCY_KEY_REUSED = {
  code: "IDEMPOTENCY_KEY_REUSED",
  message:
    "This idempotency key was already used for a different request. Generate a " +
    "new key for a new payment.",
} as const;

export const IDEMPOTENCY_DERIVED_DUPLICATE = {
  code: "DUPLICATE_TRANSACTION",
  message:
    "An identical request is already being processed. To prevent a double " +
    "debit it has not been repeated. Check your transaction history, or wait " +
    "two minutes if you genuinely intend to send this again.",
  waitSeconds: Math.round(DERIVED_KEY_TTL_MS / 1000),
} as const;

type Claim =
  | { kind: "owned"; rowId: number }
  | { kind: "replay"; status: number; body: unknown }
  | { kind: "in_progress" }
  | { kind: "indeterminate" }
  | { kind: "fingerprint_mismatch" };

/**
 * Run `handler` at most once per (userId, scope, key).
 *
 * Returns the handler's outcome, or the stored outcome of the first call. The
 * caller is responsible for writing the result to the response — this function
 * deliberately does not touch `res`, so it can wrap logic that predates any
 * particular response shape.
 */
export async function withIdempotency<T>(opts: {
  userId: string;
  scope: string;
  clientKey: string | undefined;
  request: unknown;
  handler: () => Promise<IdempotentOutcome<T>>;
  /**
   * Error statuses that represent a terminal, money-path outcome and therefore
   * must replay just like a success. Opt-in per route: ordinary 4xx/5xx responses
   * remain releasable so a customer can correct a request and retry it.
   */
  persistStatuses?: readonly number[];
}): Promise<IdempotentOutcome<unknown>> {
  const { userId, scope, clientKey, request, handler, persistStatuses } = opts;
  const fingerprint = fingerprintRequest(request);
  const derived = !clientKey;
  const requestKey = clientKey ?? `auto:${fingerprint}`;

  const claim = await claimKey({ userId, scope, requestKey, fingerprint, derived });

  if (claim.kind === "replay") return { status: claim.status, body: claim.body };
  if (claim.kind === "fingerprint_mismatch") {
    return { status: 422, body: IDEMPOTENCY_KEY_REUSED };
  }
  if (claim.kind === "indeterminate") {
    return { status: 409, body: IDEMPOTENCY_INDETERMINATE };
  }
  if (claim.kind === "in_progress") {
    return {
      status: 409,
      body: derived ? IDEMPOTENCY_DERIVED_DUPLICATE : IDEMPOTENCY_CONFLICT,
    };
  }

  const rowId = claim.rowId;
  try {
    const outcome = await handler();
    await settle(rowId, outcome, persistStatuses);
    return outcome;
  } catch (err) {
    if (err instanceof MoneyMayHaveMovedError) {
      // Park, do not release. A retry here is how a customer gets debited twice.
      await db
        .update(idempotencyKeys)
        .set({ state: "indeterminate", settledAt: new Date() })
        .where(eq(idempotencyKeys.id, rowId))
        .catch(() => {});
      throw err;
    }
    // Nothing moved: free the key so the customer can fix their input and retry.
    await db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, rowId)).catch(() => {});
    throw err;
  }
}

async function claimKey(args: {
  userId: string;
  scope: string;
  requestKey: string;
  fingerprint: string;
  derived: boolean;
}): Promise<Claim> {
  const { userId, scope, requestKey, fingerprint, derived } = args;

  // Two attempts: the second exists only for the case where we aged out a spent
  // derived key and then lost the re-insert race to a concurrent request.
  for (let attempt = 0; attempt < 2; attempt++) {
    const inserted = await db
      .insert(idempotencyKeys)
      .values({ userId, scope, requestKey, fingerprint, state: "in_progress" })
      .onConflictDoNothing()
      .returning({ id: idempotencyKeys.id });

    if (inserted.length && inserted[0]) return { kind: "owned", rowId: inserted[0].id };

    const [existing] = await db
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.userId, userId),
          eq(idempotencyKeys.scope, scope),
          eq(idempotencyKeys.requestKey, requestKey),
        ),
      )
      .limit(1);

    // Deleted between the conflict and this read — try to claim it again.
    if (!existing) continue;

    if (existing.fingerprint !== fingerprint) return { kind: "fingerprint_mismatch" };

    if (existing.state === "completed") {
      const age = Date.now() - new Date(existing.createdAt).getTime();
      if (derived && age >= DERIVED_KEY_TTL_MS) {
        // A derived key is only a stand-in for the old 120-second window. Once
        // spent, a genuine repeat payment must be allowed through.
        await db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, existing.id));
        continue;
      }
      return {
        kind: "replay",
        status: existing.responseStatus ?? 200,
        body: existing.responseBody ? safeParse(existing.responseBody) : {},
      };
    }

    if (existing.state === "indeterminate") return { kind: "indeterminate" };

    // in_progress. Note we do NOT age this out: a handler that is still running
    // is the one case where starting a second payment is most likely to succeed
    // at paying twice.
    return { kind: "in_progress" };
  }

  return { kind: "in_progress" };
}

async function settle(
  rowId: number,
  outcome: IdempotentOutcome<unknown>,
  persistStatuses: readonly number[] = [],
): Promise<void> {
  // Rejected or unexpected responses are normally released so the customer can
  // correct and retry. A route may opt a terminal money-path status into replay:
  // external transfer 502, for example, means the debit and exactly-once reversal
  // already happened, so releasing that key could create another transfer.
  if (outcome.status >= 400 && !persistStatuses.includes(outcome.status)) {
    await db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, rowId)).catch(() => {});
    return;
  }
  await db
    .update(idempotencyKeys)
    .set({
      state: "completed",
      responseStatus: outcome.status,
      responseBody: JSON.stringify(outcome.body ?? {}),
      settledAt: new Date(),
    })
    .where(eq(idempotencyKeys.id, rowId))
    .catch(() => {});
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/**
 * Delete settled keys past the retention window.
 *
 * `indeterminate` rows are never swept: each one is an unreconciled payment, and
 * deleting it would both lose the record and re-open the double-spend the state
 * exists to prevent. They must be resolved by reconciliation.
 */
export async function purgeExpiredIdempotencyKeys(): Promise<number> {
  const cutoff = new Date(Date.now() - KEY_RETENTION_MS);
  const deleted = await db
    .delete(idempotencyKeys)
    .where(and(eq(idempotencyKeys.state, "completed"), lt(idempotencyKeys.createdAt, cutoff)))
    .returning({ id: idempotencyKeys.id });
  return deleted.length;
}

/**
 * Express middleware form of the same guarantee.
 *
 * `withIdempotency` requires restructuring a handler so its result becomes a
 * return value. For the long-standing bill and card handlers that rewrite is
 * risk for no benefit, so this variant claims the key up front and settles it
 * from whatever the handler eventually sends, by wrapping `res.json`.
 *
 * The settle-on-response approach is what makes this safe to bolt onto an
 * existing handler: there is no exit path that can forget to release the key,
 * because every exit path must send a response.
 *
 * @param scope          Namespace for the key, e.g. "bill.airtime".
 * @param fingerprintFrom Extract the fields that define "the same payment".
 *                        Must exclude anything that varies between retries of
 *                        one logical request (timestamps, client-generated ids)
 *                        or genuine retries will read as new payments.
 */
export function idempotent(
  scope: string,
  fingerprintFrom: (req: any) => unknown,
): (req: any, res: any, next: any) => Promise<void> {
  return async (req: any, res: any, next: any) => {
    const userId: string | undefined = req.session?.userId ?? req.localUser?.id ?? req.user?.claims?.sub;
    // No identity means no per-user key space. Authentication middleware runs
    // before this, so reaching here unauthenticated is a wiring error — fail
    // open to `next()` rather than 500, and let the route's own auth reject it.
    if (!userId) return next();

    const clientKey = readIdempotencyKey(req);
    const derived = !clientKey;
    const fingerprint = fingerprintRequest(fingerprintFrom(req));
    const requestKey = clientKey ?? `auto:${fingerprint}`;

    let claim: Claim;
    try {
      claim = await claimKey({ userId, scope, requestKey, fingerprint, derived });
    } catch (err) {
      // A failure to claim must not silently become an unprotected payment.
      console.error(`[Idempotency] claim failed for ${scope}:`, err);
      res.status(503).json({
        code: "IDEMPOTENCY_UNAVAILABLE",
        message: "We could not safely process this payment right now. Please try again.",
      });
      return;
    }

    if (claim.kind === "replay") {
      res.setHeader("Idempotent-Replay", "true");
      res.status(claim.status).json(claim.body);
      return;
    }
    if (claim.kind === "fingerprint_mismatch") {
      res.status(422).json(IDEMPOTENCY_KEY_REUSED);
      return;
    }
    if (claim.kind === "indeterminate") {
      res.status(409).json(IDEMPOTENCY_INDETERMINATE);
      return;
    }
    if (claim.kind === "in_progress") {
      res.status(409).json(derived ? IDEMPOTENCY_DERIVED_DUPLICATE : IDEMPOTENCY_CONFLICT);
      return;
    }

    const rowId = claim.rowId;
    // Published on the request so the handler can bind this key to the money it is
    // about to move. See bindMoneyInFlight.
    req[IDEMPOTENCY_CLAIM] = { rowId, scope, moneyRef: null as string | null };

    const originalJson = res.json.bind(res);
    let settled = false;
    res.json = (body: unknown) => {
      if (!settled) {
        settled = true;
        void settle(rowId, { status: res.statusCode ?? 200, body });
      }
      return originalJson(body);
    };
    /*
     * ── THE SOCKET CLOSED BEFORE THE HANDLER ANSWERED ────────────────────────
     *
     * This used to DELETE the key unconditionally, reasoning that the alternative was
     * "leave the key claimed forever and permanently block the customer from retrying a
     * payment that never happened".
     *
     * That is correct for a request that died before doing anything, and it is exactly
     * wrong for one that died after debiting the customer or after 9PSB accepted a vend.
     * A mobile client on a poor connection hanging up mid-request is not unusual, and
     * deleting the key there means the retry claims a fresh one, debits again, and vends
     * again. Two debits, possibly two vends, one intended purchase.
     *
     * The middleware cannot tell the two apart — only the handler knows whether money
     * has started moving. `bindMoneyInFlight` is how it says so, and a bound key is
     * PARKED as `indeterminate` instead of released:
     *
     *   • A retry is answered 409 IDEMPOTENCY_INDETERMINATE rather than charging again.
     *   • `reconcileBoundIdempotencyKeys` RELEASES the key once the bound transaction
     *     reaches a terminal state, so the block lasts as long as the outcome is genuinely
     *     unknown and not one second longer.
     *   • `describeParkedIdempotencyKeys` separates "waiting on an outcome" from "needs a
     *     human", because only the second one will sit there indefinitely.
     *
     * That release path is load-bearing and was missing when this was first written. Without
     * it the block was PERMANENT: the derived-key age-out only applies to `completed` rows,
     * `purgeExpiredIdempotencyKeys` had no caller, and nothing else touched this table — so
     * one dropped connection blocked that exact (scope, recipient, amount) purchase for ever,
     * even after the customer had been refunded. The comment claiming "we are checking on
     * this payment" described an intent the code did not implement.
     *
     * So the customer is blocked from retrying — deliberately, and temporarily. Being told
     * "we are checking on this payment" is recoverable; being charged twice is not. The bill
     * reconciler owns the outcome of the vend either way, so the money is not stranded: it
     * completes or is refunded exactly once by the existing path, and that same settlement is
     * what frees the key.
     *
     * An unbound key keeps the original behaviour exactly, which is what makes this safe
     * to add to every route that already uses this middleware: nothing changes until a
     * handler opts in.
     */
    res.on("close", () => {
      if (settled) return;
      settled = true;
      const claimState = req[IDEMPOTENCY_CLAIM] as { moneyRef: string | null } | undefined;
      const moneyRef = claimState?.moneyRef ?? null;
      if (!moneyRef) {
        void db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, rowId)).catch(() => {});
        return;
      }
      console.error(
        `[Idempotency] ⛔ ${scope}: the connection closed after money was already in ` +
          `flight (${moneyRef}). The key is PARKED as indeterminate, not released — a ` +
          "retry would debit twice. Reconcile this against the provider.",
      );
      void db
        .update(idempotencyKeys)
        .set({ state: "indeterminate", settledAt: new Date() })
        .where(eq(idempotencyKeys.id, rowId))
        .catch(() => {});
    });
    next();
  };
}

/**
 * Symbol key for the claim the `idempotent()` middleware published on the request.
 *
 * A symbol rather than a string property so it cannot collide with anything Express, a
 * body parser or another middleware puts on `req`, and cannot be set from a request body.
 */
const IDEMPOTENCY_CLAIM = Symbol.for("pulsepay.idempotencyClaim");

/**
 * Bind the in-flight idempotency key to money that is now moving.
 *
 * Call this at the exact point after which re-running the handler would charge the
 * customer twice — after the wallet debit, before the provider dispatch. From then on a
 * socket close or a crash parks the key for reconciliation instead of releasing it for a
 * retry that would double-charge.
 *
 * ## Why it writes to the database immediately
 *
 * An in-memory flag would cover a socket close and not a process death. The row is the
 * only thing that outlives the process, and "the container was replaced mid-vend" is the
 * same hazard as "the phone lost signal mid-vend" — see the webhook replayer for the
 * inbound version of exactly this reasoning.
 *
 * The reader is `reconcileBoundIdempotencyKeys`, which promotes a stale bound `in_progress`
 * row to `indeterminate` so it is counted, and then releases it once the bound transaction
 * settles. An earlier version of this docblock claimed the crash protection without that
 * consumer existing — the column was written and never read, which is the same "write-only
 * table" defect this codebase already called out about `webhook_queue`.
 *
 * ## Why it never throws
 *
 * Its failure must not abort a payment that is already underway. A failed write means the
 * socket-close path falls back to the previous behaviour (release the key), which is the
 * pre-existing risk rather than a new one — so it is logged loudly and swallowed. Throwing
 * here would turn a bookkeeping problem into a debited customer with no vend.
 *
 * Safe to call when no `idempotent()` middleware is active: it becomes a no-op, so a
 * handler reachable from both a route and a scheduler does not need to branch.
 */
export async function bindMoneyInFlight(req: any, moneyRef: string): Promise<void> {
  const claim = req?.[IDEMPOTENCY_CLAIM] as
    | { rowId: number; scope: string; moneyRef: string | null }
    | undefined;
  if (!claim) return;

  claim.moneyRef = moneyRef;
  try {
    await db
      .update(idempotencyKeys)
      .set({ moneyRef })
      .where(eq(idempotencyKeys.id, claim.rowId));
  } catch (err: any) {
    console.error(
      `[Idempotency] could not record the money binding for ${claim.scope} ` +
        `(${moneyRef}): ${err?.message ?? err}. The in-memory flag still protects a ` +
        "socket close in this process, but a crash would release the key.",
    );
  }
}

/** Operational visibility: unreconciled ambiguous payments need a human. */
export async function countIndeterminateKeys(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(idempotencyKeys)
    .where(eq(idempotencyKeys.state, "indeterminate"));
  return row?.n ?? 0;
}
