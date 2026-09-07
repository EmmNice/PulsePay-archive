/**
 * Every admin tab that exists can be reached from the sidebar.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The specific failure this prevents
 *
 * `Admin.tsx` declares tabs in one place and groups them for the sidebar in another:
 *
 *     const tabs = [ { key: "profile-changes", … }, … ];
 *     const navGroups = [ { label: "Users", items: tabs.filter(t => [ … ].includes(t.key)) }, … ];
 *
 * A tab present in `tabs` but named in no group's filter renders NOTHING in the sidebar. The tab
 * body still exists, the queries still work, the tests still pass — and no operator can get to it.
 *
 * That is not hypothetical. The personal-detail request queue was reported as missing from the admin
 * panel by the person who owns it. It was not missing; it was rendered inside another tab's body with
 * no entry of its own, so a customer's name-change request sat unreviewed on a screen nobody had a
 * reason to open. A queue reachable only by knowing where it is buried is a queue nobody works.
 *
 * ## Why this is a source test
 *
 * `tabs` and `navGroups` are locals inside the component and depend on the signed-in admin's role, so
 * there is nothing to import and nothing to render that would cover every role at once. Reading the
 * declarations is what actually answers the question "can this be clicked".
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ADMIN = path.resolve(process.cwd(), "src/pages/Admin.tsx");
const SRC = fs.readFileSync(ADMIN, "utf8");

/** Comments stripped, so prose naming a tab is not mistaken for a declaration of one. */
const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const CODE = stripComments(SRC);

/** The `tabs` array: from its declaration to the start of `navGroups`. */
const tabsRegion = (() => {
  const start = CODE.indexOf("const tabs:");
  const end = CODE.indexOf("const navGroups:");
  expect(start, "the tabs array declaration moved").toBeGreaterThan(-1);
  expect(end, "the navGroups declaration moved").toBeGreaterThan(start);
  return CODE.slice(start, end);
})();

/** The `navGroups` array, up to the `.filter` that drops empty groups. */
const navRegion = (() => {
  const start = CODE.indexOf("const navGroups:");
  const end = CODE.indexOf("].filter(g => g.items.length > 0);", start);
  expect(end, "the navGroups terminator moved").toBeGreaterThan(start);
  return CODE.slice(start, end);
})();

/** Keys declared as tabs. Covers `{ key: "x",` and the role-gated `key: "x" as const` spread form. */
const declaredKeys = [...tabsRegion.matchAll(/key:\s*"([a-z0-9-]+)"/g)].map((m) => m[1]!);

/**
 * Keys the sidebar will actually render.
 *
 * Both shapes appear: the `includes(t.key)` lists, and `t.key === "overview"` for the lone Dashboard
 * entry. Group LABELS are excluded, because `label: "Users"` is not a tab key.
 */
const groupedKeys = (() => {
  const withoutLabels = navRegion.replace(/label:\s*"[^"]*"/g, "");
  return new Set([...withoutLabels.matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]!));
})();

describe("the sidebar can reach every tab", () => {
  it("found the declarations at all", () => {
    /*
     * A silently empty sweep would pass for ever, which is the failure mode of every source test. If
     * `Admin.tsx` is refactored so these regexes match nothing, this fails loudly instead of quietly
     * approving whatever replaced them.
     */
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
    /*
     * The opposite direction, and it fails quietly too: a key left in a group's filter after the tab
     * is renamed simply never matches, so the entry vanishes with no error anywhere.
     */
    const orphans = [...groupedKeys].filter((k) => !declaredKeys.includes(k));
    expect(
      orphans,
      `these keys are grouped for the sidebar but no tab declares them: ${orphans.join(", ")}`,
    ).toEqual([]);
  });

  it("renders a body for every declared tab", () => {
    /*
     * A tab that is clickable but has no `{tab === "x" && …}` block shows an empty page. Same class of
     * fault as the above, from the third of the three places a tab has to be wired.
     */
    const withoutBody = declaredKeys.filter((k) => !CODE.includes(`tab === "${k}"`));
    expect(
      withoutBody,
      `these tabs can be opened but render nothing: ${withoutBody.join(", ")}`,
    ).toEqual([]);
  });
});

describe("the queues a customer is waiting on are reachable in their own right", () => {
  /**
   * Named individually, because these are the ones where being hard to find costs a customer time.
   *
   * Each is a person waiting for a decision: a name correction, a limit increase, an identity review,
   * or a bill payment held because a provider never answered. A tab is not enough on its own — it
   * needs a badge, so the number is visible from wherever the operator already is.
   */
  const WAITING_QUEUES = ["kyc", "profile-changes", "limit-upgrades", "bill-reconciliation"];

  it.each(WAITING_QUEUES)("%s has its own tab", (key) => {
    expect(declaredKeys, `${key} is not a tab`).toContain(key);
    expect(groupedKeys.has(key), `${key} is not in any sidebar group`).toBe(true);
  });

  it.each(WAITING_QUEUES)("%s carries a count badge", (key) => {
    /*
     * `count:` on the tab entry. Without it the operator has to open the tab to discover anybody is
     * waiting, which is how the personal-detail queue went unnoticed — it was reported as missing
     * from the admin panel while sitting there with requests in it.
     */
    const entry = tabsRegion.slice(tabsRegion.indexOf(`key: "${key}"`));
    const upToEnd = entry.slice(0, entry.indexOf("}"));
    expect(upToEnd, `the ${key} tab has no count badge`).toContain("count:");
  });
});
