/**
 * Conversation history is somebody's financial correspondence.
 *
 * The list, load and reopen paths all take a conversation id, and two of them take it
 * straight from the URL. If ownership were checked in application code after a broad
 * fetch, one careless refactor would leak another customer's questions about their own
 * money. So it is in the WHERE clause, and these tests assert that at the source
 * level — the only way to check a property of the SQL without a live database.
 */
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
    // Both clauses, together. `id = $1` alone is the bug this prevents.
    expect(fn).toContain("WHERE id = ${conversationId} AND user_id = ${userId}");
  });

  it("scopes reopening a conversation", () => {
    const fn = conv.slice(conv.indexOf("export async function reopenConversation"));
    expect(fn).toContain("WHERE id = ${conversationId} AND user_id = ${userId}");
    // And the write, not just the ownership probe.
    expect(fn).toContain("SET closed_at = NULL, updated_at = now()\n      WHERE id = ${conversationId} AND user_id = ${userId}");
  });

  it("scopes the active-conversation load and the new-conversation close", () => {
    expect(conv).toContain("WHERE user_id = ${userId} AND closed_at IS NULL");
  });

  it("never selects a conversation by id alone", () => {
    // A bare `WHERE id = ${conversationId}` on fin_conversations would be an IDOR.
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
    /*
     * 403 would confirm that a conversation exists but is not yours, which is
     * information the caller did not have. 404 says nothing either way.
     */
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
    // Once for the loader, once for the reopener.
    expect(guards.length).toBe(2);
  });
});

describe("an unauthenticated caller is turned away before ownership is considered", () => {
  /*
   * Why this is worth pinning down.
   *
   * A live probe of these routes with a second account returned 401 where 404 was
   * expected, and 401 was briefly read as a leak. It was not: the second account had
   * verified its phone but not its email, login had answered 403 EMAIL_NOT_VERIFIED,
   * and the cookie jar was empty — so the requests arrived with no session at all and
   * `isAuthenticated` answered before any conversation was looked up.
   *
   * The two answers mean different things and the difference is the whole point:
   *
   *   401  no usable session          — nothing was read, nothing was revealed
   *   404  a session, but not the owner — the id was looked up and scoped to the caller
   *
   * So a test that only accepts 404 cannot tell a working boundary from a failed login,
   * and one that accepts either cannot tell a working boundary from a broken one. Both
   * are asserted, separately.
   */
  const authMiddleware = routes.slice(
    routes.indexOf("const isAuthenticated = async (req: any, res: any, next: any) =>"),
    routes.indexOf("const getUserId = (req: any): string =>"),
  );

  it("has a shared auth middleware whose only rejection is 401", () => {
    expect(authMiddleware.length).toBeGreaterThan(0);
    /*
     * The rejection is delegated to `respondUnauthorized` (bearerSession.ts) rather
     * than written inline here.
     *
     * It used to be a literal `res.status(401).json({ message: "Unauthorized" })`, and
     * this assertion matched that string. Mobile bearer authentication needed the
     * response to be able to carry a `code` — so the app can tell "refresh your access
     * token" apart from "you have been signed out", a distinction it gets wrong in both
     * directions without one — and a single helper is the only way to keep the two
     * near-identical resolvers (`isAuthenticated` here, `isLocalAuthenticated` in
     * localAuth.ts) answering identically.
     *
     * The property this test exists to protect is unchanged and is asserted below:
     * exactly one status, and that status is 401. `respondUnauthorized` has no other
     * branch — both of its paths are `res.status(401)` — which the bearer-auth suite
     * pins directly (bearer-session-hydration.test.ts asserts a bare
     * `{ message: "Unauthorized" }` for a cookie-only caller, so the web contract is
     * byte-identical to what it was).
     */
    expect(authMiddleware).toContain("respondUnauthorized(req, res)");
    // Not 403, and not a redirect: an API caller with no session gets one answer.
    expect(authMiddleware).not.toContain("res.status(403)");
    expect(authMiddleware).not.toContain("redirect(");
  });

  it("delegates that rejection to a helper that cannot answer anything but 401", () => {
    /*
     * The assertion above moved from a literal status to a function call, so the status
     * has to be pinned where it now lives — otherwise "only 401" would be asserted
     * about a function this test never reads.
     */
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
      // The comma matters: it is what proves the middleware sits between the path and
      // the handler rather than being the handler.
      expect(routes, decl).toContain(decl);
    }
  });

  it("never answers 401 from inside a conversation handler", () => {
    /*
     * If a handler could also produce 401, the status would stop distinguishing "no
     * session" from anything else, and the next person to run the live probe would face
     * the same ambiguity.
     */
    const block = routes.slice(
      routes.indexOf('app.get("/api/ai/fin/conversation", isAuthenticated'),
      routes.indexOf('app.post("/api/ai/money-chat", isAuthenticated'),
    );
    expect(block.length).toBeGreaterThan(0);
    expect(block).not.toContain("res.status(401)");
  });

  it("distinguishes a malformed id from a missing one", () => {
    // 400 for "abc", 404 for a well-formed id that is not the caller's. Collapsing
    // them would make a scan of the id space look the same as a typo.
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
    /*
     * The partial unique index permits exactly one open conversation per customer, so
     * reopening without closing the current one violates the constraint. Order matters.
     */
    expect(closeIdx).toBeGreaterThan(0);
    expect(openIdx).toBeGreaterThan(closeIdx);
  });

  it("does not close the conversation it is about to reopen", () => {
    const fn = conv.slice(conv.indexOf("export async function reopenConversation"));
    // Without the `id <> ` exclusion, reopening the already-active thread would close
    // it and then reopen it — harmless, but the exclusion makes the intent explicit
    // and avoids a needless write.
    expect(fn).toContain("AND id <> ${conversationId}");
  });
});

describe("the history list is useful, not just correct", () => {
  it("hides conversations that were opened and never used", () => {
    // A row with no messages is an artefact of opening the screen and leaving.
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
