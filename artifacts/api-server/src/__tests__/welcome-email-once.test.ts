/**
 * The welcome email is sent once, for the event that earned it.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The defect
 *
 * A customer of several months received "Welcome to PulsePay" three times in one
 * afternoon.
 *
 * `POST /api/onboarding/profile` is the last onboarding step AND the profile editor —
 * the card flow sends existing customers back to it to add the postcode the issuer
 * demands. Its ordering gate is a FLOOR:
 *
 *     if (stepIndex(user.onboardingStep) < stepIndex("PROFILE")) → 409
 *
 * `COMPLETE` is index 3 and `PROFILE` is index 2, so `3 < 2` is false and an account
 * that finished onboarding in May sails through, re-writes `onboardingStep:
 * "COMPLETE"`, and — before this fix — was mailed a welcome. Three saves, three
 * welcomes. Nothing deduplicated them, because the send was a direct `sendEmail` and
 * so never touched `email_outbox`, the one table with a `UNIQUE (dedupe_key)` on it.
 *
 * ## What is pinned here
 *
 * 1. The FIRST completion queues exactly one welcome.
 * 2. A REPEAT save by an already-complete customer queues nothing — and still saves
 *    their profile and answers 200, because refusing the edit would trade an email bug
 *    for a worse one.
 * 3. The dedupe key is `welcome:<userId>`: stable, derived from the account, with no
 *    timestamp in it. A key containing `Date.now()` would satisfy the unique index and
 *    guarantee nothing.
 * 4. The welcome goes through the OUTBOX, not the request path, so a rate-limited mail
 *    host means a delayed welcome rather than a silently lost one.
 *
 * ## Why real Postgres
 *
 * Point 3 is only meaningful against a real `UNIQUE (dedupe_key)` — that index is the
 * only thing that can settle two concurrent submits, which the read-then-write in the
 * handler cannot. Asserting it against a spy would test the spy.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.KYC_ENCRYPTION_KEY ??= "c".repeat(64);

const schema = await import("@workspace/db");
const { createTablesSql, dropTablesSql } = await import("./pgliteSchema.js");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

vi.mock("../securityTelemetry", () => ({
  async logSecurityEvent() {},
  getClientIp: () => "127.0.0.1",
}));

/** Rescheduling a card KYC sync is fire-and-forget in the handler and irrelevant here. */
vi.mock("../cards/kycSync", () => ({
  async retryCardKycNow() {},
}));

/**
 * The transport, so a failure here reads as "the handler tried to send inline" rather
 * than as a network error.
 *
 * This is the assertion for point 4: nothing in this suite may reach `sendEmail`. The
 * welcome must arrive as an `email_outbox` row.
 */
const inlineSends: Array<{ to: string; subject: string }> = [];
vi.mock("../email/send", () => ({
  async sendEmail(msg: { to: string; subject: string }) {
    inlineSends.push({ to: msg.to, subject: msg.subject });
    return { ok: true, id: "inline" };
  },
  async sendEmailWithAttachments(msg: { to: string; subject: string }) {
    inlineSends.push({ to: msg.to, subject: msg.subject });
    return { ok: true, id: "inline" };
  },
  transactionalFrom: () => "PulsePay <no-reply@pulsepay.com.ng>",
}));

const { registerOnboardingRoutes } = await import("../onboarding.js");

const USER = "user-welcome-1";

/**
 * The route table, captured from a stand-in for Express.
 *
 * There is no HTTP client in this package's test dependencies, and adding one to reach
 * a handler that takes `(req, res)` would buy nothing: the last function registered for
 * a path IS the handler, and calling it directly runs the same code an HTTP request
 * would. Auth is injected into `registerOnboardingRoutes`, so nothing has to be
 * defeated to get past it.
 */
type Handler = (req: any, res: any) => any;
const handlers = new Map<string, Handler>();
const fakeApp = {
  get(path: string, ...rest: Handler[]) {
    handlers.set(`GET ${path}`, rest[rest.length - 1]);
  },
  post(path: string, ...rest: Handler[]) {
    handlers.set(`POST ${path}`, rest[rest.length - 1]);
  },
} as any;

