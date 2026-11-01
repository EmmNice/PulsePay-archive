import fs from "fs";
import path from "path";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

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

const sentEmails: Array<{ to: string; subject: string }> = [];
vi.mock("../email.js", () => ({
  sendEmail: async (opts: { to: string; subject: string }) => {
    sentEmails.push({ to: opts.to, subject: opts.subject });
    return { ok: true };
  },
  otpEmailHtml: () => "",
  codeEmailHtml: () => "",
}));
vi.mock("../sms.js", () => ({
  sendSms: async () => ({ ok: true }),
  smsDeliverable: () => true,
  smsOtp: () => "",
}));

const { issueCode, verifyCode, MAX_ATTEMPTS } = await import("../contactVerification.js");

const SRC = path.resolve(__dirname, "..");

const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const USER = "u1";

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
  delete process.env.TERMII_API_KEY;
  sentEmails.length = 0;
  await client.exec(`DELETE FROM contact_verifications;`);
});

async function rows(channel?: string) {
  const r = channel
    ? await client.query<any>(`SELECT * FROM contact_verifications WHERE channel = $1`, [channel])
    : await client.query<any>(`SELECT * FROM contact_verifications`);
  return r.rows;
}

describe("the PIN-reset code is stored like a credential", () => {
  it("is never written in plain text", async () => {
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });

    const [row] = await rows("PIN_RESET");
    expect(row.code_hash).toMatch(/^\$2[aby]\$/);
    expect(row.code_hash).not.toMatch(/^\d{6}$/);
    expect(row).not.toHaveProperty("code");
  });

  it("counts wrong guesses and dies, so the six-digit space cannot be walked", async () => {
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });

    for (let i = 1; i <= MAX_ATTEMPTS; i += 1) {
      const outcome = (await verifyCode({ userId: USER, channel: "PIN_RESET", code: "000000" })) as any;
      expect(outcome.ok, `guess ${i}`).toBe(false);
      expect(outcome.code, `guess ${i}`).toBe("INCORRECT");
      expect(outcome.attemptsLeft, `guess ${i}`).toBe(MAX_ATTEMPTS - i);
    }

    expect((await verifyCode({ userId: USER, channel: "PIN_RESET", code: "000000" })) as any)
      .toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
  });

  it("cannot be replayed once it has been spent", async () => {
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });
    const [row] = await rows("PIN_RESET");
    const bcrypt = (await import("bcryptjs")).default;
    await client.query(`UPDATE contact_verifications SET code_hash = $1 WHERE id = $2`, [
      await bcrypt.hash("424242", 4),
      row.id,
    ]);

    expect(await verifyCode({ userId: USER, channel: "PIN_RESET", code: "424242" })).toEqual({ ok: true });
    expect((await verifyCode({ userId: USER, channel: "PIN_RESET", code: "424242" })) as any)
      .toMatchObject({ ok: false, code: "NO_CODE" });
  });
});

describe("the PIN-reset channel is isolated from the signup channel", () => {
  it("a PIN-reset code cannot satisfy an email verification, or the reverse", async () => {
    const bcrypt = (await import("bcryptjs")).default;
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });
    await issueCode({ userId: USER, channel: "EMAIL", destination: "a@b.com" });

    const pinRow = (await rows("PIN_RESET"))[0];
    const emailRow = (await rows("EMAIL"))[0];
    await client.query(`UPDATE contact_verifications SET code_hash = $1 WHERE id = $2`, [
      await bcrypt.hash("111111", 4),
      pinRow.id,
    ]);
    await client.query(`UPDATE contact_verifications SET code_hash = $1 WHERE id = $2`, [
      await bcrypt.hash("222222", 4),
      emailRow.id,
    ]);

    expect((await verifyCode({ userId: USER, channel: "EMAIL", code: "111111" })) as any).toMatchObject({ ok: false });
    expect((await verifyCode({ userId: USER, channel: "PIN_RESET", code: "222222" })) as any).toMatchObject({ ok: false });
    expect(await verifyCode({ userId: USER, channel: "PIN_RESET", code: "111111" })).toEqual({ ok: true });
    expect(await verifyCode({ userId: USER, channel: "EMAIL", code: "222222" })).toEqual({ ok: true });
  });

  it("requesting a PIN reset does not invalidate a pending email verification", async () => {
    await issueCode({ userId: USER, channel: "EMAIL", destination: "a@b.com" });
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });

    expect(await rows("EMAIL")).toHaveLength(1);
    expect(await rows("PIN_RESET")).toHaveLength(1);
  });

  it("uses a distinct email subject, so the two codes cannot be confused", async () => {
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });
    await issueCode({ userId: USER, channel: "EMAIL", destination: "a@b.com" });

    const [pinEmail, verifyEmail] = sentEmails;
    expect(pinEmail.subject).toMatch(/Reset your PulsePay transaction PIN/i);
    expect(verifyEmail.subject).toMatch(/verification code/i);
    expect(pinEmail.subject).not.toBe(verifyEmail.subject);
  });
});

