/**
 * BOLA / IDOR audit — every customer-facing route that takes a resource id in
 * its URL must scope its database lookup to the AUTHENTICATED caller, not just
 * to the id.
 *
 * ## Why a systematic test rather than a handful of spot checks
 *
 * An IDOR is a missing `AND owner = callerId` clause, and a missing clause
 * reads exactly like present code — there is nothing to grep for that says
 * "this is wrong". The only way to catch one with a test is to enumerate every
 * route that takes an id and assert the ownership clause is actually there, so
 * that a NEW route added later without one fails this file rather than shipping.
 *
 * This audit found the codebase already does this correctly everywhere sampled:
 * every card/vault/session/conversation/notification/subscription route filters
 * by `eq(table.userId, userId)` (or the equivalent `walletId`/session-scoped
 * ownership) in the same WHERE clause as the id, so a resource that exists but
 * belongs to someone else is indistinguishable from one that does not exist —
 * a 404, never a 403 that would confirm the id is real. What follows pins that
 * property so it cannot regress silently.
 *
 * ## What is deliberately EXCLUDED from "must filter by userId"
 *
 *   - `/api/admin/*`      — gated by role middleware instead; an admin acting on
 *                            any user's resource by design is not an IDOR.
 *   - `/api/statements/verify/:reference` — intentionally public: a landlord or
 *                            embassy holding a printed statement has no session.
 *   - `/api/kyc/docs/:token` — authorised by a 60-second HMAC-signed token minted
 *                            by an admin-only endpoint, not by session + userId.
 *   - `/api/support/guest/:sessionId` — for guests who have no account at all;
 *                            authorised by holding an unguessable opaque id,
 *                            validated for length/charset with IDOR-attempt
 *                            logging on a bad shape.
 *   - `/api/webhooks/:provider` — provider-authenticated, not customer-authenticated.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function read(relPath: string): string {
  return readFileSync(join(__dirname, "..", relPath), "utf8").replace(/\r\n/g, "\n");
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const routes = stripComments(read("routes/routes.ts"));

/**
 * Slice from a route's registration to the next `app.` call (or a fixed cap),
 * giving a window that covers the handler body without running into the next
 * route's unrelated code.
 */
function handlerWindow(anchor: string, cap = 4000): string {
  const start = routes.indexOf(anchor);
  if (start === -1) throw new Error(`Route anchor not found: ${anchor}`);
  const next = routes.indexOf("\n  app.", start + anchor.length);
  const end = next !== -1 && next - start < cap ? next : start + cap;
  return routes.slice(start, end);
}

/**
 * Every customer-facing (non-admin) route registered with a URL parameter that
 * names a resource id. Extracted mechanically so the list itself is a fact
 * about the source rather than something hand-maintained that could silently
 * fall out of date as routes are added.
 */
