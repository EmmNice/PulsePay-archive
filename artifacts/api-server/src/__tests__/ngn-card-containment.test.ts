/**
 * NGN card money movement is contained, and the containment cannot be walked around.
 *
 * ## What is being contained, and why
 *
 * `card_provider_adapter.fundCardNgn` makes no provider call — it returns the amount it was
 * given — and `withdrawFromCard` returns `CONFIRMED` for any non-USD card without
 * contacting anyone. So a naira card's `virtual_cards.balance` is local arithmetic that no
 * issuer stands behind.
 *
 * PROVIDER VERIFIED, 2026-09-09, card `card_nHfPo6M13UmSuaT7hR8f`: Swerv report
 * `balance: 1`, `total_funded: 1`, and one transaction in the card's lifetime — the ₦1
 * creation minimum. PulsePay's card ledger for the same card derives ₦2,999. ₦2,998 of a
 * customer's money existed in PulsePay's records and nowhere else.
 *
 * See docs/incident-2026-09-09-ngn-card-unbacked-balance.md.
 *
 * ## What these tests are for
 *
 * A containment gate is worth exactly as much as the proof that it cannot be bypassed. So
 * this file asserts three separate things:
 *
 *   1. the DECISION is right — including the cases designed to sneak past it;
 *   2. the gate is mounted at BOTH money paths, before any money moves;
 *   3. there is no THIRD path — the unbacked primitives have no other caller.
 *
 * The third is the one a reviewer should care about most. Points 1 and 2 verify the two
 * doors that are locked; point 3 is what establishes there is no unlocked window.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import {
  NGN_CARD_MOVEMENT_CONTROL,
  NGN_CARD_MOVEMENT_HTTP_STATUS,
  NGN_CARD_MOVEMENT_REFUSAL,
  ngnCardMovementRefusal,
} from "../cards/ngnContainment";

const SRC = path.resolve(__dirname, "..");
const ROUTES = fs.readFileSync(path.join(SRC, "routes", "routes.ts"), "utf8");
const WITHDRAWAL = fs.readFileSync(path.join(SRC, "cards", "withdrawal.ts"), "utf8");
const CONTROLS = fs.readFileSync(path.join(SRC, "controls.ts"), "utf8");
const ADAPTER = fs.readFileSync(path.join(SRC, "card_provider_adapter.ts"), "utf8");

/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

// ── 1. The decision ──────────────────────────────────────────────────────────

describe("the containment decision", () => {
  it("refuses a naira card while the control is off", () => {
    expect(ngnCardMovementRefusal({ currency: "NGN", enabled: false })).toEqual(
      NGN_CARD_MOVEMENT_REFUSAL,
    );
  });

  it("leaves USD cards alone — the defect is naira-only", () => {
    /*
     * The USD path funds through `POST /cards/{id}/fund` and reconciles with the issuer
     * exactly. Containing it would take a working product offline and would not make the
     * naira card any safer.
     */
    expect(ngnCardMovementRefusal({ currency: "USD", enabled: false })).toBeNull();
    expect(ngnCardMovementRefusal({ currency: "usd", enabled: false })).toBeNull();
  });

  it("allows naira movement only when an operator has explicitly enabled it", () => {
    expect(ngnCardMovementRefusal({ currency: "NGN", enabled: true })).toBeNull();
  });

  it("is not fooled by casing or padding", () => {
    for (const currency of ["ngn", " NGN ", "Ngn", "nGn\t"]) {
      expect(ngnCardMovementRefusal({ currency, enabled: false }), currency).toEqual(
        NGN_CARD_MOVEMENT_REFUSAL,
      );
    }
  });

  it("refuses when the currency is absent or unrecognised, rather than falling through", () => {
    /*
     * The dangerous default. "Not NGN, therefore allowed" turns a missing column or a
     * typo into permission to move unbacked money, and a containment gate is the wrong
     * place to be optimistic.
     */
    for (const currency of [null, undefined, "", "  ", "EUR", "NG", "NGNN"]) {
      expect(ngnCardMovementRefusal({ currency, enabled: false }), String(currency)).toEqual(
        NGN_CARD_MOVEMENT_REFUSAL,
      );
    }
  });

  it("answers with a deterministic code and one fixed sentence", () => {
    expect(NGN_CARD_MOVEMENT_REFUSAL.code).toBe("NGN_CARD_MOVEMENT_DISABLED");
    // The clients branch on `code`; two wordings for one cause reads as two faults.
    expect(NGN_CARD_MOVEMENT_REFUSAL.message).toMatch(/paused/i);
    expect(NGN_CARD_MOVEMENT_REFUSAL.message).toMatch(/not affected/i);
  });

  it("keeps the refusal inside the 180-character budget both clients enforce", () => {
    /*
     * `toUserMessage` on mobile and web discards a server message longer than 180
     * characters and substitutes a generic fallback — so an over-long refusal would be
     * replaced by "Something went wrong" on every device.
     */
    expect(NGN_CARD_MOVEMENT_REFUSAL.message.length).toBeLessThanOrEqual(180);
  });

  it("names no provider in customer-facing copy", () => {
    expect(NGN_CARD_MOVEMENT_REFUSAL.message).not.toMatch(/swerv|9psb|verve|vtpass/i);
  });

  it("uses 503 — the capability is withdrawn, not the request malformed", () => {
    expect(NGN_CARD_MOVEMENT_HTTP_STATUS).toBe(503);
  });
});

