import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const codeOf = (rel: string) =>
  read(rel)
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

const CUSTOMER_SCREENS = [
  "pages/AddFunds.tsx",
  "pages/FundWallet.tsx",
  "pages/Vault.tsx",
  "pages/VirtualCards.tsx",
];

const ADMIN_SCREEN = "pages/Admin.tsx";

describe("the component is actually used", () => {
  it.each([...CUSTOMER_SCREENS, ADMIN_SCREEN])("%s imports CurrencyInput", (rel) => {
    const src = read(rel);
    expect(src).toContain('from "@/components/CurrencyInput"');
    expect(src).toContain("<CurrencyInput");
  });

  it("the customer screens have no type=number amount inputs left", () => {
    for (const rel of CUSTOMER_SCREENS) {
      expect(codeOf(rel)).not.toContain('type="number"');
    }
  });

  it("the admin wallet adjustment specifically uses it", () => {
    const code = codeOf(ADMIN_SCREEN);
    expect(code).toMatch(/<CurrencyInput[\s\S]{0,400}data-testid="admin-balance-input"/);
  });
});

describe("no screen hand-positions its own currency glyph any more", () => {
  it("AddFunds and Subscriptions dropped their absolutely-placed naira sign", () => {
    for (const rel of ["pages/AddFunds.tsx", "pages/Subscriptions.tsx"]) {
      expect(codeOf(rel)).not.toMatch(/absolute left-3[.\d]*\s+top-1\/2[^>]*>₦/);
    }
  });
});

describe("a non-naira field never claims naira", () => {
  const component = read("components/CurrencyInput.tsx");

  it("suppresses the words preview outside NGN", () => {
    expect(component).toContain('showWords && currency === "NGN"');
  });

  it("prefixes the right symbol", () => {
    expect(component).toContain('currency === "USD" ? "$" : "₦"');
  });

  it("mirrors the mobile component's prop name, so the two cannot drift", () => {
    expect(component).toContain('currency?: "NGN" | "USD"');
  });

  it("VirtualCards passes the card currency through rather than assuming naira", () => {
    const code = codeOf("pages/VirtualCards.tsx");
    expect(code).toContain('currency={isUsd ? "USD" : "NGN"}');
    expect(code).toContain('currency="USD"');
  });

  it("card FUNDING stays naira even for a USD card", () => {
    const src = read("pages/VirtualCards.tsx");
    expect(src).toContain("const fundNgn = parseFloat(fundAmt)");
    expect(src).toMatch(/<CurrencyInput[\s\S]{0,300}data-testid="input-fund-amount"/);
    const fundBlock = src.slice(
      src.indexOf('data-testid="input-fund-amount"') - 400,
      src.indexOf('data-testid="input-fund-amount"'),
    );
    expect(fundBlock).not.toContain("currency=");
  });
});

describe("the subscriptions page collects no amount", () => {
  it("has no amount field, and no form to hold one", () => {
    const code = codeOf("pages/Subscriptions.tsx");
    expect(code).not.toContain("<CurrencyInput");
    expect(code).not.toContain("useForm");
    expect(code).not.toContain("zodResolver");
    expect(code).not.toContain("useCreateSubscription");
  });

  it("still lets a customer stop one", () => {
    const code = codeOf("pages/Subscriptions.tsx");
    expect(code).toContain("useCancelSubscription");
    expect(code).toContain("ConfirmDialog");
  });
});

describe("the rollout boundary is a decision, not an oversight", () => {
  it("Admin still has config number inputs, and they are not amounts", () => {
    const code = codeOf(ADMIN_SCREEN);
    expect(code).toContain('type="number"');
  });

  it("the two fields that are counts, not money, were left alone", () => {
    const code = codeOf(ADMIN_SCREEN);
    expect(code).toMatch(/tierForm\.sortOrder[\s\S]{0,200}type="number"|type="number"[\s\S]{0,200}tierForm\.sortOrder/);
    expect(code).toMatch(/tokenAdjustDelta[\s\S]{0,200}type="number"|type="number"[\s\S]{0,200}tokenAdjustDelta/);
  });
});