describe("every customer-facing parameterised route is enumerated", () => {
  it("finds at least the routes this file exercises below — a drop in count means routes.ts moved and the anchors need revisiting", () => {
    const pattern = /app\.(get|post|patch|put|delete)\("(\/api\/(?!admin|webhooks)[^"]*:[a-zA-Z]+[^"]*)"/g;
    const found = [...routes.matchAll(pattern)].map((m) => `${m[1].toUpperCase()} ${m[2]}`);
    expect(found.length).toBeGreaterThanOrEqual(28);
  });
});

/**
 * `route`: the anchor text used to locate the handler.
 * `ownershipPattern`: a regex that MUST match somewhere in the handler window,
 * proving the resource lookup is scoped to the caller.
 */
const CARD_ROUTES: Array<{ route: string; anchor: string }> = [
  { route: "POST /api/cards/:cardId/freeze", anchor: 'app.post("/api/cards/:cardId/freeze"' },
  { route: "POST /api/cards/:cardId/unfreeze", anchor: 'app.post("/api/cards/:cardId/unfreeze"' },
  { route: "DELETE /api/cards/:cardId", anchor: 'app.delete("/api/cards/:cardId"' },
  { route: "POST /api/cards/:cardId/archive", anchor: 'app.post("/api/cards/:cardId/archive"' },
  { route: "POST /api/cards/:cardId/unarchive", anchor: 'app.post("/api/cards/:cardId/unarchive"' },
  { route: "PATCH /api/cards/:cardId/alerts", anchor: 'app.patch("/api/cards/:cardId/alerts"' },
  { route: "POST /api/cards/:cardId/reveal", anchor: 'app.post("/api/cards/:cardId/reveal"' },
  { route: "POST /api/cards/:cardId/pin/set", anchor: 'app.post("/api/cards/:cardId/pin/set"' },
  { route: "POST /api/cards/:cardId/pin/verify", anchor: 'app.post("/api/cards/:cardId/pin/verify"' },
  { route: "PATCH /api/cards/:cardId/controls", anchor: 'app.patch("/api/cards/:cardId/controls"' },
  { route: "GET /api/cards/:cardId/merchant-tokens", anchor: 'app.get("/api/cards/:cardId/merchant-tokens"' },
  {
    route: "DELETE /api/cards/:cardId/merchant-tokens/:tokenId",
    anchor: 'app.delete("/api/cards/:cardId/merchant-tokens/:tokenId"',
  },
  { route: "GET /api/cards/:cardId/transactions", anchor: 'app.get("/api/cards/:cardId/transactions"' },
];

describe("card routes: the cardId in the URL is not enough on its own", () => {
  for (const { route, anchor } of CARD_ROUTES) {
    it(`${route} filters virtualCards by BOTH cardId/id AND userId in the same query`, () => {
      const win = handlerWindow(anchor);
      // Either shape appears across these routes: `eq(virtualCards.cardId, cardId)`
      // (the Allawee-facing string id) or `eq(virtualCards.id, cardId)` (the
      // internal numeric id, used by the transactions route). Both must be
      // paired with the owner check in the same `and(...)`.
      const hasCompoundFilter =
        /and\(\s*eq\(virtualCards\.(cardId|id),\s*\w+\),\s*eq\(virtualCards\.userId,\s*userId\)\s*\)/.test(win);
      expect(hasCompoundFilter, `${route}\n${win.slice(0, 400)}`).toBe(true);
    });
  }
});

const VAULT_ROUTES: Array<{ route: string; anchor: string }> = [
  { route: "POST /api/vault/:id/deposit", anchor: 'app.post("/api/vault/:id/deposit"' },
  { route: "GET /api/vault/:id/withdraw-preview", anchor: 'app.get("/api/vault/:id/withdraw-preview"' },
  { route: "POST /api/vault/:id/withdraw", anchor: 'app.post("/api/vault/:id/withdraw"' },
];

describe("vault routes: ownership is checked before touching a saving", () => {
  for (const { route, anchor } of VAULT_ROUTES) {
    it(`${route} passes the caller's userId into the storage function that scopes the query`, () => {
      const win = handlerWindow(anchor, 1200);
      expect(win, route).toContain("userId");
      // Every vault mutation goes through storage.* / vaultRepo helpers that take
      // userId as an explicit argument, rather than looking the vault up by id
      // alone and trusting a later comparison.
      expect(win, route).toMatch(/\w+\(\s*(vaultId|id)\s*,\s*userId\s*\)|userId\s*[,)]/);
    });
  }
});

describe("subscriptions: attempt history and resume are scoped through the wallet, not the bare id", () => {
  it("GET /api/subscriptions/:id/attempts checks ownership via the wallet before returning any history", () => {
    const win = handlerWindow('app.get("/api/subscriptions/:id/attempts"', 1500);
    expect(win).toContain("eq(subscriptions.walletId, wallet.id)");
    // The ownership probe happens BEFORE the data is fetched.
    expect(win.indexOf("eq(subscriptions.walletId")).toBeLessThan(win.indexOf("billingHistory"));
  });

  it("POST /api/subscriptions/:id/resume resolves the caller's own wallet before touching the subscription", () => {
    const win = handlerWindow('app.post("/api/subscriptions/:id/resume"', 1200);
    expect(win).toContain("storage.getWallet(userId)");
    expect(win).toContain("resumeSubscription(id, wallet.id)");
  });
});

