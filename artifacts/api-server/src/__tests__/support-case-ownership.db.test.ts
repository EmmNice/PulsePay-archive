/*
 * Working a support case: one agent holds it at a time, a case held by someone else is taken over
 * only on purpose, it can be passed to another support agent, and the customer can add files only
 * when the report is new or an agent has asked for them.
 *
 * Real support routes over HTTP on in-process Postgres built from the full schema. Staff sessions
 * are stood in by headers that set the same `req.staff` the staff console gate sets.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import express from "express";
import session from "express-session";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "a".repeat(48);
const STORE_DIR = mkdtempSync(join(tmpdir(), "pp-case-"));
process.env.DOCUMENT_STORAGE = "local-disk";
process.env.DOCUMENT_STORAGE_LOCAL_ROOT = STORE_DIR;

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });
const pool = {
  query: async (text: string, params?: unknown[]) => client.query(text, params as never[]),
  connect: async () => ({ query: (t: string, p?: unknown[]) => client.query(t, p as never[]), release: () => {} }),
};
const sentEmails: Array<{ to: string; subject: string; html: string }> = [];
vi.mock("../db", () => ({ get db() { return testDb; }, pool, executeRows: async () => [] }));
vi.mock("../db.js", () => ({ get db() { return testDb; }, pool, executeRows: async () => [] }));
vi.mock("../email", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  sendEmail: async (m: any) => {
    sentEmails.push({ to: m.to, subject: m.subject, html: m.html });
    return { ok: true };
  },
}));
vi.mock("../email.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  sendEmail: async (m: any) => {
    sentEmails.push({ to: m.to, subject: m.subject, html: m.html });
    return { ok: true };
  },
}));

const { users, staffAccounts, supportTickets } = schema;
let server: Server;
let base: string;

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const STAFF = {
  sade: { id: "staff-sade", fullName: "Sade Support", roles: ["support"], department: "CUSTOMER_SUPPORT" },
  tunde: { id: "staff-tunde", fullName: "Tunde Support", roles: ["support"], department: "CUSTOMER_SUPPORT" },
  fola: { id: "staff-fola", fullName: "Fola Finance", roles: ["finance"], department: "UNASSIGNED" },
  chidi: { id: "staff-chidi", fullName: "Chidi Compliance", roles: ["compliance"], department: "COMPLIANCE" },
  ngozi: { id: "staff-ngozi", fullName: "Ngozi Engineer", roles: ["technical"], department: "ENGINEERING" },
  ola: { id: "staff-ola", fullName: "Ola Super", roles: ["super_admin"], department: "EXECUTIVE" },
} as const;
type StaffKey = keyof typeof STAFF;

beforeAll(async () => {
  const requireFromDb = createRequire(join(import.meta.dirname, "..", "..", "..", "..", "lib", "db", "package.json"));
  const kit = requireFromDb("drizzle-kit/api") as {
    generateDrizzleJson: (s: unknown) => unknown;
    generateMigration: (a: unknown, b: unknown) => Promise<string[]>;
  };
  for (const st of await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema))) {
    await client.exec(st);
  }
  await testDb.insert(users).values({
    id: "ada",
    email: "ada@example.com",
    firstName: "Ada",
    lastName: "Tester",
    isVerified: true,
    onboardingStep: "COMPLETE",
  } as never);
  let n = 1;
  for (const s of Object.values(STAFF)) {
    await testDb.insert(staffAccounts).values({
      id: s.id,
      staffId: `PP000${n++}`,
      email: `${s.id}@pulsepay.test`,
      fullName: s.fullName,
      status: "ACTIVE",
      roles: [...s.roles],
      department: s.department,
    } as never);
  }

  const { isAuthenticated, getUserId } = await import("../routes/routes.js");
  const { registerSupportRoutes } = await import("../support/routes.js");

  const app = express();
  app.use(express.json());
  app.use(session({ secret: process.env.SESSION_SECRET!, resave: false, saveUninitialized: false }));
  app.use((req: any, _res, next) => {
    const who = req.headers["x-test-user"];
    if (typeof who === "string") req.session.userId = who;
    next();
  });
  const staffOnly = (req: any, res: any, next: any) => {
    const key = req.headers["x-test-staff"] as StaffKey | undefined;
    const s = key ? STAFF[key] : undefined;
    if (!s) return res.status(403).json({ message: "staff only" });
    req.localUser = { id: s.id };
    req.staff = { ...s, roles: [...s.roles] };
    next();
  };
  registerSupportRoutes(app, {
    isAuthenticated,
    isAdminMiddleware: staffOnly,
    isSupportAdmin: staffOnly,
    checkSuspension: (_req: any, _res: any, next: any) => next(),
    getUserId,
    auditLog: async () => {},
  } as never);

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}, 120_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  rmSync(STORE_DIR, { recursive: true, force: true });
});

async function staff(who: StaffKey, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "x-test-staff": who, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

async function customer(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "x-test-user": "ada", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

async function upload(reference: string) {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(PNG)]), "receipt.png");
  const res = await fetch(`${base}/api/support/tickets/${reference}/attachments`, {
    method: "POST",
    headers: { "x-test-user": "ada" },
    body: form,
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

/** Make the report old enough that the upload window after creation has passed. */
async function age(reference: string) {
  await testDb
    .update(supportTickets)
    .set({ createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) } as never)
    .where(eq(supportTickets.reference, reference));
}

