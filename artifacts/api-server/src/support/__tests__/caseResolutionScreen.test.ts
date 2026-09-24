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
    expect(branch).not.toMatch(/This is resolved/);
    expect(branch).not.toMatch(/Still not resolved|I disagree/);
  });

  it("no longer renders the old always-on max-reopen footnote", () => {
    expect(SCREEN).not.toMatch(/reopened the maximum number of times/);
  });

  it("renders the composer only on a case that can still receive a reply", () => {
    expect(SCREEN).toMatch(/testID="input-case-reply"/);
    expect(SCREEN).toMatch(/value=\{reopenReason\}/);

    const composerAt = SCREEN.indexOf('testID="input-case-reply"');
    const guardAt = SCREEN.lastIndexOf("isTerminal ? (", composerAt);
    expect(guardAt).toBeGreaterThan(-1);

    const guardToComposer = SCREEN.slice(guardAt, composerAt);
    expect(guardToComposer).toMatch(/This case is closed/);
    expect(guardToComposer).toMatch(/\) : \(/);
  });
});

describe("the status is stated once", () => {
  it("labels the badge and greys it when closed", () => {
    expect(SCREEN).toMatch(/Case status/);
    expect(SCREEN).toMatch(/isClosed \? 'Closed' : ticket\.statusLabel/);
  });

  it("hides the progress tracker and the help sentence on a finished case", () => {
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
    expect(SCREEN).toMatch(/saidUnresolved && ticket\.canReopen/);
  });

  it("the server does not confirm a case on a No", () => {
    const at = ROUTES.indexOf("const hasAnswer =");
    const body = ROUTES.slice(at, at + 1600);
    expect(body).toMatch(/if \(answeredResolved === false\)/);
    const from = body.indexOf("if (answeredResolved === false)");
    const noBranch = body.slice(from, body.indexOf("return;", from) + 7);
    expect(noBranch).toMatch(/recordSatisfaction/);
    expect(noBranch).not.toMatch(/confirmResolution/);
  });

  it("records nothing when an older client omits the answer", () => {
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
    expect(fn).toMatch(/if \(!input\.resolved\)/);
    expect(fn).toMatch(/satisfaction_negative/);
  });
});
