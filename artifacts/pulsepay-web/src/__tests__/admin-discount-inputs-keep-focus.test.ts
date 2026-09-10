/**
 * The admin discount inputs must keep focus while somebody is typing into them.
 *
 * ## The bug
 *
 * Typing into any box on the Biller Pricing tab closed the keyboard and lost the caret
 * after every single character. It read like a mysterious re-render problem. It was one
 * line:
 *
 *     export function DiscountSettings() {
 *       ...
 *       const Group = ({ kind, keys, unit }) => (...)   // ← declared in the render body
 *       ...
 *       return <Group kind="airtime" ... />
 *     }
 *
 * A component defined inside a render body gets a NEW FUNCTION IDENTITY on every render.
 * React compares element types by identity, so a new identity is a different component
 * type — it cannot reconcile the old tree against the new one, so it unmounts the whole
 * subtree and mounts a fresh one. Every keystroke ran
 * `setValue → setDraft → re-render → new Group type → every <Input> destroyed and
 * recreated`. The focused DOM node was one of them.
 *
 * The inputs were always correctly controlled. Nothing was wrong with the state flow, which
 * is why the obvious fixes (debouncing, `onBlur`, uncontrolled inputs) would all have
 * worked by accident while leaving the actual defect in place — and would have cost either
 * a laggy editor or a draft that silently diverges from what is on screen.
 *
 * These assertions are structural because the failure is structural: a DOM-level focus test
 * would pass or fail on jsdom's focus emulation rather than on the thing that matters.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..");
const panel = readFileSync(join(SRC, "components", "admin", "BrandsPanel.tsx"), "utf8");

/** The body of `DiscountSettings`, so a module-level declaration cannot satisfy a check. */
const settingsBody = panel.slice(panel.indexOf("export function DiscountSettings()"));

