import fs from "fs";
import path from "path";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import bcrypt from "bcryptjs";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db.js", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));
vi.mock("../email.js", () => ({ sendEmail: async () => ({ sent: true }), otpEmailHtml: () => "", codeEmailHtml: () => "" }));
vi.mock("../sms.js", () => ({
  sendSms: async () => ({ sent: true }),
  smsDeliverable: () => true,
  smsOtp: () => "",
}));

const { verifyCode, MAX_ATTEMPTS } = await import("../contactVerification.js");

const SRC = path.resolve(__dirname, "..");

const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const USER = "u1";
const REAL_CODE = "123456";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE contact_verifications (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      channel varchar NOT NULL,
      destination varchar NOT NULL,
      code_hash varchar NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      expires_at timestamp NOT NULL,
      consumed_at timestamp,
      created_at timestamp DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  delete process.env.SANDBOX_PHONE_OTP;
  await client.exec(`DELETE FROM contact_verifications;`);
  const hash = await bcrypt.hash(REAL_CODE, 4);
  await client.query(
    `INSERT INTO contact_verifications (user_id, channel, destination, code_hash, expires_at)
     VALUES ($1, 'EMAIL', 'a@b.com', $2, now() + interval '10 minutes')`,
    [USER, hash],
  );
});

const attempts = async () => {
  const r = await client.query<{ attempts: number }>(
    `SELECT attempts FROM contact_verifications WHERE user_id = $1`,
    [USER],
  );
  return Number(r.rows[0].attempts);
};

const guess = (code: string) => verifyCode({ userId: USER, channel: "EMAIL", code });

describe("verification codes — one guess at a time", () => {
  it("counts down and then kills the code", async () => {
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const r = (await guess("000000")) as any;
      expect(r.ok, `guess ${i}`).toBe(false);
      expect(r.code, `guess ${i}`).toBe("INCORRECT");
      expect(r.attemptsLeft, `guess ${i}`).toBe(MAX_ATTEMPTS - i);
    }
    expect((await guess("000000")) as any).toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
  });

  it("refuses the correct code once the attempts are spent", async () => {
    for (let i = 0; i < MAX_ATTEMPTS; i++) await guess("000000");
    expect((await guess(REAL_CODE)) as any).toMatchObject({ ok: false, code: "TOO_MANY_ATTEMPTS" });
  });

  it("accepts the correct code while attempts remain", async () => {
    await guess("000000");
    expect(await guess(REAL_CODE)).toEqual({ ok: true });
    expect((await guess(REAL_CODE)) as any).toMatchObject({ code: "NO_CODE" });
  });
});

describe("verification codes — all at once, the way a script would", () => {
  it("counts every concurrent guess", async () => {
    await Promise.all(Array.from({ length: 20 }, () => guess("000000")));
    expect(await attempts()).toBeGreaterThanOrEqual(MAX_ATTEMPTS);
    expect((await guess(REAL_CODE)) as any).toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
  });

  it("compares at most MAX_ATTEMPTS guesses, however many arrive at once", async () => {
    const results = (await Promise.all(
      Array.from({ length: 20 }, () => guess("000000")),
    )) as any[];
    const compared = results.filter((r) => r.code === "INCORRECT").length;
    expect(compared).toBeLessThanOrEqual(MAX_ATTEMPTS);
    expect(results.filter((r) => r.code === "TOO_MANY_ATTEMPTS").length).toBe(20 - compared);
  });

  it("accepts a correct code only once when it is submitted twice at the same time", async () => {
    const results = await Promise.all([guess(REAL_CODE), guess(REAL_CODE)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("never reports the same remaining count to two guesses", async () => {
    const results = (await Promise.all(
      Array.from({ length: 12 }, () => guess("000000")),
    )) as any[];
    const counts = results
      .filter((r) => r.code === "INCORRECT")
      .map((r) => r.attemptsLeft)
      .filter((n) => n > 0);
    expect(new Set(counts).size).toBe(counts.length);
  });
});

describe("the password counter is advanced in SQL", () => {
  const auth = read("localAuth.ts");

  it("has no read-then-add left on either password route", () => {
    expect(auth).not.toContain("(user.passwordAttempts ?? 0) + 1");
    const helper = auth.match(/countFailedPasswordAttempt\(/g) ?? [];
    expect(helper.length).toBe(3);
  });

  it("increments the column rather than assigning a number", () => {
    expect(auth).toContain("passwordAttempts: sql`${users.passwordAttempts} + 1`");
  });

  it("fails closed if the row is gone", () => {
    expect(auth).toContain("return row?.passwordAttempts ?? LOGIN_ATTEMPT_LIMIT;");
  });
});

describe("the card PIN counter, and the freeze it triggers", () => {
  const routes = read("routes/routes.ts");
  const handler = routes.slice(routes.indexOf('app.post("/api/cards/:cardId/pin/verify"'));
  const body = handler.slice(0, handler.indexOf("\n  });"));

  it("has no read-then-add left", () => {
    expect(body).not.toContain("(card.cardPinAttempts ?? 0) + 1");
    expect(body).toContain("cardPinAttempts: sql`${virtualCards.cardPinAttempts} + 1`");
  });

  it("freezes through the lifecycle service, so the issuer blocks the card too", () => {
    expect(body).not.toMatch(/status:\s*"frozen"/);
    const freezes = body.match(/cardLifecycle\s*\n?\s*\.transition\(|cardLifecycle\.transition\(/g) ?? [];
    expect(freezes.length).toBe(2);
    expect(body).toContain('reason: "PIN_LOCKOUT"');
  });

  it("uses one named limit instead of the literal 3 in four places", () => {
    expect(body).toContain("CARD_PIN_ATTEMPT_LIMIT");
    expect(body).not.toMatch(/>= 3\b/);
  });

  it("is rate-limited, which it was not", () => {
    const decl = routes
      .split("\n")
      .find((l) => l.includes('app.post("/api/cards/:cardId/pin/verify"'));
    expect(decl).toContain("financialLimiter");
    expect(decl).toContain("checkSuspension");
  });
});
