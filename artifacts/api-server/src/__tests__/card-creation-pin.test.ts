import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (relative: string) => readFileSync(join(__dirname, "..", relative), "utf8");
const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const ROUTES = codeOnly(read("routes/routes.ts"));

const registration = (() => {
  const at = ROUTES.indexOf('app.post("/api/cards/create"');
  expect(at, "the create route registration was not found").toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("\n", at));
})();

describe("POST /api/cards/create is PIN-gated", () => {
  it("carries requirePinForDebit with the card_create scope", () => {
    expect(registration).toContain('requirePinForDebit(getUserId, "card_create")');
  });

  it("does not reuse the card funding scope", () => {
    expect(registration).not.toContain('requirePinForDebit(getUserId, "card_fund")');
  });

  it("puts financialLimiter BEFORE the gate", () => {
    const limiterAt = registration.indexOf("financialLimiter");
    const gateAt = registration.indexOf("requirePinForDebit");
    expect(limiterAt, "financialLimiter is missing from a route that spends PIN attempts").toBeGreaterThan(-1);
    expect(limiterAt).toBeLessThan(gateAt);
  });

  it("proves authorisation before creating a replayable idempotency record", () => {
    expect(registration.indexOf("requirePinForDebit")).toBeLessThan(
      registration.indexOf("idempotent("),
    );
  });

  it("keeps the guards it already had", () => {
    for (const middleware of ["isAuthenticated", "checkSuspension", "requireNoPnd", "requireFundingAccount", "idempotent("]) {
      expect(registration, `${middleware} was dropped`).toContain(middleware);
    }
  });
});

describe("card_create is a known scope everywhere it has to be", () => {
  it("the server's biometric scopes", () => {
    expect(codeOnly(read("biometricPin.ts"))).toContain('"card_create"');
  });

  it("the server's WebAuthn scopes", () => {
    expect(codeOnly(read("webauthn.ts"))).toContain('"card_create"');
  });

  it("the mobile client", () => {
    const mobile = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-mobile", "lib", "biometricPinAuth.ts"),
        "utf8",
      ),
    );
    expect(mobile).toContain('"card_create"');
  });

  it("the web client", () => {
    const web = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-web", "src", "lib", "webauthn.ts"),
        "utf8",
      ),
    );
    expect(web).toContain('"card_create"');
  });
});

describe("both clients actually send the PIN", () => {
  it("mobile sends it with the request rather than verifying it first", () => {
    const create = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-mobile", "app", "create-card.tsx"),
        "utf8",
      ),
    );
    const endpointAt = create.indexOf("('/api/cards/create'");
    const post = create.slice(create.lastIndexOf("api.post", endpointAt));
    const body = post.slice(0, post.indexOf("});"));
    expect(body).toContain("...(pin ? { pin } : {})");
    expect(body).toContain("biometricAuthorization");
    expect(create).toContain('biometricScope="card_create"');
    expect(create).toContain("<CheckoutSheet");
  });

  it("web sends `pin`, not `transferPin`", () => {
    const web = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
        "utf8",
      ),
    );
    const mutation = web.slice(web.indexOf("const createMutation"));
    const body = mutation.slice(0, mutation.indexOf("onSuccess"));
    expect(body).toContain("...(pin ? { pin } : {})");
    expect(body).not.toContain("transferPin");
  });

  it("web holds the button until four digits are in", () => {
    const web = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
        "utf8",
      ),
    );
    expect(web).toContain("createPin.length !== 4");
  });

  it("web gates the passkey prompt on intent, not on mount", () => {
    const web = readFileSync(
      join(__dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
      "utf8",
    );
    const chrome = web.slice(web.indexOf('scope="card_create"'));
    expect(chrome.slice(0, 300)).toContain("enabled={confirmCreate}");
  });
});

describe("a customer with no PIN is sent to set one", () => {
  it("mobile routes PIN_SETUP_REQUIRED rather than showing a raw error", () => {
    const create = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-mobile", "app", "create-card.tsx"),
        "utf8",
      ),
    );
    expect(create).toContain("describePinOutcome(err, 'card')");
    expect(create).toContain("outcome.sendToPinSetup");
    expect(create).toContain("outcome.keepPinOpen");
  });
});
