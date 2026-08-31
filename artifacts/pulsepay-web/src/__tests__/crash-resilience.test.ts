/**
 * src/__tests__/crash-resilience.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * The "Something went wrong" screen: why customers were seeing it, and why they
 * should not any more.
 *
 * ## What was actually wrong
 *
 * Customers reported a full-screen error and there was no way to find out what it was. The
 * error boundary called `console.error` and nothing else, so every crash was reported to a
 * console on the customer's own machine — i.e. to nobody. The captured error was never shown,
 * never sent, and never correlated with a build.
 *
 * Four separate faults were found by reading the code that renders on every route. All four
 * produce the same indistinguishable grey screen, which is precisely why guessing between
 * them was hopeless and why the reporting had to be built first:
 *
 *   1. **Stale route chunks.** Every screen is a dynamic import and every deploy renames the
 *      hashed chunk files. A customer holding a tab open across a deploy 404s on the next
 *      screen they open. This gets *more* likely the more often we ship, and it hits the most
 *      engaged customers, because they are the ones who leave the app open.
 *
 *   2. **Web Storage that throws.** `localStorage` was read unguarded inside two `useState`
 *      initialisers — one in `Layout`, one in `ThemeProvider`, which wraps the entire app
 *      including sign-in. Storage *throws* rather than returning null in Safari private
 *      windows, Safari with Lockdown Mode, and any browser set to block site data. A saved
 *      colour preference was therefore a hard dependency of the app rendering at all.
 *
 *   3. **`format(new Date(x))` on API data.** `date-fns` throws `RangeError` on an
 *      unreadable date, and `new Date` yields an Invalid Date — not an exception — for null,
 *      for empty strings, and for the `"YYYY-MM-DD HH:mm:ss"` shape Postgres emits, which
 *      Safari rejects and Chrome accepts. 45 call sites did this on server-supplied values.
 *      One bad timestamp in one row took out the whole screen.
 *
 *   4. **A non-array notifications response.** `data: notifs = []` only covers `undefined`;
 *      once a body arrived, four call sites called `.length` and `.forEach` on whatever it
 *      parsed to.
 */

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

/**
 * Strip comments, keeping string and template literals intact.
 *
 * ## Why every source assertion below goes through this
 *
 * The first draft of this suite asserted things like `expect(reporter).not.toContain(
 * "window.location.href")` against the raw file. Those assertions failed — not because the
 * code was wrong, but because the *comment explaining why we do not use `location.href`*
 * contains the string. Several others passed for the mirror-image reason: they matched an
 * identifier inside the prose describing the fix rather than the fix itself.
 *
 * The passing case is the dangerous one. A test that reads a comment is green, names the
 * right thing, and would not notice the exact regression it exists to prevent — deleting the
 * code while leaving the comment behind keeps it passing. Since this file's whole method is
 * to assert on source text, comments have to be removed first or the method does not work.
 */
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

/** Source with the commentary removed — see stripComments. */
const src = (...p: string[]) =>
  stripComments(readFileSync(join(__dirname, "..", ...p), "utf8"));

/**
 * Swap a global for the duration of one test.
 *
 * `vi.stubGlobal` cannot be used for the storage objects: `vitest.setup.ts` installs them
 * with `Object.defineProperty(..., { writable: true })` and no `configurable: true`, so
 * redefining throws `TypeError: Cannot redefine property`. Plain assignment is permitted by
 * `writable: true`, so that is what this does.
 */
function withGlobal<T>(name: string, value: unknown, body: () => T): T {
  const original = (globalThis as any)[name];
  (globalThis as any)[name] = value;
  try {
    return body();
  } finally {
    (globalThis as any)[name] = original;
  }
}

// ── 1. Stale chunks ──────────────────────────────────────────────────────────

