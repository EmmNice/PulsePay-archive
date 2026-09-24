import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..");
const LOGIN = readFileSync(join(SRC, "pages", "Login.tsx"), "utf8");
const USE_AUTH = readFileSync(join(SRC, "hooks", "use-auth.ts"), "utf8");
const LAYOUT = readFileSync(join(SRC, "components", "Layout.tsx"), "utf8");
const QUERY_CLIENT = readFileSync(join(SRC, "lib", "queryClient.ts"), "utf8");

describe("signing in cannot inherit the previous session's data", () => {
  it("replaces the document rather than client-side navigating", () => {
    expect(LOGIN).toMatch(/window\.location\.replace\(/);
  });

  it("uses replace, not assign, so Back cannot return to the login page", () => {
    expect(LOGIN).not.toMatch(/window\.location\.assign\(/);
    expect(LOGIN).toMatch(/window\.location\.replace\("\/"\)/);
  });

  it("does it on BOTH sign-in paths, not just the password one", () => {
    const occurrences = LOGIN.match(/window\.location\.replace\(/g) ?? [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
  });
});

describe("the reactivation notice survives the reload", () => {
  it("hands the toast over through sessionStorage", () => {
    expect(LOGIN).toContain("pulsepay_pending_toast");
    expect(LOGIN).toMatch(/sessionStorage\.setItem\(/);
  });

  it("is read once on the other side and then removed", () => {
    expect(LAYOUT).toContain("pulsepay_pending_toast");
    expect(LAYOUT).toMatch(/sessionStorage\.removeItem\(/);
  });

  it("uses sessionStorage rather than localStorage", () => {
    const at = LOGIN.indexOf("pulsepay_pending_toast");
    const window_ = LOGIN.slice(Math.max(0, at - 400), at + 400);
    expect(window_).toContain("sessionStorage");
    expect(window_).not.toContain("localStorage.setItem");
  });
});

describe("logging out clears the cache even when the server call fails", () => {
  it("clears on the error path too", () => {
    expect(USE_AUTH).toMatch(/onError/);
    expect(USE_AUTH).toMatch(/queryClient\.clear\(\)/);
  });

  it("also nulls the user query, so nothing renders as still-signed-in", () => {
    expect(USE_AUTH).toMatch(/setQueryData\([^)]*null\)/);
  });
});

describe("the global placeholderData default is understood, not accidentally removed", () => {
  it("is still in place, because it is load-bearing for refetch flicker", () => {
    expect(QUERY_CLIENT).toMatch(
      /placeholderData:\s*\(previousData[^)]*\)\s*=>\s*previousData/,
    );
  });

  it("is documented at the site of the code, with both mechanisms named", () => {
    expect(LOGIN).toMatch(/placeholderData/);
    expect(LOGIN).toMatch(/staleTime/);
    expect(LOGIN).toMatch(/query-cache-leak/);
  });
});