describe("the sandbox phone bypass cannot reach a PIN reset", () => {
  it("refuses the fixed sandbox code on the PIN_RESET channel", async () => {
    const bcrypt = (await import("bcryptjs")).default;
    await issueCode({ userId: USER, channel: "PIN_RESET", destination: "a@b.com" });
    const [row] = await rows("PIN_RESET");
    await client.query(`UPDATE contact_verifications SET code_hash = $1 WHERE id = $2`, [
      await bcrypt.hash("999999", 4),
      row.id,
    ]);

    process.env.SANDBOX_PHONE_OTP = "1234";
    const outcome = (await verifyCode({ userId: USER, channel: "PIN_RESET", code: "1234" })) as any;

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("INCORRECT");
    expect(Number((await rows("PIN_RESET"))[0].attempts)).toBe(1);
  });

  it("is gated on the channel rather than on the delivery transport", () => {
    const source = read("contactVerification.ts");
    expect(source).toContain('opts.channel === "PHONE" ? sandboxPhoneCode() : null');
  });
});

describe("the plaintext table is retired", () => {
  it("no source file reads or writes otp_verifications any more", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "__tests__") continue;
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        const text = read(path.relative(SRC, full));
        if (/\botpVerifications\b/.test(text)) offenders.push(path.relative(SRC, full));
      }
    };
    walk(SRC);

    expect(offenders).toEqual([]);
  });

  it("the signup verifier no longer has a plaintext fallback", () => {
    const localAuth = read("localAuth.ts");
    expect(localAuth).not.toMatch(/legacy\.code === String\(code\)/);
  });
});

describe("both PIN-reset routes are throttled per account and per address", () => {
  const routes = read("routes/routes.ts");

  function middlewareFor(routePath: string): string {
    const at = routes.indexOf(`app.post("${routePath}"`);
    expect(at, `${routePath} could not be located`).toBeGreaterThan(-1);
    return routes.slice(at, routes.indexOf("async (req", at));
  }

  it.each(["/api/pin/reset-request", "/api/pin/reset-verify"])(
    "%s carries financialLimiter and otpLimiter",
    (routePath) => {
      const middleware = middlewareFor(routePath);
      expect(middleware).toContain("isAuthenticated");
      expect(middleware).toContain("financialLimiter");
      expect(middleware).toContain("otpLimiter");
    },
  );

  it("the verify route delegates to verifyCode rather than comparing a stored code", () => {
    const at = routes.indexOf('app.post("/api/pin/reset-verify"');
    const handler = routes.slice(at, at + 3000);
    expect(handler).toContain('verifyCode({ userId, channel: req.body?.via === "sms" ? "PIN_RESET_SMS" : "PIN_RESET"');
    expect(handler).not.toMatch(/record\.code !==/);
  });

  it("still revokes every session, exempting none", () => {
    const at = routes.indexOf('app.post("/api/pin/reset-verify"');
    const handler = routes.slice(at, at + 4000);
    const call = handler.slice(handler.indexOf("applyTransferHold("));
    expect(call.slice(0, call.indexOf(");") + 1)).not.toMatch(/currentSid/);
  });

  it("the identity-OTP dispatch route is throttled too", () => {
    expect(middlewareFor("/api/kyc/tier1")).toContain("otpLimiter");
  });
});