describe("a stale build is recognised rather than reported as a crash", () => {
  it("recognises the failed-dynamic-import message from every major engine", () => {
    /*
     * There is no standard error type for a failed dynamic import, so this is matched on
     * message text — and each engine words it differently. A miss here means a customer sees
     * "Something went wrong" for a problem a reload fixes, which is both unhelpful and
     * untrue.
     */
    const messages = [
      // Chromium
      "TypeError: Failed to fetch dynamically imported module: https://pulsepay.com.ng/assets/Services-a1b2.js",
      // Firefox
      "TypeError: error loading dynamically imported module",
      // Safari
      "TypeError: Importing a module script failed.",
      // Vite's CSS preload helper
      "Unable to preload CSS for /assets/Services-a1b2.css",
      // Webpack-era wording, still emitted by some proxies/CDNs
      "ChunkLoadError: Loading chunk 42 failed.",
      // A server that answered the chunk request with the SPA's index.html
      "TypeError: 'text/html' is not a valid JavaScript MIME type",
    ];
    for (const m of messages) {
      expect(isChunkLoadError(new Error(m)), m).toBe(true);
    }
  });

  it("does not mistake an ordinary application error for a stale build", () => {
    /*
     * The consequence of a false positive is a pointless reload that loses whatever the
     * customer had typed, and — worse — a genuine bug presented as "a new version is ready",
     * which would hide it from us permanently.
     */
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
    // `unhandledrejection` hands over `event.reason`, which can be any value.
    for (const junk of [null, undefined, "a string", 42, {}]) {
      expect(() => isChunkLoadError(junk)).not.toThrow();
    }
  });

  it("retries once and reloads at most once, so it can never loop", () => {
    /*
     * The reload guard is the difference between a fix and a disaster. An unguarded reload on
     * chunk failure gives a customer whose chunk is genuinely missing an infinite refresh
     * loop they cannot escape — strictly worse than the error screen it replaced.
     */
    const lazyRoute = src("lib", "lazyRoute.ts");
    expect(lazyRoute).toContain("hasAlreadyReloadedForChunk()");
    expect(lazyRoute).toMatch(/if \(!hasAlreadyReloadedForChunk\(\) && claimReload\(\)\)/);
  });

  it("scopes the reload guard to the build, so a later deploy is not locked out", () => {
    /*
     * The flag is written by the build that failed. Keying it to the build id means the NEW
     * build starts with a clear guard and may take its own single reload. One global flag
     * would mean the first stale chunk in a session permanently disabled recovery for the
     * rest of it, across every subsequent deploy.
     */
    expect(src("lib", "lazyRoute.ts")).toContain("`pulsepay_chunk_reload:${BUILD_ID}`");
  });

  it("refuses to reload when the guard cannot be persisted", () => {
    /*
     * If session storage is unavailable the guard cannot be remembered, so reloading would
     * loop forever. `claimReload` returns the result of the write for exactly this reason.
     */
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
    /*
     * A single screen left on bare `React.lazy` is a single screen that still shows the crash
     * screen after a deploy — and it would be whichever screen someone forgot, not a screen
     * chosen for being unimportant.
     */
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

// ── 2. The error boundary ────────────────────────────────────────────────────

describe("the error boundary is diagnosable", () => {
  it("reports the crash to the server, not only to the customer's console", () => {
    const app = src("CustomerApp.tsx");
    const didCatch = app.slice(app.indexOf("componentDidCatch"), app.indexOf("render() {"));
    expect(didCatch).toContain("reportClientError(");
    expect(didCatch).toContain("info.componentStack");
  });

  it("shows a reference the customer can quote", () => {
    /*
     * Without this, a support conversation begins with "it said something went wrong", which
     * is not a reportable fault. The code is minted in `getDerivedStateFromError` so that the
     * code on screen is the same one attached to the report.
     */
    const app = src("CustomerApp.tsx");
    expect(app).toContain('data-testid="text-error-ref"');
    const derived = app.slice(app.indexOf("getDerivedStateFromError"));
    expect(derived.slice(0, 400)).toContain("newErrorRef()");
  });

  it("mints a reference from characters that cannot be misread aloud", () => {
    /*
     * The reference exists to be read off a screen into a chat window or down a phone line,
     * so the confusable characters are excluded by construction. `0`/`O` and `1`/`I`/`L` are
     * the pairs that generate wrong support lookups.
     */
    for (let i = 0; i < 200; i++) {
      const ref = newErrorRef();
      expect(ref).toMatch(/^PP-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    }
  });

  it("caps how many reports one page load may send", () => {
    /*
     * A crash often repeats — throw, remount, throw — and an unhandled-rejection listener can
     * fire in a tight loop. Without a cap the reporter becomes the incident: it spends the
     * customer's bandwidth and trips the server's rate limit, which then discards the reports
     * that would have been useful.
     */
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
    /*
     * This code runs at the moment the app is already failing. A reporter that can throw
     * turns one crash into two, and the second one has no boundary left above it.
     */
    __resetClientErrorReporterForTests();
    vi.stubGlobal("fetch", () => {
      throw new Error("fetch is blocked by an extension");
    });
    expect(() => reportClientError({ kind: "render", error: new Error("x") })).not.toThrow();
    vi.unstubAllGlobals();
    __resetClientErrorReporterForTests();
  });

  it("sends the path but never the query string", () => {
    /*
     * A full URL on this product can carry a transaction reference or a one-time token. The
     * server scrubs those anyway, but the client should not be sending them in the first
     * place — the route identifies the screen and the rest is not ours to transmit.
     */
    const reporter = src("lib", "clientErrorReport.ts");
    expect(reporter).toContain("window.location.pathname");
    expect(reporter).not.toContain("window.location.href");
  });

  it("reports failures that happen outside render too", () => {
    /*
     * A boundary only sees render, lifecycle and constructor throws. A throw in a click
     * handler or an unhandled rejection shows the customer *nothing at all*, which is worse
     * for diagnosis than a crash screen: there is no symptom to report.
     */
    const global = src("lib", "globalErrorReporting.ts");
    expect(global).toContain('addEventListener("unhandledrejection"');
    expect(global).toContain('addEventListener("error"');
    expect(src("main.tsx")).toContain("installGlobalErrorReporting()");
  });
});

// ── 3. Storage that throws ───────────────────────────────────────────────────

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
    /*
     * This is the Safari behaviour being defended against: the *access* raises SecurityError,
     * it does not return null. A test that only passed `undefined` storage would miss it.
     */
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
    // Absent in embedded webviews, and in this test environment.
    expect(() => prefersDarkScheme()).not.toThrow();
    expect(prefersDarkScheme()).toBe(false);
  });

  it("reads the theme through the safe helpers in both places it is read", () => {
    /*
     * Two separate initialisers had the same bug. `ThemeProvider` is the more serious of the
     * two because it wraps the public site and the sign-in form, so an affected customer
     * could not even reach a login screen.
     */
    for (const file of [["components", "Layout.tsx"], ["hooks", "use-theme.tsx"]]) {
      const body = src(...file);
      expect(body, file.join("/")).toContain("@/lib/safeStorage");
      expect(body, file.join("/")).not.toMatch(/(?<!\w)localStorage\.(getItem|setItem)/);
      /*
       * Any surviving `matchMedia` call must be behind a `typeof` check. `use-theme.tsx` has a
       * second one inside an effect that follows the OS while "system" is selected — the first
       * pass missed it, and this assertion is what caught it.
       */
      for (const m of body.matchAll(/window\.matchMedia\(/g)) {
        const before = body.slice(Math.max(0, m.index - 200), m.index);
        expect(before, `${file.join("/")} @ ${m.index}`).toMatch(
          /typeof window\.matchMedia !== "function"/,
        );
      }
    }
  });
});

// ── 4. Dates and array assumptions ───────────────────────────────────────────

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
    /*
     * Each of these reached `format()` at one or more of the 45 rewritten call sites, and each
     * threw `RangeError: Invalid time value` during render.
     */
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
    /*
     * The point of the sweep. A single surviving `format(new Date(row.field))` is a single
     * screen that still dies on one malformed row, and it would be whichever file was missed
     * rather than one chosen for being safe.
     */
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
    /*
     * `= []` only applies while `data` is undefined. After a response arrives, four call
     * sites in `Layout` call `.length`/`.forEach` on the parsed body — so an error envelope
     * served with a 200, or anything a captive portal injects, threw inside the shell that
     * wraps every signed-in screen.
     */
    const layout = src("components", "Layout.tsx");
    expect(layout).toContain("Array.isArray(data) ? data : []");
  });
});

