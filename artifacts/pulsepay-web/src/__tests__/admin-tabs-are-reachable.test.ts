import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ADMIN = path.resolve(process.cwd(), "src/pages/Admin.tsx");
const SRC = fs.readFileSync(ADMIN, "utf8");

const stripComments = (s: string): string =>
  s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

const CODE = stripComments(SRC);

const tabsRegion = (() => {
  const start = CODE.indexOf("const tabs:");
  const end = CODE.indexOf("const navGroups:");
  expect(start, "the tabs array declaration moved").toBeGreaterThan(-1);
  expect(end, "the navGroups declaration moved").toBeGreaterThan(start);
  return CODE.slice(start, end);
})();

const navRegion = (() => {
  const start = CODE.indexOf("const navGroups:");
  const end = CODE.indexOf("].filter(g => g.items.length > 0);", start);
  expect(end, "the navGroups terminator moved").toBeGreaterThan(start);
  return CODE.slice(start, end);
})();

const declaredKeys = [...tabsRegion.matchAll(/key:\s*"([a-z0-9-]+)"/g)].map((m) => m[1]!);

const groupedKeys = (() => {
  const withoutLabels = navRegion.replace(/label:\s*"[^"]*"/g, "");
  return new Set([...withoutLabels.matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]!));
})();

describe("the sidebar can reach every tab", () => {
  it("found the declarations at all", () => {
    expect(declaredKeys.length).toBeGreaterThan(20);
    expect(groupedKeys.size).toBeGreaterThan(20);
  });

  it("puts every declared tab in a sidebar group", () => {
    const unreachable = declaredKeys.filter((k) => !groupedKeys.has(k));
    expect(
      unreachable,
      `these tabs exist but appear in no navGroup, so nothing in the sidebar opens them: ${unreachable.join(", ")}`,
    ).toEqual([]);
  });

  it("has no sidebar entry for a tab that does not exist", () => {
    const orphans = [...groupedKeys].filter((k) => !declaredKeys.includes(k));
    expect(
      orphans,
      `these keys are grouped for the sidebar but no tab declares them: ${orphans.join(", ")}`,
    ).toEqual([]);
  });

  it("renders a body for every declared tab", () => {
    const withoutBody = declaredKeys.filter((k) => !CODE.includes(`tab === "${k}"`));
    expect(
      withoutBody,
      `these tabs can be opened but render nothing: ${withoutBody.join(", ")}`,
    ).toEqual([]);
  });
});

describe("the queues a customer is waiting on are reachable in their own right", () => {
  const WAITING_QUEUES = ["kyc", "profile-changes", "limit-upgrades", "bill-reconciliation"];

  it.each(WAITING_QUEUES)("%s has its own tab", (key) => {
    expect(declaredKeys, `${key} is not a tab`).toContain(key);
    expect(groupedKeys.has(key), `${key} is not in any sidebar group`).toBe(true);
  });

  it.each(WAITING_QUEUES)("%s carries a count badge", (key) => {
    const entry = tabsRegion.slice(tabsRegion.indexOf(`key: "${key}"`));
    const upToEnd = entry.slice(0, entry.indexOf("}"));
    expect(upToEnd, `the ${key} tab has no count badge`).toContain("count:");
  });
});
