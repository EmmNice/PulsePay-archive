import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatDate } from "@/lib/formatDate";
import { prefersDarkScheme, readLocal, readSession, writeLocal, writeSession } from "@/lib/safeStorage";
import {
  __resetClientErrorReporterForTests,
  isChunkLoadError,
  newErrorRef,
  reportClientError,
} from "@/lib/clientErrorReport";

function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      out += c;
      i++;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === "\\") {
          out += source[i];
          i++;
        }
        out += source[i];
        i++;
      }
      out += source[i] ?? "";
      i++;
      continue;
    }
    if (c === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const src = (...p: string[]) =>
  stripComments(readFileSync(join(__dirname, "..", ...p), "utf8"));

function withGlobal<T>(name: string, value: unknown, body: () => T): T {
  const original = (globalThis as any)[name];
  (globalThis as any)[name] = value;
  try {
    return body();
  } finally {
    (globalThis as any)[name] = original;
  }
}

describe("a stale build is recognised rather than reported as a crash", () => {
  it("recognises the failed-dynamic-import message from every major engine", () => {
    const messages = [
      "TypeError: Failed to fetch dynamically imported module: https://pulsepay.com.ng/assets/Services-a1b2.js",
      "TypeError: error loading dynamically imported module",
      "TypeError: Importing a module script failed.",
      "Unable to preload CSS for /assets/Services-a1b2.css",
      "ChunkLoadError: Loading chunk 42 failed.",
      "TypeError: 'text/html' is not a valid JavaScript MIME type",
    ];
    for (const m of messages) {
      expect(isChunkLoadError(new Error(m)), m).toBe(true);
    }
  });

  it("does not mistake an ordinary application error for a stale build", () => {
    const realBugs = [
      new Error("TypeError: Cannot read properties of undefined (reading 'createdAt')"),
      new Error("RangeError: Invalid time value"),
      new Error("Network request failed"),
    ];
    for (const e of realBugs) {
      expect(isChunkLoadError(e), e.message).toBe(false);
    }
  });

  it("survives being handed something that is not an Error at all", () => {
    for (const junk of [null, undefined, "a string", 42, {}]) {
      expect(() => isChunkLoadError(junk)).not.toThrow();
    }
  });

  it("retries once and reloads at most once, so it can never loop", () => {
    const lazyRoute = src("lib", "lazyRoute.ts");
    expect(lazyRoute).toContain("hasAlreadyReloadedForChunk()");
    expect(lazyRoute).toMatch(/if \(!hasAlreadyReloadedForChunk\(\) && claimReload\(\)\)/);
  });

  it("scopes the reload guard to the build, so a later deploy is not locked out", () => {
    expect(src("lib", "lazyRoute.ts")).toContain("`pulsepay_chunk_reload:${BUILD_ID}`");
  });

  it("refuses to reload when the guard cannot be persisted", () => {
    const lazyRoute = src("lib", "lazyRoute.ts");
    const claim = lazyRoute.slice(lazyRoute.indexOf("function claimReload"));
    expect(claim).toContain("return writeSession(");
  });

  it("reports the failure before reloading, since the reload discards the page", () => {
    const lazyRoute = src("lib", "lazyRoute.ts");
    const report = lazyRoute.indexOf("reportClientError(");
    const reload = lazyRoute.indexOf("window.location.reload()");
    expect(report).toBeGreaterThan(-1);
    expect(reload).toBeGreaterThan(report);
  });

  it("uses lazyRoute for every code-split screen, not React.lazy", () => {
    const app = src("CustomerApp.tsx");
    expect(app).not.toMatch(/=\s*lazy\(/);
    expect((app.match(/= lazyRoute\(/g) ?? []).length).toBeGreaterThan(30);
  });

  it("tells the customer their money is untouched, because that is the real worry", () => {
    const app = src("CustomerApp.tsx");
    expect(app).toContain("A new version of PulsePay is ready");
    expect(app).toContain("Your account and balance are unaffected.");
  });
});

describe("the error boundary is diagnosable", () => {
  it("reports the crash to the server, not only to the customer's console", () => {
    const app = src("CustomerApp.tsx");
    const didCatch = app.slice(app.indexOf("componentDidCatch"), app.indexOf("render() {"));
    expect(didCatch).toContain("reportClientError(");
    expect(didCatch).toContain("info.componentStack");
  });

  it("shows a reference the customer can quote", () => {
    const app = src("CustomerApp.tsx");
    expect(app).toContain('data-testid="text-error-ref"');
    const derived = app.slice(app.indexOf("getDerivedStateFromError"));
    expect(derived.slice(0, 400)).toContain("newErrorRef()");
  });

  it("mints a reference from characters that cannot be misread aloud", () => {
    for (let i = 0; i < 200; i++) {
      const ref = newErrorRef();
      expect(ref).toMatch(/^PP-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    }
  });

  it("caps how many reports one page load may send", () => {
    __resetClientErrorReporterForTests();
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true } as Response));
    vi.stubGlobal("fetch", fetchMock);

    for (let i = 0; i < 50; i++) {
      reportClientError({ kind: "render", error: new Error("boom") });
    }
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(5);

    vi.unstubAllGlobals();
    __resetClientErrorReporterForTests();
  });

  it("never throws out of the reporter, even with no fetch available", () => {
    __resetClientErrorReporterForTests();
    vi.stubGlobal("fetch", () => {
      throw new Error("fetch is blocked by an extension");
    });
    expect(() => reportClientError({ kind: "render", error: new Error("x") })).not.toThrow();
    vi.unstubAllGlobals();
    __resetClientErrorReporterForTests();
  });

  it("sends the path but never the query string", () => {
    const reporter = src("lib", "clientErrorReport.ts");
    expect(reporter).toContain("window.location.pathname");
    expect(reporter).not.toContain("window.location.href");
  });

  it("reports failures that happen outside render too", () => {
    const global = src("lib", "globalErrorReporting.ts");
    expect(global).toContain('addEventListener("unhandledrejection"');
    expect(global).toContain('addEventListener("error"');
    expect(src("main.tsx")).toContain("installGlobalErrorReporting()");
  });
});

describe("Web Storage cannot take the app down", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it("round-trips a value when storage works", () => {
    expect(writeLocal("k", "v")).toBe(true);
    expect(readLocal("k")).toBe("v");
    expect(writeSession("s", "1")).toBe(true);
    expect(readSession("s")).toBe("1");
  });

  it("returns null instead of throwing when the getter throws", () => {
    const throwing = {
      getItem() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
      setItem() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    };
    withGlobal("localStorage", throwing, () => {
      expect(readLocal("pulsepay-ui-theme")).toBeNull();
      expect(writeLocal("pulsepay-ui-theme", "dark")).toBe(false);
    });
  });

  it("returns null when storage is absent entirely", () => {
    withGlobal("localStorage", undefined, () => {
      expect(readLocal("anything")).toBeNull();
      expect(writeLocal("anything", "x")).toBe(false);
    });
  });

  it("does not throw when matchMedia is missing", () => {
    expect(() => prefersDarkScheme()).not.toThrow();
    expect(prefersDarkScheme()).toBe(false);
  });

  it("reads the theme through the safe helpers in both places it is read", () => {
    for (const file of [["components", "Layout.tsx"], ["hooks", "use-theme.tsx"]]) {
      const body = src(...file);
      expect(body, file.join("/")).toContain("@/lib/safeStorage");
      expect(body, file.join("/")).not.toMatch(/(?<!\w)localStorage\.(getItem|setItem)/);
      for (const m of body.matchAll(/window\.matchMedia\(/g)) {
        const before = body.slice(Math.max(0, m.index - 200), m.index);
        expect(before, `${file.join("/")} @ ${m.index}`).toMatch(
          /typeof window\.matchMedia !== "function"/,
        );
      }
    }
  });
});

describe("a bad timestamp costs one field, not the whole screen", () => {
  it("formats a valid date normally", () => {
    expect(formatDate("2026-08-31T17:44:33.000Z", "yyyy-MM-dd")).toBe("2026-08-31");
  });

  it("accepts a Date, an ISO string and an epoch number", () => {
    const epoch = Date.UTC(2026, 7, 31);
    expect(formatDate(new Date(epoch), "yyyy")).toBe("2026");
    expect(formatDate(epoch, "yyyy")).toBe("2026");
    expect(formatDate("2026-08-31T00:00:00.000Z", "yyyy")).toBe("2026");
  });

  it("returns the fallback for every value that used to throw", () => {
    expect(formatDate(null, "yyyy")).toBe("—");
    expect(formatDate(undefined, "yyyy")).toBe("—");
    expect(formatDate("", "yyyy")).toBe("—");
    expect(formatDate("not a date", "yyyy")).toBe("—");
    expect(formatDate("0000-00-00", "yyyy")).toBe("—");
    expect(formatDate(NaN, "yyyy")).toBe("—");
    expect(formatDate(new Date("nonsense"), "yyyy")).toBe("—");
  });

  it("never throws, for any input", () => {
    for (const v of [null, undefined, "", "x", NaN, Infinity, -Infinity, new Date("z")]) {
      expect(() => formatDate(v as any, "PPpp")).not.toThrow();
    }
  });

  it("no screen formats a server timestamp with a bare date-fns format() any more", () => {
    const files = [
      ["components", "Layout.tsx"],
      ["components", "UnifiedReceipt.tsx"],
      ["components", "admin", "ComplianceTabs.tsx"],
      ["components", "admin", "SupportCenter.tsx"],
      ["pages", "AddFunds.tsx"],
      ["pages", "Dashboard.tsx"],
      ["pages", "Support.tsx"],
      ["pages", "TicketDetail.tsx"],
      ["pages", "TransactionDetails.tsx"],
      ["pages", "Vault.tsx"],
      ["pages", "VirtualCards.tsx"],
      ["pages", "Admin.tsx"],
    ];
    for (const f of files) {
      expect(src(...f), f.join("/")).not.toContain("format(new Date(");
    }
  });

  it("guards the notification list against a response that is not an array", () => {
    const layout = src("components", "Layout.tsx");
    expect(layout).toContain("Array.isArray(data) ? data : []");
  });
});

describe("copy buttons tell the truth about whether they copied", () => {
  it("routes every copy through the guarded helper", () => {
    const files = [
      ["components", "ReferralCard.tsx"],
      ["components", "TransactionReceipt.tsx"],
      ["components", "UnifiedReceipt.tsx"],
      ["pages", "AddFunds.tsx"],
      ["pages", "Dashboard.tsx"],
      ["pages", "FundWallet.tsx"],
      ["pages", "TransactionDetails.tsx"],
      ["features", "onboarding", "AccountState.tsx"],
    ];
    for (const f of files) {
      const body = src(...f);
      expect(body, f.join("/")).not.toContain("navigator.clipboard.writeText");
      expect(body, f.join("/")).not.toContain("navigator.clipboard?.writeText");
      expect(body, f.join("/")).toContain("copyText(");
    }
  });

  it("never claims a copy that did not happen", () => {
    const account = src("features", "onboarding", "AccountState.tsx");
    const at = account.indexOf("copyText(accountNumber)");
    expect(at).toBeGreaterThan(-1);
    const handler = account.slice(at, at + 300);
    expect(handler).toContain(".then(");
    expect(handler).toContain("setCopied(true)");
    expect(handler.indexOf(".then(")).toBeLessThan(handler.indexOf("setCopied(true)"));
  });

  it("gives the customer their account number when the copy fails", () => {
    for (const f of [["pages", "Dashboard.tsx"], ["pages", "FundWallet.tsx"]]) {
      const body = src(...f);
      expect(body, f.join("/")).toMatch(/Could not copy automatically/);
    }
  });

  it("falls back to the legacy copy path before giving up", () => {
    const clipboard = src("lib", "clipboard.ts");
    expect(clipboard).toContain('document.execCommand("copy")');
    expect(clipboard.indexOf("navigator.clipboard?.writeText")).toBeLessThan(
      clipboard.indexOf("legacyCopy(text)"),
    );
  });
});

describe("the referral entry point describes the reward that actually exists", () => {
  it("no longer promises free transfers", () => {
    const nav = src("lib", "navigation.ts");
    const entry = nav.slice(nav.indexOf('href: "/rewards"'), nav.indexOf('href: "/rewards"') + 700);
    expect(entry).not.toMatch(/free transfers?"/);
    expect(entry).toContain("cash");
  });
});
