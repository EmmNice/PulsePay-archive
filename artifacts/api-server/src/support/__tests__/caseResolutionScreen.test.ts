/**
 * A finished case states its status once, offers only controls that can work, and asks whether it
 * actually helped.
 *
 * ## The screenshot
 *
 * One closed case, saying six things at once:
 *
 *   1. a badge reading "Resolved";
 *   2. a progress tracker with every dot ticked;
 *   3. "Your report has been resolved.";
 *   4. a green "Resolution" card reading "We have closed your case.";
 *   5. a big primary button, **"This is resolved"**;
 *   6. and directly beneath it: "This case has been reopened the maximum number of times."
 *
 * Five and six contradict each other, and five was the more prominent — while being guaranteed to
 * fail: `confirmResolution` accepts only an internal `RESOLVED`, so on a CLOSED case that button
 * could only ever return 409.
 *
 * ## One missing distinction caused both faults
 *
 * `toCustomerTicket` sent only the customer-facing STEP, and `customerFacingForTicket` maps the
 * internal `CLOSED` onto the step `resolved`. So the screen could not tell a case awaiting
 * confirmation from one already finished, and tested `status === 'resolved'` for the button. The same
 * gap produced the false max-reopen sentence: `canReopen` is false for any `CLOSED` case regardless of
 * the count, so a case closed on the first pass was told it had been reopened twice.
 *
 * The server now states `canConfirm`, `isClosed` and `reopenLimitReached` outright.
 *
 * ## And nothing ever asked whether it helped
 *
 * The only signal a customer agreed with a resolution was `resolution_confirmed_at`, set by a button
 * whose job is to make a screen stop nagging them. That is a dismissal, not satisfaction, and it was
 * this platform's entire support quality measurement.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HERE = join(__dirname, "..");
const strip = (s: string): string =>
  s
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");

const ROUTES = strip(readFileSync(join(HERE, "routes.ts"), "utf8"));
const SERVICE = readFileSync(join(HERE, "TicketService.ts"), "utf8");
const SCREEN = strip(
  readFileSync(
    join(HERE, "..", "..", "..", "pulsepay-mobile", "app", "support", "[reference].tsx"),
    "utf8",
  ),
);

describe("the server states the case's terminal state instead of leaving it to be inferred", () => {
  it("sends canConfirm, isClosed and reopenLimitReached", () => {
    expect(ROUTES).toMatch(/canConfirm: ticket\.status === "RESOLVED"/);
    expect(ROUTES).toMatch(/isClosed: ticket\.status === "CLOSED"/);
    expect(ROUTES).toMatch(/reopenLimitReached:/);
  });

  it("keeps reopenLimitReached distinct from isClosed", () => {
    /*
     * "You have used your reopens" and "this case is finished" are different sentences, and the old
     * screen showed the first for cases that were merely the second. Deriving one from the other would
     * put that bug back.
     */
    const at = ROUTES.indexOf("reopenLimitReached:");
    const decl = ROUTES.slice(at, at + 220);
    expect(decl).toMatch(/reopenCount >= MAX_REOPENS/);
    expect(decl).not.toMatch(/CLOSED/);
  });
});

describe("the screen shows only controls that can succeed", () => {
  it("gates the confirmation on canConfirm, not on the presentation step", () => {
    expect(SCREEN).toMatch(/const canConfirm = ticket\.canConfirm \?\? isResolved/);
  });

  it("treats closed and reopen-exhausted as one terminal state", () => {
    expect(SCREEN).toMatch(/const isTerminal = isClosed \|\| reopenLimitReached/);
  });

  it("offers a new ticket on a terminal case, and no confirm or reopen control", () => {
    const at = SCREEN.indexOf("isTerminal ? (");
    const branch = SCREEN.slice(at, SCREEN.indexOf("askSatisfaction ? (", at));
    expect(branch).toMatch(/Create new support ticket/);
    expect(branch).toMatch(/btn-new-ticket-from-closed/);
    // The two things the screenshot had and should not have had.
    expect(branch).not.toMatch(/This is resolved/);
    expect(branch).not.toMatch(/Still not resolved|I disagree/);
  });

  it("no longer renders the old always-on max-reopen footnote", () => {
    /*
     * It fired on `isFinished && !canReopen`, which is true for every closed case — so a case closed on
     * the first pass was told it had been reopened the maximum number of times.
     */
    expect(SCREEN).not.toMatch(/reopened the maximum number of times/);
  });

  it("renders the composer only on a case that can still receive a reply", () => {
    /*
     * The original requirement was that the typing box must not appear on a CLOSED case, and earlier
     * work satisfied it by removing the box from every case — correct at the time, because staff had
     * no way to reply on a case thread and a customer typing into it was talking to nobody.
     *
     * That has changed: an agent reply now reaches this thread and notifies the customer, and an
     * agent who asks for information needs an answer — a case in ACTION_REQUIRED could otherwise
     * never leave it. So the box is back, and the original requirement is asserted directly instead
     * of via its old side effect: present on a live case, absent on a terminal one, which is also
     * what the server enforces by answering 409 on a closed case.
     */
    expect(SCREEN).toMatch(/testID="input-case-reply"/);
    expect(SCREEN).toMatch(/value=\{reopenReason\}/);

    // The composer must sit in the ELSE of the terminal check, not before it.
    const composerAt = SCREEN.indexOf('testID="input-case-reply"');
    const guardAt = SCREEN.lastIndexOf("isTerminal ? (", composerAt);
    expect(guardAt).toBeGreaterThan(-1);

    const guardToComposer = SCREEN.slice(guardAt, composerAt);
    // The terminal branch says the case is closed, and hands off to a new case rather than a box.
    expect(guardToComposer).toMatch(/This case is closed/);
    // And the composer is on the other side of the branch.
    expect(guardToComposer).toMatch(/\) : \(/);
  });
});

