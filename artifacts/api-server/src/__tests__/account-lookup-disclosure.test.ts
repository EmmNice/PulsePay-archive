/**
 * The two routes that resolve an account number to a customer's name must be
 * rate-limited more tightly than the blanket general limiter, and must not
 * disclose the customer's email.
 *
 * ## What was found
 *
 * `GET /api/users/by-account` returned `email: result.user.email` in its
 * response, and nothing in the web client ever read that field — a pure
 * over-disclosure. Combined with the general 120-requests/minute-per-IP
 * limiter (never tuned for a PII-disclosing lookup specifically), an attacker
 * holding a list of account numbers from elsewhere could resolve names AND
 * emails against all of them at scale.
 *
 * `POST /api/transfers/resolve-account`, the newer sibling, already omitted
 * the email — this pins that it still does, and that both routes now carry
 * the same tighter limiter.
 *
 * Source-level, because these are large inline Express handlers inside
 * routes.ts rather than independently importable functions — the same
 * approach the rest of this test suite already takes for that file.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const SRC = path.resolve(__dirname, "..");
const routes = fs.readFileSync(path.join(SRC, "routes/routes.ts"), "utf8");

function routeBlock(startMarker: string, maxLength = 2000): string {
  const start = routes.indexOf(startMarker);
  expect(start, `route not found: ${startMarker}`).toBeGreaterThan(-1);
  return routes.slice(start, start + maxLength);
}

describe("GET /api/users/by-account", () => {
  const block = routeBlock('app.get("/api/users/by-account"');

  it("carries the account-lookup rate limiter, not just the blanket general one", () => {
    // The declaration line itself, since the limiter has to sit in the
    // middleware chain before the handler, not be merely present somewhere
    // in the surrounding code.
    const declLine = block.slice(0, block.indexOf("async (req"));
    expect(declLine).toContain("accountLookupLimiter");
  });

  it("no longer returns the customer's email", () => {
    // Scoped to the actual res.json({...}) payload, not the surrounding
    // explanatory comment above it — which mentions the removed field by name
    // as the reason it's gone, and would otherwise match its own regex.
    const jsonStart = block.indexOf("res.json({");
    const jsonBlock = block.slice(jsonStart, block.indexOf("});", jsonStart));
    expect(jsonBlock).not.toMatch(/\bemail\s*:/);
  });

  it("still returns what the transfer flow actually needs", () => {
    const jsonStart = block.indexOf("res.json({");
    const jsonBlock = block.slice(jsonStart, block.indexOf("});", jsonStart));
    for (const field of ["userId:", "firstName:", "lastName:", "accountName:", "accountNumber:", "bankName:"]) {
      expect(jsonBlock, field).toContain(field);
    }
  });
});

describe("POST /api/transfers/resolve-account", () => {
  const block = routeBlock('app.post("/api/transfers/resolve-account"');

  it("carries the account-lookup rate limiter", () => {
    const declLine = block.slice(0, block.indexOf("async (req"));
    expect(declLine).toContain("accountLookupLimiter");
  });

  it("has never returned an email field", () => {
    // Not a regression pin on a fix, since this route was already careful —
    // but worth keeping honest as the file evolves, since it is the sibling
    // route this whole change is about.
    const handlerBody = block.slice(0, 2000);
    expect(handlerBody).not.toMatch(/email:\s*\w/);
  });
});

describe("the web client no longer expects an email on the resolved account", () => {
  it("ResolvedUser has no email field", () => {
    const transferTsx = fs.readFileSync(
      path.resolve(SRC, "../../pulsepay-web/src/pages/Transfer.tsx"),
      "utf8",
    );
    const start = transferTsx.indexOf("interface ResolvedUser");
    const body = transferTsx.slice(start, transferTsx.indexOf("}", start));
    expect(body).not.toContain("email");
  });
});
