import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildCaseUpdates, reopenReasonFor } from "../features/support/caseUpdates";

const SRC = join(__dirname, "..");
const read = (rel: string) =>
  readFileSync(join(SRC, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");

describe("the customer's case page is for tracking", () => {
  const page = read("pages/TicketDetail.tsx");

  it("has no reply box, no assistant and no free-text reopen", () => {
    expect(page).not.toMatch(/input-ticket-reply|btn-send-ticket-reply|input-reopen-reason/);
    expect(page).not.toContain("/messages`");
    expect(page).not.toContain("/assist`");
    expect(page).not.toContain("<Textarea");
  });

  it("shows case updates and says replies go by email", () => {
    expect(page).toContain("buildCaseUpdates(ticket)");
    expect(page).toContain('data-testid="case-updates"');
    expect(page).toContain("we'll email you");
  });

  it("offers a file only when the server says the case takes files", () => {
    expect(page).toContain("const canAddFiles = !!ticket.canAddAttachments");
    expect(page).toMatch(/\{canAddFiles && \(/);
  });

  it("asks Yes/No only on a case that can be confirmed, and a No reopens it", () => {
    expect(page).toContain("const askSatisfaction = canConfirm && !isTerminal");
    expect(page).toContain("if (!resolved && ticket?.canReopen)");
  });
});

describe("case updates", () => {
  const at = (m: number) => new Date(Date.UTC(2026, 9, 28, 9, m)).toISOString();
  const updates = buildCaseUpdates({
    timeline: [
      { type: "created", status: "Submitted", detail: null, createdAt: at(0) },
      { type: "status_changed", status: "Submitted", detail: null, createdAt: at(0) },
      { type: "assigned", status: null, detail: "Assigned to Sade", createdAt: at(1) },
      { type: "closed", status: "Resolved", detail: null, createdAt: at(9) },
    ],
    messages: [
      { id: 1, author: "customer", authorName: "Ada", body: "It did not arrive", createdAt: at(0) },
      { id: 2, author: "agent", authorName: "PulsePay Support", body: "Send the alert please", createdAt: at(5) },
    ],
  });

  it("is newest first, shows each status once and what support wrote", () => {
    expect(updates.map((u) => u.title)).toEqual(["Closed", "Update from PulsePay Support", "Submitted"]);
    expect(JSON.stringify(updates)).not.toMatch(/Assigned to Sade|It did not arrive/);
  });

  it("reopens with a fixed reason", () => {
    expect(reopenReasonFor(true)).toMatch(/disagrees/);
  });
});

describe("the admin console works a case only once it is held", () => {
  const center = read("components/admin/SupportCenter.tsx");

  it("shows a locked outline with Take, or Take over behind a confirmation", () => {
    expect(center).toContain("if (data.locked)");
    expect(center).toContain('data-testid="btn-assign-self"');
    expect(center).toContain('data-testid="btn-take-over"');
    expect(center).toContain('data-testid="btn-confirm-take-over"');
    expect(center).toContain("takeOver ? { takeOver: true } : {}");
  });

  it("can pass the case to another support agent with a note", () => {
    expect(center).toContain('"/api/admin/support/agents"');
    expect(center).toContain("/transfer`");
    expect(center).toContain('data-testid="select-transfer-agent"');
  });

  it("can ask the customer for information and open uploads", () => {
    expect(center).toContain("requestInformation: !internal && askForInfo");
    expect(center).toContain("allowUploads: !internal && askForInfo && allowUploads");
    expect(center).toContain("/customer-uploads`");
  });
});

describe("support is one desk in the console", () => {
  const admin = readFileSync(join(SRC, "pages/Admin.tsx"), "utf8");
  const desk = read("components/admin/SupportDesk.tsx");
  const center = read("components/admin/SupportCenter.tsx");

  it("has a single Support entry in the navigation", () => {
    expect(admin).toContain('{ key: "support", label: "Support", icon: HeadphonesIcon');
    expect(admin).not.toContain('label: "AI Support Centre"');
    expect(admin).not.toContain('label: "Support Center"');
  });

  it("puts cases, live chat and customer lookup under one tab bar", () => {
    for (const key of ["cases", "live", "lookup"]) {
      expect(desk).toContain(`key: "${key}"`);
    }
  });

  it("keeps the knowledge base out of the desk, as its own section", () => {
    expect(desk).not.toContain("KbDocuments");
    expect(desk).not.toContain('key: "knowledge"');
    expect(admin).toContain('{ key: "knowledge-base", label: "Knowledge Base", icon: BookOpen }');
    expect(admin).toContain('{tab === "knowledge-base" && <KnowledgeBase />}');
    const kb = read("components/admin/KnowledgeBase.tsx");
    expect(kb).toContain("<KbDocuments />");
    expect(kb).toContain("<KbTraining />");
  });

  it("starts the case queue on Unassigned, with one set of views and counts", () => {
    expect(center).toContain('useState<QueueFilter>("unassigned")');
    expect(center).toContain('{ key: "mine", label: "My cases"');
    expect(center).not.toContain("SUMMARY.map");
  });
});

describe("notifications lead somewhere", () => {
  const page = read("pages/Notifications.tsx");
  it("opens a support notice's case", () => {
    expect(page).toContain("`/support/tickets/${caseRef}`");
    expect(page).toContain('label: ref ? "View case" : "Open support"');
  });
});

describe("departments and case numbers in the console", () => {
  const center = read("components/admin/SupportCenter.tsx");

  it("opens any case by its number", () => {
    expect(center).toContain('data-testid="input-open-case-number"');
    expect(center).toContain("setActiveReference(`PP-${digits}`)");
  });

  it("passes a case to a department, a person, or a person in a department", () => {
    expect(center).toContain('data-testid="select-transfer-department"');
    expect(center).toContain("...(transferDept ? { department: transferDept } : {})");
    expect(center).toContain("a.departments?.includes(landingDept)");
  });

  it("only offers reassigning a held case to super admins, from the server's answer", () => {
    expect(center).toContain("!data.canTakeOver ? null");
    expect(center).not.toContain("Take it over to read and work on it");
  });

  it("explains a case from another department instead of spinning", () => {
    expect(center).toContain('data-testid="support-case-unavailable"');
  });
});
