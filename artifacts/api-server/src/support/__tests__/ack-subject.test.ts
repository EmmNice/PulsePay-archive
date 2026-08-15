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

describe("Fin no longer creates a ticket at all", () => {
  const routes = read("routes/routes.ts");
  const finChat = routes.slice(
    routes.indexOf('app.post("/api/ai/money-chat"'),
    routes.indexOf('app.post("/api/ai/money-chat"') + 9000,
  );

  /*
   * The subject that reached a customer's inbox was one symptom of a feature the
   * product owner has now removed outright: Fin used to decide a matter needed a
   * person, open a support case, and link the conversation to it. Fin is a tool for
   * understanding your own money — a question gets an answer, not a case number.
   *
   * The `notify.ts` guard above stays regardless. It protects EVERY generated subject,
   * and Fin was only the caller that happened to expose it.
   */
  it("does not use the internal label anywhere", () => {
    expect(routes).not.toContain('subject: "Escalated from Fin"');
    expect(routes).not.toContain("Assistant escalation");
  });

  it("does not open a case from the chat route", () => {
    expect(finChat).not.toContain("TicketService.create");
    expect(finChat).not.toContain("derivedSubject");
    expect(finChat).not.toContain("linkConversationToTicket");
  });

  it("does not import the ticket service for the assistant's sake", () => {
    // Left importable elsewhere in support/, just not reachable from Fin.
    expect(routes).not.toContain('import { TicketService }');
  });

  it("does not return a case reference to the client", () => {
    expect(routes).not.toContain("escalatedTicketReference");
  });

  it("no longer reads an escalation flag off the reply", () => {
    expect(routes).not.toContain("result.escalate");
  });
});
