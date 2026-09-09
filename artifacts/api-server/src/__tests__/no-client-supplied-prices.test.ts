/**
 * No client may name the price of anything it buys.
 *
 * ## The policy
 *
 *   Final price = provider's price − admin instant discount + admin convenience fee
 *
 * Every term on the right belongs to the server. A client that computes or carries a base
 * package cost is quoting a figure of unknown age, and the moment a provider changes a bouquet
 * price the two disagree — with the customer discovering it on their receipt.
 *
 * ## What this file guards, and why source assertions rather than behaviour
 *
 * The four purchase routes are deep inside a 20,000-line module behind authentication,
 * idempotency, KYC limits and fraud controls; standing one up to prove "the client's amount is
 * not charged" would test the scaffolding more than the rule. What actually regresses is
 * somebody re-introducing `parseFloat(input.amount)` as a fallback because a provider was flaky
 * — a one-line change, in a file nobody reads end to end. So the assertions are against the
 * source, and each one names the hole it is holding shut.
 *
 * History, so the tests below read as the record they are:
 *   - `/api/data/topup` once took `planId` AND `amount` as independent client values, so a
 *     caller could pick the 20GB bundle and name their own price.
 *   - `/api/cable/pay` debited `parseFloat(input.amount)` verbatim while the two clients
 *     disagreed about every figure — DSTV Compact was ₦9,000 on one and ₦12,500 on the other.
 *   - After that was fixed, the client amount survived as the FALLBACK when the catalogue could
 *     not price a package. That was the last path by which a client figure reached a debit, and
 *     closing it is what this file was written alongside.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const SRC = path.join(__dirname, "..");

function read(relPath: string): string {
  return fs.readFileSync(path.join(SRC, relPath), "utf8").replace(/\r\n/g, "\n");
}

/**
 * Comments stripped before matching.
 *
 * Not optional here: every one of these routes carries a long docblock explaining the pricing
 * hole it used to have, and those docblocks quote the very code they warn against
 * (`parseFloat(input.amount)`). A scan that kept comments would find the string in the prose and
 * fail on a file that is correct — the mirror image of the false pass that has already cost this
 * codebase two rounds.
 */