let ref = "";

describe("taking a case", () => {
  it("a case nobody has taken shows only its outline", async () => {
    const created = await customer("POST", "/api/support/tickets", {
      category: "transfer",
      issueType: "other",
      description: "My transfer did not arrive at all.",
    });
    expect(created.status).toBeLessThan(300);
    ref = created.body.reference;

    const detail = await staff("sade", "GET", `/api/admin/support/tickets/${ref}`);
    expect(detail.status).toBe(200);
    expect(detail.body.locked).toBe(true);
    expect(detail.body.ticket.reference).toBe(ref);
    expect(detail.body.messages).toBeUndefined();
    expect(detail.body.customer).toBeUndefined();
    expect(detail.body.ticket.description).toBeUndefined();
  });

  it("nothing can be done on a case before taking it", async () => {
    const reply = await staff("sade", "POST", `/api/admin/support/tickets/${ref}/messages`, { body: "Hello" });
    expect(reply.status).toBe(403);
    expect(reply.body.code).toBe("CASE_NOT_TAKEN");
    const status = await staff("sade", "PATCH", `/api/admin/support/tickets/${ref}/status`, { status: "UNDER_REVIEW" });
    expect(status.status).toBe(403);
  });

  it("a support agent takes it with their staff account, and then reads it in full", async () => {
    const take = await staff("sade", "POST", `/api/admin/support/tickets/${ref}/assign`, {});
    expect(take.status, JSON.stringify(take.body)).toBe(200);
    expect(take.body.ticket.assignedToAdminId).toBe("staff-sade");
    expect(take.body.ticket.assignedToName).toBe("Sade Support");

    const detail = await staff("sade", "GET", `/api/admin/support/tickets/${ref}`);
    expect(detail.body.locked).toBe(false);
    expect(detail.body.messages.length).toBeGreaterThan(0);
  });

  it("staff with no support role and no desk department cannot take cases", async () => {
    const take = await staff("fola", "POST", `/api/admin/support/tickets/${ref}/assign`, {});
    expect(take.status).toBe(403);
    expect(take.body.code).toBe("NOT_SUPPORT_STAFF");
  });

  it("while someone is working a case, another agent cannot take it, even with takeOver", async () => {
    const detail = await staff("tunde", "GET", `/api/admin/support/tickets/${ref}`);
    expect(detail.body.locked).toBe(true);
    expect(detail.body.ticket.assignedToName).toBe("Sade Support");
    expect(detail.body.canTakeOver).toBe(false);

    for (const body of [{}, { takeOver: true }]) {
      const res = await staff("tunde", "POST", `/api/admin/support/tickets/${ref}/assign`, body);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("CASE_HELD");
    }
  });

  it("a super admin can reassign a held case, and it is recorded", async () => {
    const detail = await staff("ola", "GET", `/api/admin/support/tickets/${ref}`);
    expect(detail.body.canTakeOver).toBe(true);
    const plain = await staff("ola", "POST", `/api/admin/support/tickets/${ref}/assign`, {});
    expect(plain.status).toBe(409);
    const over = await staff("ola", "POST", `/api/admin/support/tickets/${ref}/assign`, { takeOver: true });
    expect(over.status).toBe(200);
    expect(over.body.ticket.assignedToAdminId).toBe("staff-ola");
    expect((await staff("sade", "POST", `/api/admin/support/tickets/${ref}/messages`, { body: "x" })).status).toBe(403);
  });
});