describe("the status is stated once", () => {
  it("labels the badge and greys it when closed", () => {
    expect(SCREEN).toMatch(/Case status/);
    expect(SCREEN).toMatch(/isClosed \? 'Closed' : ticket\.statusLabel/);
  });

  it("hides the progress tracker and the help sentence on a finished case", () => {
    /*
     * On a finished case every dot is done by construction and `statusHelp` says "resolved" — a second
     * and third rendering of what the badge already says, costing a third of the screen above the fold.
     */
    expect(SCREEN).toMatch(/\{!isFinished && \(\s*<View style=\{styles\.progress\}>/);
    expect(SCREEN).toMatch(/\{!isFinished && \(\s*<Text style=\{\[styles\.statusHelp/);
  });
});

describe("the transaction reference is readable and copyable", () => {
  it("the server sends REF-PP-<id> and keeps the UUID as internalReference", () => {
    expect(ROUTES).toMatch(/formatCustomerTransactionReference\(ticket\.transactionId\)/);
    expect(ROUTES).toMatch(/internalReference: ticket\.transactionReference/);
  });

  it("falls back to the UUID rather than showing nothing", () => {
    // A legacy snapshot with no transactionId must still show something.
    expect(ROUTES).toMatch(
      /formatCustomerTransactionReference\(ticket\.transactionId\) \?\? ticket\.transactionReference/,
    );
  });

  it("the screen offers tap-to-copy on the reference", () => {
    expect(SCREEN).toMatch(/onCopy=\{\(\) => void copy\(ticket\.transaction!\.reference!\)\}/);
    expect(SCREEN).toMatch(/Clipboard\.setStringAsync/);
  });
});

describe("the satisfaction question", () => {
  it("is asked once, on a finished non-terminal case", () => {
    expect(SCREEN).toMatch(
      /const askSatisfaction = isFinished && !isTerminal && !\(ticket\.satisfactionAnswered \?\? false\)/,
    );
  });

  it("offers Yes and No, and posts the answer with the confirmation", () => {
    expect(SCREEN).toMatch(/Was your issue resolved\?/);
    expect(SCREEN).toMatch(/btn-csat-yes/);
    expect(SCREEN).toMatch(/btn-csat-no/);
    expect(SCREEN).toMatch(/\/confirm`, \{ resolved \}/);
  });

  it("a No opens the reopen box instead of closing the case", () => {
    /*
     * The load-bearing behaviour. "No, it isn't fixed" is the reopen signal — finishing the case on it
     * would be the exact opposite of what the customer said.
     */
    expect(SCREEN).toMatch(/saidUnresolved && ticket\.canReopen/);
  });

  it("the server does not confirm a case on a No", () => {
    const at = ROUTES.indexOf("const hasAnswer =");
    const body = ROUTES.slice(at, at + 1600);
    expect(body).toMatch(/if \(answeredResolved === false\)/);
    /*
     * The No branch's OWN block, ending at its `return;` — sliced by a fixed character count it would
     * run on into the Yes path below and match `confirmResolution` there, which is the opposite of
     * what this asserts.
     */
    const from = body.indexOf("if (answeredResolved === false)");
    const noBranch = body.slice(from, body.indexOf("return;", from) + 7);
    expect(noBranch).toMatch(/recordSatisfaction/);
    expect(noBranch).not.toMatch(/confirmResolution/);
  });

  it("records nothing when an older client omits the answer", () => {
    /*
     * `NULL` means "not asked". Inferring `true` from the fact they pressed a button is exactly the
     * dismissal-as-satisfaction mistake this replaces.
     */
    expect(ROUTES).toMatch(/const hasAnswer = typeof req\.body\?\.resolved === "boolean"/);
    expect(ROUTES).toMatch(/const withAnswer = hasAnswer/);
  });

  it("only accepts a comment on a No, and caps it", () => {
    expect(ROUTES).toMatch(/answeredResolved === false && typeof req\.body\?\.comment === "string"/);
    expect(ROUTES).toMatch(/\.slice\(0, 500\)/);
  });
});

describe("recordSatisfaction is scoped and does not move the case", () => {
  const fn = SERVICE.slice(
    SERVICE.indexOf("async recordSatisfaction"),
    SERVICE.indexOf("async recordSatisfaction") + 2200,
  );

  it("only rates a case that is actually finished", () => {
    expect(fn).toMatch(/inArray\(supportTickets\.status, \["RESOLVED", "REJECTED", "CLOSED"\]\)/);
  });

  it("never changes status — a No is the reopen route's business", () => {
    const set = fn.slice(fn.indexOf(".set({"), fn.indexOf(".where("));
    expect(set).not.toMatch(/status:/);
    expect(set).toMatch(/satisfactionResolved/);
    expect(set).toMatch(/satisfactionAt/);
  });

  it("puts a No on the timeline, where the next agent will see it", () => {
    /*
     * A satisfaction column nobody reads is how "the customer disagreed with this resolution" gets
     * missed by whoever picks the case up next.
     */
    expect(fn).toMatch(/if \(!input\.resolved\)/);
    expect(fn).toMatch(/satisfaction_negative/);
  });
});