function code(relPath: string): string {
  return read(relPath)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

const routes = code("routes/routes.ts");
const sharedRoutes = code("shared-routes.ts");

/**
 * The body of the cable route, so assertions do not accidentally match another handler.
 *
 * Anchored on the route registration rather than on the pricing call. It used to anchor on
 * `resolveCataloguePrice("cable"`, which tied this scan to one implementation of pricing: when that
 * call was replaced by `resolveVend` the anchor vanished and the suite failed with "expected -1 to be
 * greater than -1" — a message about a missing string, for a route that was correct.
 *
 * The registration is the stable landmark. Bounded by the next `app.post(` so the slice cannot
 * silently stop containing the end of the handler as it grows.
 */
function cableHandler(): string {
  const start = routes.indexOf("api.transactions.cable.path");
  expect(start, "the cable route should still be registered").toBeGreaterThan(-1);
  const next = routes.indexOf("app.post(", start + 10);
  return routes.slice(start, next > start ? next : start + 12000);
}

describe("cable is priced by the provider, never by the caller", () => {
  const handler = cableHandler();

  it("resolves the price from the provider, through the catalogue's vend resolver", () => {
    /*
     * `resolveVend` replaced `resolveCataloguePrice` here. It reads the live provider price inside the
     * call — so the figure charged below still cannot be a stored one, which is the property this
     * file exists to defend — and additionally refuses a package an operator has disabled and
     * supplies the mapped provider vend code.
     */
    expect(handler).toContain("await resolveVend({");
    expect(handler).toContain("productPublicId: input.planName");
  });

  it("charges the catalogue figure", () => {
    /*
     * `const amount = priced.amount`, not a ternary that can fall back. The ternary is the
     * regression: `priced ? priced.amount : clientAmount` reads as defensive and is the whole
     * hole.
     */
    expect(handler).toMatch(/const\s+amount\s*=\s*priced\.amount\s*;/);
  });

  it("never falls back to the client's figure", () => {
    const offenders = [
      /priced\s*\?\s*priced\.amount\s*:\s*client/,
      /const\s+amount\s*=\s*clientAmount/,
      /const\s+amount\s*=\s*parseFloat\(input\.amount\)/,
      /const\s+amount\s*=\s*Number\.parseFloat\(String\(input\.amount/,
    ].filter((re) => re.test(handler));

    expect(
      offenders.map(String),
      `The cable route can charge a price the client sent. resolveCataloguePrice returns null ` +
        `only when the provider is unreachable AND nothing is cached — a state in which ` +
        `GET /api/bills/catalogue answers 503, so the client's amount came from a stale bundle ` +
        `or a hardcoded list. Refuse instead; billerCatalogue.ts's own rule is that "a screen ` +
        `that says packages unavailable is honest; a screen quoting ₦9,000 for a ₦12,500 ` +
        `bouquet is not."`,
    ).toEqual([]);
  });

  it("refuses, and takes no money, when the price cannot be confirmed", () => {
    /*
     * `if (!priced)` became `if (!vend.ok)` when the bare price lookup was replaced by the vend
     * resolver, which refuses for more reasons than an unpriceable package — a disabled product, an
     * unmapped one, a price that has changed. The property is the same and stated the same way: the
     * refusal must be positioned before any debit.
     */
    expect(handler).toMatch(/if\s*\(!vend\.ok\)/);
    // 503 for the retryable case, 409 for a configuration answer a retry will not change.
    expect(handler).toContain('vend.reason === "PRICE_UNAVAILABLE" ? 503 : 409');
    const refusal = handler.indexOf("if (!vend.ok)");
    const debit = handler.indexOf("debitWallet");
    expect(refusal).toBeGreaterThan(-1);
    expect(debit).toBeGreaterThan(refusal);
  });

  it("says no money was taken, for EVERY refusal reason", () => {
    /*
     * Moved from the handler to `billCatalogue/types.ts`, and strengthened in the move.
     *
     * The copy used to be one template literal in this route, so this test could only check the one
     * sentence. There are now eight refusal reasons with eight messages, and "was I charged?" is the
     * customer's first question for all of them — so the assertion covers the whole table rather
     * than whichever branch happened to be inlined here.
     */
    const messages = read("billCatalogue/types.ts");
    const table = messages.slice(messages.indexOf("VEND_REFUSAL_MESSAGE"));
    const copy = table.slice(0, table.indexOf("};"));
    const sentences = [...copy.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!).filter((t) => t.length > 25);
    expect(sentences.length, "the refusal copy table could not be parsed").toBeGreaterThanOrEqual(8);
    for (const sentence of sentences) {
      expect(sentence.toLowerCase()).toMatch(/nothing has been charged|not taken any money/);
    }
  });

  it("still reports a client that quotes the wrong price", () => {
    /*
     * The comparison is the residual value of accepting `amount` at all: a persistent mismatch
     * means a client is advertising a price it will not charge, which the customer would
     * otherwise discover on their receipt.
     */
    expect(handler).toContain("cable_price_mismatch");
  });

  it("adds the convenience fee on top, per biller", () => {
    // Final price = provider price + admin fee. Never a discount: cable has none.
    expect(handler).toMatch(/computeUtilityConvenienceFee\(\s*"cable"\s*,\s*input\.provider/);
    expect(handler).toMatch(/addKobo\(toKobo\(amount\),\s*toKobo\(cableConvFee\)\)/);
  });
});

describe("the wire contract says the client's amount is not authoritative", () => {
  /**
   * The `amount` declaration inside one route's zod object.
   *
   * Matched with a hand-rolled scan rather than a regex because the value contains a regex
   * LITERAL — `z.string().regex(/^\d+(\.\d{1,2})?$/)` — whose parentheses defeat any
   * `\([^)]*\)` pattern. That is the kind of detail that makes a source test pass while
   * asserting nothing.
   */
  function amountDeclaration(routePath: string): string {
    const at = sharedRoutes.indexOf(`'${routePath}'`);
    expect(at, `${routePath} should be declared in shared-routes.ts`).toBeGreaterThan(-1);
    const block = sharedRoutes.slice(at, at + 900);
    const amountAt = block.indexOf("amount:");
    expect(amountAt, `${routePath} should declare an amount field`).toBeGreaterThan(-1);
    // Up to the end of that line — the whole declaration is written on one line.
    return block.slice(amountAt, block.indexOf("\n", amountAt));
  }

  it("makes cable's amount optional, like data's", () => {
    /*
     * Optional rather than removed: the shipped mobile build sends it, and rejecting it would
     * break every cable payment until an app release caught up. Optional-and-ignored is the
     * same treatment `/api/data/topup` already gives its `amount`.
     */
    expect(amountDeclaration("/api/cable/pay")).toContain(".optional()");
  });

  it("keeps data's amount optional and ignored", () => {
    expect(amountDeclaration("/api/data/topup")).toContain(".optional()");
  });

  it("keeps amount REQUIRED where the customer really does choose it", () => {
    /*
     * The counter-case, so the rule is not read as "amount is always optional". Airtime and
     * electricity have no catalogue: the customer types the figure and the server has nothing
     * to check it against. Making those optional would let a caller omit the one value the
     * purchase cannot proceed without.
     */
    expect(amountDeclaration("/api/airtime/topup")).not.toContain(".optional()");
    expect(amountDeclaration("/api/electricity/pay")).not.toContain(".optional()");
  });

  it("validates disco and cable provider as enums, not free strings", () => {
    /*
     * Not pricing, but the same family: a free-string `disco` let the web app send
     * "IKEDC (Ikeja)", which matched no product key — so the wallet was DEBITED and only then
     * did delivery discover there was no mapping.
     */
    expect(sharedRoutes).toMatch(/disco:\s*z\.enum\(DISCO_ID_TUPLE\)/);
    expect(sharedRoutes).toMatch(/provider:\s*z\.enum\(\['DSTV',\s*'GOTV',\s*'Startimes'\]\)/);
  });
});

describe("no committed plan or price list has come back", () => {
  /*
   * The lists that were deleted: mobile's DATA_PLANS (six bundles), web's DATA_PLANS (five MTN
   * bundles), and a CABLE_PLANS map that existed in both clients with different figures. A
   * "temporary" seed is exactly what these were, and it became the thing everybody trusted.
   */
  const CLIENT_FILES = [
    "../../pulsepay-mobile/app/cable.tsx",
    "../../pulsepay-mobile/app/data-plans.tsx",
    "../../pulsepay-mobile/app/airtime.tsx",
    "../../pulsepay-mobile/app/electricity.tsx",
    "../../pulsepay-web/src/pages/CableTV.tsx",
    "../../pulsepay-web/src/pages/DataTopup.tsx",
  ] as const;

  it.each(CLIENT_FILES)("%s declares no plan or package price list", (relPath) => {
    const source = code(relPath);
    const offenders = [
      /const\s+(?:DATA_)?PLANS\s*[:=]/,
      /const\s+CABLE_PLANS\s*[:=]/,
      /const\s+(?:\w+_)?PACKAGES\s*[:=]/,
      /const\s+\w*BUNDLES\s*[:=]/,
    ].filter((re) => re.test(source));

    expect(
      offenders.map(String),
      `${relPath} declares a plan or package list. Prices come from ` +
        `GET /api/bills/catalogue (cable, electricity) and the provider's data-plan catalogue ` +
        `keyed by phone number. A committed list disagrees with the provider the day a price ` +
        `changes, and the customer finds out on their receipt.`,
    ).toEqual([]);
  });

  it("keeps the quick-amount presets, which are not prices", () => {
    /*
     * Deliberately NOT flagged, and worth stating so nobody "fixes" it.
     *
     * `QUICK_AMOUNTS` on airtime, electricity and top-up are round figures for a field the
     * CUSTOMER fills in. They make no claim about what a product costs — those products have no
     * fixed price — so they are UI convenience, not a catalogue. Removing them would cost
     * customers taps and buy nothing.
     */
    const airtime = code("../../pulsepay-mobile/app/airtime.tsx");
    expect(airtime).toMatch(/QUICK_AMOUNTS\s*=\s*\[/);
  });
});

describe("data is priced from the provider catalogue for that number", () => {
  it("resolves the plan server-side", () => {
    expect(routes).toMatch(/resolveDataPlan\(/);
  });

  it("gets the catalogue from the provider rather than a constant", () => {
    const dataPlans = code("dataPlans.ts");
    expect(dataPlans).toMatch(/psbVas\.getDataPlans\(/);
  });
});
