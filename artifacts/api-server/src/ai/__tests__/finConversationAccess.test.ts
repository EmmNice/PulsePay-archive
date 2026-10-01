import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const conv = read("ai/finConversation.ts");
const routes = read("routes/routes.ts");

describe("every read is scoped to the owner in SQL", () => {
  it("scopes the conversation list", () => {
    const fn = conv.slice(conv.indexOf("export async function listConversations"), conv.indexOf("export async function loadConversationById"));
    expect(fn).toContain("WHERE c.user_id = ${userId}");
  });

  it("scopes loading one conversation by id", () => {
    const fn = conv.slice(conv.indexOf("export async function loadConversationById"), conv.indexOf("export async function reopenConversation"));
    expect(fn).toContain("WHERE id = ${conversationId} AND user_id = ${userId}");
  });

  it("scopes reopening a conversation", () => {
    const fn = conv.slice(conv.indexOf("export async function reopenConversation"));
    expect(fn).toContain("WHERE id = ${conversationId} AND user_id = ${userId}");
    expect(fn).toContain("SET closed_at = NULL, updated_at = now()\n      WHERE id = ${conversationId} AND user_id = ${userId}");
  });

  it("scopes the active-conversation load and the new-conversation close", () => {
    expect(conv).toContain("WHERE user_id = ${userId} AND closed_at IS NULL");
  });

  it("never selects a conversation by id alone", () => {
    const bareById = [...conv.matchAll(/WHERE id = \$\{conversationId\}(?! AND user_id)/g)];
    expect(bareById.map((m) => m[0])).toEqual([]);
  });
});

describe("the routes answer 404 rather than 403 for another customer's conversation", () => {
  it("on GET /api/ai/fin/conversation/:id", () => {
    const route = routes.slice(
      routes.indexOf('app.get("/api/ai/fin/conversation/:id"'),
      routes.indexOf('app.post("/api/ai/fin/conversation/:id/open"'),
    );
    expect(route).toContain("res.status(404)");
    expect(route).not.toContain("res.status(403)");
  });

  it("on POST /api/ai/fin/conversation/:id/open", () => {
    const route = routes.slice(
      routes.indexOf('app.post("/api/ai/fin/conversation/:id/open"'),
      routes.indexOf('app.post("/api/ai/fin/conversation/new"'),
    );
    expect(route).toContain("res.status(404)");
    expect(route).not.toContain("res.status(403)");
  });

  it("requires authentication on all three history routes", () => {
    for (const decl of [
      'app.get("/api/ai/fin/conversations", isAuthenticated',
      'app.get("/api/ai/fin/conversation/:id", isAuthenticated',
      'app.post("/api/ai/fin/conversation/:id/open", isAuthenticated',
    ]) {
      expect(routes, decl).toContain(decl);
    }
  });

  it("rejects a non-numeric or negative id before touching the database", () => {
    const route = routes.slice(
      routes.indexOf('app.get("/api/ai/fin/conversation/:id"'),
      routes.indexOf('app.post("/api/ai/fin/conversation/new"'),
    );
    const guards = [...route.matchAll(/Number\.isInteger\(id\) \|\| id <= 0/g)];
    expect(guards.length).toBe(2);
  });
});

