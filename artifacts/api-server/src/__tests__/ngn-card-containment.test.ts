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

const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

describe("the containment decision", () => {
  it("refuses a naira card while the control is off", () => {
    expect(ngnCardMovementRefusal({ currency: "NGN", enabled: false })).toEqual(
      NGN_CARD_MOVEMENT_REFUSAL,
    );
  });

  it("leaves USD cards alone — the defect is naira-only", () => {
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
    for (const currency of [null, undefined, "", "  ", "EUR", "NG", "NGNN"]) {
      expect(ngnCardMovementRefusal({ currency, enabled: false }), String(currency)).toEqual(
        NGN_CARD_MOVEMENT_REFUSAL,
      );
    }
  });

  it("answers with a deterministic code and one fixed sentence", () => {
    expect(NGN_CARD_MOVEMENT_REFUSAL.code).toBe("NGN_CARD_MOVEMENT_DISABLED");
    expect(NGN_CARD_MOVEMENT_REFUSAL.message).toMatch(/paused/i);
    expect(NGN_CARD_MOVEMENT_REFUSAL.message).toMatch(/not affected/i);
  });

  it("keeps the refusal inside the 180-character budget both clients enforce", () => {
    expect(NGN_CARD_MOVEMENT_REFUSAL.message.length).toBeLessThanOrEqual(180);
  });

  it("names no provider in customer-facing copy", () => {
    expect(NGN_CARD_MOVEMENT_REFUSAL.message).not.toMatch(/swerv|9psb|verve|vtpass/i);
  });

  it("uses 503 — the capability is withdrawn, not the request malformed", () => {
    expect(NGN_CARD_MOVEMENT_HTTP_STATUS).toBe(503);
  });
});

describe("the control defaults to closed", () => {
  it("declares the key", () => {
    expect(NGN_CARD_MOVEMENT_CONTROL).toBe("ngn_card_money_movement_enabled");
    expect(CONTROLS).toContain("ngn_card_money_movement_enabled: boolean");
  });

  it("still defaults to OFF, even though the funding path is now issuer-backed", () => {
    const live = codeOnly(CONTROLS);
    expect(live).toMatch(/ngn_card_money_movement_enabled:\s*false/);
    expect(live).not.toMatch(/ngn_card_money_movement_enabled:\s*true/);
  });

  it("agrees with the admin panel's fallback, so the UI cannot imply it is open", () => {
    const panel = codeOnly(
      fs.readFileSync(
        path.resolve(__dirname, "../../../pulsepay-web/src/components/admin/KillSwitchPanel.tsx"),
        "utf8",
      ),
    );
    const entry = panel.slice(panel.indexOf('key: "ngn_card_money_movement_enabled"'));
    expect(entry.slice(0, 300)).toMatch(/fallback: false/);
  });

  it("still refuses when an operator turns the switch off", () => {
    expect(ngnCardMovementRefusal({ currency: "NGN", enabled: false })).toEqual(
      NGN_CARD_MOVEMENT_REFUSAL,
    );
  });
});

describe("the funding route", () => {
  const ngnBranch = (() => {
    const start = ROUTES.indexOf('app.post("/api/cards/:cardId/fund"');
    expect(start, "the card funding route was not found").toBeGreaterThan(-1);
    const end = ROUTES.indexOf('app.post("/api/cards/:cardId/withdraw"', start);
    expect(end, "could not find the end of the funding handler").toBeGreaterThan(start);
    const block = codeOnly(ROUTES.slice(start, end));
    expect(block, "the NGN containment branch was not found").toContain('if (cardCurrency === "NGN")');
    return block;
  })();

  it("consults the gate inside the NGN branch", () => {
    expect(ngnBranch).toContain("ngnCardMovementRefusal(");
    expect(ngnBranch).toContain("NGN_CARD_MOVEMENT_CONTROL");
  });

  it("refuses BEFORE the wallet is debited and before the adapter is called", () => {
    const gate = ngnBranch.indexOf("ngnCardMovementRefusal(");
    for (const later of ["debitWallet", "fundCardAtIssuer", "update(virtualCards)"]) {
      const at = ngnBranch.indexOf(later);
      expect(at, `${later} not found in the NGN branch`).toBeGreaterThan(-1);
      expect(at, `${later} runs before the containment gate`).toBeGreaterThan(gate);
    }
  });

  it("reads the CARD's currency, not anything the client sent", () => {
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

  it("calls the issuer funding path only from enumerated, gated places", () => {
    const callers = sourceFiles.filter(
      (f) =>
        !f.endsWith("card_provider_adapter.ts") &&
        /\bfundCardAtIssuer\s*\(/.test(codeOnly(fs.readFileSync(f, "utf8"))),
    );
    expect(callers.map((f) => path.relative(SRC, f)).sort()).toEqual([
      "cards/cardRefund.ts",
      "routes/routes.ts",
    ]);
  });

  it("routes every card withdrawal through the gated service", () => {
    const callers = sourceFiles.filter(
      (f) =>
        !f.endsWith("card_provider_adapter.ts") &&
        /cardAdapter\.withdrawFromCard\s*\(/.test(codeOnly(fs.readFileSync(f, "utf8"))),
    );
    expect(callers.map((f) => path.relative(SRC, f))).toEqual(["cards/withdrawal.ts"]);
  });

  it("still records that the naira primitives make no provider call", () => {
    const live = codeOnly(ADAPTER);
    expect(live).not.toMatch(/export async function fundCardNgn/);
    expect(live).toMatch(/export async function fundCardAtIssuer/);
    expect(live).toMatch(/fundVirtualCard\(\s*params\.cardId,\s*params\.amount,\s*params\.currency/);
  });
});