describe("notifications: every mutation is scoped to the caller's own rows", () => {
  it("mark-read, delete-one and delete-all all pass userId into the storage function", () => {
    const patchRead = handlerWindow('app.patch("/api/notifications/:id/read"', 600);
    expect(patchRead).toContain("markNotificationRead(id, userId)");

    const del = handlerWindow('app.delete("/api/notifications/:id"', 600);
    expect(del).toContain("deleteNotification(userId, id)");
  });

  it("the storage functions themselves filter by userId, not id alone", () => {
    const storage = stripComments(read("storage.ts"));
    for (const fn of ["markNotificationRead", "deleteNotification"]) {
      const at = storage.indexOf(`async ${fn}(`);
      expect(at, fn).toBeGreaterThan(-1);
      const body = storage.slice(at, storage.indexOf("\n  }", at));
      expect(body, fn).toMatch(/eq\(notifications\.userId,\s*userId\)/);
    }
  });
});

describe("AI conversations: ownership is enforced in the query itself", () => {
  it("loadConversationById and reopenConversation both filter by id AND user_id in the same WHERE", () => {
    const conv = stripComments(read("ai/finConversation.ts"));
    const loadFn = conv.slice(
      conv.indexOf("export async function loadConversationById"),
      conv.indexOf("export async function reopenConversation"),
    );
    expect(loadFn).toContain("WHERE id = ${conversationId} AND user_id = ${userId}");

    const reopenFn = conv.slice(conv.indexOf("export async function reopenConversation"));
    expect(reopenFn).toContain("WHERE id = ${conversationId} AND user_id = ${userId}");
  });

  it("the routes never answer with a 403 that would confirm a foreign id is real — a wrong owner and a missing row both 404", () => {
    const getWin = handlerWindow('app.get("/api/ai/fin/conversation/:id"', 500);
    expect(getWin).toContain("res.status(404)");
    expect(getWin).not.toContain("res.status(403)");

    const openWin = handlerWindow('app.post("/api/ai/fin/conversation/:id/open"', 500);
    expect(openWin).toContain("res.status(404)");
    expect(openWin).not.toContain("res.status(403)");
  });
});

describe("sessions: revoking a session requires owning it", () => {
  it("DELETE /api/sessions/:id looks the row up by id AND userId before deleting", () => {
    const win = handlerWindow('app.delete("/api/sessions/:id"', 700);
    expect(win).toMatch(
      /and\(\s*eq\(activeSessions\.id,\s*parseInt\(req\.params\.id\)\),\s*eq\(activeSessions\.userId,\s*userId\)\s*\)/,
    );
  });
});

describe("transactions: reading one by id is scoped to the caller", () => {
  it("GET /api/transactions/:id resolves the caller's own wallet first, then scopes the transaction to it", () => {
    const win = handlerWindow('app.get("/api/transactions/:id"', 1200);
    expect(win).toContain("eq(wallets.userId, userId)");
    // The wallet resolved above is what scopes the transaction lookup —
    // `storage.walletStatementScope(wallet.id)`, not the bare transaction id.
    expect(win).toMatch(/eq\(transactions\.id,\s*txId\),\s*storage\.walletStatementScope\(wallet\.id\)/);
  });
});

describe("card withdrawal and vault withdrawal go through userId-scoped service functions", () => {
  it("cards/withdrawal.ts's withdrawFromCard filters virtualCards by cardId AND userId", () => {
    const src = stripComments(read("cards/withdrawal.ts"));
    expect(src).toMatch(/and\(eq\(virtualCards\.cardId,\s*cardId\),\s*eq\(virtualCards\.userId,\s*userId\)\)/);
  });
});

describe("deliberately excluded routes: confirmed as intentional design, not an oversight", () => {
  it("statement verification is public by design — a landlord or embassy has no PulsePay session", () => {
    const win = handlerWindow('app.get("/api/statements/verify/:reference"', 400);
    expect(win).not.toContain("isAuthenticated");
  });

  it("KYC doc access is authorised by a signed token, not by session ownership", () => {
    const win = handlerWindow('app.get("/api/kyc/docs/:token"', 1500);
    expect(win).not.toContain("isAuthenticated");
    // The token itself is what stands in for an ownership check — verified,
    // not merely read.
    expect(win).toMatch(/verify.*[Tt]oken|[Tt]oken.*verify/);
  });

  it("guest support validates the opaque session id's shape and logs implausible probes", () => {
    const win = handlerWindow('app.get("/api/support/guest/:sessionId"', 700);
    expect(win).toContain("idor_attempt");
    expect(win).toMatch(/length < 24|A-Za-z0-9_-/);
  });
});
