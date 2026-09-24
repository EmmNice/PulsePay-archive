import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import {
  formatMoney,
  currencySymbolFor,
  currencyName,
  normaliseCurrencyCode,
  UNRECORDED_CURRENCY_NOTE,
} from "../moneyFormat";
import {
  cardFundedEmailHtml,
  cardSpendEmailHtml,
  cardDeclineFeeEmailHtml,
} from "../email";

const SRC = path.resolve(__dirname, "..");
const read = (...p: string[]) => fs.readFileSync(path.join(SRC, ...p), "utf8");

const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const ROUTES = codeOnly(read("routes", "routes.ts"));
const CARD_EMAILS = codeOnly(read("cards", "emails.ts"));
const WEBHOOK = codeOnly(read("webhooks", "swervWebhook.ts"));
const EMAIL_TEMPLATES = codeOnly(read("email.ts"));

describe("formatMoney writes the currency it is given", () => {
  it("writes naira with the naira sign", () => {
    expect(formatMoney(1000, "NGN")).toBe("₦1,000.00");
  });

  it("writes dollars with the dollar sign", () => {
    expect(formatMoney(1000, "USD")).toBe("$1,000.00");
  });

  it("does not confuse the two", () => {
    expect(formatMoney(1000, "NGN")).not.toContain("$");
    expect(formatMoney(1000, "USD")).not.toContain("₦");
  });

  it("accepts the string a numeric column yields", () => {
    expect(formatMoney("1000.50", "NGN")).toBe("₦1,000.50");
  });

  it("is case- and whitespace-insensitive about the code", () => {
    expect(formatMoney(5, " ngn ")).toBe("₦5.00");
  });

  it("puts the sign before the symbol", () => {
    expect(formatMoney(-38500, "NGN")).toBe("-₦38,500.00");
  });

  it("names a currency it has no symbol for, rather than picking one", () => {
    expect(formatMoney(12.34, "EUR")).toBe("EUR 12.34");
    expect(formatMoney(12.34, "EUR")).not.toContain("$");
  });
});

