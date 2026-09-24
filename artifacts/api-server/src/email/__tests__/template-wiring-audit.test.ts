import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

const SRC = join(import.meta.dirname, "../..");
const DEFINITIONS = join(SRC, "email.ts");

const UNWIRED: Record<string, string> = {
  bvnFailedEmailHtml: "no async failure path yet — the route answers the customer directly",
  ninFailedEmailHtml: "no async failure path yet — the route answers the customer directly",
  lowFloatAlertEmailHtml:
    "staff alert moved to the admin panel — see provider_float_low; email crowded out customer mail on a 100/day quota",
  reconciliationAlertEmailHtml:
    "staff alert moved to the admin panel — see reconciliation_mismatch; the full report is at GET /api/admin/reconciliation",
  accountStatementEmailHtml: "superseded by statementDeliveryEmailHtml; pinned by statement-api-contract.test.ts",
  debitAlertEmailHtml: "every outflow has a specific template; the maintenance fee needs feeWaterfall's source split first",
};

const SENDER_MODULES = ["cards/emails.ts", "email/walletAlerts.ts"];

function declaredTemplates(): string[] {
  const source = readFileSync(DEFINITIONS, "utf8");
  const names = new Set<string>();
  for (const match of source.matchAll(/export function (\w*EmailHtml)\s*\(/g)) {
    names.add(match[1]);
  }
  return [...names].sort();
}

function callSiteFiles(dir = SRC, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
      callSiteFiles(full, acc);
      continue;
    }
    if (!entry.endsWith(".ts") || entry.endsWith(".d.ts")) continue;
    if (full === DEFINITIONS) continue;
    acc.push(full);
  }
  return acc;
}

function invokedTemplates(): Set<string> {
  const declared = declaredTemplates();
  const invoked = new Set<string>();
  for (const file of callSiteFiles()) {
    const source = readFileSync(file, "utf8");
    for (const name of declared) {
      const withoutImports = source.replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, "");
      if (new RegExp(`\\b${name}\\s*\\(`).test(withoutImports)) invoked.add(name);
    }
  }
  return invoked;
}

describe("every email template has a sender", () => {
  const declared = declaredTemplates();
  const invoked = invokedTemplates();

  it("finds the templates and the call sites, so a broken audit cannot pass vacuously", () => {
    expect(declared.length).toBeGreaterThan(20);
    expect(invoked.size).toBeGreaterThan(15);
  });

  it("has no template that nothing sends", () => {
    const orphans = declared.filter((name) => !invoked.has(name) && !(name in UNWIRED));
    expect(
      orphans,
      `These templates are never invoked and are not listed as deliberately unwired:\n` +
        orphans.map((n) => `  · ${n}`).join("\n") +
        `\n\nEither call it where the event happens, or add it to UNWIRED with a reason. ` +
        `An import is not a call — every one of the eleven templates this audit was written ` +
        `for was imported and never invoked.`,
    ).toEqual([]);
  });

  it("has no stale entry in the deliberately-unwired list", () => {
    const nowWired = Object.keys(UNWIRED).filter((name) => invoked.has(name));
    expect(
      nowWired,
      `These are listed as deliberately unwired but ARE now invoked. Delete their entries ` +
        `from UNWIRED:\n${nowWired.map((n) => `  · ${n}`).join("\n")}`,
    ).toEqual([]);
  });

  it("lists no template that does not exist", () => {
    const ghosts = Object.keys(UNWIRED).filter((name) => !declared.includes(name));
    expect(ghosts, `UNWIRED names templates that no longer exist: ${ghosts.join(", ")}`).toEqual([]);
  });

  it("gives a real reason for each unwired template", () => {
    for (const [name, reason] of Object.entries(UNWIRED)) {
      expect(reason.length, `${name} needs a substantive reason`).toBeGreaterThan(25);
      expect(reason.toLowerCase()).not.toMatch(/^(todo|wip|later|n\/a)/);
    }
  });
});

describe("every sender helper is actually reached", () => {
  for (const relative of SENDER_MODULES) {
    const file = join(SRC, relative);

    it(`${relative} has no exported sender that nothing calls`, () => {
      const source = readFileSync(file, "utf8");
      const exported = [...source.matchAll(/export async function (\w+)\s*\(/g)].map((m) => m[1]);
      expect(exported.length, `no exported senders found in ${relative} — the regex may be stale`).toBeGreaterThan(0);

      const others = callSiteFiles().filter((f) => f !== file);
      const unreached = exported.filter((name) => {
        return !others.some((f) => {
          const body = readFileSync(f, "utf8").replace(
            /^import[\s\S]*?from\s+["'][^"']+["'];?$/gm,
            "",
          );
          return new RegExp(`\\b${name}\\s*\\(`).test(body);
        });
      });

      expect(
        unreached,
        `These senders in ${relative} are never called, so the templates they render are ` +
          `not actually sent:\n${unreached.map((n) => `  · ${n}`).join("\n")}\n\n` +
          `Call them where the event happens, or delete them and list the template in UNWIRED.`,
      ).toEqual([]);
    });
  }
});

describe("the brief's mandatory triggers are wired", () => {
  const invoked = invokedTemplates();

  const REQUIRED: Array<[string, string]> = [
    ["kycDocReceivedEmailHtml", "KYC submitted — we're reviewing your details"],
    ["kycApprovedEmailHtml", "KYC approved"],
    ["kycRejectedEmailHtml", "KYC rejected"],
    ["cardCreatedEmailHtml", "virtual card ready"],
    ["cardCreationFailedEmailHtml", "card creation failed, wallet refunded"],
    ["cardFrozenEmailHtml", "card auto-frozen to prevent billing fees"],
    ["cardUnfrozenEmailHtml", "card reactivated"],
    ["cardDeclineFeeEmailHtml", "billing decline and pass-through fee"],
    ["cardSpendEmailHtml", "card subscription / merchant charge"],
    ["cardFundedEmailHtml", "card funded"],
    ["transferSentEmailHtml", "transfer out"],
    ["transferReceivedEmailHtml", "internal transfer in"],
    ["bankTransferEmailHtml", "external bank transfer out"],
    ["depositReceivedEmailHtml", "inbound bank credit"],
    ["billPaidEmailHtml", "bill payments — airtime, data, electricity, cable TV, card funding"],
  ];

  for (const [template, event] of REQUIRED) {
    it(`sends something when: ${event}`, () => {
      expect(invoked.has(template), `${template} is not invoked anywhere`).toBe(true);
    });
  }
});