// ── 2. The control ───────────────────────────────────────────────────────────

describe("the control defaults to closed", () => {
  it("declares the key", () => {
    expect(NGN_CARD_MOVEMENT_CONTROL).toBe("ngn_card_money_movement_enabled");
    expect(CONTROLS).toContain("ngn_card_money_movement_enabled: boolean");
  });

  it("defaults to false", () => {
    /*
     * The whole point. A containment flag that defaults open protects only the deployments
     * where somebody remembered to close it — and this one has to hold on a database with
     * no `bank_controls` row for it at all, which is every deployment right now.
     */
    const live = codeOnly(CONTROLS);
    expect(live).toMatch(/ngn_card_money_movement_enabled:\s*false/);
    expect(live).not.toMatch(/ngn_card_money_movement_enabled:\s*true/);
  });
});

// ── 3. Both money paths are gated, before money moves ────────────────────────

describe("the funding route", () => {
  const ngnBranch = (() => {
    const start = ROUTES.indexOf('app.post("/api/cards/:cardId/fund"');
    expect(start, "the card funding route was not found").toBeGreaterThan(-1);
    const branch = ROUTES.indexOf('if (card.currency === "NGN")', start);
    expect(branch, "the NGN funding branch was not found").toBeGreaterThan(-1);
    return codeOnly(ROUTES.slice(branch, branch + 2500));
  })();

  it("consults the gate inside the NGN branch", () => {
    expect(ngnBranch).toContain("ngnCardMovementRefusal(");
    expect(ngnBranch).toContain("NGN_CARD_MOVEMENT_CONTROL");
  });

  it("refuses BEFORE the wallet is debited and before the adapter is called", () => {
    /*
     * Ordering is the property, not the presence of a check. A gate after `debitWallet`
     * would take the customer's money and then refuse — which is a more elaborate version
     * of the defect it exists to stop.
     */
    const gate = ngnBranch.indexOf("ngnCardMovementRefusal(");
    for (const later of ["debitWallet", "fundCardNgn", "update(virtualCards)"]) {
      const at = ngnBranch.indexOf(later);
      expect(at, `${later} not found in the NGN branch`).toBeGreaterThan(-1);
      expect(at, `${later} runs before the containment gate`).toBeGreaterThan(gate);
    }
  });

  it("reads the CARD's currency, not anything the client sent", () => {
    /*
     * A client-supplied currency would let a caller relabel a naira card as USD and walk
     * straight through. The argument must come from the row read out of the database.
     */
    const call = ngnBranch.slice(
      ngnBranch.indexOf("ngnCardMovementRefusal("),
      ngnBranch.indexOf("ngnCardMovementRefusal(") + 220,
    );
    expect(call).toMatch(/currency:\s*card\.currency/);
    expect(call).not.toMatch(/req\.body/);
  });

  it("answers with the shared refusal rather than a hand-written body", () => {
    expect(ngnBranch).toMatch(/status\(NGN_CARD_MOVEMENT_HTTP_STATUS\)\.json\(ngnRefusal\)/);
  });
});

