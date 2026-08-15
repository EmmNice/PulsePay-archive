/**
 * The acknowledgement email must not quote an internal label back at the customer.
 *
 * A real customer received:
 *
 *   Subject: PulsePay — we've received your report (PP-279438)
 *   > We're looking into "Escalated from Fin" and aim to reply within 24 hours.
 *
 * Two faults produced that one sentence:
 *
 *   1. The escalation path set `subject: "Escalated from Fin"` — a routing label,
 *      not a description of the customer's problem.
 *   2. `notifyTicketCreated` quotes `ticket.subject` verbatim, which is correct for a
 *      subject the customer typed and wrong for one the system generated.
 *
 * Both are fixed. These tests pin both, because fixing only the caller leaves the
 * next generated subject one line away from a customer's inbox.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

/** Mirror of the guard in notify.ts. */
const INTERNAL_SUBJECT_PATTERN = /^(?:escalated|forwarded|auto|system|internal|assistant)\b/i;

function ackLine(subject: string | null | undefined, slaLabel = "within 24 hours"): string {
  const s = (subject ?? "").trim();
  return s && !INTERNAL_SUBJECT_PATTERN.test(s)
    ? `We're looking into "${s}" and aim to reply ${slaLabel}.`
    : `We're looking into your report and aim to reply ${slaLabel}.`;
}

describe("the acknowledgement sentence", () => {
  it("quotes a subject the customer actually wrote", () => {
    expect(ackLine("Transfer failed but I was debited")).toBe(
      'We\'re looking into "Transfer failed but I was debited" and aim to reply within 24 hours.',
    );
  });

  it("refuses to quote the exact label that reached a customer", () => {
    const line = ackLine("Escalated from Fin");
    expect(line).not.toContain("Escalated from Fin");
    expect(line).not.toContain("Fin");
    expect(line).toBe("We're looking into your report and aim to reply within 24 hours.");
  });

  it("refuses the whole family of generated prefixes", () => {
    for (const internal of [
      "Escalated from Fin",
      "Forwarded by the assistant",
      "Auto-created case",
      "System review",
      "Internal escalation",
      "Assistant escalation",
    ]) {
      expect(ackLine(internal), internal).not.toContain(internal);
    }
  });

  it("degrades gracefully on an empty subject rather than quoting nothing", () => {
    // `We're looking into ""` would be worse than the generic sentence.
    expect(ackLine("")).not.toContain('""');
    expect(ackLine(null)).not.toContain('""');
    expect(ackLine("   ")).not.toContain('""');
  });

  it("does not mangle a customer subject that merely mentions a system word", () => {
    // The guard is anchored to the START, so a real complaint is still quoted.
    expect(ackLine("My transfer was escalated and nobody replied")).toContain(
      "My transfer was escalated and nobody replied",
    );
  });
});

describe("the guard is actually in the mailer", () => {
  const notify = read("support/notify.ts");

  it("does not interpolate the subject unconditionally", () => {
    expect(notify).toContain("INTERNAL_SUBJECT_PATTERN");
    // The unguarded form that produced the bug.
    expect(notify).not.toContain('const line = `We\'re looking into "${ticket.subject}"');
  });
});

describe("the escalation path sets a customer-meaningful subject", () => {
  const routes = read("routes/routes.ts");

  it("no longer uses the internal label", () => {
    expect(routes).not.toContain('subject: "Escalated from Fin"');
  });

  it("derives the subject from the customer's own words", () => {
    expect(routes).toContain("const derivedSubject =");
    expect(routes).toContain("subject: derivedSubject || \"Account review request\"");
  });

  it("keeps the assistant's name out of anything customer-facing", () => {
    /*
     * The description is agent-only, so it may say how the case arose — but it must
     * not name the assistant either, because support replies quote case history back
     * to customers.
     */
    const escalationBlock = routes.slice(
      routes.indexOf("if (result.escalate) {"),
      routes.indexOf("Assistant escalation") + 40,
    );
    expect(escalationBlock).toContain("Raised with the in-app assistant");
    expect(escalationBlock).not.toMatch(/Fin replied:/);
    expect(escalationBlock).not.toMatch(/raised this with Fin/);
  });
});