// ── 5. Clipboard ─────────────────────────────────────────────────────────────

describe("copy buttons tell the truth about whether they copied", () => {
  it("routes every copy through the guarded helper", () => {
    /*
     * `navigator.clipboard` is undefined outside a secure context, so
     * `navigator.clipboard.writeText(x)` throws synchronously out of the click handler and no
     * `.catch()` can help. Several sites also had no `.catch()` at all.
     */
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
    /*
     * The onboarding account chip showed its success tick unconditionally, because the
     * optional chain quietly evaluated to undefined and `setCopied(true)` ran regardless. The
     * customer then pasted whatever was in the clipboard before.
     */
    const account = src("features", "onboarding", "AccountState.tsx");
    const at = account.indexOf("copyText(accountNumber)");
    expect(at).toBeGreaterThan(-1);
    const handler = account.slice(at, at + 300);
    expect(handler).toContain(".then(");
    expect(handler).toContain("setCopied(true)");
    // The tick must be INSIDE the success continuation, not beside the call.
    expect(handler.indexOf(".then(")).toBeLessThan(handler.indexOf("setCopied(true)"));
  });

  it("gives the customer their account number when the copy fails", () => {
    /*
     * This is the button pressed in order to be able to send money in. Failing silently makes
     * funding impossible with no explanation, so the number goes in the toast instead.
     */
    for (const f of [["pages", "Dashboard.tsx"], ["pages", "FundWallet.tsx"]]) {
      const body = src(...f);
      expect(body, f.join("/")).toMatch(/Could not copy automatically/);
    }
  });

  it("falls back to the legacy copy path before giving up", () => {
    const clipboard = src("lib", "clipboard.ts");
    expect(clipboard).toContain('document.execCommand("copy")');
    // The modern API is tried first.
    expect(clipboard.indexOf("navigator.clipboard?.writeText")).toBeLessThan(
      clipboard.indexOf("legacyCopy(text)"),
    );
  });
});

// ── 6. Referral copy ─────────────────────────────────────────────────────────

describe("the referral entry point describes the reward that actually exists", () => {
  it("no longer promises free transfers", () => {
    /*
     * The nav description still read "Share your code and earn free transfers" — the scheme
     * this replaced, which minted `freeTransferTokens`. Referrals have paid cash to both
     * sides since the rewrite, so a customer following that link found a naira amount and
     * wondered which was true.
     */
    const nav = src("lib", "navigation.ts");
    const entry = nav.slice(nav.indexOf('href: "/rewards"'), nav.indexOf('href: "/rewards"') + 700);
    expect(entry).not.toMatch(/free transfers?"/);
    expect(entry).toContain("cash");
  });
});
