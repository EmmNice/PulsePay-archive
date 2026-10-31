// Fin must not offer what it cannot do, and "done" must mean done.
//
// ## The report this file comes from
//
// "That part where he will bring out action and you will tap it will say done has never executed."
//
// A button appeared, the customer tapped it, the button said done, and nothing had happened. Whatever
// the immediate cause, the shape of the bug is a trust gap: three places where the system could claim
// something was arranged without having arranged it. All three are closed here.
//
//   1. An action is only OFFERED if it was recorded. A button whose id the confirm route cannot find
//      answers 404 — a customer told they can confirm something, who then cannot.
//   2. Fin is only TOLD about buttons that were actually offered, so it cannot describe one that was
//      withdrawn.
//   3. A client marks done only on an explicit `success: true`, never on a merely resolved request.
//
// And the prompt now states Fin's five capabilities exhaustively, so it stops offering the rest.

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { FIN_CAPABILITIES, buildFinVoiceStandard } = await import("../../ai/prompts/finVoice.js");
const { SAFE_FIN_ACTIONS } = await import("../actionSafety.js");
const { buildActionInstruction, proposeActions } = await import("../actions.js");

const API = join(__dirname, "..", "..");
const REPO = join(API, "..", "..", "..");

function read(p: string): string {
  return readFileSync(p, "utf8").replace(/\r\n/g, "\n");
}
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const routes = stripComments(read(join(API, "routes", "routes.ts")));
const moneyChat = (() => {
  const at = routes.indexOf('app.post("/api/ai/money-chat"');
  const next = routes.indexOf("\n  app.", at + 1);
  return routes.slice(at, next === -1 ? undefined : next);
})();

describe("an action is only offered if it can actually be confirmed", () => {
  it("returns only the actions that were recorded", () => {
    // `proposedActions` is what the proposer produced; `offeredActions` is what survived being
    // written down. Only the second may reach the customer.
    expect(moneyChat).toContain("let offeredActions");
    expect(moneyChat).toMatch(/offeredActions\.length \? \{ actions: offeredActions \}/);
    expect(moneyChat).not.toMatch(/proposedActions\.length \? \{ actions: proposedActions \}/);
  });

  it("withdraws the buttons when the write fails, rather than offering a dead id", () => {
    const block = moneyChat.slice(moneyChat.indexOf("recordProposedActions"));
    // Assigned INSIDE the try, after the await — so a throw leaves it empty.
    expect(block).toMatch(/offeredActions = proposedActions;[\s\S]{0,400}catch/);
  });

  it("tells Fin about the offered actions, not the proposed ones", () => {
    // Built after persistence. Before it, Fin could say "you can confirm this" beside nothing.
    expect(moneyChat).toContain("buildActionInstruction(offeredActions)");
    expect(moneyChat).not.toContain("buildActionInstruction(proposedActions)");
  });

  it("builds the instruction only after the actions are recorded", () => {
    const recorded = moneyChat.indexOf("recordProposedActions");
    const instruction = moneyChat.indexOf("buildActionInstruction(offeredActions)");
    expect(recorded).toBeGreaterThan(-1);
    expect(instruction).toBeGreaterThan(recorded);
  });

  it("says nothing about buttons when there are none", () => {
    expect(buildActionInstruction([])).toBe("");
  });
});

describe("Fin is told exactly what it can do", () => {
  it("lists the things it can set up", () => {
    for (const capability of [
      "spending budget",
      "remember a figure",
      "open a savings plan",
      "remove a savings goal",
    ]) {
      expect(FIN_CAPABILITIES.toLowerCase(), capability).toContain(capability.toLowerCase());
    }
  });

  it("states that nothing it can do needs a PIN", () => {
    expect(FIN_CAPABILITIES).toMatch(/nothing on it needs a PIN/i);
    expect(FIN_CAPABILITIES).toMatch(/never ask a customer for a PIN/i);
  });

  it("says plainly that setting up automatic saving is not Fin's", () => {
    // The screenshot failure: Fin collected an amount and a frequency, asked "how often should the
    // ₦2,000 run", and nothing was ever scheduled because nothing it can do schedules anything.
    expect(FIN_CAPABILITIES).toMatch(/YOU OPEN THE VAULT\. YOU DO NOT SET IT UP/i);
    expect(FIN_CAPABILITIES).toMatch(/THE HALF YOU DO NOT HAVE/i);
    expect(FIN_CAPABILITIES).toMatch(/cannot create it, you cannot change it/i);
  });

  it("forbids collecting a schedule it cannot act on", () => {
    expect(FIN_CAPABILITIES).toMatch(/Never ask how often/i);
    expect(FIN_CAPABILITIES).toMatch(/Never ask which day/i);
    expect(FIN_CAPABILITIES).toMatch(/Never ask what time/i);
  });

  it("forbids claiming a schedule exists", () => {
    expect(FIN_CAPABILITIES).toMatch(/NEVER CLAIM THE SCHEDULE EXISTS/i);
    expect(FIN_CAPABILITIES).toMatch(/Opening a Vault moves nothing and schedules nothing/i);
  });

  it("names what it cannot do, including a recurring bill", () => {
    for (const forbidden of [
      "send or withdraw money",
      "pay anyone",
      "buy airtime",
      "recurring bill",
      "DStv",
      "freeze a card",
      "reverse anything",
      "touch a PIN",
    ]) {
      expect(FIN_CAPABILITIES, forbidden).toContain(forbidden);
    }
  });

  it("covers every allowlisted action, so the prompt cannot fall behind the code", () => {
    // If a capability is added to SAFE_FIN_ACTIONS, its words have to appear here too — otherwise
    // Fin holds a power it has not been told about.
    const text = FIN_CAPABILITIES.toLowerCase();
    const words: Record<string, string> = {
      create_budget: "budget",
      remember_income: "remember",
      create_vault: "vault",
      delete_goal: "remove a savings goal",
      track_bill: "track a recurring bill",
      record_debt: "remember a debt",
    };
    for (const kind of SAFE_FIN_ACTIONS) {
      expect(text, `${kind} must be described in FIN_CAPABILITIES`).toContain(words[kind]!);
    }
  });

  it("is part of the standard every Fin turn carries", () => {
    expect(buildFinVoiceStandard()).toContain("## EXACTLY WHAT YOU CAN SET UP");
  });
});

