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

vi.mock("../cards/kycSync", () => ({
  enqueueAllApprovedTiers: async () => {},
  async retryCardKycNow() {},
}));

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

async function queuedWelcomes(): Promise<Record<string, unknown>[]> {
  return rows(
    `SELECT dedupe_key, category, subject, to_address, user_id FROM email_outbox
     WHERE category = 'welcome' ORDER BY id`,
  );
}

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

    expect(welcome.dedupe_key).toBe(`welcome:${USER}`);
  });

  it("does not put the mail on the request path", async () => {
    await saveProfile(VALID_PROFILE);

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

  it("is not welcomed again when they edit their profile", async () => {
    const answer = await saveProfile({ ...VALID_PROFILE, postalCode: "100001" });

    expect(answer.status).toBe(200);
    expect(await welcomesByAnyRoute()).toEqual([]);
  });

  it("still gets the edit they came for", async () => {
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
    await saveProfile({ ...VALID_PROFILE, postalCode: "100001" });
    await saveProfile({ ...VALID_PROFILE, postalCode: "100001" });
    await saveProfile({ ...VALID_PROFILE, postalCode: "100002" });

    expect(await welcomesByAnyRoute()).toEqual([]);
  });
});

describe("the dedupe key as a second line of defence", () => {
  it("survives the step being completed twice", async () => {
    await seed("PROFILE");
    await saveProfile(VALID_PROFILE);
    expect(await queuedWelcomes()).toHaveLength(1);

    await client.exec(`UPDATE users SET onboarding_step = 'PROFILE' WHERE id = '${USER}'`);
    await saveProfile(VALID_PROFILE);

    expect(await queuedWelcomes()).toHaveLength(1);
  });

  it("is not the only guard, because delivered rows are pruned", async () => {
    const { EMAIL_SENT_RETENTION_MS } = await import("../email/retry.js");
    expect(EMAIL_SENT_RETENTION_MS).toBeLessThan(365 * 24 * 60 * 60_000);

    await seed("COMPLETE");
    await client.exec(`DELETE FROM email_outbox`);

    await saveProfile(VALID_PROFILE);
    expect(await welcomesByAnyRoute()).toEqual([]);
  });
});

describe("the postcode on the profile step", () => {
  beforeEach(async () => {
    await seed("COMPLETE");
  });

  it("is refused unless it is a 6-digit Nigerian postcode, as the card issuer requires", async () => {
    const answer = await saveProfile({ ...VALID_PROFILE, postalCode: "1000" });
    expect(answer.status).toBe(400);
    expect(answer.body?.code).toBe("POSTAL_CODE_INVALID");
  });

  it("is saved as entered by the customer when valid", async () => {
    expect((await saveProfile({ ...VALID_PROFILE, postalCode: "100001" })).status).toBe(200);
    const [u] = await rows(`SELECT postal_code, postal_code_source FROM users WHERE id = '${USER}'`);
    expect(u).toMatchObject({ postal_code: "100001", postal_code_source: "USER_ENTERED" });
  });
});
