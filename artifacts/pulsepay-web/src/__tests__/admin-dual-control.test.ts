/**
 * The console half of dual control.
 *
 * The server now answers 202 instead of performing a manual balance adjustment, a
 * reinstatement, or a limit change. That is a new response class for this UI, and the
 * failure mode if the console ignores it is specific and bad: the admin is told the
 * customer was credited while the request is actually sitting in a queue.
 *
 * Source assertions, because these are React screens and this suite has no DOM. What is
 * pinned is structural: that 202 is distinguished from success, that the queue exists and
 * shows the values being approved, and that the drafter cannot approve their own request
 * from the UI.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WEB = join(import.meta.dirname, "..");
const admin = readFileSync(join(WEB, "pages", "Admin.tsx"), "utf8");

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

  it("the balance adjustment consults it before claiming the wallet changed", () => {
    const at = admin.indexOf("const balanceMutation = useMutation({");
    const body = admin.slice(at, admin.indexOf("onError:", at));
    expect(body).toContain("describeDualControl(res)");
    // The success toast must be behind the guard, not before it.
    expect(body.indexOf("awaitingApproval")).toBeLessThan(body.indexOf("Balance updated"));
  });

  it("the suspension change consults it too", () => {
    const at = admin.indexOf("const suspendMutation = useMutation({");
    const body = admin.slice(at, admin.indexOf("onError:", at));
    expect(body).toContain("describeDualControl(res)");
    expect(body).toContain("if (awaitingApproval) return;");
  });

  it("tells the admin a second person is needed, rather than showing an error", () => {
    // A destructive-variant toast here would read as a failure and invite a retry.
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

  it("reads the queue from the server rather than inventing it", () => {
    expect(admin).toContain('queryKey: ["/api/admin/pending-actions"]');
    expect(admin).toContain("/api/admin/pending-actions");
  });

  it("shows the values being approved, not just the action name", () => {
    // An approver who cannot see the amount is a rubber stamp.
    expect(approvalsTab).toContain("JSON.parse(a.payload");
    expect(approvalsTab).toContain("Object.entries(values)");
  });

  it("names the requester and the deadline", () => {
    expect(approvalsTab).toContain("a.requestedByEmail || a.requestedBy");
    expect(approvalsTab).toContain("Expires");
  });

  it("disables Approve on your own request instead of hiding it", () => {
    // Hiding it looks like a broken page; disabling it explains the rule.
    expect(approvalsTab).toContain("disabled={a.isOwnRequest || decideApprovalMutation.isPending}");
    expect(approvalsTab).toContain("Awaiting a colleague");
  });

  it("posts to the approve and reject endpoints", () => {
    expect(admin).toContain("/api/admin/pending-actions/${id}/${decision}");
  });

  it("does not pretend an approved draft has been carried out", () => {
    // APPROVED means the drafter may now execute it; it has not happened yet.
    expect(approvalsTab).toContain("must now submit it again to carry it out");
  });
});
