/**
 * The Fin screen's fixed furniture.
 *
 * A visual audit of the live screen measured 199px of header above the first message on
 * a 320×568 phone — 35% of the display — because the page rendered its own Fin bar
 * BENEATH the shell's app bar. The word "Fin" appeared twice, once as the shell's page
 * title and once as the page's own heading, and the conversation was left 236px.
 *
 * These assert the shape of the fix, which is otherwise invisible until someone
 * screenshots the screen again:
 *
 *   · the page takes the top bar over rather than adding a second one
 *   · it therefore carries the back affordance itself
 *   · nothing between the header and the composer scrolls except the message list
 *   · a money figure is never truncated
 *
 * Source-level, because the alternative is a full render with a live session, and these
 * are properties of the markup rather than of behaviour.
 */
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
    // Not merely hiding it: a hidden 56px header would still occupy the flex column.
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
    // The header and the composer are pinned by the flex column; exactly one element
    // carries `overflow-y-auto`. Counted in className strings only, so the module
    // docblock that explains the rule does not satisfy it.
    const scrollers = [...page.matchAll(/className="[^"]*overflow-y-auto/g)];
    expect(scrollers.length).toBe(1);
    expect(page).toContain('data-testid="fin-scroller"');
    const shrinkers = [...page.matchAll(/className="shrink-0 border-[bt] /g)];
    expect(shrinkers.length).toBe(2);
  });

  it("the shell pins itself to the viewport in fill mode", () => {
    // `100dvh` rather than `100vh`: on iOS the latter is taller than the visible
    // viewport, which puts the composer under the browser chrome.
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
    // `truncate` on the label is fine; on the amount it produced "₦2,600....".
    // The value's own class string, isolated from the label's above it.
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
    // The label truncates; the amount is `shrink-0` and whole.
    expect(rows).toContain("shrink-0 text-sm font-semibold tabular-nums");
    expect(rows).not.toMatch(/truncate[^"]*tabular-nums/);
  });
});

describe("touch targets", () => {
  it("the copy action is a full-height target", () => {
    /*
     * This was `-my-2 py-2`, with a comment claiming a 44px target. It measured 30px:
     * a 14px line box plus 8px either side. `min-h-tap` states the height instead of
     * arriving at it by arithmetic.
     */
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
  /*
   * This used to assert "Fin belongs to the Money tab", because Money was the only screen
   * that linked to it and an unowned path highlighted nothing at all. Fin is a tab now, so
   * it owns itself — the same invariant, one level up.
   */
  it("Fin is a primary tab", () => {
    expect(navigation).toMatch(/href: "\/fin", label: "Fin"/);
  });

  it("Fin owns itself, and still owns its old path", () => {
    const fin = navigation.slice(navigation.indexOf('tab: "/fin"'));
    expect(fin).toContain('p === "/fin"');
    // /money-ai redirects to /fin; a redirect still renders a frame, and an unowned path
    // in that frame is a tab bar with nothing lit.
    expect(fin).toContain('p === "/money-ai"');
  });

  it("every ownership rule points at a tab that actually exists", () => {
    /*
     * The failure this guards is precise: Pay stopped being a tab when Fin took the slot,
     * and an ownership rule naming a non-tab lights nothing — exactly the bug the table
     * was written to prevent, reintroduced by removing a tab rather than by adding a page.
     */
    const tabs = [...navigation.matchAll(/\{ href: "([^"]+)", label: "[^"]+", icon:/g)].map((m) => m[1]);
    expect(tabs.length).toBeGreaterThanOrEqual(5);
    const owners = [...navigation.matchAll(/^\s*tab: "([^"]+)",$/gm)].map((m) => m[1]);
    expect(owners.length).toBeGreaterThan(0);
    for (const owner of owners) {
      expect(tabs, `${owner} owns paths but is not a tab`).toContain(owner);
    }
  });

  it("the Pay hub and both its destinations still have an owner", () => {
    // Reachable from Money, and its two actions are buttons on Home.
    for (const path of ['p === "/payments"', 'p === "/transfer"', 'p === "/add-funds"']) {
      expect(navigation, path).toContain(path);
    }
  });
});

describe("the assistant's replies read as surfaces", () => {
  it("uses the raised level, not the card level", () => {
    /*
     * On the coral canvas `bg-card` is a 2% lightness step from `bg-background`, and a
     * screenshot of the conversation showed the replies as pink text on pink with no
     * discernible edge. `raised` is the next level of the same three-step scale.
     */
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