describe("an unauthenticated caller is turned away before ownership is considered", () => {
  const authMiddleware = routes.slice(
    routes.indexOf("const isAuthenticated = async (req: any, res: any, next: any) =>"),
    routes.indexOf("const getUserId = (req: any): string =>"),
  );

  it("has a shared auth middleware whose only rejection of an unauthenticated caller is 401", () => {
    expect(authMiddleware.length).toBeGreaterThan(0);
    expect(authMiddleware).toContain("respondUnauthorized(req, res)");
    expect(authMiddleware).not.toContain("redirect(");
    /*
     * The one 403 is for a SIGNED-IN account that has not finished registering (onboardingGateBlocks),
     * and it is reached only after the session's user row was found. Anyone without a session still
     * falls through to the 401 at the end.
     */
    const forbidden = [...authMiddleware.matchAll(/res\.status\(403\)/g)];
    expect(forbidden).toHaveLength(1);
    const gateAt = authMiddleware.indexOf("onboardingGateBlocks(user,");
    expect(gateAt).toBeGreaterThan(authMiddleware.indexOf("if (user) {"));
    expect(authMiddleware.indexOf("res.status(403)")).toBeGreaterThan(gateAt);
    expect(authMiddleware.indexOf("res.status(403).json(onboardingIncompleteBody(")).toBeGreaterThan(-1);
  });

  it("delegates that rejection to a helper that cannot answer anything but 401", () => {
    const bearerSession = read("bearerSession.ts");
    const helper = bearerSession.slice(
      bearerSession.indexOf("export function respondUnauthorized"),
    );
    const body = helper.slice(0, helper.indexOf("\n}"));

    const statuses = [...body.matchAll(/res\.status\((\d+)\)/g)].map((m) => m[1]);
    expect(statuses.length).toBeGreaterThan(0);
    expect(new Set(statuses)).toEqual(new Set(["401"]));
  });

  it("puts that middleware ahead of the handler on every Fin conversation route", () => {
    const declarations = [
      'app.get("/api/ai/fin/conversation", isAuthenticated,',
      'app.get("/api/ai/fin/conversations", isAuthenticated,',
      'app.get("/api/ai/fin/conversation/:id", isAuthenticated,',
      'app.post("/api/ai/fin/conversation/:id/open", isAuthenticated,',
      'app.post("/api/ai/fin/conversation/new", isAuthenticated,',
      'app.post("/api/ai/money-chat", isAuthenticated,',
    ];
    for (const decl of declarations) {
      expect(routes, decl).toContain(decl);
    }
  });

  it("never answers 401 from inside a conversation handler", () => {
    const block = routes.slice(
      routes.indexOf('app.get("/api/ai/fin/conversation", isAuthenticated'),
      routes.indexOf('app.post("/api/ai/money-chat", isAuthenticated'),
    );
    expect(block.length).toBeGreaterThan(0);
    expect(block).not.toContain("res.status(401)");
  });

  it("distinguishes a malformed id from a missing one", () => {
    const block = routes.slice(
      routes.indexOf('app.get("/api/ai/fin/conversation/:id"'),
      routes.indexOf('app.post("/api/ai/fin/conversation/new"'),
    );
    expect([...block.matchAll(/res\.status\(400\)/g)].length).toBe(2);
    expect([...block.matchAll(/res\.status\(404\)/g)].length).toBe(2);
  });
});

describe("reopening respects the one-active-conversation constraint", () => {
  it("closes the current thread before reopening another", () => {
    const fn = conv.slice(conv.indexOf("export async function reopenConversation"));
    const closeIdx = fn.indexOf("SET closed_at = now()");
    const openIdx = fn.indexOf("SET closed_at = NULL");
    expect(closeIdx).toBeGreaterThan(0);
    expect(openIdx).toBeGreaterThan(closeIdx);
  });

  it("does not close the conversation it is about to reopen", () => {
    const fn = conv.slice(conv.indexOf("export async function reopenConversation"));
    expect(fn).toContain("AND id <> ${conversationId}");
  });
});

describe("the history list is useful, not just correct", () => {
  it("hides conversations that were opened and never used", () => {
    expect(conv).toContain("Number(r.message_count) > 0");
  });

  it("orders newest first, so returning lands on the last thread", () => {
    expect(conv).toContain("ORDER BY c.updated_at DESC");
  });

  it("carries a preview and a title for each row", () => {
    const fn = conv.slice(conv.indexOf("export async function listConversations"), conv.indexOf("export async function loadConversationById"));
    expect(fn).toContain("last_body");
    expect(fn).toContain("preview:");
    expect(fn).toContain("title:");
  });
});