describe("the withdrawal service", () => {
  const live = codeOnly(WITHDRAWAL);

  it("is gated in the SERVICE, so every caller is covered — not only the route", () => {
    /*
     * Deliberately not a route middleware. A worker, an admin path or a future caller that
     * reaches the service directly must be refused too, and a gate mounted on one Express
     * route protects only that route.
     */
    expect(live).toContain("ngnCardMovementRefusal(");
  });

  it("refuses before the balance hold and before any row is written", () => {
    const gate = live.indexOf("ngnCardMovementRefusal(");
    expect(gate).toBeGreaterThan(-1);
    for (const later of ["update(virtualCards)", "insert(cardTransactions)", "insert(cardWithdrawals)", "cardAdapter.withdrawFromCard"]) {
      const at = live.indexOf(later);
      expect(at, `${later} not found`).toBeGreaterThan(-1);
      expect(at, `${later} happens before the containment gate`).toBeGreaterThan(gate);
    }
  });

  it("uses the card's resolved currency", () => {
    const call = live.slice(live.indexOf("ngnCardMovementRefusal("), live.indexOf("ngnCardMovementRefusal(") + 200);
    expect(call).toMatch(/currency,/);
  });

  it("returns the failure through the typed refusal channel", () => {
    expect(live).toMatch(/code:\s*ngnRefusal\.code/);
  });

  it("is mapped to 503 by the route, matching the funding answer", () => {
    const handler = codeOnly(ROUTES.slice(ROUTES.indexOf('app.post("/api/cards/:cardId/withdraw"')));
    const branch = handler.indexOf('case "NGN_CARD_MOVEMENT_DISABLED"');
    expect(branch, "the route does not handle the containment failure").toBeGreaterThan(-1);
    expect(handler.slice(branch, branch + 300)).toContain("NGN_CARD_MOVEMENT_HTTP_STATUS");
  });
});

// ── 4. There is no third path ────────────────────────────────────────────────

describe("the unbacked primitives have no ungated caller", () => {
  const sourceFiles = (() => {
    const out: string[] = [];
    (function walk(dir: string) {
      for (const entry of fs.readdirSync(dir)) {
        const p = path.join(dir, entry);
        if (fs.statSync(p).isDirectory()) {
          if (entry !== "__tests__" && entry !== "node_modules") walk(p);
        } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(p);
      }
    })(SRC);
    return out;
  })();

  it("has files to scan", () => {
    expect(sourceFiles.length).toBeGreaterThan(100);
  });

  it("calls fundCardNgn from exactly one place, and that place is gated", () => {
    /*
     * This is the assertion that makes the containment complete rather than merely
     * present. `fundCardNgn` credits a card with no provider involvement; a second caller
     * would be a second unbacked path, and it would not be obvious from reading either one.
     */
    const callers = sourceFiles.filter(
      (f) =>
        !f.endsWith("card_provider_adapter.ts") &&
        /\bfundCardNgn\s*\(/.test(codeOnly(fs.readFileSync(f, "utf8"))),
    );
    expect(callers.map((f) => path.relative(SRC, f))).toEqual(["routes/routes.ts"]);
  });

  it("routes every card withdrawal through the gated service", () => {
    /*
     * `cardAdapter.withdrawFromCard` returns CONFIRMED for a naira card without asking
     * anyone. Only `cards/withdrawal.ts` — which is gated — may call it.
     */
    const callers = sourceFiles.filter(
      (f) =>
        !f.endsWith("card_provider_adapter.ts") &&
        /cardAdapter\.withdrawFromCard\s*\(/.test(codeOnly(fs.readFileSync(f, "utf8"))),
    );
    expect(callers.map((f) => path.relative(SRC, f))).toEqual(["cards/withdrawal.ts"]);
  });

  it("still records that the naira primitives make no provider call", () => {
    /*
     * If somebody later gives `fundCardNgn` a real provider call, this fails — which is the
     * signal to revisit the containment rather than leave it blocking a path that has since
     * become sound.
     */
    const fund = ADAPTER.slice(
      ADAPTER.indexOf("export async function fundCardNgn"),
      ADAPTER.indexOf("export async function fundCardNgn") + 400,
    );
    expect(codeOnly(fund)).toMatch(/return\s*\{\s*amountNgn:\s*params\.amountNgn\s*\}/);
  });
});
