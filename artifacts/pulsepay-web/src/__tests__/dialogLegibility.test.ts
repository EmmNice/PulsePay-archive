import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const UI = path.join(import.meta.dirname, "..", "components", "ui");
const read = (f: string) => fs.readFileSync(path.join(UI, f), "utf8");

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
    expect(classesAfter(source, titleMarker)).toContain("text-foreground");
  });

  it("keeps the description muted, which is the contrast the title was missing", () => {
    expect(source).toContain("text-muted-foreground");
  });
});
