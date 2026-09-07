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
    /*
     * Raised from 28 to 40 as the surface grew. A FLOOR, not an equality, so adding a
     * route does not fail the build — but a drop means routes.ts moved and the anchors
     * below are silently matching nothing, which is the failure mode that would let this
     * whole file pass while checking almost none of it.
     */
    expect(found.length).toBeGreaterThanOrEqual(40);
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
      /*
       * The property under test is "the id alone is not enough": an id predicate and the owner
       * check must live in the SAME `and(...)`, so no lookup can resolve a card by id without also
       * matching the caller.
       *
       * Checked structurally rather than as one regex over the whole expression. The previous
       * version required the id to be a single `eq(...)` immediately followed by the owner check,
       * and the transactions route now accepts EITHER id column — the provider card-id string the
       * app actually holds, or the legacy numeric primary key — so its predicate is an `or(...)` of
       * two `eq`s. That widens which id identifies the card; it must not, and does not, widen whose
       * card it can be, and this assertion has to be able to tell those two apart.
       */
      const andBlocks = [...win.matchAll(/and\(/g)].map((m) =>
        win.slice(m.index ?? 0, (m.index ?? 0) + 500),
      );
      const hasCompoundFilter = andBlocks.some(
        (block) =>
          /eq\(virtualCards\.(cardId|id),\s*\w+\)/.test(block) &&
          /eq\(virtualCards\.userId,\s*userId\)/.test(block),
      );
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


describe("support tickets — a whole route module this audit was not reading", () => {
  /*
   * `support/routes.ts` registers six parameterised customer routes and none of them was
   * covered here, because this file only ever read `routes/routes.ts`. A sweep that misses
   * an entire module is worse than no sweep: it reports the surface as audited.
   *
   * All six go through one gate, which is the only `assertOwnership`-shaped helper in the
   * repo, so the property to pin is that they ALL use it and that it is scoped.
   */
  const support = stripComments(read("support/routes.ts"));

  const TICKET_ROUTES = [
    'app.get("/api/support/tickets/:reference"',
    'app.post("/api/support/tickets/:reference/messages"',
    'app.post("/api/support/tickets/:reference/escalate"',
    'app.post("/api/support/tickets/:reference/confirm"',
    'app.post("/api/support/tickets/:reference/reopen"',
  ];

  it("loadOwnTicket scopes by BOTH reference and userId, and answers 404", () => {
    const at = support.indexOf("async function loadOwnTicket");
    expect(at, "loadOwnTicket could not be found").toBeGreaterThan(-1);
    const fn = support.slice(at, at + 1200);

    expect(fn).toMatch(
      /and\(\s*eq\(supportTickets\.reference,\s*reference\),\s*eq\(supportTickets\.userId,\s*userId\)\s*\)/,
    );
    // 404, not 403 — a 403 confirms the reference is real and belongs to someone else.
    expect(fn).toContain("res.status(404)");
    expect(fn).not.toContain("res.status(403)");
  });

  it.each(TICKET_ROUTES)("%s goes through loadOwnTicket rather than its own lookup", (anchor) => {
    const at = support.indexOf(anchor);
    expect(at, `${anchor} could not be found`).toBeGreaterThan(-1);
    const next = support.indexOf("\n  app.", at + anchor.length);
    const win = support.slice(at, next === -1 ? at + 2500 : next);

    expect(win).toContain("loadOwnTicket(req, res)");
    /*
     * And it must not ALSO fetch the ticket by reference alone. A second unscoped lookup
     * beside the scoped one is how an ownership check gets bypassed while still appearing
     * present.
     */
    expect(win).not.toMatch(/eq\(supportTickets\.reference,\s*reference\)\s*\)\s*;/);
  });

  it("the assist route is a hard 410 and never loads a ticket at all", () => {
    // Excluded from the list above on purpose; pinned so "no loadOwnTicket" here is
    // recorded as intentional rather than read as a gap by the next person.
    const anchor = 'app.post("/api/support/tickets/:reference/assist"';
    const at = support.indexOf(anchor);
    expect(at).toBeGreaterThan(-1);
    // Bounded at the NEXT route registration, not a fixed span — a fixed window runs into
    // the following handler, which does call loadOwnTicket, and the assertion then reads
    // the neighbour's code as this route's.
    const next = support.indexOf("\n  app.", at + anchor.length);
    const win = support.slice(at, next === -1 ? at + 800 : next);
    expect(win).toContain("410");
    expect(win).not.toContain("loadOwnTicket");
  });
});

