import crypto from "crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import { db } from "./db";
import { idempotencyKeys } from "@workspace/db";

const DERIVED_KEY_TTL_MS = 120_000;

const KEY_RETENTION_MS = 24 * 60 * 60 * 1000;

export type IdempotentOutcome<T = unknown> = { status: number; body: T };

export class MoneyMayHaveMovedError extends Error {
  readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "MoneyMayHaveMovedError";
    this.cause = cause;
  }
}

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
        if (v !== undefined && v !== null) acc[k] = canonicalise(v);
        return acc;
      }, {});
  }
  return value;
}

export function fingerprintOf(spec: { body?: string[]; params?: string[] }) {
  return (req: { body?: any; params?: any }): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const field of spec.body ?? []) {
      const value = req.body?.[field];
      if (value !== undefined && value !== null) out[`b.${field}`] = value;
    }
    for (const field of spec.params ?? []) {
      const value = req.params?.[field];
      if (value !== undefined && value !== null) out[`p.${field}`] = value;
    }
    return out;
  };
}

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

export function creditNoteTag(args: {
  kind: string;
  provider: string;
  reference: string;
}): string {
  if (args.kind === "card_credit") return `card_ref:${args.reference}`;
  return `${args.provider}_ref:${args.reference}`;
}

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
    if (e.code === "23505") return true;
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

export async function withIdempotency<T>(opts: {
  userId: string;
  scope: string;
  clientKey: string | undefined;
  request: unknown;
  handler: () => Promise<IdempotentOutcome<T>>;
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
      await db
        .update(idempotencyKeys)
        .set({ state: "indeterminate", settledAt: new Date() })
        .where(eq(idempotencyKeys.id, rowId))
        .catch(() => {});
      throw err;
    }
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

    if (!existing) continue;

    if (existing.fingerprint !== fingerprint) return { kind: "fingerprint_mismatch" };

    if (existing.state === "completed") {
      const age = Date.now() - new Date(existing.createdAt).getTime();
      if (derived && age >= DERIVED_KEY_TTL_MS) {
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

    return { kind: "in_progress" };
  }

  return { kind: "in_progress" };
}

async function settle(
  rowId: number,
  outcome: IdempotentOutcome<unknown>,
  persistStatuses: readonly number[] = [],
): Promise<void> {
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

export async function purgeExpiredIdempotencyKeys(): Promise<number> {
  const cutoff = new Date(Date.now() - KEY_RETENTION_MS);
  const deleted = await db
    .delete(idempotencyKeys)
    .where(and(eq(idempotencyKeys.state, "completed"), lt(idempotencyKeys.createdAt, cutoff)))
    .returning({ id: idempotencyKeys.id });
  return deleted.length;
}

export function shouldParkBoundClaim(status: number, moneyRef: string | null): boolean {
  return !!moneyRef && status >= 400;
}

export function idempotent(
  scope: string,
  fingerprintFrom: (req: any) => unknown,
): (req: any, res: any, next: any) => Promise<void> {
  return async (req: any, res: any, next: any) => {
    const userId: string | undefined =
      req.staff?.id ??
      req.session?.userId ??
      req.localUser?.id ??
      req.user?.claims?.sub;
    if (!userId) return next();

    const clientKey = readIdempotencyKey(req);
    const derived = !clientKey;
    const fingerprint = fingerprintRequest(fingerprintFrom(req));
    const requestKey = clientKey ?? `auto:${fingerprint}`;

    let claim: Claim;
    try {
      claim = await claimKey({ userId, scope, requestKey, fingerprint, derived });
    } catch (err) {
      console.error(`[Idempotency] claim failed for ${scope}:`, err);
      res.status(503).json({
        code: "IDEMPOTENCY_UNAVAILABLE",
        message: "We could not safely process this payment right now. Please try again.",
      });
      return;
    }

    if (claim.kind === "replay") {
      res.setHeader("Idempotent-Replay", "true");
      if (claim.status === 202 && claim.body && typeof claim.body === "object") {
        const issuanceId = (claim.body as { issuanceId?: unknown }).issuanceId;
        if (typeof issuanceId === "string" && issuanceId.length > 0) {
          res.setHeader("Location", `/api/cards/issuances/${encodeURIComponent(issuanceId)}`);
        }
      }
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
    req[IDEMPOTENCY_CLAIM] = { rowId, scope, moneyRef: null as string | null };

    const originalJson = res.json.bind(res);
    let settled = false;
    res.json = (body: unknown) => {
      if (!settled) {
        settled = true;
        const status = res.statusCode ?? 200;
        const claimState = req[IDEMPOTENCY_CLAIM] as { moneyRef: string | null } | undefined;
        const moneyRef = claimState?.moneyRef ?? null;
        if (shouldParkBoundClaim(status, moneyRef)) {
          void db
            .update(idempotencyKeys)
            .set({ state: "indeterminate", settledAt: new Date() })
            .where(eq(idempotencyKeys.id, rowId))
            .catch(() => {});
        } else {
          void settle(rowId, { status, body });
        }
      }
      return originalJson(body);
    };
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

const IDEMPOTENCY_CLAIM = Symbol.for("pulsepay.idempotencyClaim");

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

export async function countIndeterminateKeys(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(idempotencyKeys)
    .where(eq(idempotencyKeys.state, "indeterminate"));
  return row?.n ?? 0;
}
