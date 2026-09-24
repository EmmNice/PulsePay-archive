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

function handlerWindow(anchor: string, cap = 4000): string {
  const start = routes.indexOf(anchor);
  if (start === -1) throw new Error(`Route anchor not found: ${anchor}`);
  const next = routes.indexOf("\n  app.", start + anchor.length);
  const end = next !== -1 && next - start < cap ? next : start + cap;
  return routes.slice(start, end);
}

describe("every customer-facing parameterised route is enumerated", () => {
  it("finds at least the routes this file exercises below — a drop in count means routes.ts moved and the anchors need revisiting", () => {
    const pattern = /app\.(get|post|patch|put|delete)\("(\/api\/(?!admin|webhooks)[^"]*:[a-zA-Z]+[^"]*)"/g;
    const found = [...routes.matchAll(pattern)].map((m) => `${m[1].toUpperCase()} ${m[2]}`);
    expect(found.length).toBeGreaterThanOrEqual(40);
  });
});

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
      expect(win, route).toMatch(/\w+\(\s*(vaultId|id)\s*,\s*userId\s*\)|userId\s*[,)]/);
    });
  }
});

describe("subscriptions: attempt history and resume are scoped through the wallet, not the bare id", () => {
  it("GET /api/subscriptions/:id/attempts checks ownership via the wallet before returning any history", () => {
    const win = handlerWindow('app.get("/api/subscriptions/:id/attempts"', 1500);
    expect(win).toContain("eq(subscriptions.walletId, wallet.id)");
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
    expect(win).toMatch(/verify.*[Tt]oken|[Tt]oken.*verify/);
  });

  it("guest support validates the opaque session id's shape and logs implausible probes", () => {
    const win = handlerWindow('app.get("/api/support/guest/:sessionId"', 700);
    expect(win).toContain("idor_attempt");
    expect(win).toMatch(/length < 24|A-Za-z0-9_-/);
  });
});

describe("support tickets — a whole route module this audit was not reading", () => {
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
    expect(fn).toContain("res.status(404)");
    expect(fn).not.toContain("res.status(403)");
  });

  it.each(TICKET_ROUTES)("%s goes through loadOwnTicket rather than its own lookup", (anchor) => {
    const at = support.indexOf(anchor);
    expect(at, `${anchor} could not be found`).toBeGreaterThan(-1);
    const next = support.indexOf("\n  app.", at + anchor.length);
    const win = support.slice(at, next === -1 ? at + 2500 : next);

    expect(win).toContain("loadOwnTicket(req, res)");
    expect(win).not.toMatch(/eq\(supportTickets\.reference,\s*reference\)\s*\)\s*;/);
  });

  it("the assist route is a hard 410 and never loads a ticket at all", () => {
    const anchor = 'app.post("/api/support/tickets/:reference/assist"';
    const at = support.indexOf(anchor);
    expect(at).toBeGreaterThan(-1);
    const next = support.indexOf("\n  app.", at + anchor.length);
    const win = support.slice(at, next === -1 ? at + 800 : next);
    expect(win).toContain("410");
    expect(win).not.toContain("loadOwnTicket");
  });
});

describe("routes this audit did not previously anchor", () => {
  it("POST /api/profile/change-requests/:id/withdraw puts the owner in the UPDATE predicate", () => {
    const win = handlerWindow('app.post("/api/profile/change-requests/:id/withdraw"', 2000);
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
  const win = handlerWindow('app.post("/api/disputes"', 4000);

  it("resolves the transaction through the caller's own wallet scope", () => {
    expect(win).toMatch(/walletStatementScope\(wallet\.id\)/);
    expect(win).toContain('res.status(404).json({ message: "Transaction not found" })');
    expect(win).not.toContain("res.status(403)");
  });

  it("no longer spreads the request body into the insert", () => {
    expect(win).not.toContain("...req.body");
    expect(win).not.toContain("insertDisputeSchema");
    expect(routes).not.toContain("insertDisputeSchema");
  });

  it("derives amount and transactionType from the disputed row, not the request", () => {
    expect(win).toMatch(/transactionType:\s*tx\.type/);
    expect(win).toMatch(/amount:\s*tx\.amount/);
    expect(win).not.toMatch(/amount:\s*(req\.body|parsed)/);
  });

  it("never accepts a client-supplied status or admin note", () => {
    const insertAt = win.indexOf(".insert(disputes)");
    expect(insertAt).toBeGreaterThan(-1);
    const insert = win.slice(insertAt, insertAt + 900);
    expect(insert).not.toMatch(/\bstatus:/);
    expect(insert).not.toMatch(/\badminNotes:/);
  });

  it("takes the caller from getUserId, not from the session directly", () => {
    expect(win).toContain("getUserId(req)");
    expect(win).not.toContain("req.session?.userId");

    const myWin = handlerWindow('app.get("/api/disputes/my"', 900);
    expect(myWin).toContain("getUserId(req)");
    expect(myWin).not.toContain("req.session?.userId");
    expect(myWin).toMatch(/eq\(disputes\.userId,\s*userId\)/);
  });
});
