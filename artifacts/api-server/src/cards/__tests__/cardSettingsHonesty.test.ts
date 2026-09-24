import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, "..", "..", ...parts), "utf8");
}
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const routes = stripComments(read("routes", "routes.ts"));
const swerv = stripComments(read("payment", "adapters", "SwervAdapter.ts"));
const shim = stripComments(read("card_provider_adapter.ts"));

describe("merchant billing access is declared, not attempted", () => {
  it("Swerv declares it cannot", () => {
    expect(swerv).toContain("readonly supportsMerchantTokens = false");
  });

  it("every adapter declares the capability explicitly, in either direction", () => {
    const adapters = ["SwervAdapter.ts", "PsbAdapter.ts", "FlutterwaveAdapter.ts"];
    for (const file of adapters) {
      const src = stripComments(read("payment", "adapters", file));
      expect(
        src,
        `${file} must declare supportsMerchantTokens explicitly — true or false, but stated`,
      ).toMatch(/readonly supportsMerchantTokens = (true|false)/);
    }
  });

  it("the capability is answered without a network call, like the PIN one", () => {
    expect(shim).toContain("export function merchantTokensSupported");
    expect(shim).toContain(".supportsMerchantTokens");
    const at = shim.indexOf("export function merchantTokensSupported");
    const body = shim.slice(at, shim.indexOf("\n}", at));
    expect(body).not.toContain("await");
  });

  it("every card says whether the feature exists for it", () => {
    const at = routes.indexOf("function toSafeCard");
    const body = routes.slice(at, routes.indexOf("\n  }", at));
    expect(body).toContain("supportsMerchantTokens: cardAdapter.merchantTokensSupported(");
  });

  it("the route answers 501 with a reason, not 500 'try again'", () => {
    const at = routes.indexOf('app.get("/api/cards/:cardId/merchant-tokens"');
    expect(at).toBeGreaterThan(-1);
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    expect(body).toContain('e?.code === "UNSUPPORTED_OPERATION"');
    expect(body).toContain("501");
    expect(body).toContain("NOT_AVAILABLE_FOR_THIS_CARD");
    expect(body).toMatch(/freeze the/i);
  });
});

describe("the card transactions route accepts the id the app actually holds", () => {
  const handler = (() => {
    const at = routes.indexOf('app.get("/api/cards/:cardId/transactions"');
    return routes.slice(at, at + 2000);
  })();

  it("no longer rejects a provider card id as invalid", () => {
    expect(handler).not.toContain('message: "Invalid cardId"');
    expect(handler).toContain("eq(virtualCards.cardId, rawCardId)");
  });

  it("still accepts the numeric id, for older clients and saved links", () => {
    expect(handler).toContain("eq(virtualCards.id, numericId)");
  });

  it("keeps the ownership scope in SQL", () => {
    expect(handler).toContain("eq(virtualCards.userId, userId)");
  });
});

describe("a card PIN is only offered where a terminal would ask for one", () => {
  it("stays NGN-only at the issuer", () => {
    expect(swerv).toContain('cardPinCurrencies = ["NGN"]');
    expect(swerv).not.toMatch(/cardPinCurrencies\s*=\s*\[[^\]]*"USD"/);
  });

  it("the naira PIN really does reach the issuer", () => {
    expect(swerv).toMatch(/PATCH",\s*\n?\s*`\/cards\/\$\{encodeURIComponent\(cardId\)\}\/pin`/);
    const at = routes.indexOf('app.post("/api/cards/:cardId/pin/set"');
    const body = routes.slice(at, at + 6000);
    expect(body.indexOf("cardAdapter.setCardPin(")).toBeLessThan(body.indexOf("bcrypt.hash("));
  });

  it("both clients hide the row when the issuer holds no PIN", () => {
    const mobile = readFileSync(
      join(__dirname, "..", "..", "..", "..", "pulsepay-mobile", "app", "card-detail.tsx"),
      "utf8",
    );
    const web = readFileSync(
      join(__dirname, "..", "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
      "utf8",
    );
    for (const [name, src] of [["mobile", mobile], ["web", web]] as const) {
      expect(src, name).toMatch(/issuerHoldsPin === false \?\s*null/);
      expect(src, name).toMatch(/supportsMerchantTokens === false \?\s*null/);
    }
  });

  it("neither client reads the capabilities truthily", () => {
    const mobile = stripComments(
      readFileSync(
        join(__dirname, "..", "..", "..", "..", "pulsepay-mobile", "app", "card-detail.tsx"),
        "utf8",
      ),
    );
    expect(mobile).not.toMatch(/!card\.issuerHoldsPin/);
    expect(mobile).not.toMatch(/!card\.supportsMerchantTokens/);
  });
});

describe("card controls say where they are enforced", () => {
  it("does not imply the issuer applies them", () => {
    const mobile = readFileSync(
      join(__dirname, "..", "..", "..", "..", "pulsepay-mobile", "app", "card-detail.tsx"),
      "utf8",
    );
    expect(mobile).toContain("Limits and switches PulsePay applies to this card");
  });
});