registerOnboardingRoutes(fakeApp, (_req: any, _res: any, next: any) => next(), () => USER);

interface Answer {
  status: number;
  body: any;
}

/** Invokes the profile handler and returns what it answered. */
async function saveProfile(body: Record<string, unknown>): Promise<Answer> {
  const handler = handlers.get("POST /api/onboarding/profile");
  if (!handler) throw new Error("POST /api/onboarding/profile was never registered");

  const answer: Answer = { status: 200, body: null };
  const res = {
    status(code: number) {
      answer.status = code;
      return this;
    },
    json(payload: any) {
      answer.body = payload;
      return this;
    },
  };
  await handler({ body, headers: {}, socket: {}, user: { id: USER } }, res);
  return answer;
}

/** A complete, valid profile submission. Lagos/Ikeja is a real state/LGA pair. */
const VALID_PROFILE = {
  dateOfBirth: "1994-04-12",
  gender: "Male",
  street: "14 Adeniyi Jones Avenue",
  state: "Lagos",
  lga: "Ikeja",
};

const TABLES = [(schema as any).users, (schema as any).emailOutbox, (schema as any).virtualAccounts];

async function rows(sql: string): Promise<Record<string, unknown>[]> {
  return (await client.query(sql)).rows as Record<string, unknown>[];
}

/** Queued welcome emails, oldest first. Read from the real table. */
async function queuedWelcomes(): Promise<Record<string, unknown>[]> {
  return rows(
    `SELECT dedupe_key, category, subject, to_address, user_id FROM email_outbox
     WHERE category = 'welcome' ORDER BY id`,
  );
}

/**
 * Every welcome the customer would actually receive, by whichever route it left.
 *
 * The "was not welcomed again" assertions have to be route-agnostic. Checking only the
 * outbox lets the original bug pass them for the wrong reason — it sent inline, so the
 * outbox was empty and a customer got three emails while the test reported none. This
 * counts both, so the only way to satisfy it is to not send.
 */
async function welcomesByAnyRoute(): Promise<string[]> {
  const queued = (await queuedWelcomes()).map((r) => `queued:${r.to_address}`);
  const inline = inlineSends
    .filter((s) => /welcome/i.test(s.subject))
    .map((s) => `inline:${s.to}`);
  return [...queued, ...inline];
}

async function seed(onboardingStep: string) {
  await client.exec(dropTablesSql(...TABLES));
  await client.exec(createTablesSql(...TABLES));
  await client.exec(
    `INSERT INTO users (id, email, first_name, last_name, onboarding_step, is_verified, phone_verified)
     VALUES ('${USER}', 'ada@example.com', 'Ada', 'Obi', '${onboardingStep}', true, true)`,
  );
}

beforeEach(() => {
  inlineSends.length = 0;
});

describe("finishing onboarding", () => {
  beforeEach(async () => {
    await seed("PROFILE");
  });

  it("queues exactly one welcome email", async () => {
    const answer = await saveProfile(VALID_PROFILE);
    expect(answer.status).toBe(200);
    expect(answer.body?.onboardingStep).toBe("COMPLETE");

    const welcomes = await queuedWelcomes();
    expect(welcomes).toHaveLength(1);
    expect(welcomes[0].to_address).toBe("ada@example.com");
    expect(welcomes[0].user_id).toBe(USER);
  });

  it("keys the welcome on the account, with nothing volatile in the key", async () => {
    await saveProfile(VALID_PROFILE);
    const [welcome] = await queuedWelcomes();

    // Exact, not a pattern: a key carrying a timestamp or a random suffix would pass
    // `UNIQUE (dedupe_key)` every time and make the constraint decorative.
    expect(welcome.dedupe_key).toBe(`welcome:${USER}`);
  });

  it("does not put the mail on the request path", async () => {
    await saveProfile(VALID_PROFILE);

    // The response does not claim the email was sent, so there is nothing to be honest
    // about by sending inline — and inline sending is what silently dropped welcomes
    // whenever the mail host was rate-limiting.
    expect(inlineSends).toEqual([]);
    expect(await queuedWelcomes()).toHaveLength(1);
  });

  it("names the subject the template's own constant", async () => {
    const { WELCOME_EMAIL_SUBJECT } = await import("../email.js");
    await saveProfile(VALID_PROFILE);
    expect((await queuedWelcomes())[0].subject).toBe(WELCOME_EMAIL_SUBJECT);
  });
});