describe("passing a case to a person", () => {
  it("lists people with the queues they work, and the departments", async () => {
    const res = await staff("ola", "GET", "/api/admin/support/agents");
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.agents.map((a: any) => [a.id, a.departments]));
    expect(byId["staff-sade"]).toEqual(["CUSTOMER_SUPPORT"]);
    expect(byId["staff-chidi"]).toEqual(["COMPLIANCE"]);
    expect(byId["staff-fola"]).toBeUndefined();
    expect(res.body.departments.map((d: any) => d.key)).toEqual(
      expect.arrayContaining(["CUSTOMER_SUPPORT", "COMPLIANCE", "ENGINEERING"]),
    );
  });

  it("refuses a person who does not work the case's department", async () => {
    const res = await staff("ola", "POST", `/api/admin/support/tickets/${ref}/transfer`, { adminId: "staff-chidi" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("NOT_IN_DEPARTMENT");
  });

  it("the holder passes it to a person, with a note for them", async () => {
    const notHolder = await staff("tunde", "POST", `/api/admin/support/tickets/${ref}/transfer`, { adminId: "staff-sade" });
    expect(notHolder.status).toBe(403);

    const res = await staff("ola", "POST", `/api/admin/support/tickets/${ref}/transfer`, {
      adminId: "staff-sade",
      note: "Card disputes are Sade's area.",
    });
    expect(res.status).toBe(200);
    expect(res.body.ticket.assignedToAdminId).toBe("staff-sade");

    const detail = await staff("sade", "GET", `/api/admin/support/tickets/${ref}`);
    expect(detail.body.locked).toBe(false);
    const note = detail.body.messages.find((m: any) => m.isInternalNote && /Card disputes/.test(m.body));
    expect(note).toBeTruthy();
    expect(detail.body.timeline.some((e: any) => e.type === "transferred")).toBe(true);

    const customerView = await customer("GET", `/api/support/tickets/${ref}`);
    expect(JSON.stringify(customerView.body)).not.toMatch(/Card disputes|Sade|Tunde|Ola/);
  });
});

describe("departments", () => {
  let deptRef = "";

  it("a case passed to Compliance leaves the support queue and is closed to support agents", async () => {
    const created = await customer("POST", "/api/support/tickets", {
      category: "transfer",
      issueType: "other",
      description: "Please check why my account was restricted.",
    });
    deptRef = created.body.reference;
    expect((await staff("sade", "POST", `/api/admin/support/tickets/${deptRef}/assign`, {})).status).toBe(200);

    const moved = await staff("sade", "POST", `/api/admin/support/tickets/${deptRef}/transfer`, {
      department: "COMPLIANCE",
      note: "Looks like a KYC hold.",
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.ticket.department).toBe("COMPLIANCE");
    expect(moved.body.ticket.assignedToAdminId).toBeNull();

    for (const who of ["sade", "tunde", "ngozi"] as const) {
      const detail = await staff(who, "GET", `/api/admin/support/tickets/${deptRef}`);
      expect(detail.status, who).toBe(403);
      expect(detail.body.code).toBe("CASE_OTHER_DEPARTMENT");
      expect(detail.body.message).toContain("Compliance");
      const take = await staff(who, "POST", `/api/admin/support/tickets/${deptRef}/assign`, {});
      expect(take.status, who).toBe(403);
      const queue = await staff(who, "GET", "/api/admin/support/tickets?filter=all");
      expect(queue.body.tickets.map((t: any) => t.reference)).not.toContain(deptRef);
    }
  });

  it("Compliance sees it in their Unassigned queue and takes it", async () => {
    const queue = await staff("chidi", "GET", "/api/admin/support/tickets?filter=unassigned");
    expect(queue.body.tickets.map((t: any) => t.reference)).toEqual([deptRef]);
    expect(queue.body.counts.unassigned).toBe(1);
    // Customer Support cases are not in Compliance's view.
    const all = await staff("chidi", "GET", "/api/admin/support/tickets?filter=all");
    expect(all.body.tickets.map((t: any) => t.reference)).toEqual([deptRef]);

    const take = await staff("chidi", "POST", `/api/admin/support/tickets/${deptRef}/assign`, {});
    expect(take.status).toBe(200);
    const detail = await staff("chidi", "GET", `/api/admin/support/tickets/${deptRef}`);
    expect(detail.body.locked).toBe(false);
    expect(detail.body.ticket.departmentLabel).toBe("Compliance");
    expect(detail.body.messages.some((m: any) => /KYC hold/.test(m.body))).toBe(true);
  });

  it("can go to a named person in another department, who must work that department", async () => {
    const wrong = await staff("chidi", "POST", `/api/admin/support/tickets/${deptRef}/transfer`, {
      department: "ENGINEERING",
      adminId: "staff-sade",
    });
    expect(wrong.status).toBe(400);

    const res = await staff("chidi", "POST", `/api/admin/support/tickets/${deptRef}/transfer`, {
      department: "ENGINEERING",
      adminId: "staff-ngozi",
    });
    expect(res.status).toBe(200);
    expect(res.body.ticket.department).toBe("ENGINEERING");
    expect(res.body.ticket.assignedToAdminId).toBe("staff-ngozi");
    expect((await staff("chidi", "GET", `/api/admin/support/tickets/${deptRef}`)).status).toBe(403);
    expect((await staff("ngozi", "GET", `/api/admin/support/tickets/${deptRef}`)).body.locked).toBe(false);
  });

  it("a super admin sees every department's cases and can filter by department", async () => {
    const all = await staff("ola", "GET", "/api/admin/support/tickets?filter=all");
    expect(all.body.tickets.map((t: any) => t.reference)).toEqual(expect.arrayContaining([ref, deptRef]));
    const eng = await staff("ola", "GET", "/api/admin/support/tickets?filter=all&department=ENGINEERING");
    expect(eng.body.tickets.map((t: any) => t.reference)).toEqual([deptRef]);
  });

  it("the case number opens the case for the department that has it, and nobody else", async () => {
    const bare = deptRef.replace(/^PP-/, "");
    const byNumber = await staff("ngozi", "GET", `/api/admin/support/tickets/${bare}`);
    expect(byNumber.status).toBe(200);
    expect(byNumber.body.ticket.reference).toBe(deptRef);
    expect((await staff("sade", "GET", `/api/admin/support/tickets/${bare}`)).status).toBe(403);
    expect((await staff("ngozi", "GET", "/api/admin/support/tickets/PP-000001")).status).toBe(404);
  });
});

describe("closing uploads on a new report", () => {
  it("holds even inside the window after the report is made", async () => {
    const created = await customer("POST", "/api/support/tickets", {
      category: "transfer",
      issueType: "other",
      description: "New report to test closing uploads.",
    });
    const r = created.body.reference;
    expect((await customer("GET", `/api/support/tickets/${r}`)).body.canAddAttachments).toBe(true);
    expect((await staff("tunde", "POST", `/api/admin/support/tickets/${r}/assign`, {})).status).toBe(200);
    const close = await staff("tunde", "POST", `/api/admin/support/tickets/${r}/customer-uploads`, { open: false });
    expect(close.status).toBe(200);

    expect((await customer("GET", `/api/support/tickets/${r}`)).body.canAddAttachments).toBe(false);
    const res = await upload(r);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("ATTACHMENTS_CLOSED");

    // Opening again works.
    await staff("tunde", "POST", `/api/admin/support/tickets/${r}/customer-uploads`, { open: true });
    expect((await upload(r)).status).toBe(201);
  });
});

describe("files from the customer", () => {
  it("the customer cannot reply on the case; replies are by email", async () => {
    const res = await customer("POST", `/api/support/tickets/${ref}/messages`, { body: "hello" });
    expect(res.status).toBe(410);
  });

  it("closes uploads once the report is no longer new", async () => {
    await age(ref);
    const view = await customer("GET", `/api/support/tickets/${ref}`);
    expect(view.body.canAddAttachments).toBe(false);
    const res = await upload(ref);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("ATTACHMENTS_CLOSED");
  });

  it("asking for information opens uploads and sends one email with the case number and the agent's words", async () => {
    sentEmails.length = 0;
    const ask = await staff("sade", "POST", `/api/admin/support/tickets/${ref}/messages`, {
      body: "Please send a screenshot of the debit alert from your other bank.",
      requestInformation: true,
      allowUploads: true,
    });
    expect(ask.status, JSON.stringify(ask.body)).toBe(200);
    expect(ask.body.ticket.status).toBe("ACTION_REQUIRED");
    expect(ask.body.ticket.customerUploadsOpen).toBe(true);

    await new Promise((r) => setTimeout(r, 200));
    const toAda = sentEmails.filter((e) => e.to === "ada@example.com");
    expect(toAda).toHaveLength(1);
    expect(toAda[0].subject).toContain(ref);
    expect(toAda[0].html).toContain("debit alert from your other bank");

    const view = await customer("GET", `/api/support/tickets/${ref}`);
    expect(view.body.canAddAttachments).toBe(true);
    expect(view.body.status).toBe("waiting_for_you");
  });

  it("the notice opens the case and goes to the phone too", async () => {
    const rows = await client.query<{ title: string; body: string; action_target: string; action_label: string }>(
      `SELECT title, body, action_target, action_label FROM notifications
        WHERE user_id = 'ada' AND title = 'We need a bit more information'`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].action_target).toBe(`/support/${ref}`);
    expect(rows.rows[0].action_label).toBe("View case");
    const push = await client.query(`SELECT 1 FROM push_outbox WHERE user_id = 'ada' AND title = 'We need a bit more information'`);
    expect(push.rows).toHaveLength(1);
  });

  it("the customer's file goes on the case and the case returns to review", async () => {
    const res = await upload(ref);
    expect(res.status).toBe(201);
    const detail = await staff("sade", "GET", `/api/admin/support/tickets/${ref}`);
    expect(detail.body.ticket.status).toBe("UNDER_REVIEW");
    expect(detail.body.customerAttachments.length).toBe(1);
    expect(detail.body.timeline.some((e: any) => e.type === "customer_upload")).toBe(true);
  });

  it("the agent can close uploads again", async () => {
    const res = await staff("sade", "POST", `/api/admin/support/tickets/${ref}/customer-uploads`, { open: false });
    expect(res.status).toBe(200);
    expect((await upload(ref)).status).toBe(409);
  });

  it("the customer's timeline never carries staff notes", async () => {
    const view = await customer("GET", `/api/support/tickets/${ref}`);
    for (const e of view.body.timeline) expect(e.detail).toBeNull();
  });
});

describe("resolving a case tells the customer", () => {
  it("sends the full resolution in-app, on the phone and by email, with a way back to the case", async () => {
    sentEmails.length = 0;
    const outcomes = await staff("sade", "GET", "/api/admin/support/resolution-outcomes");
    const upheld = outcomes.body.outcomes.find((o: any) => o.upheld && !o.refundIssued) ?? outcomes.body.outcomes[0];
    const resolution =
      "Your transfer reached the other bank this morning. The delay was on the receiving bank's side, and the money is in your friend's account now.";
    const res = await staff("sade", "PATCH", `/api/admin/support/tickets/${ref}/status`, {
      status: "RESOLVED",
      resolution,
      resolutionCode: upheld.code,
      ...(upheld.refundIssued ? { refundAmount: 100 } : {}),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await new Promise((r) => setTimeout(r, 200));

    const rows = await client.query<{ body: string; action_target: string }>(
      `SELECT body, action_target FROM notifications WHERE user_id = 'ada' AND title = 'Your case has been resolved'`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].body).toContain(resolution);
    expect(rows.rows[0].action_target).toBe(`/support/${ref}`);
    expect((await client.query(`SELECT 1 FROM push_outbox WHERE user_id = 'ada' AND title = 'Your case has been resolved'`)).rows).toHaveLength(1);
    // One notice and one email, not a "we replied" on top of "resolved".
    expect(sentEmails.filter((e) => e.to === "ada@example.com")).toHaveLength(1);
    expect(sentEmails[0].subject).toContain(ref);
    const replied = await client.query(
      `SELECT 1 FROM notifications WHERE user_id = 'ada' AND title = 'Our support team has replied'`,
    );
    expect(replied.rows).toHaveLength(0);

    const view = await customer("GET", `/api/support/tickets/${ref}`);
    expect(view.body.resolution).toBe(resolution);
    expect(view.body.canAddAttachments).toBe(false);
  });
});