describe("routes this audit did not previously anchor", () => {
  /*
   * Each of these establishes ownership correctly and none was pinned. Added because an
   * unpinned correct route is one refactor away from being an unpinned incorrect one.
   */
  it("POST /api/profile/change-requests/:id/withdraw puts the owner in the UPDATE predicate", () => {
    const win = handlerWindow('app.post("/api/profile/change-requests/:id/withdraw"', 2000);
    // The strongest form in the codebase: ownership in the write itself, so it cannot be
    // raced into withdrawing somebody else's request.
    expect(win).toMatch(/eq\(profileChangeRequests\.userId,\s*userId\)/);
    expect(win).toContain("res.status(404)");
  });

  it("PATCH /api/qr/codes/:id/status scopes inside the storage helper", () => {
    const win = handlerWindow('app.patch("/api/qr/codes/:id/status"', 1200);
    expect(win).toMatch(/setQrCodeStatus\(\s*userId/);

    const storage = stripComments(read("storage.ts"));
    const at = storage.indexOf("setQrCodeStatus");
    expect(at).toBeGreaterThan(-1);
    expect(storage.slice(at, at + 700)).toMatch(/eq\(qrCodes\.userId,\s*userId\)/);
  });

  it("DELETE /api/wallet/funding-cards/:id scopes the DELETE itself", () => {
    const win = handlerWindow('app.delete("/api/wallet/funding-cards/:id"', 900);
    expect(win).toMatch(/forgetFundingCard\(/);

    const fundingCards = stripComments(read("wallet/fundingCards.ts"));
    const at = fundingCards.indexOf("export async function forgetFundingCard");
    expect(at).toBeGreaterThan(-1);
    expect(fundingCards.slice(at, at + 800)).toMatch(/userId/);
  });

  it("POST /api/vault/payouts/:id/cancel passes the owner into the storage claim", () => {
    const win = handlerWindow('app.post("/api/vault/payouts/:id/cancel"', 1500);
    expect(win).toMatch(/cancelVaultPayout\(/);
    expect(win).toMatch(/userId/);
  });

  it("GET /api/vault/:id and its deposit both scope by userId", () => {
    for (const anchor of ['app.get("/api/vault/:id"', 'app.post("/api/vault/:id/deposit"']) {
      const win = handlerWindow(anchor, 2500);
      expect(win, anchor).toMatch(/eq\(vaultSavings\.userId,\s*userId\)/);
    }
  });

  it("the card fund and withdraw-preview routes scope their lookup", () => {
    for (const anchor of [
      'app.post("/api/cards/:cardId/fund"',
      'app.get("/api/cards/:cardId/withdraw/preview"',
    ]) {
      const win = handlerWindow(anchor, 3000);
      expect(win, anchor).toMatch(/eq\(virtualCards\.userId,\s*userId\)/);
    }
  });
});

describe("filing a dispute cannot reference someone else's transaction", () => {
  /*
   * The one genuine object-authorisation gap this sweep found, and it was on a BODY id
   * rather than a path parameter — which is why a path-param sweep had not caught it.
   *
   * `POST /api/disputes` was `insertDisputeSchema.safeParse({ ...req.body, userId })`
   * inserted straight into the table. `insertDisputeSchema` is
   * `createInsertSchema(disputes).omit({ id, createdAt, updatedAt })`, so every other
   * column came from the client:
   *
   *   transactionRef — any reference, including another customer's transaction; the row
   *                    was never looked up, so there was nothing to scope.
   *   amount         — client-chosen, and it is the figure an operator sees beside the
   *                    customer's name when deciding a refund.
   *   status         — client-settable, so a dispute could arrive pre-stamped RESOLVED and
   *                    never surface in a queue filtered on PENDING.
   *   adminNotes     — client-settable: forged operator text in the compliance record.
   */
  const win = handlerWindow('app.post("/api/disputes"', 4000);

  it("resolves the transaction through the caller's own wallet scope", () => {
    expect(win).toMatch(/walletStatementScope\(wallet\.id\)/);
    // Same 404-not-403 convention as every sibling: a reference that is not the caller's
    // must be indistinguishable from one that does not exist.
    expect(win).toContain('res.status(404).json({ message: "Transaction not found" })');
    expect(win).not.toContain("res.status(403)");
  });

  it("no longer spreads the request body into the insert", () => {
    expect(win).not.toContain("...req.body");
    expect(win).not.toContain("insertDisputeSchema");
    // And the schema import is gone, so it cannot be reached again by accident.
    expect(routes).not.toContain("insertDisputeSchema");
  });

  it("derives amount and transactionType from the disputed row, not the request", () => {
    expect(win).toMatch(/transactionType:\s*tx\.type/);
    expect(win).toMatch(/amount:\s*tx\.amount/);
    expect(win).not.toMatch(/amount:\s*(req\.body|parsed)/);
  });

  it("never accepts a client-supplied status or admin note", () => {
    /*
     * Asserted as an absence in the insert rather than a sanitisation step: the columns
     * have defaults, so omitting them is what makes them unwritable here. `adminNotes`
     * belongs to PATCH /api/admin/disputes/:id and to nothing else.
     */
    const insertAt = win.indexOf(".insert(disputes)");
    expect(insertAt).toBeGreaterThan(-1);
    const insert = win.slice(insertAt, insertAt + 900);
    expect(insert).not.toMatch(/\bstatus:/);
    expect(insert).not.toMatch(/\badminNotes:/);
  });

  it("takes the caller from getUserId, not from the session directly", () => {
    /*
     * This was the only handler reading `req.session?.userId`. That is set by the
     * local-session path alone, so an authenticated OIDC caller was answered 401 — a
     * reachability bug sitting on top of the authorisation one. Both dispute routes now
     * use the same accessor as the rest of the file.
     */
    expect(win).toContain("getUserId(req)");
    expect(win).not.toContain("req.session?.userId");

    const myWin = handlerWindow('app.get("/api/disputes/my"', 900);
    expect(myWin).toContain("getUserId(req)");
    expect(myWin).not.toContain("req.session?.userId");
    expect(myWin).toMatch(/eq\(disputes\.userId,\s*userId\)/);
  });
});