describe("formatMoney never falls back to dollars", () => {
  for (const missing of [null, undefined, "", "   ", 840, {}] as unknown[]) {
    it(`says so for ${JSON.stringify(missing) ?? "undefined"} instead of assuming USD`, () => {
      const out = formatMoney(1000, missing);
      expect(out).not.toContain("$");
      expect(out).not.toContain("₦");
      expect(out).toContain(UNRECORDED_CURRENCY_NOTE);
      expect(out).toContain("1,000.00");
    });
  }

  it("offers no symbol for an unrecorded currency", () => {
    expect(currencySymbolFor(null)).toBe("");
    expect(currencySymbolFor("")).toBe("");
  });

  it("has no default parameter that could supply one", () => {
    const MODULE = codeOnly(read("moneyFormat.ts"));
    expect(MODULE).not.toMatch(/currency[^)\n]*=\s*["']USD["']/);
    expect(MODULE).not.toMatch(/\?\?\s*["']USD["']/);
  });

  it("normalises an unusable code to null rather than to a currency", () => {
    expect(normaliseCurrencyCode(null)).toBeNull();
    expect(normaliseCurrencyCode("")).toBeNull();
    expect(normaliseCurrencyCode("ngn")).toBe("NGN");
  });
});

describe("formatMoney refuses to print a non-finite amount as a number", () => {
  it("names the currency and says the amount is unavailable", () => {
    expect(formatMoney(NaN, "NGN")).toBe("(NGN amount unavailable)");
    expect(formatMoney(Infinity, "USD")).toBe("(USD amount unavailable)");
  });

  it("does not emit the token NaN", () => {
    expect(formatMoney(NaN, "NGN")).not.toMatch(/NaN/);
  });

  it("does not silently render a missing amount as zero", () => {
    expect(formatMoney(null, "NGN")).not.toContain("0.00");
    expect(formatMoney(undefined, "NGN")).not.toContain("0.00");
  });

  it("says both are missing when both are", () => {
    expect(formatMoney(NaN, null)).toBe("(amount and currency unavailable)");
  });
});

describe("currencyName describes a currency in prose", () => {
  it("uses the code", () => {
    expect(currencyName("ngn")).toBe("NGN");
  });

  it("does not leave a hole in the sentence", () => {
    expect(currencyName(null)).toBe("an unrecorded currency");
  });
});

const FUNDED = (currency: string | null) =>
  cardFundedEmailHtml({
    firstName: "Ada",
    amount: 1000,
    currency,
    cardLast4: "4321",
    newCardBalance: 1001,
  });

describe("the funding receipt is in the card's currency", () => {
  it("announces a naira top-up in naira", () => {
    const html = FUNDED("NGN");
    expect(html).toContain("₦1,000.00");
    expect(html).toContain("₦1,001.00");
  });

  it("does not mention dollars on a naira funding", () => {
    expect(FUNDED("NGN")).not.toContain("$");
  });

  it("announces a dollar top-up in dollars", () => {
    const html = FUNDED("USD");
    expect(html).toContain("$1,000.00");
    expect(html).toContain("$1,001.00");
    expect(html).not.toContain("₦");
  });

  it("claims no currency when the card row has none", () => {
    const html = FUNDED(null);
    expect(html).not.toContain("$");
    expect(html).toContain(UNRECORDED_CURRENCY_NOTE);
  });
});

const SPEND = (currency: string | null) =>
  cardSpendEmailHtml({
    firstName: "Ada",
    amount: 2500,
    currency,
    merchant: "Netflix",
    cardLast4: "4321",
    reference: "ref_1",
  });

describe("the card-spend fraud alert is in the charge's currency", () => {
  it("shows a naira charge in naira", () => {
    expect(SPEND("NGN")).toContain("₦2,500.00");
    expect(SPEND("NGN")).not.toContain("$");
  });

  it("shows a dollar charge in dollars", () => {
    expect(SPEND("USD")).toContain("$2,500.00");
    expect(SPEND("USD")).not.toContain("₦");
  });
});

describe("the decline notice does not guess the attempted currency", () => {
  const decline = (attemptedCurrency: string | null) =>
    cardDeclineFeeEmailHtml({
      firstName: "Ada",
      cardLast4: "4321",
      merchant: "Netflix",
      attemptedAmount: 12.34,
      attemptedCurrency,
      feeNgn: 1500,
      feeUsd: 1,
      charged: true,
    });

  const attemptedRow = (html: string): string => {
    const at = html.indexOf("Attempted");
    expect(at, "the template no longer renders an Attempted row").toBeGreaterThan(-1);
    return html.slice(at, html.indexOf("</tr>", at));
  };

  it("names a currency it has no symbol for", () => {
    const row = attemptedRow(decline("EUR"));
    expect(row).toContain("EUR 12.34");
    expect(row).not.toContain("$");
  });

  it("still shows naira as naira", () => {
    expect(attemptedRow(decline("NGN"))).toContain("₦12.34");
  });

  it("makes no claim when the acquirer reported no currency", () => {
    const row = attemptedRow(decline(null));
    expect(row).not.toContain("$");
    expect(row).toContain(UNRECORDED_CURRENCY_NOTE);
  });
});

describe("the indeterminate-funding alert is currency-aware", () => {
  const alertDetails = (): string => {
    const at = ROUTES.indexOf('logSecurityEvent("card_funding_indeterminate"');
    expect(at, "the indeterminate-funding alert is gone").toBeGreaterThan(-1);
    const end = ROUTES.indexOf("recordProviderFailure", at);
    return ROUTES.slice(at, end);
  };

  it("no longer hardcodes a dollar sign", () => {
    expect(alertDetails()).not.toMatch(/\$\$\{/);
  });

  it("formats the card amount with the card's own currency", () => {
    expect(alertDetails()).toMatch(/formatMoney\(quote\.amountUsd,\s*cardCurrency\)/);
  });

  it("formats the wallet debit as naira, because the wallet is naira", () => {
    expect(alertDetails()).toMatch(/formatMoney\(requestedNgn,\s*"NGN"\)/);
  });

  it("takes the currency from the card row, not the request", () => {
    const decl = ROUTES.match(/const cardCurrency:[^\n]*\n[^\n]*/)?.[0] ?? "";
    expect(decl).toMatch(/card\.currency/);
    expect(decl).not.toMatch(/req\.body/);
  });
});

describe("no FX revenue is booked for a conversion that did not happen", () => {
  it("records fx_spread only when a currency was crossed", () => {
    const at = ROUTES.indexOf('recordRevenue(\n          "fx_spread"');
    const loose = at > -1 ? at : ROUTES.indexOf('"fx_spread"');
    expect(loose, "the fx_spread revenue row is gone entirely").toBeGreaterThan(-1);
    const before = ROUTES.slice(Math.max(0, loose - 300), loose);
    expect(before).toMatch(/cardCurrency !== "NGN"/);
  });

  it("does not print a fabricated rate", () => {
    expect(ROUTES).not.toMatch(/FX spread on ₦\$\{/);
  });
});

describe("the card notification path holds no hardcoded currency symbol", () => {
  const currencyLiteral = /\$\$\{|₦\$\{/;

  it("raises the spend alert in the reported currency, on both channels", () => {
    const at = WEBHOOK.indexOf("void emailCardSpend(");
    expect(at).toBeGreaterThan(-1);
    const block = WEBHOOK.slice(at, WEBHOOK.indexOf("dedupeKey: `card-spend:", at));
    expect(block).toMatch(/currency,/);
    expect(block).not.toMatch(currencyLiteral);
    expect(block).toMatch(/formatMoney\(amount,\s*currency\)/);
  });

  it("passes a currency to every card email that states an amount", () => {
    for (const fn of ["emailCardFunded", "emailCardSpend"]) {
      const at = CARD_EMAILS.indexOf(`export async function ${fn}(`);
      expect(at, `${fn} is gone`).toBeGreaterThan(-1);
      const next = CARD_EMAILS.indexOf("\nexport ", at + 1);
      const block = CARD_EMAILS.slice(at, next > -1 ? next : undefined);
      expect(block, `${fn} still hardcodes a symbol`).not.toMatch(currencyLiteral);
      expect(block, `${fn} does not format its subject`).toMatch(
        /subject:[^\n]*formatMoney\(/,
      );
    }
  });

  it("no longer defaults a card's currency to USD when the column is null", () => {
    expect(CARD_EMAILS).not.toMatch(/row\.currency\s*\?\?\s*["']USD["']/);
  });

  it("renders the card templates through the shared formatter", () => {
    for (const tpl of ["cardFundedEmailHtml", "cardSpendEmailHtml"]) {
      const at = EMAIL_TEMPLATES.indexOf(`export function ${tpl}(`);
      expect(at, `${tpl} is gone`).toBeGreaterThan(-1);
      const next = EMAIL_TEMPLATES.indexOf("\nexport function ", at + 1);
      const block = EMAIL_TEMPLATES.slice(at, next > -1 ? next : undefined);
      expect(block, `${tpl} still hardcodes a symbol`).not.toMatch(currencyLiteral);
      expect(block).toMatch(/formatMoney\(/);
    }
  });
});

describe("the provider float alert measures dollars", () => {
  const monitor = (): string => {
    const at = ROUTES.indexOf("async function checkProviderFloat()");
    expect(at, "the float monitor is gone").toBeGreaterThan(-1);
    return ROUTES.slice(at, ROUTES.indexOf("setInterval(checkProviderFloat", at));
  };

  it("sums USD wallets only", () => {
    expect(monitor()).toMatch(/\.where\(eq\(wallets\.currency,\s*"USD"\)\)/);
  });

  it("does not read every wallet regardless of currency", () => {
    const body = monitor();
    const unfiltered = /\.select\(\{\s*balance:\s*wallets\.balance\s*\}\)\s*\.from\(wallets\)\s*;/;
    expect(body).not.toMatch(unfiltered);
  });
});
