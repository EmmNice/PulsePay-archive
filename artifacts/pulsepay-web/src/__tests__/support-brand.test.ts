/**
 * The customer talks to "PulsePay Support". PulseAssist is only ever a credit.
 *
 * ## What was wrong
 *
 * The support area carried two brands at once. The hub was titled "PulsePay Support ·
 * Powered by PulseAssist" and then the row inside it said "Ask PulseAssist", the chat
 * screen was titled "Ask PulseAssist", its first message was "Hi! I'm PulseAssist",
 * the case thread bylined machine replies as "PulseAssist", and the server's own
 * fallback replies and escalated-case subjects said it too. A customer had to learn a
 * second product name to ask a question, and the same screen managed to say both
 * "Ask PulsePay Support" and "Ask PulseAssist".
 *
 * So: PulsePay Support is the thing. PulseAssist is the engine, credited once per
 * surface as "Powered by PulseAssist" and nowhere else in anything a customer reads.
 *
 * ## What this test allows
 *
 *   - "Powered by PulseAssist" — the credit, which is the point.
 *   - `PulseAssistMark`, the icon component's identifier.
 *   - Comments, which should keep naming the engine: it is an engineering fact.
 *   - Operator-facing diagnostics (startup-validation.ts), which are read by whoever
 *     configures the AI provider and are more useful with the real name in them.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const WEB_SRC = join(import.meta.dirname, "..");
const MOBILE = join(import.meta.dirname, "..", "..", "..", "pulsepay-mobile");
const API = join(import.meta.dirname, "..", "..", "..", "api-server", "src");

const TREES = [
  { app: "web", root: WEB_SRC },
  { app: "mobile", root: join(MOBILE, "app") },
  { app: "mobile", root: join(MOBILE, "lib") },
  { app: "api", root: join(API, "support") },
];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      sourceFiles(full, out);
      continue;
    }
    if (!/\.tsx?$/.test(entry.name)) continue;
    if (/\.test\.tsx?$/.test(entry.name)) continue;
    out.push(full);
  }
  return out;
}

/** Copy a customer could read: comments, imports and URL literals removed. */
function renderedText(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, " ")
    .replace(/["'`](?:https?:)?\/[^"'`\n]*["'`]/g, '""')
    // The allowed credit, and the icon component's name.
    .replace(/Powered by PulseAssist/g, " ")
    .replace(/PulseAssistMark/g, " ");
}

describe.each(TREES)("$app: $root", ({ root }) => {
  const files = sourceFiles(root);

  it("has files to check (a silently empty sweep would pass forever)", () => {
    expect(files.length).toBeGreaterThan(2);
  });

  it("never calls the assistant PulseAssist in copy", () => {
    const offenders = files.filter((f) => /\bPulseAssist\b/i.test(renderedText(f)));
    expect(offenders.map((f) => f.slice(f.indexOf("artifacts")))).toEqual([]);
  });
});

describe("the credit survives, on both platforms", () => {
  /*
   * Asserted explicitly because "no PulseAssist anywhere" is trivially satisfiable by
   * deleting the credit too, and the credit is the one place the name belongs.
   */
  it("the mobile support hub credits it", () => {
    /*
     * The hub header is titled "Support center" (the layout the customer asked for), so the
     * product name and the engine credit live together in the foot-of-screen credit line
     * rather than in the ScreenHeader title. Both must still be present: PulsePay Support is
     * the product, "Powered by PulseAssist" is the one place the engine is named.
     */
    const hub = readFileSync(join(MOBILE, "app", "support", "index.tsx"), "utf8");
    expect(hub).toContain("Powered by PulseAssist");
    expect(hub).toContain("PulsePay Support");
  });

  it("the mobile chat screen is titled PulsePay Support and credits it", () => {
    const chat = readFileSync(join(MOBILE, "app", "support", "chat.tsx"), "utf8");
    expect(chat).toContain('title="PulsePay Support"');
    expect(chat).toContain("Powered by PulseAssist");
  });

  it("the web support page credits it", () => {
    const page = readFileSync(join(WEB_SRC, "pages", "Support.tsx"), "utf8");
    expect(page).toContain("Powered by PulseAssist");
    expect(page).toContain("PulsePay Support");
  });
});

/**
 * The system prompts are held to a different rule, on purpose.
 *
 * They are the one place the engine name legitimately appears in a string the model
 * reads — as a prohibition. "Never call yourself PulseAssist" has to name it to
 * forbid it, and dropping the name from that sentence would leave the model free to
 * reintroduce the brand in its own words, which no amount of renaming in the clients
 * could undo. So the rule is not "the word is absent" but "every mention is a ban".
 */
describe("the prompts name the engine only in order to forbid it", () => {
  const promptFiles = sourceFiles(join(API, "ai", "prompts"));

  it("has prompts to check", () => {
    expect(promptFiles.length).toBeGreaterThan(1);
  });

  it("never has the assistant introduce itself as PulseAssist", () => {
    for (const file of promptFiles) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toContain("You are PulseAssist");
      expect(text, file).not.toContain("I'm PulseAssist");
      expect(text, file).not.toContain("I am PulseAssist");
    }
  });

  it("only mentions it inside a sentence that bans it", () => {
    for (const file of promptFiles) {
      const prose = renderedText(file);
      // Split on sentence enders and newlines: a prompt is a list of instructions.
      const mentions = prose
        .split(/(?<=[.!?])\s+|\n/)
        .filter((sentence) => /\bPulseAssist\b/i.test(sentence));
      for (const sentence of mentions) {
        expect(sentence.toLowerCase(), `${file}: ${sentence.trim()}`).toContain("never");
      }
    }
  });
});

describe("the assistant introduces itself as PulsePay Support", () => {
  it("in the mobile chat's opening message", () => {
    const chat = readFileSync(join(MOBILE, "app", "support", "chat.tsx"), "utf8");
    expect(chat).toContain("You're chatting with PulsePay Support");
  });

  it("in the web chat's opening message", () => {
    const chat = readFileSync(join(WEB_SRC, "features", "support", "SupportChat.tsx"), "utf8");
    expect(chat).toContain("You're chatting with PulsePay Support");
  });

  it("and the system prompt forbids the engine name in replies", () => {
    // Without this the model reintroduces the brand in its own words, and no amount
    // of renaming in the clients would remove it from what a customer reads.
    const prompt = readFileSync(join(API, "ai", "prompts", "general.ts"), "utf8");
    expect(prompt).toContain("You are PulsePay Support");
    expect(prompt).toContain("must never appear in a reply");
  });
});
