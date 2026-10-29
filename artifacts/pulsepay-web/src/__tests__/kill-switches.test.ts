import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CONTROL_GROUPS, MANAGED_CONTROL_KEYS } from "@/components/admin/KillSwitchPanel";

const API = join(__dirname, "..", "..", "..", "api-server");
const CONTROLS_SRC = readFileSync(join(API, "src", "controls.ts"), "utf8");
const ADMIN_SRC = readFileSync(join(__dirname, "..", "pages", "Admin.tsx"), "utf8")
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");

function serverDefaults(): Map<string, string> {
  const start = CONTROLS_SRC.indexOf("const DEFAULTS");
  const open = CONTROLS_SRC.indexOf("{", start);
  const end = CONTROLS_SRC.indexOf("\n};", open);
  const body = CONTROLS_SRC.slice(open, end);
  const out = new Map<string, string>();
  for (const line of body.split("\n")) {
    const m = line.match(/^\s*([a-z_0-9]+)\s*:\s*(.+?)\s*,?\s*(?:\/\/.*)?$/);
    if (!m) continue;
    out.set(m[1], m[2].replace(/,$/, "").trim());
  }
  return out;
}

const DEFAULTS = serverDefaults();

describe("the parser this file depends on actually works", () => {
  it("found the server defaults, so the assertions below mean something", () => {
    expect(DEFAULTS.size).toBeGreaterThan(25);
    expect(DEFAULTS.get("transfers_enabled")).toBe("true");
    expect(DEFAULTS.get("maintenance_mode")).toBe("false");
  });
});

describe("the tab is actually rendered", () => {
  it("Admin.tsx mounts the panel for the controls tab", () => {
    expect(ADMIN_SRC).toMatch(/tab === "controls" && <KillSwitchPanel/);
  });

  it("and is still super-admin only", () => {
    expect(ADMIN_SRC).toMatch(/isSuperAdmin \? \[\{ key: "controls"/);
  });
});

describe("every default matches the server, in the right direction", () => {
  it.each(
    CONTROL_GROUPS.flatMap((g) => g.items.map((i) => [i.key, i] as const)),
  )("%s", (key, spec) => {
    const server = DEFAULTS.get(key);
    expect(server, `${key} is not in api-server DEFAULTS — is the key a typo?`).toBeDefined();

    if (spec.type === "boolean") {
      expect(String(spec.fallback), `${key} default is inverted`).toBe(server);
    } else if (spec.type === "number") {
      if (/^[\d_.]+$/.test(server!)) {
        expect(Number(spec.fallback), `${key} default differs`).toBe(
          Number(server!.replace(/_/g, "")),
        );
      } else {
        expect(typeof spec.fallback).toBe("number");
      }
    }
  });

  it("manages every control the server declares, so nothing is unreachable", () => {
    const engineWritten = new Set(["referral_cash_paid_ngn"]);
    const managedElsewhere: Record<string, string> = {
      vas_convenience_fees: "components/admin/UtilityFeeSettings.tsx",
      // PulsePay-to-PulsePay pricing has its own panel on the pricing tab.
      p2p_pricing_mode: "components/admin/PulsePayPricingPanel.tsx",
      p2p_free_daily_allowance: "components/admin/PulsePayPricingPanel.tsx",
      p2p_fee_after_allowance: "components/admin/PulsePayPricingPanel.tsx",
      p2p_allowance_reset: "components/admin/PulsePayPricingPanel.tsx",
    };

    const missing = [...DEFAULTS.keys()].filter(
      (k) =>
        !MANAGED_CONTROL_KEYS.includes(k) &&
        !engineWritten.has(k) &&
        !(k in managedElsewhere),
    );
    expect(missing, `controls with no UI: ${missing.join(", ")}`).toEqual([]);

    for (const [key, file] of Object.entries(managedElsewhere)) {
      const source = readFileSync(join(import.meta.dirname, "..", file), "utf8");
      expect(source, `${file} is claimed to manage ${key} but does not reference it`).toContain(key);
      expect(
        source,
        `${file} is claimed to manage ${key} but never writes it`,
      ).toContain(`/api/admin/controls/`);
    }
  });

  it("does not expose the referral running total as an editable setting", () => {
    expect(MANAGED_CONTROL_KEYS).not.toContain("referral_cash_paid_ngn");
  });
});

describe("the copy tells an operator what will happen", () => {
  it("every control explains its consequence, not just its name", () => {
    for (const g of CONTROL_GROUPS) {
      for (const i of g.items) {
        expect(i.effect.length, `${i.key} has no effect copy`).toBeGreaterThan(30);
      }
    }
  });

  it("warns that the passkey requirement can lock you out", () => {
    const spec = CONTROL_GROUPS.flatMap((g) => g.items).find(
      (i) => i.key === "admin_webauthn_required",
    );
    expect(spec?.effect).toMatch(/lock/i);
  });

  it("has no default cashback rate, cap or budget switch (rates live in Biller Settings)", () => {
    const keys = CONTROL_GROUPS.flatMap((g) => g.items.map((i) => i.key));
    for (const k of ["airtime_commission_percent", "data_commission_percent", "cashback_max_per_txn_ngn", "cashback_budget_ngn"]) {
      expect(keys).not.toContain(k);
    }
  });

  it("warns against zeroing the transfer fee fallback", () => {
    const spec = CONTROL_GROUPS.flatMap((g) => g.items).find(
      (i) => i.key === "outbound_fee_flat_rate",
    );
    expect(spec?.effect).toMatch(/do not set this to 0/i);
  });

  it("says vault withdrawals keep working when the vault switch is off", () => {
    const spec = CONTROL_GROUPS.flatMap((g) => g.items).find((i) => i.key === "vault_enabled");
    expect(spec?.effect).toMatch(/withdraw/i);
  });
});
