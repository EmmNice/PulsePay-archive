import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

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
    expect(callers).toEqual(["support/liveChat/assistant.ts"]);
  });

  it("consults the knowledge base wherever it is reached", () => {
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
    expect(routes).not.toMatch(/app\.\w+\(\s*["']\/api\/ai\/chat\/public["']/);
  });

});

describe("no reply sends the customer to a channel they are already in", () => {
  it("the prompt never instructs the model to hand off to 'live support'", () => {
    const general = read("ai/prompts/general.ts");
    expect(general).not.toMatch(/direct to live support/i);
  });

  it("no route hard-codes a 'live chat' fallback of its own", () => {
    for (const rel of productionSources()) {
      const src = read(rel);
      for (const line of src.split("\n")) {
        if (!/res\.(status\(\d+\)\.)?json\(|reply:\s*["'`]/.test(line)) continue;
        expect(line, `${rel} sends the customer to live chat`).not.toMatch(/live chat/i);
        expect(line, `${rel} tells the customer to open the app`).not.toMatch(
          /open the PulsePay app/i,
        );
      }
    }
  });
});

describe("the legacy authenticated chat shares the authoritative workflow", () => {
  const supportRoutes = read("support/routes.ts");
  const workflow = read("support/liveChat/workflow.ts");
  const start = supportRoutes.indexOf('app.post("/api/support/chat"');
  const block = supportRoutes.slice(start, supportRoutes.indexOf('// ── Customer: create', start));

  it("uses the same processSupportTurn policy as session messages", () => {
    expect(block).toContain("processSupportTurn");
    expect(workflow).toMatch(/session\.status === "HUMAN_ACTIVE" \|\| session\.status === "RESOLVED"/);
  });

  it("enforces the late-write race at the shared persistence boundary", () => {
    expect(workflow).toContain("persistAssistant");
    expect(workflow).toMatch(/error instanceof store\.ChatStateError/);
    expect(workflow).toMatch(/error\.code === "INVALID_CHAT_STATE"/);
  });
});