describe("a customer who finished onboarding months ago", () => {
  beforeEach(async () => {
    await seed("COMPLETE");
  });

  /*
   * THE REPORTED BUG. Fails against the pre-fix handler, which sent the welcome
   * whenever the row ended up `COMPLETE` — which every save does.
   */
  it("is not welcomed again when they edit their profile", async () => {
    const answer = await saveProfile({ ...VALID_PROFILE, postalCode: "100001" });

    expect(answer.status).toBe(200);
    expect(await welcomesByAnyRoute()).toEqual([]);
  });

  it("still gets the edit they came for", async () => {
    // The fix must not turn an email bug into a data-loss bug. The postcode is exactly
    // why an existing customer is sent back to this screen — the USD card issuer
    // requires it — so the save has to land.
    await saveProfile({ ...VALID_PROFILE, postalCode: "100001", city: "Ikeja" });

    const [user] = await rows(
      `SELECT postal_code, city, street_address, onboarding_step FROM users WHERE id = '${USER}'`,
    );
    expect(user.postal_code).toBe("100001");
    expect(user.city).toBe("Ikeja");
    expect(user.street_address).toBe(VALID_PROFILE.street);
    expect(user.onboarding_step).toBe("COMPLETE");
  });

  it("is not welcomed again however many times they save", async () => {
    // Three saves in an afternoon is what was actually reported.
    await saveProfile({ ...VALID_PROFILE, postalCode: "100001" });
    await saveProfile({ ...VALID_PROFILE, postalCode: "100001" });
    await saveProfile({ ...VALID_PROFILE, postalCode: "100002" });

    expect(await welcomesByAnyRoute()).toEqual([]);
  });
});

describe("the dedupe key as a second line of defence", () => {
  /*
   * The transition check is read-then-write: two concurrent submits can both observe
   * `PROFILE` and both decide to send. That race cannot be closed in application code,
   * only in the database — which is the whole reason this goes through the outbox
   * rather than staying a `sendEmail` call.
   *
   * Driven here by putting the account back to `PROFILE` and completing it a second
   * time. That is the same decision the racing request would reach, and the assertion
   * is that the row does not appear twice.
   */
  it("survives the step being completed twice", async () => {
    await seed("PROFILE");
    await saveProfile(VALID_PROFILE);
    expect(await queuedWelcomes()).toHaveLength(1);

    await client.exec(`UPDATE users SET onboarding_step = 'PROFILE' WHERE id = '${USER}'`);
    await saveProfile(VALID_PROFILE);

    expect(await queuedWelcomes()).toHaveLength(1);
  });

  it("is not the only guard, because delivered rows are pruned", async () => {
    /*
     * `pruneSentEmailOutbox` deletes `sent` rows after EMAIL_SENT_RETENTION_MS and the
     * key goes with them, so the index protects a 30-day window and no longer. The
     * customer who reported this had been registered for months — well outside it.
     * Simulated by clearing the table, which is what the pruner leaves behind.
     */
    const { EMAIL_SENT_RETENTION_MS } = await import("../email/retry.js");
    expect(EMAIL_SENT_RETENTION_MS).toBeLessThan(365 * 24 * 60 * 60_000);

    await seed("COMPLETE");
    await client.exec(`DELETE FROM email_outbox`);

    await saveProfile(VALID_PROFILE);
    expect(await welcomesByAnyRoute()).toEqual([]);
  });
});
