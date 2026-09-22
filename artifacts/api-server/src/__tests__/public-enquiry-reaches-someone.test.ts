/**
 * A landing-page enquiry has to reach a person.
 *
 * ## The regression these tests pin, which a migration caused by being half-finished
 *
 * The "Get in touch" form used to post to `/api/support/guest`. That endpoint emails the support
 * inbox with the visitor's own address as `Reply-To` — and the comment on it records that the
 * template "was written for this and never invoked", so before THAT fix enquiries sat in
 * `guest_support_messages` and nobody polled them.
 *
 * The form was then moved to `/api/support/contact`, which is better in every other respect: it
 * creates a real case with a reference the sender can quote, in the same queue as every other case,
 * instead of a row with no reply path. But the notification did not come with it, and the failure is
 * invisible by inspection because both endpoints LOOK like they notify:
 *
 *   - `notifyTicketCreated` is in-app only, by deliberate design (duplicate emails promising an SLA
 *     were removed from it), and
 *   - its in-app write returns immediately when the ticket has no `userId`.
 *
 * A public enquiry has no `userId`. So the acknowledgement went nowhere, no email was sent to us,
 * and the only way to learn a message existed was to open the admin queue and notice a new row —
 * while the route's own 201 tells the sender "our support team will respond by email".
 *
 * Asserted at the source rather than by sending mail: the alert is fire-and-forget through the
 * outbox, so there is no return value to inspect, and the behaviour that matters is WHICH mailbox
 * is addressed and WHEN it is called.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SRC = resolve(import.meta.dirname, "..");
const read = (...parts: string[]) => readFileSync(join(SRC, ...parts), "utf8");

const notify = read("support", "notify.ts");
const service = read("support", "TicketService.ts");

/** The body of `alertPublicEnquiryReceived`, so a match cannot come from a neighbouring function. */
function alertBody(): string {
  const at = notify.indexOf("export async function alertPublicEnquiryReceived");
  expect(at, "alertPublicEnquiryReceived is gone").toBeGreaterThan(-1);
  const next = notify.indexOf("\nexport ", at + 10);
  return notify.slice(at, next === -1 ? notify.length : next);
}

describe("a website enquiry is emailed to the mailbox staff read", () => {
  it("addresses the CUSTOMER inbox, which always resolves", () => {
    /*
     * `customerInboxEmail` exists for exactly this and falls back to a real literal, so it cannot
     * address mail to nobody. Its docblock and `operational-alert-routing.test.ts` both record the
     * reason: the old resolution was `supportEmail ?? escalationEmail`, and with neither configured
     * a real enquiry was dropped in silence.
     */
    expect(alertBody()).toContain("emailConfig.customerInboxEmail");
  });

  it("does NOT use the internal alert address, which is undefined by default", () => {
    /*
     * The one mistake that would reintroduce the bug in a new form. `internalAlertEmail` is where
     * robot mail goes and is deliberately unset in production, so routing a customer's words there
     * would mean an unconfigured deployment silently discards them.
     */
    expect(alertBody()).not.toContain("internalAlertEmail");
  });

  it("never reads ADMIN_EMAIL, which is an identity and not a destination", () => {
    // The incident recorded at length in `email/config.ts`: chaining a destination onto the
    // founder's login address turned their support mailbox into a log file.
    expect(alertBody()).not.toContain("ADMIN_EMAIL");
  });

  it("sets Reply-To to the sender, so an agent can just press reply", () => {
    /*
     * This is the difference between a public enquiry and every other message in `notify.ts`. The
     * sender has no account, so there is no in-app case view to answer them in — the reply path IS
     * the email. Guarded on a non-empty address, because a blank `Reply-To` header is worse than
     * none.
     */
    const body = alertBody();
    expect(body).toMatch(/replyTo: from/);
    expect(body).toMatch(/from \?/);
  });

  it("queues rather than sends, keyed on the case reference", () => {
    /*
     * The outbox retries, so a transient mail outage does not lose the enquiry. The dedupe key
     * makes it idempotent: a retried request, or a sender double-tapping submit, cannot mail the
     * team twice about one case.
     */
    const body = alertBody();
    expect(body).toContain("enqueueEmail(");
    expect(body).toMatch(/dedupeKey: `public-enquiry:\$\{ticket\.reference\}`/);
  });

  it("carries the message itself, not just a nudge to go and look", () => {
    // A "somebody wrote in" email that omits what they wrote is a second click, and the reference
    // is what lets staff find the case in the queue.
    const body = alertBody();
    expect(body).toContain("ticket.description");
    expect(body).toContain("ticket.reference");
  });

  it("escapes every value in the HTML, all of which an unauthenticated caller typed", () => {
    /*
     * Name, email, phone, subject and the message body all arrive from a public form. This is
     * rendered in a mail client, so an unescaped `<` is both a corrupted message and an injection
     * surface. Asserted as "no bare interpolation of a contact field".
     *
     * Scoped to the `html:` property, because the SUBJECT legitimately interpolates the name raw —
     * see the next test. The first version of this assertion did not scope it, failed on the
     * subject line, and the right answer was to narrow the test rather than to HTML-escape a mail
     * header into gibberish.
     */
    const body = alertBody();
    const html = body.slice(body.indexOf("html:"));
    for (const raw of ["${name}", "${from}", "${phone}", "${subject}", "${ticket.description}"]) {
      expect(html, raw).not.toContain(raw);
    }
    expect(html).toContain("escapeHtml(");
  });

  it("collapses whitespace in the name, because that one goes in a header", () => {
    /*
     * A subject is a single line. Escaping it would show an agent `&amp;`, so the protection it
     * needs is the other one: a newline the sender typed must not reach a mail header. Bounded too
     * — the route caps the name at 120 characters, and a subject does not need all of them.
     */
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
    /*
     * Inbound EMAIL also creates cases with no user, and those already arrived in a mailbox
     * somebody is reading — mailing the support inbox about a message that came from the support
     * inbox is a loop. `public` means the website form specifically.
     */
    const at = service.indexOf("alertPublicEnquiryReceived(created as any)");
    expect(at).toBeGreaterThan(-1);
    const guard = service.slice(Math.max(0, at - 200), at);
    expect(guard).toContain('input.source === "public"');
    expect(guard).not.toMatch(/userId\s*==?=?\s*null/);
  });

  it("cannot fail the customer's case", () => {
    /*
     * The rule the whole notification layer is built on: losing the record of somebody's complaint
     * because a mailbox was unreachable would be far worse than a missed email. Fire-and-forget
     * with an explicit swallow, like every other notifier here.
     */
    const at = service.indexOf("alertPublicEnquiryReceived(created as any)");
    expect(service.slice(at - 20, at + 120)).toMatch(/void alertPublicEnquiryReceived\(created as any\)\.catch\(\(\) => \{\}\)/);
  });

  it("is not awaited in the insert retry loop in a way that could duplicate a ticket", () => {
    // It sits after the acknowledgement and before the fraud block, all of which are fire-and-forget
    // for the same reason: the loop retries on a reference collision, and anything that can throw
    // inside it risks a second ticket for one enquiry.
    const at = service.indexOf("alertPublicEnquiryReceived(created as any)");
    expect(service.slice(at, at + 200)).not.toContain("await alertPublicEnquiryReceived");
  });
});
