/**
 * `apiRequest` prepends API_BASE. Callers must not prepend it again.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## What this cost
 *
 * `apiRequest` builds its URL as `fetch(`${API_BASE}${url}`)`. Twelve call sites across six admin
 * panels passed `` `${API_BASE}/api/admin/...` `` as that `url`, so the base was applied twice.
 *
 * It is invisible on `pulsepay.com.ng`, because `API_BASE` resolves to `""` there — same-origin — and
 * `"" + "" + "/api/..."` is a perfectly good path. On ANY other host it resolves to
 * `https://pulsepay.com.ng`, and the URL becomes:
 *
 *     https://pulsepay.com.nghttps://pulsepay.com.ng/api/admin/staff
 *
 * which is not a URL. `fetch` rejects with a TypeError, and a browser renders that as
 * **"Failed to fetch"** — indistinguishable from a network outage or a CORS refusal.
 *
 * Six panels failed that way at once: the fraud queue, the compliance profile-change queue, the
 * security event log, the limit-upgrade queue, the admin staff roll, and the security summary on the
 * overview. All of them on a host like `admin.pulsepay.com.ng`, which is deliberately NOT in
 * `isSameOriginBackend` — correctly, since the API really is on another origin there.
 *
 * It was misdiagnosed as CORS first, which is the point of pinning it: the symptom names the wrong
 * layer, and the next person will reach for the same wrong answer.
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const SRC = path.join(__dirname, "..");

/** Every source file, so a new panel is covered the day it is written. */
function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const FILES = walk(SRC);

describe("API_BASE is applied exactly once", () => {
  it("no apiRequest call passes API_BASE as part of its url", () => {
    /*
     * Matched on the call shape rather than on a list of files, so this covers panels that do not
     * exist yet. `apiRequest` is the only helper that prepends; a bare `fetch(`${API_BASE}...`)` is
     * correct and deliberately not flagged.
     */
    const offenders: string[] = [];
    for (const file of FILES) {
      const src = fs.readFileSync(file, "utf8");
      const re = /apiRequest\(\s*"[A-Z]+"\s*,\s*`\$\{API_BASE\}/g;
      if (re.test(src)) offenders.push(path.relative(SRC, file));
    }
    expect(
      offenders,
      "these pass API_BASE into apiRequest, which prepends it again — the URL becomes " +
        "https://hosthttps://host/api/... and the browser reports 'Failed to fetch'",
    ).toEqual([]);
  });

  it("apiRequest still prepends it, which is why callers must not", () => {
    /*
     * The other half of the contract. If `apiRequest` ever stopped prepending, every call site fixed
     * above would break in the opposite direction — so the assumption is asserted rather than
     * remembered.
     */
    const client = fs.readFileSync(path.join(SRC, "lib/queryClient.ts"), "utf8");
    expect(client).toMatch(/fetch\(`\$\{API_BASE\}\$\{url\}`/);
  });

  it("the six panels that broke now use bare paths", () => {
    const panels = [
      "components/admin/FraudQueue.tsx",
      "components/admin/ProfileChangeQueue.tsx",
      "components/admin/SecurityEventLog.tsx",
      "components/admin/LimitUpgradeQueue.tsx",
      "components/admin/AdminStaffRoll.tsx",
      "pages/Admin.tsx",
    ];
    for (const rel of panels) {
      const src = fs.readFileSync(path.join(SRC, rel), "utf8");
      expect(src, rel).toMatch(/apiRequest\(\s*"[A-Z]+"\s*,\s*`\/api\//);
    }
  });
});

describe("API_BASE itself", () => {
  it("is empty only for hosts where the backend really is same-origin", () => {
    /*
     * The behaviour that hid the bug. On `pulsepay.com.ng` the double prefix is harmless because the
     * base is `""`; anywhere else it is a full origin and the URL is malformed. Worth pinning so
     * nobody "simplifies" this to a constant and makes the failure universal instead of conditional.
     */
    const base = fs.readFileSync(path.join(SRC, "lib/apiBase.ts"), "utf8");
    expect(base).toMatch(/hostname === "pulsepay\.com\.ng"/);
    expect(base).toMatch(/isSameOriginBackend \? "" : "https:\/\/pulsepay\.com\.ng"/);
  });
});