describe("Fin never offers or narrates what it cannot do", () => {
  it("forbids describing a step it is about to take", () => {
    expect(FIN_CAPABILITIES).toMatch(/do not say you will do something/i);
    expect(FIN_CAPABILITIES).toMatch(/do not describe a step you are about to take/i);
  });

  it("forbids assuming a button exists", () => {
    // It cannot create one, so promising one describes something that is not there.
    expect(FIN_CAPABILITIES).toMatch(/tap the button below/i);
    expect(FIN_CAPABILITIES).toMatch(/you do not create them and you cannot promise one/i);
  });

  it("forbids claiming completion before being told", () => {
    expect(FIN_CAPABILITIES).toMatch(/Never say a thing has been done until you are told it has been/i);
  });

  it("forbids softening a failure", () => {
    expect(FIN_CAPABILITIES).toMatch(/never soften a failure into something that sounds like it worked/i);
  });

  it("keeps the existing rule that nothing is done at the time of writing", () => {
    const instruction = buildActionInstruction(
      proposeActions({ message: "set my airtime budget to 8000", now: new Date("2026-09-27") }),
    );
    expect(instruction).toMatch(/NEVER say you have done it/);
  });
});

describe("a client marks done only when the server confirmed it", () => {
  const mobile = stripComments(read(join(REPO, "artifacts", "pulsepay-mobile", "app", "(tabs)", "fin.tsx")));
  const web = stripComments(read(join(REPO, "artifacts", "pulsepay-web", "src", "pages", "MoneyAI.tsx")));

  it.each([
    ["mobile", mobile],
    ["web", web],
  ])("%s requires an explicit success before showing done", (_name, source) => {
    // A resolved request is not a confirmation. Anything that answers without throwing — a changed
    // response shape, a proxy page, an endpoint that accepts and queues — would otherwise read as
    // success, and the customer would be told their money is arranged when it is not.
    expect(source).toMatch(/success === true/);
    expect(source).toMatch(/alreadyExecuted === true/);
    expect(source).toMatch(/const confirmed =/);
  });

  it.each([
    ["mobile", mobile],
    ["web", web],
  ])("%s checks that confirmation before patching done", (_name, source) => {
    const confirmed = source.indexOf("const confirmed =");
    const done = source.indexOf("status: 'done'") === -1
      ? source.indexOf('status: "done"')
      : source.indexOf("status: 'done'");
    expect(confirmed).toBeGreaterThan(-1);
    expect(done).toBeGreaterThan(confirmed);
  });

  it.each([
    ["mobile", mobile],
    ["web", web],
  ])("%s falls back to failed, carrying the server's message", (_name, source) => {
    const block = source.slice(source.indexOf("const confirmed ="));
    expect(block).toMatch(/status: ['"]failed['"]/);
    expect(block).toMatch(/result\?\.message/);
  });
});

describe("the server only ever reports a success it performed", () => {
  const confirmHandler = (() => {
    const at = routes.indexOf('"/api/fin/actions/:id/confirm"');
    const next = routes.indexOf("\n  app.", at + 1);
    return routes.slice(at, next === -1 ? undefined : next);
  })();

  it("marks the action executed before answering success", () => {
    const marked = confirmHandler.indexOf("markExecuted");
    const success = confirmHandler.lastIndexOf("success: true");
    expect(marked).toBeGreaterThan(-1);
    expect(marked).toBeLessThan(success);
  });

  it("answers a failure with a non-2xx, so a client cannot mistake it", () => {
    expect(confirmHandler).toMatch(/res\.status\(outcome\.status\)\.json\(\{ success: false/);
  });

  it("returns the recorded result on a replayed tap rather than executing twice", () => {
    expect(confirmHandler).toContain("alreadyExecuted: true");
  });
});
