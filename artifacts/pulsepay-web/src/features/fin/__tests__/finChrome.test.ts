import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

const SRC = path.resolve(__dirname, "../../..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const page = read("pages/MoneyAI.tsx");
const layout = read("components/Layout.tsx");
const message = read("features/fin/FinMessage.tsx");
const navigation = read("lib/navigation.ts");

describe("exactly one top bar", () => {
  it("opts out of the shell's header", () => {
    expect(page).toContain("<Layout fill ownHeader>");
  });

  it("the shell honours that by not rendering its header at all", () => {
    expect(layout).toContain("{!ownHeader && (");
  });

  it("the page supplies the back button the shell no longer provides", () => {
    expect(page).toContain('data-testid="button-back"');
    expect(page).toContain('aria-label="Go back"');
  });

  it("renders the name once", () => {
    const headings = [...page.matchAll(/>Fin</g)];
    expect(headings.length).toBe(1);
  });

  it("keeps the history action in that same bar", () => {
    expect(page).toContain('data-testid="button-fin-history"');
  });
});

describe("only the message list scrolls", () => {
  it("the header, composer and their container do not", () => {
    const scrollers = [...page.matchAll(/className="[^"]*overflow-y-auto/g)];
    expect(scrollers.length).toBe(1);
    expect(page).toContain('data-testid="fin-scroller"');
    const shrinkers = [...page.matchAll(/className="shrink-0 border-[bt] /g)];
    expect(shrinkers.length).toBe(2);
  });

  it("the shell pins itself to the viewport in fill mode", () => {
    expect(layout).toContain("h-[100dvh] overflow-hidden");
  });

  it("the composer reserves the fixed navigation's height", () => {
    expect(page).toContain("mb-[calc(4rem+env(safe-area-inset-bottom))]");
  });

  it("the header clears the top safe area", () => {
    expect(page).toContain("env(safe-area-inset-top)");
  });
});

describe("figures are never truncated", () => {
  it("the summary cell does not clip its value", () => {
    const cell = page.slice(page.indexOf("function SummaryCell"), page.indexOf("export default function"));
    const at = cell.indexOf('"mt-0.5 flex items-center');
    expect(at).toBeGreaterThan(0);
    const valueClasses = cell.slice(at, cell.indexOf('"', at + 1));
    expect(valueClasses).toContain("whitespace-nowrap");
    expect(valueClasses).not.toContain("truncate");
  });

  it("the label is what carries the truncation", () => {
    const cell = page.slice(page.indexOf("function SummaryCell"), page.indexOf("export default function"));
    expect(cell).toContain("truncate text-micro uppercase");
  });

  it("amounts in a breakdown row are not truncated either", () => {
    const rows = message.slice(message.indexOf('block.kind === "rows"'), message.indexOf('block.kind === "bullets"'));
    expect(rows).toContain("shrink-0 text-sm font-semibold tabular-nums");
    expect(rows).not.toMatch(/truncate[^"]*tabular-nums/);
  });
});

describe("touch targets", () => {
  it("the copy action is a full-height target", () => {
    const copy = message.slice(message.indexOf('aria-label="Copy this reply"') - 900, message.indexOf('aria-label="Copy this reply"'));
    expect(copy).toContain("min-h-tap");
  });

  it("the send button and the header actions use the tap size", () => {
    for (const label of ['aria-label="Send"', 'aria-label="Conversation history"', 'aria-label="Go back"']) {
      const at = page.indexOf(label);
      expect(at, label).toBeGreaterThan(0);
      expect(page.slice(at - 700, at), label).toMatch(/h-tap w-tap/);
    }
  });
});

describe("the bottom navigation shows where the customer is", () => {
  it("Fin is a primary tab", () => {
    expect(navigation).toMatch(/href: "\/fin", label: "Fin"/);
  });

  it("Fin owns itself, and still owns its old path", () => {
    const fin = navigation.slice(navigation.indexOf('tab: "/fin"'));
    expect(fin).toContain('p === "/fin"');
    expect(fin).toContain('p === "/money-ai"');
  });

  it("every ownership rule points at a tab that actually exists", () => {
    const tabs = [...navigation.matchAll(/\{ href: "([^"]+)", label: "[^"]+", icon:/g)].map((m) => m[1]);
    expect(tabs.length).toBeGreaterThanOrEqual(5);
    const owners = [...navigation.matchAll(/^\s*tab: "([^"]+)",$/gm)].map((m) => m[1]);
    expect(owners.length).toBeGreaterThan(0);
    for (const owner of owners) {
      expect(tabs, `${owner} owns paths but is not a tab`).toContain(owner);
    }
  });

  it("the Pay hub and both its destinations still have an owner", () => {
    for (const path of ['p === "/payments"', 'p === "/transfer"', 'p === "/add-funds"']) {
      expect(navigation, path).toContain(path);
    }
  });
});

describe("the assistant's replies read as surfaces", () => {
  it("uses the raised level, not the card level", () => {
    expect(message).toContain("bg-raised text-raised-foreground");
    expect(message).toContain("border border-card-border");
  });

  it("the user's own messages stay on the brand fill", () => {
    expect(message).toContain("bg-primary-fill text-primary-foreground");
  });

  it("every turn is addressable, for the audit and for tests", () => {
    expect(message).toContain('data-testid="fin-message"');
    expect(message).toContain("data-fin-role={message.role}");
  });
});