describe("no component is declared inside the render body", () => {
  it("declares the input grid at module level", () => {
    const groupAt = panel.indexOf("const DiscountGroup = memo(");
    const settingsAt = panel.indexOf("export function DiscountSettings()");
    expect(groupAt).toBeGreaterThan(-1);
    // Before the component that uses it, therefore outside it.
    expect(groupAt).toBeLessThan(settingsAt);
  });

  it("does not re-declare it inside the component", () => {
    expect(settingsBody).not.toMatch(/const\s+Group\s*=/);
    expect(settingsBody).not.toMatch(/const\s+DiscountGroup\s*=/);
  });

  it("declares no arrow-function component of any name inside the render body", () => {
    /*
     * The general form of the bug, not just the one instance of it. A capitalised
     * `const X = (props) => (` inside a component body is a component that will remount its
     * whole subtree on every parent render.
     */
    const declarations = [...settingsBody.matchAll(/const\s+([A-Z]\w*)\s*=\s*\(\s*\{/g)].map(
      (m) => m[1],
    );
    expect(declarations).toEqual([]);
  });
});

describe("the callbacks the grid receives are stable", () => {
  it("memoises the input grid", () => {
    // Only effective because the callbacks below are stable — a fresh `onChange` identity
    // each render would make its props compare unequal every time.
    expect(panel).toContain("const DiscountGroup = memo(");
  });

  it("wraps both callbacks in useCallback", () => {
    expect(settingsBody).toMatch(/const valueFor = useCallback\(/);
    expect(settingsBody).toMatch(/const setValue = useCallback\(/);
  });

  it("uses the updater form so setValue depends on nothing", () => {
    /*
     * `setDraft(prev => ...)` rather than `setDraft({ ...draft, ... })`. The updater form
     * needs no dependency on `draft`, so `setValue` keeps one identity for the life of the
     * component — the strongest version of the stability the memo needs.
     */
    expect(settingsBody).toContain("setDraft((prev) => ({ ...(prev ?? {})");
    const setValueBlock = settingsBody.slice(
      settingsBody.indexOf("const setValue = useCallback("),
      settingsBody.indexOf("const submit ="),
    );
    expect(setValueBlock).toContain("[],");
  });

  it("memoises the rules object the callbacks close over", () => {
    // `rulesQ.data?.rules ?? {}` allocates a new empty object every render, which would
    // change `valueFor`'s identity on every render even when nothing had loaded.
    expect(settingsBody).toContain("useMemo(() => rulesQ.data?.rules ?? {}, [rulesQ.data])");
  });
});

describe("the inputs stay controlled", () => {
  it("still drives each input from state rather than going uncontrolled", () => {
    /*
     * Deliberately NOT the fix. Uncontrolled inputs or an `onBlur`-only setter would also
     * stop the focus loss — by removing the re-render rather than by making it survivable —
     * and would leave the draft able to diverge from what is on screen, which is worse on a
     * pricing editor than a lost caret.
     */
    expect(panel).toContain("value={valueFor(kind, key)}");
    expect(panel).toContain("onChange={(e) => setValue(kind, key, e.target.value)}");
    expect(panel).not.toContain("defaultValue=");
  });

  it("does not debounce the setter", () => {
    // A debounce would make "type then immediately hit Save" lose the last characters.
    expect(settingsBody).not.toContain("setTimeout");
    expect(settingsBody).not.toContain("debounce");
  });
});

describe("the dead cable and electricity discount inputs are gone", () => {
  /*
   * They saved without complaint and changed nothing: neither `POST /api/cable/pay` nor
   * `POST /api/electricity/pay` consults the discount table — they debit
   * `amount + utility_convenience_fee`. Meanwhile the apps rendered the value as a green
   * "Save ₦200" pill on a package the customer was then charged full price for.
   */
  it("renders no cable or electricity discount grid", () => {
    expect(panel).not.toMatch(/kind="cable"/);
    expect(panel).not.toMatch(/kind="electricity"/);
  });

  it("no longer builds them into the saved payload", () => {
    expect(settingsBody).not.toContain('add("cable"');
    expect(settingsBody).not.toContain('add("electricity"');
  });

  it("still offers the two kinds that ARE applied", () => {
    expect(panel).toMatch(/kind="airtime"/);
    expect(panel).toContain("DataPlanDiscountPicker");
  });

  it("points the operator at the control that actually charges a utility fee", () => {
    /*
     * Removing the inputs without saying where the real knob is would just move the confusion.
     * The pointer now names the per-biller editor (which is what the operator actually wanted
     * — a fee on DSTV and Startimes but not electricity) AND the master switch's tab.
     */
    expect(panel).toContain("Utility fees — per biller");
    expect(panel).toContain("Charge a utility convenience fee");
    expect(panel).toContain("Kill Switches");
  });
});


/**
 * The same bug, forbidden across the WHOLE admin surface.
 *
 * The tests above pin `BrandsPanel` specifically, because that is where the reported focus
 * loss was. But the defect is not specific to that file — it is a general React hazard, and
 * the admin console is a dozen panels of forms maintained by whoever touched them last. The
 * next person to write a small helper component inside a panel body reintroduces it, and the
 * symptom (a keyboard that closes after every character on a phone) is far enough from the
 * cause (element identity) that it will not be diagnosed quickly a second time.
 *
 * So: no capitalised arrow-function component may be declared inside another function in any
 * admin panel. Module scope is fine; that is the fix.
 */
describe("no admin panel declares a component inside a render body", () => {
  const ADMIN_DIR = join(SRC, "components", "admin");

  /** Every admin panel source file. */
  function panelFiles(): string[] {
    return readdirSync(ADMIN_DIR)
      .filter((f) => f.endsWith(".tsx"))
      .map((f) => join(ADMIN_DIR, f));
  }

  it("found the admin panels to scan", () => {
    // A scan that silently matches nothing is worse than no scan: it reports success.
    expect(panelFiles().length).toBeGreaterThan(3);
  });

  it("declares every component at module scope", () => {
    const offenders: string[] = [];

    for (const file of [...panelFiles(), join(SRC, "pages", "Admin.tsx")]) {
      const src = readFileSync(file, "utf8");
      /*
       * An INDENTED `const Capitalised = (` or `const Capitalised = props =>`.
       *
       * Indentation is the signal: at module scope these start at column 0. Inside a
       * component body they are indented, and that is exactly the case where the identity
       * changes on every render and React remounts the subtree.
       *
       * Capitalised only, because a lowercase `const handleThing = (` is an ordinary
       * callback — those are fine and there are hundreds of them.
       */
      const pattern = /\n(\s+)const ([A-Z]\w*)\s*=\s*(?:\(|\w+\s*=>)/g;
      for (const match of src.matchAll(pattern)) {
        const [, indent, name] = match;
        if (indent.replace(/\n/g, "").length === 0) continue;
        /*
         * Only flag it if it actually renders JSX or is used as an element. A capitalised
         * non-component local — a class, a schema, a lookup table — is not this bug.
         */
        const usedAsElement = new RegExp(`<${name}[\\s/>]`).test(src);
        if (usedAsElement) {
          const line = src.slice(0, match.index).split("\n").length;
          offenders.push(`${file.split("/src/")[1]}:${line} — <${name}/> declared inside a function`);
        }
      }
    }

    expect(
      offenders,
      "A component declared in a render body gets a new identity every render, so React " +
        "treats it as a different element TYPE and remounts its whole subtree — destroying " +
        "the focused input on every keystroke. Move it to module scope.",
    ).toEqual([]);
  });
});
