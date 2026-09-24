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
    const declLine = block.slice(0, block.indexOf("async (req"));
    expect(declLine).toContain("accountLookupLimiter");
  });

  it("no longer returns the customer's email", () => {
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
