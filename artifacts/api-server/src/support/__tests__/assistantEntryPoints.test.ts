/**
 * One HTTP entry point per assistant.
 *
 * ## The bug this exists to prevent
 *
 * The support knowledge base (`support_kb_entries`, edited from the admin console) is
 * consulted in `POST /api/support/chat` via `findCuratedAnswers`. That is what makes the
 * assistant trainable: support corrects an answer in the console and the next customer
 * gets the corrected one, with no deploy.
 *
 * There were two OTHER routes calling `AIService.askGeneralAssistant` directly —
 * `/api/ai/chat` and `/api/ai/chat/public` — left over from web widgets deleted in
 * 162102e. They skipped the corpus entirely and answered from the compiled-in knowledge.
 *
 * The failure mode of that is genuinely nasty. Training works, demonstrably, on the path
 * you test it on. A live URL keeps serving the old answer. From the outside it reads as
 * "the AI ignores our corrections sometimes", with no way to tell which request went
 * where. Nobody would look for a second route.
 *
 * So the invariant is structural, not a matter of remembering: anything that reaches
 * `askGeneralAssistant` must sit in a file that also consults the knowledge base.
 *
 * `/api/ai/chat/public` had a second problem worth recording. It was unauthenticated and
 * unmetered — `aiChatLimiter` was declared twelve lines below it and only ever applied to
 * `/api/ai/money-chat` — so the open internet could drive paid model calls at will. Any
 * replacement for it must be authenticated or rate limited.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

/** Every .ts file under src/, excluding tests and the service definition itself. */
function productionSources(): string[] {
  return (fs.readdirSync(SRC, { recursive: true }) as string[])
    .filter((rel) => rel.endsWith(".ts") && !rel.endsWith(".d.ts"))
    .filter((rel) => !rel.includes("__tests__") && !rel.includes(".test."))
    .map((rel) => rel.split(path.sep).join("/"));
}

describe("the general assistant has exactly one HTTP entry point", () => {
  const CALLER = /\bAIService\.askGeneralAssistant\s*\(/;

  const callers = productionSources().filter((rel) => CALLER.test(read(rel)));

  it("is reached from one shared helper and nowhere else", () => {
    /*
     * If this fails with an extra file, the question to answer is not "how do I make the
     * test pass" but "does that new route consult the knowledge base" — see below.
     *
     * It used to be `support/routes.ts`, the single route that existed. The live-chat work added a
     * second HTTP entry point — the session message endpoint — so the call moved into a shared
     * `assistantReply` helper that both go through. That is a stronger position than the one this
     * assertion started from: a new route cannot skip the corpus by forgetting to look it up,
     * because it does not talk to the model directly at all.
     */
    expect(callers).toEqual(["support/liveChat/assistant.ts"]);
  });

  it("consults the knowledge base wherever it is reached", () => {
    // The real invariant. Even if a legitimate second entry point is added one day, it
    // must look up curated answers, or admin-authored corrections silently do not apply
    // to it.
    expect(callers.length).toBeGreaterThan(0);
    for (const rel of callers) {
      const src = read(rel);
      expect(src, `${rel} calls the assistant without findCuratedAnswers`).toContain(
        "findCuratedAnswers",
      );
      expect(src, `${rel} does not forward curated answers to the prompt`).toContain(
        "curatedAnswers",
      );
    }
  });
});

describe("the superseded assistant routes stay removed", () => {
  const routes = read("routes/routes.ts");

  it("does not remount /api/ai/chat", () => {
    expect(routes).not.toMatch(/app\.\w+\(\s*["']\/api\/ai\/chat["']/);
  });

  it("does not remount the unauthenticated /api/ai/chat/public", () => {
    // Unauthenticated + unrated + paid model call. If this ever needs to come back it
    // needs a limiter, and the prompt needs a variant that does not assert the customer
    // is inside the app.
    expect(routes).not.toMatch(/app\.\w+\(\s*["']\/api\/ai\/chat\/public["']/);
  });

  it("records why, so neither is reintroduced as a convenience", () => {
    expect(routes).toMatch(/REMOVED/);
    expect(routes).toMatch(/findCuratedAnswers/);
  });
});

/*
 * The wording of GENERAL_UNAVAILABLE_REPLY itself is asserted on the real value in
 * knowledgeBase.test.ts, not duplicated here. What follows covers the two places that
 * assertion cannot reach: the rest of the prompt, and hard-coded strings in route
 * handlers.
 */
describe("no reply sends the customer to a channel they are already in", () => {
  it("the prompt never instructs the model to hand off to 'live support'", () => {
    const general = read("ai/prompts/general.ts");
    // RULE 2 used to end "If unsure, direct to live support", which contradicted RULE 5
    // in the same prompt. A prompt that argues with itself resolves the argument however
    // the model feels on the day.
    expect(general).not.toMatch(/direct to live support/i);
  });

  it("no route hard-codes a 'live chat' fallback of its own", () => {
    // The prompt rules bind the model. They do not bind a catch block, and the copy that
    // caused the original complaint was hard-coded in exactly such a place.
    for (const rel of productionSources()) {
      const src = read(rel);
      for (const line of src.split("\n")) {
        // Only reply/response strings matter; prose in comments describing the history
        // (including this file's own subject matter) is fine and useful.
        if (!/res\.(status\(\d+\)\.)?json\(|reply:\s*["'`]/.test(line)) continue;
        expect(line, `${rel} sends the customer to live chat`).not.toMatch(/live chat/i);
        expect(line, `${rel} tells the customer to open the app`).not.toMatch(
          /open the PulsePay app/i,
        );
      }
    }
  });
});
