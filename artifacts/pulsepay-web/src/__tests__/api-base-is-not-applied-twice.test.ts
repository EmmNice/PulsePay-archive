import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const SRC = path.join(__dirname, "..");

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
    const base = fs.readFileSync(path.join(SRC, "lib/apiBase.ts"), "utf8");
    expect(base).toMatch(/hostname === "pulsepay\.com\.ng"/);
    expect(base).toMatch(/isSameOriginBackend \? "" : "https:\/\/pulsepay\.com\.ng"/);
  });
});
