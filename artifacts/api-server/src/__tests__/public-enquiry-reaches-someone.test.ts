import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SRC = resolve(import.meta.dirname, "..");
const read = (...parts: string[]) => readFileSync(join(SRC, ...parts), "utf8");

const notify = read("support", "notify.ts");
const service = read("support", "TicketService.ts");

function alertBody(): string {
  const at = notify.indexOf("export async function alertPublicEnquiryReceived");
  expect(at, "alertPublicEnquiryReceived is gone").toBeGreaterThan(-1);
  const next = notify.indexOf("\nexport ", at + 10);
  return notify.slice(at, next === -1 ? notify.length : next);
}

describe("a website enquiry is emailed to the mailbox staff read", () => {
  it("addresses the CUSTOMER inbox, which always resolves", () => {
    expect(alertBody()).toContain("emailConfig.customerInboxEmail");
  });

  it("does NOT use the internal alert address, which is undefined by default", () => {
    expect(alertBody()).not.toContain("internalAlertEmail");
  });

  it("never reads ADMIN_EMAIL, which is an identity and not a destination", () => {
    expect(alertBody()).not.toContain("ADMIN_EMAIL");
  });

  it("sets Reply-To to the sender, so an agent can just press reply", () => {
    const body = alertBody();
    expect(body).toMatch(/replyTo: from/);
    expect(body).toMatch(/from \?/);
  });

  it("queues rather than sends, keyed on the case reference", () => {
    const body = alertBody();
    expect(body).toContain("enqueueEmail(");
    expect(body).toMatch(/dedupeKey: `public-enquiry:\$\{ticket\.reference\}`/);
  });

  it("carries the message itself, not just a nudge to go and look", () => {
    const body = alertBody();
    expect(body).toContain("ticket.description");
    expect(body).toContain("ticket.reference");
  });

  it("escapes every value in the HTML, all of which an unauthenticated caller typed", () => {
    const body = alertBody();
    const html = body.slice(body.indexOf("html:"));
    for (const raw of ["${name}", "${from}", "${phone}", "${subject}", "${ticket.description}"]) {
      expect(html, raw).not.toContain(raw);
    }
    expect(html).toContain("escapeHtml(");
  });

  it("collapses whitespace in the name, because that one goes in a header", () => {
    const body = alertBody();
    expect(body).toMatch(/contactName \?\? ""\)\.replace\(\/\\s\+\/g, " "\)/);
    expect(body).toMatch(/\.slice\(0, 80\)/);
  });
});

describe("it fires when a public case is created, and only then", () => {
  it("is called from TicketService.create", () => {
    expect(service).toContain("alertPublicEnquiryReceived(created as any)");
  });

  it("is keyed on source === 'public', not on a missing userId", () => {
    const at = service.indexOf("alertPublicEnquiryReceived(created as any)");
    expect(at).toBeGreaterThan(-1);
    const guard = service.slice(Math.max(0, at - 200), at);
    expect(guard).toContain('input.source === "public"');
    expect(guard).not.toMatch(/userId\s*==?=?\s*null/);
  });

  it("cannot fail the customer's case", () => {
    const at = service.indexOf("alertPublicEnquiryReceived(created as any)");
    expect(service.slice(at - 20, at + 120)).toMatch(/void alertPublicEnquiryReceived\(created as any\)\.catch\(\(\) => \{\}\)/);
  });

  it("is not awaited in the insert retry loop in a way that could duplicate a ticket", () => {
    const at = service.indexOf("alertPublicEnquiryReceived(created as any)");
    expect(service.slice(at, at + 200)).not.toContain("await alertPublicEnquiryReceived");
  });
});
