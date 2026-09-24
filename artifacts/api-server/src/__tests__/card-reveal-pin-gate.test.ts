import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const routes = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");

const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("the reveal endpoint", () => {
  it("is a POST, so it can carry a PIN and is never cached", () => {
    expect(routes).toContain('app.post("/api/cards/:cardId/reveal"');
  });

  it("enforces the transaction PIN server-side", () => {
    const handler = routes.slice(
      routes.indexOf('app.post("/api/cards/:cardId/reveal"'),
      routes.indexOf('app.get("/api/cards/:cardId/reveal"'),
    );
    expect(handler.length).toBeGreaterThan(200);
    expect(handler).toContain('requirePinForDebit(getUserId, "card_reveal")');
  });

  it("still scopes the card to its owner", () => {
    const handler = routes.slice(
      routes.indexOf('app.post("/api/cards/:cardId/reveal"'),
      routes.indexOf('app.get("/api/cards/:cardId/reveal"'),
    );
    expect(handler).toContain("eq(virtualCards.userId, userId)");
  });

  it("records that a reveal happened, without recording the credentials", () => {
    const handler = routes.slice(
      routes.indexOf('app.post("/api/cards/:cardId/reveal"'),
      routes.indexOf('app.get("/api/cards/:cardId/reveal"'),
    );
    expect(handler).toContain('logSecurityEvent("card_credentials_revealed"');

    const logCall = handler.slice(handler.indexOf('logSecurityEvent("card_credentials_revealed"'));
    const logBlock = logCall.slice(0, logCall.indexOf("});"));
    for (const forbidden of ["fullNum", "cvvVal", "fullCardNumber", "cvv:"]) {
      expect(logBlock, `the audit entry must not carry ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("answers the retired GET with an explanation rather than a 404", () => {
    expect(routes).toContain('app.get("/api/cards/:cardId/reveal"');
    const retired = routes.slice(routes.indexOf('app.get("/api/cards/:cardId/reveal"'));
    const window = retired.slice(0, 1400);
    expect(window).toContain("status(410)");
    expect(window).toContain("CARD_REVEAL_METHOD_CHANGED");
    expect(window).toContain("updateRequired: true");
    expect(window).toContain("Update PulsePay to view them");
  });

  it("keeps credentials out of caches", () => {
    const handler = routes.slice(
      routes.indexOf('app.post("/api/cards/:cardId/reveal"'),
      routes.indexOf('app.get("/api/cards/:cardId/reveal"'),
    );
    expect(handler).toContain("no-store");
  });

  it("never fabricates a PAN or a CVV", () => {
    const handler = codeOnly(
      routes.slice(
        routes.indexOf('app.post("/api/cards/:cardId/reveal"'),
        routes.indexOf('app.get("/api/cards/:cardId/reveal"'),
      ),
    );
    expect(handler).toContain("CARD_DETAILS_UNAVAILABLE");
    expect(handler).toContain("cvvAvailable");
  });
});

describe("the clients send the PIN they collect", () => {
  it("web posts the PIN with the fund request", () => {
    const web = readFileSync(
      join(import.meta.dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
      "utf8",
    );
    const fundMutation = web.slice(web.indexOf("const fundMutation = useMutation({"));
    expect(fundMutation.slice(0, 1600)).toContain("pin,");
  });

  it("web no longer gates the whole cards section behind a PIN", () => {
    const web = codeOnly(
      readFileSync(
        join(import.meta.dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
        "utf8",
      ),
    );
    expect(web).not.toContain("function PinGate(");
    expect(web).not.toMatch(/if\s*\(hasPin\s*&&\s*!pinUnlocked\)/);
    expect(web).toContain("PinConfirmSheet");
  });
});
