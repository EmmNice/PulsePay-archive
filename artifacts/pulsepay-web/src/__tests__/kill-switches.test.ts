/**
 * The Kill Switches tab, and the two ways it could lie to an operator.
 *
 * ## What was wrong
 *
 * The tab was a shell. `Admin.tsx` declared `"controls"` in its tab union, listed it in the System
 * group as "Kill Switches", gated it to super-admins, fired `GET /api/admin/controls` whenever it
 * opened, and defined a mutation for `PATCH /api/admin/controls/:key` — and rendered no JSX at
 * all. Every visit made a request and discarded the answer, and the operator saw an empty page.
 * The backend was complete the whole time: key-validated, type-validated, super-admin-only and
 * written to the audit log.
 *
 * That is worse than an unbuilt feature. These are the controls you reach for while something is
 * actively going wrong, so the moment of discovery is the worst possible one.
 *
 * ## The defaults are the dangerous part
 *
 * `GET /api/admin/controls` returns rows from `bank_controls`, and a key that has never been
 * written has no row. If the panel rendered a missing boolean as "off", `transfers_enabled` —
 * which defaults to TRUE — would display as "transfers disabled" while transfers ran perfectly
 * normally. An operator during an incident would read that as "already off" and go looking
 * elsewhere. So the panel carries each server-side default, and the test below is what stops the
 * two copies drifting: it reads `DEFAULTS` out of the api-server source and compares.
 */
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

/** The `DEFAULTS` object literal from api-server/src/controls.ts, parsed to key → value. */
function serverDefaults(): Map<string, string> {
  const start = CONTROLS_SRC.indexOf("const DEFAULTS");
  const open = CONTROLS_SRC.indexOf("{", start);
  const end = CONTROLS_SRC.indexOf("\n};", open);
  const body = CONTROLS_SRC.slice(open, end);
  const out = new Map<string, string>();
  for (const line of body.split("\n")) {
    // Strip trailing comments so `max_daily_transfer_ngn: 1000000, // ₦1M` parses.
    const m = line.match(/^\s*([a-z_0-9]+)\s*:\s*(.+?)\s*,?\s*(?:\/\/.*)?$/);
    if (!m) continue;
    out.set(m[1], m[2].replace(/,$/, "").trim());
  }
  return out;
}

const DEFAULTS = serverDefaults();

describe("the parser this file depends on actually works", () => {
  it("found the server defaults, so the assertions below mean something", () => {
    /*
     * A source-scanning test that silently matches nothing passes for ever and protects nothing.
     * Two known values are checked before the sweep is trusted.
     */
    expect(DEFAULTS.size).toBeGreaterThan(25);
    expect(DEFAULTS.get("transfers_enabled")).toBe("true");
    expect(DEFAULTS.get("maintenance_mode")).toBe("false");
  });
});

describe("the tab is actually rendered", () => {
  it("Admin.tsx mounts the panel for the controls tab", () => {
    // The defect: the tab existed and nothing was drawn.
    expect(ADMIN_SRC).toMatch(/tab === "controls" && <KillSwitchPanel/);
  });

  it("and is still super-admin only", () => {
    // `PATCH /api/admin/controls/:key` is behind isSuperAdminMiddleware, so showing the tab to a
    // plain admin would offer switches whose every save is refused.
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
      /*
       * The direction is the whole point. A boolean shown the wrong way round during an incident
       * tells an operator a product is already disabled when it is live.
       */
      expect(String(spec.fallback), `${key} default is inverted`).toBe(server);
    } else if (spec.type === "number") {
      // Constants are referenced by name in the server file; compare numerically when it is a
      // literal, and only assert presence when it is a named constant.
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
    /*
     * A control with no UI is a control that can only be changed by hand against the database. The
     * running-total keys are excluded: they are counters the referral engine writes, not settings.
     */
    const engineWritten = new Set(["referral_cash_paid_ngn"]);
    /*
     * Controls edited on a DIFFERENT tab, each named with the panel that owns it.
     *
     * This check's purpose is "no control is unreachable except by hand against the
     * database" — not "every control lives on Kill Switches". That distinction only started
     * to matter once a control existed that this panel cannot sensibly render:
     * `vas_convenience_fees` is a table keyed by biller, while every row here is a scalar
     * toggle or a single number. Forcing it in would have meant a JSON textarea on the
     * kill-switch tab, which is a worse answer than a proper per-biller editor beside the
     * other biller pricing.
     *
     * The allowlist names the file so the claim cannot rot — the assertion below opens it and
     * fails if the key is not actually there.
     */
    const managedElsewhere: Record<string, string> = {
      vas_convenience_fees: "components/admin/UtilityFeeSettings.tsx",
    };

    const missing = [...DEFAULTS.keys()].filter(
      (k) =>
        !MANAGED_CONTROL_KEYS.includes(k) &&
        !engineWritten.has(k) &&
        !(k in managedElsewhere),
    );
    expect(missing, `controls with no UI: ${missing.join(", ")}`).toEqual([]);

    /*
     * And prove the allowlist is telling the truth. An entry here that names a file which
     * does not edit the key would be a comment claiming coverage that does not exist — the
     * exact failure mode this whole check guards against.
     */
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
    // It is a ledger of what has already been paid. Editing it would silently re-open a budget
    // that has legitimately been exhausted.
    expect(MANAGED_CONTROL_KEYS).not.toContain("referral_cash_paid_ngn");
  });
});

describe("the copy tells an operator what will happen", () => {
  it("every control explains its consequence, not just its name", () => {
    // `cable_enabled` names the switch. It does not say what stops working.
    for (const g of CONTROL_GROUPS) {
      for (const i of g.items) {
        expect(i.effect.length, `${i.key} has no effect copy`).toBeGreaterThan(30);
      }
    }
  });

  it("warns that the passkey requirement can lock you out", () => {
    // Turning it on without a registered passkey locks the operator out of this very panel.
    const spec = CONTROL_GROUPS.flatMap((g) => g.items).find(
      (i) => i.key === "admin_webauthn_required",
    );
    expect(spec?.effect).toMatch(/lock/i);
  });

  it("warns that clearing the airtime margin does not mean zero", () => {
    /*
     * `airtime_commission_percent` defaults to 5, so an empty field falls back to 5% rather than
     * to no margin. That has already caused confusion once.
     */
    const spec = CONTROL_GROUPS.flatMap((g) => g.items).find(
      (i) => i.key === "airtime_commission_percent",
    );
    expect(spec?.effect).toMatch(/default is 5|does NOT mean zero/i);
  });

  it("warns against zeroing the transfer fee fallback", () => {
    // An empty tier table plus a zero fallback made every transfer free while the bank partner
    // still charged us for each one.
    const spec = CONTROL_GROUPS.flatMap((g) => g.items).find(
      (i) => i.key === "outbound_fee_flat_rate",
    );
    expect(spec?.effect).toMatch(/do not set this to 0/i);
  });

  it("says vault withdrawals keep working when the vault switch is off", () => {
    /*
     * Deliberate and worth pinning: disabling a product must never trap money a customer has
     * already saved. The switch stops NEW vaults.
     */
    const spec = CONTROL_GROUPS.flatMap((g) => g.items).find((i) => i.key === "vault_enabled");
    expect(spec?.effect).toMatch(/withdraw/i);
  });
});
