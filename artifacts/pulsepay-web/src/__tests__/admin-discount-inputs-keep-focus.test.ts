import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..");
const panel = readFileSync(join(SRC, "components", "admin", "BrandsPanel.tsx"), "utf8");

const settingsBody = panel.slice(panel.indexOf("export function DiscountSettings()"));

describe("no component is declared inside the render body", () => {
  it("declares the input grid at module level", () => {
    const groupAt = panel.indexOf("const DiscountGroup = memo(");
    const settingsAt = panel.indexOf("export function DiscountSettings()");
    expect(groupAt).toBeGreaterThan(-1);
    expect(groupAt).toBeLessThan(settingsAt);
  });

  it("does not re-declare it inside the component", () => {
    expect(settingsBody).not.toMatch(/const\s+Group\s*=/);
    expect(settingsBody).not.toMatch(/const\s+DiscountGroup\s*=/);
  });

  it("declares no arrow-function component of any name inside the render body", () => {
    const declarations = [...settingsBody.matchAll(/const\s+([A-Z]\w*)\s*=\s*\(\s*\{/g)].map(
      (m) => m[1],
    );
    expect(declarations).toEqual([]);
  });
});

describe("the callbacks the grid receives are stable", () => {
  it("memoises the input grid", () => {
    expect(panel).toContain("const DiscountGroup = memo(");
  });

  it("wraps both callbacks in useCallback", () => {
    expect(settingsBody).toMatch(/const valueFor = useCallback\(/);
    expect(settingsBody).toMatch(/const setValue = useCallback\(/);
  });

  it("uses the updater form so setValue depends on nothing", () => {
    expect(settingsBody).toContain("setDraft((prev) => ({ ...(prev ?? {})");
    const setValueBlock = settingsBody.slice(
      settingsBody.indexOf("const setValue = useCallback("),
      settingsBody.indexOf("const submit ="),
    );
    expect(setValueBlock).toContain("[],");
  });

  it("memoises the rules object the callbacks close over", () => {
    expect(settingsBody).toContain("useMemo(() => rulesQ.data?.rules ?? {}, [rulesQ.data])");
  });
});

describe("the inputs stay controlled", () => {
  it("still drives each input from state rather than going uncontrolled", () => {
    expect(panel).toContain("value={valueFor(kind, key)}");
    expect(panel).toContain("onChange={(e) => setValue(kind, key, e.target.value)}");
    expect(panel).not.toContain("defaultValue=");
  });

  it("does not debounce the setter", () => {
    expect(settingsBody).not.toContain("setTimeout");
    expect(settingsBody).not.toContain("debounce");
  });
});

describe("the dead cable and electricity discount inputs are gone", () => {
  it("renders no cable or electricity discount grid", () => {
    expect(panel).not.toMatch(/kind="cable"/);
    expect(panel).not.toMatch(/kind="electricity"/);
  });

  it("no longer builds them into the saved payload", () => {
    expect(settingsBody).not.toContain('add("cable"');
    expect(settingsBody).not.toContain('add("electricity"');
  });

  it("still offers the two kinds that ARE applied", () => {
    expect(panel).toContain('const CASHBACK_KINDS = ["airtime", "data"] as const;');
    expect(settingsBody).toContain('add("airtime", NETWORKS)');
    expect(settingsBody).toContain('add("data", NETWORKS)');
  });

  it("points the operator at the control that actually charges a utility fee", () => {
    expect(panel).toContain("Utility fees — per biller");
    expect(panel).toContain("Charge a utility convenience fee");
    expect(panel).toContain("Kill Switches");
  });
});

describe("no admin panel declares a component inside a render body", () => {
  const ADMIN_DIR = join(SRC, "components", "admin");

  function panelFiles(): string[] {
    return readdirSync(ADMIN_DIR)
      .filter((f) => f.endsWith(".tsx"))
      .map((f) => join(ADMIN_DIR, f));
  }

  it("found the admin panels to scan", () => {
    expect(panelFiles().length).toBeGreaterThan(3);
  });

  it("declares every component at module scope", () => {
    const offenders: string[] = [];

    for (const file of [...panelFiles(), join(SRC, "pages", "Admin.tsx")]) {
      const src = readFileSync(file, "utf8");
      const pattern = /\n(\s+)const ([A-Z]\w*)\s*=\s*(?:\(|\w+\s*=>)/g;
      for (const match of src.matchAll(pattern)) {
        const [, indent, name] = match;
        if (indent.replace(/\n/g, "").length === 0) continue;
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
