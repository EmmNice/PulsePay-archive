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

function renderedText(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, " ")
    .replace(/["'`](?:https?:)?\/[^"'`\n]*["'`]/g, '""')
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
  it("the mobile support hub credits it", () => {
    const hub = readFileSync(join(MOBILE, "app", "support", "index.tsx"), "utf8");
    expect(hub).toContain("Powered by PulseAssist");
    expect(hub).toContain("PulsePay Support");
  });

  it("the mobile chat screen is titled PulsePay Support and credits it", () => {
    const chat = readFileSync(join(MOBILE, "app", "support", "chat.tsx"), "utf8");
    expect(chat).toContain('title="PulsePay Support"');
    expect(chat).toContain("Usually replies in a few minutes");
  });

  it("the web support page credits it", () => {
    const page = readFileSync(join(WEB_SRC, "pages", "Support.tsx"), "utf8");
    expect(page).toContain("Powered by PulseAssist");
    expect(page).toContain("PulsePay Support");
  });
});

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
    const prompt = readFileSync(join(API, "ai", "prompts", "general.ts"), "utf8");
    expect(prompt).toContain("You are PulsePay Support");
    expect(prompt).toContain("must never appear in a reply");
  });
});
