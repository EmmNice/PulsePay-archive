/**
 * A dialog that paints its own background must set its own text colour.
 *
 * ## The bug
 *
 * `AlertDialogContent` and `DialogContent` both set `bg-background` and no text colour. A
 * portalled surface therefore painted itself opaque and then inherited its text colour from
 * whatever ancestor the trigger happened to sit under.
 *
 * In the admin wallet-adjust panel that produced a "Confirm Wallet Update" title so pale it was
 * effectively invisible against the dialog's own white surface — while the body text, which sets
 * `text-muted-foreground` explicitly, stayed perfectly readable. That asymmetry is the tell: it
 * was never a theme problem, it was an unset property.
 *
 * The confirmation being unreadable is worse than cosmetic here. It is the last thing an
 * administrator sees before crediting or debiting a customer's wallet, and the title is what
 * says which of the two is about to happen.
 *
 * ## Why this is asserted on source text
 *
 * These are the shadcn primitives every dialog in both apps is built from, so the property is
 * worth pinning at the source rather than in one screen's render test. Rendering Radix portals
 * to assert a computed colour would test jsdom's cascade, not the class list that ships.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const UI = path.join(import.meta.dirname, "..", "components", "ui");
const read = (f: string) => fs.readFileSync(path.join(UI, f), "utf8");

/** The class string of the first `cn(` call after a marker. */
function classesAfter(source: string, marker: string): string {
  const from = source.indexOf(marker);
  expect(from, `marker not found: ${marker}`).toBeGreaterThan(-1);
  const open = source.indexOf("cn(", from);
  expect(open, `no cn( after ${marker}`).toBeGreaterThan(-1);
  return source.slice(open, source.indexOf("className", open + 3) + 40);
}

describe.each([
  ["alert-dialog.tsx", "AlertDialogContent = React.forwardRef", "AlertDialogTitle = React.forwardRef"],
  ["dialog.tsx", "DialogContent = React.forwardRef", "DialogTitle = React.forwardRef"],
])("%s", (file, contentMarker, titleMarker) => {
  const source = read(file);

  it("sets a foreground colour on the content, not only a background", () => {
    const classes = classesAfter(source, contentMarker);
    expect(classes).toContain("bg-background");
    expect(classes).toContain("text-foreground");
  });

  it("sets a foreground colour on the title too, so a class override cannot strip it", () => {
    /*
     * Belt and braces, deliberately. Callers pass `className` to content all over both apps, and
     * a caller who overrides the background would otherwise silently take the foreground with it.
     */
    expect(classesAfter(source, titleMarker)).toContain("text-foreground");
  });

  it("keeps the description muted, which is the contrast the title was missing", () => {
    // Asserted so the fix is not "made everything text-foreground": the hierarchy still holds.
    expect(source).toContain("text-muted-foreground");
  });
});
