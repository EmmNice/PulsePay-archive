/**
 * Sending an enquiry from the public site — ONE implementation, for both forms.
 *
 * ## Why this module exists, which is the bug it is named after
 *
 * There are two enquiry forms on the marketing site: the "Get in touch" block on the landing page
 * and the `/contact` page. They were separate copies of the same fifty lines, and the copies drifted
 * in the worst possible way — silently, and only on one of them.
 *
 * `/api/support/public-ticket` was the original endpoint. It wrote a legacy table the unified case
 * system does not read, so a complaint sent from the site landed somewhere nobody looks. The fix
 * was to move to `/api/support/contact`, which creates a real case with a reference in the same
 * queue as everything else — and the `/contact` page was moved.
 *
 * The landing page was not. The endpoint was then deleted from the server, and the landing form has
 * been posting to a route that answers:
 *
 *     404  {"message":"Endpoint not found"}
 *
 * which is exactly how it was reported: "the landing page form still not working, endpoint can't be
 * found". The page also sent the wrong SHAPE — no `name` at all, which the endpoint requires, and a
 * `type` of `info` / `success` / `warning` / `alert`. Those are semantic COLOUR names. They were
 * being posted as the issue type, so even against the right endpoint they carried nothing the
 * support queue could act on.
 *
 * Two copies of a network call is how that happens, so there is one now. The forms keep their own
 * markup and their own styling; what they share is where a message goes, what it is called when it
 * gets there, and what the customer is told when it does not arrive.
 */

import { API_BASE } from "@/lib/apiBase";
import { toUserMessage } from "@/lib/errors";

/**
 * What the sender is choosing between, mapped to the REAL support taxonomy.
 *
 * `category` and `issueType` are ids the server knows — `findCategory` / `findIssue` validate them
 * and fall back to `other` / `question` for anything they do not recognise, which is precisely how
 * a colour name became an issue type without anybody noticing. The labels are what a person reads;
 * the ids are what the queue routes on.
 *
 * Presentation is deliberately NOT here. The two forms style their selectors differently (one uses
 * a full-strength border, the other a 30% tint) and that is a page-level decision. Behaviour is
 * shared; appearance is not.
 */
export const PUBLIC_ENQUIRY_TYPES = [
  { value: "question", category: "other", issueType: "question", label: "General Inquiry" },
  { value: "feedback", category: "other", issueType: "feedback", label: "Positive Feedback" },
  { value: "account", category: "account", issueType: "other", label: "Account Issue" },
  { value: "security", category: "security", issueType: "fraud", label: "Urgent Matter" },
] as const;

export type PublicEnquiryType = (typeof PUBLIC_ENQUIRY_TYPES)[number]["value"];

export interface PublicEnquiryInput {
  name: string;
  email: string;
  /** One of `PUBLIC_ENQUIRY_TYPES`. Anything else falls back to the first entry. */
  type: string;
  subject: string;
  message: string;
}

export type PublicEnquiryResult =
  /** Accepted. `reference` is the case number to quote back, when the server returned one. */
  | { ok: true; reference: string | null }
  /** Refused or never delivered. `title` and `description` are ready to show. */
  | { ok: false; title: string; description: string };

/**
 * Submit an enquiry and say what happened in terms a person can act on.
 *
 * ## Why the failures are classified here rather than at the call site
 *
 * Both forms used to funnel every possible failure into one catch and show one message —
 * "something went wrong on our side" — which is how the 404 above survived. It is also wrong for
 * most of the ways this can fail:
 *
 *   - `fetch` REJECTS only for a transport failure: no connection, DNS, or a cross-origin request
 *     the browser refused. It does NOT reject for 4xx or 5xx. That rejection is a
 *     `TypeError: Failed to fetch`, which `toUserMessage` correctly classifies as internal and
 *     replaces with a generic fallback — so "could not reach the server" and "the server said no"
 *     were indistinguishable.
 *   - A 429 from the public rate limiter (five submissions an hour per IP) explains itself in a
 *     sentence written for a human, and that sentence was being discarded.
 *   - A 400 names the field that was rejected.
 *
 * So a 4xx keeps the server's own words, a 5xx gets the `support` fallback — worded so a failure
 * cannot imply the case was half-filed, because somebody who thinks their complaint vanished sends
 * it again — and a transport failure says the message was not sent and nothing has been lost.
 */
export async function submitPublicEnquiry(
  input: PublicEnquiryInput,
): Promise<PublicEnquiryResult> {
  const selected =
    PUBLIC_ENQUIRY_TYPES.find((t) => t.value === input.type) ?? PUBLIC_ENQUIRY_TYPES[0];

  let res: Response;
  try {
    res = await fetch(`${API_BASE}/api/support/contact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: input.name,
        email: input.email,
        category: selected.category,
        issueType: selected.issueType,
        subject: input.subject,
        message: input.message,
      }),
    });
  } catch (transport) {
    // Kept out of the toast but not lost: without this, support has nothing to work from.
    console.error("[PublicEnquiry] could not reach the API", transport);
    return {
      ok: false,
      title: "We could not reach PulsePay",
      description:
        "Your message has not been sent. Check your connection and try again — nothing you typed has been lost.",
    };
  }

  if (!res.ok) {
    const data = await res.json().catch(() => ({}) as { message?: unknown });
    console.error(`[PublicEnquiry] submission rejected with ${res.status}`, data);
    const serverSaid = typeof data?.message === "string" ? data.message.trim() : "";
    return {
      ok: false,
      // A rate limit is not an error. Nothing went wrong; the instruction is to wait.
      title: res.status === 429 ? "Please wait a moment" : "Message not sent",
      description:
        res.status < 500 && serverSaid
          ? serverSaid
          : toUserMessage(serverSaid ? new Error(serverSaid) : null, "support"),
    };
  }

  const data = await res.json().catch(() => ({}) as { reference?: unknown });
  return { ok: true, reference: typeof data?.reference === "string" ? data.reference : null };
}

/** The confirmation copy, so both forms acknowledge a message the same way. */
export function enquiryReceivedMessage(reference: string | null): string {
  return reference
    ? `Your reference is ${reference}. Our support team will respond by email.`
    : "Our support team will respond to your email shortly.";
}
