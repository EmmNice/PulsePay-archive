import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { SERVICE_GROUPS } from "@/lib/navigation";
import { bucketLabel, canConfirmSalary, payHrefFor, previewSplits, rangeDates } from "@/lib/moneyManager";

const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
const lagos = (iso: string) => new Date(Date.parse(`${iso}+01:00`));

describe("Money Manager on the web", () => {
  it("is listed under Services and has a route", () => {
    const item = SERVICE_GROUPS.flatMap((g) => g.items).find((i) => i.href === "/money-manager");
    expect(item?.label).toBe("Money Manager");
    const app = read("src/CustomerApp.tsx");
    expect(app).toContain('<Route path="/money-manager"><ProtectedRoute component={MoneyManager} /></Route>');
  });

  it("reads every figure from the Money Manager API", () => {
    const page = read("src/pages/MoneyManager.tsx");
    for (const url of [
      '"/api/money-manager/overview"',
      "/api/money-manager/analytics?from=",
      "/api/money-manager/transactions?from=",
      '"/api/money-manager/salary"',
      "/api/money-manager/salary/events/",
      '"/api/money-manager/bills"',
      '"/api/money-manager/categories"',
    ]) {
      expect(page, url).toContain(url);
    }
    expect(page).toContain("<PinConfirmSheet");
    expect(page).toContain("{ pin }, { idempotencyKey: idemKey }");
  });

  it("splits a salary exactly as the server does", () => {
    const p = previewSplits(100_000, [
      { label: "Savings", destination: "vault", vaultId: 1, mode: "percent", value: 33.33 },
      { label: "Rent", destination: "set_aside", vaultId: null, mode: "fixed", value: 80_000 },
    ]);
    expect(p.splits.map((s) => s.amount)).toEqual([33_330, 66_670]);
    expect(p.remaining).toBe(0);
  });

  it("works in Lagos months and labels them", () => {
    expect(rangeDates("last_month", lagos("2026-11-10T09:00:00"))).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(bucketLabel("2026-10-14")).toBe("14 Oct");
    expect(canConfirmSalary({ status: "not_authorised" })).toBe(true);
    expect(payHrefFor("cable")).toBe("/cable");
  });
});

describe("Money Manager for staff", () => {
  const admin = read("src/pages/Admin.tsx");
  it("has a Finance tab showing counts only", () => {
    expect(admin).toContain('key: "money-manager" as const');
    expect(admin).toContain('{tab === "money-manager" && <MoneyManagerPanel />}');
    const panel = read("src/components/admin/MoneyManagerPanel.tsx");
    expect(panel).toContain("/api/admin/money-manager/summary");
    expect(panel).not.toMatch(/userId|email|employer/i);
  });

  it("can be switched off from Kill Switches", () => {
    expect(read("src/components/admin/KillSwitchPanel.tsx")).toContain('key: "money_manager_enabled"');
  });
});
