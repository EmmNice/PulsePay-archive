import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB = join(import.meta.dirname, "..");
const admin = readFileSync(join(WEB, "pages", "Admin.tsx"), "utf8");
const balanceFlow = readFileSync(join(WEB, "lib", "adminBalanceAdjustment.ts"), "utf8");

const approvalsTab = (() => {
  const at = admin.indexOf('{tab === "approvals" && (');
  expect(at, "approvals tab not found").toBeGreaterThan(-1);
  return admin.slice(at, admin.indexOf('{tab === "', at + 30));
})();

describe("a 202 is not treated as success", () => {
  it("has one helper that recognises the approval-required response", () => {
    expect(admin).toContain("const describeDualControl = async (res: Response)");
    expect(admin).toContain("if (res.status !== 202) return false;");
  });

  it("the balance adjustment uses the dedicated request workflow", () => {
    const at = admin.indexOf("const balanceMutation = useMutation({");
    const body = admin.slice(at, admin.indexOf("const unlockNameEditMutation", at));
    expect(body).toContain("submitBalanceAdjustment({");
    expect(body).not.toContain('/api/admin/users/${userId}/balance');
    expect(balanceFlow).toContain('"/api/admin/balance-adjustments"');
    expect(balanceFlow).toContain("if (!opts.isSuperAdmin)");
    expect(balanceFlow).toContain('`/api/admin/balance-adjustments/${requestId}/approve`');
    expect(balanceFlow).toContain('`${opts.idempotencyKey}:approve`');
  });

  it("the suspension change consults it too", () => {
    const at = admin.indexOf("const suspendMutation = useMutation({");
    const body = admin.slice(at, admin.indexOf("onError:", at));
    expect(body).toContain("describeDualControl(res)");
    expect(body).toContain("if (awaitingApproval) return;");
  });

  it("tells the admin a second person is needed, rather than showing an error", () => {
    const at = admin.indexOf("const describeDualControl");
    const body = admin.slice(at, admin.indexOf("};", at));
    expect(body).toContain("Sent for approval");
    expect(body).not.toContain('variant: "destructive"');
  });
});

describe("the approvals queue", () => {
  it("is a tab, and counts only what is actionable", () => {
    expect(admin).toContain('{ key: "approvals", label: "Approvals"');
    expect(admin).toContain('pendingActions.filter((a: any) => a.state === "PENDING" && !a.isExpired)');
  });

  it("reads both approval queues from their server workflows", () => {
    expect(admin).toContain('queryKey: ["/api/admin/pending-actions"]');
    expect(admin).toContain("/api/admin/pending-actions");
    expect(admin).toContain('queryKey: ["/api/admin/balance-adjustments", "PENDING"]');
    expect(admin).toContain("/api/admin/balance-adjustments?state=PENDING");
  });

  it("shows the values being approved, not just the action name", () => {
    expect(approvalsTab).toContain("JSON.parse(a.payload");
    expect(approvalsTab).toContain("Object.entries(values)");
  });

  it("names the requester and the deadline", () => {
    expect(approvalsTab).toContain("a.requestedByEmail || a.requestedBy");
    expect(approvalsTab).toContain("Expires");
  });

  it("disables Approve on your own request instead of hiding it", () => {
    expect(approvalsTab).toContain("disabled={a.isOwnRequest || decideApprovalMutation.isPending}");
    expect(approvalsTab).toContain("Awaiting a colleague");
  });

  it("posts to the approve and reject endpoints", () => {
    expect(admin).toContain("/api/admin/pending-actions/${id}/${decision}");
  });

  it("does not pretend an approved draft has been carried out", () => {
    expect(approvalsTab).toContain("must now submit it again to carry it out");
  });
});
