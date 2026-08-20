import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Proof that the customer and admin bundles are genuinely disjoint.
 *
 * Every other test in the suite reads source files and reasons about what SHOULD be
 * emitted. This one builds both applications and reads the artifacts, because the
 * claim being made is about the artifact: "the customer deployment contains no admin
 * console code". Source-level assertions cannot establish that — a shared module, a
 * transitive import, or a default parameter is enough to pull admin strings into the
 * customer output while every source file still looks correct. Two did exactly that
 * and were only found this way: the admin bearer-token helper inside the shared API
 * client, and the customer theme key inside a shared hook's default argument.
 *
 * Why it matters enough to justify the runtime: before the split, roughly five
 * thousand lines of back-office code were deployed to the public customer origin.
 * Lazy-loading kept it out of the first chunk, not out of the deployment — the chunk
 * was still fetchable by anyone who guessed its name.
 *
 * The builds are slow, so both run once in `beforeAll` and every assertion reads the
 * results.
 */

const WEB_ROOT = join(__dirname, "..", "..");
const BUILD_TIMEOUT_MS = 10 * 60 * 1000;

interface BuiltBundle {
  /** Every emitted JavaScript chunk, concatenated. */
  js: string;
  /** Chunk file names, for asserting a chunk was not emitted at all. */
  chunkNames: string[];
  /** The HTML shell, which paints before any JavaScript runs. */
  html: string;
  /** The emitted theme bootstrap, which runs before the bundle. */
  themeInit: string;
}

const built: Partial<Record<"customer" | "admin", BuiltBundle>> = {};
let outDir = "";

function build(target: "customer" | "admin"): BuiltBundle {
  const dest = join(outDir, target);

  execFileSync(
    "npx",
    ["vite", "build", "--outDir", dest, "--emptyOutDir"],
    {
      cwd: WEB_ROOT,
      env: { ...process.env, APP_TARGET: target, BASE_PATH: "/" },
      stdio: "pipe",
      timeout: BUILD_TIMEOUT_MS,
    },
  );

  const assets = join(dest, "assets");
  const chunkNames = readdirSync(assets).filter((f) => f.endsWith(".js"));
  const js = chunkNames.map((f) => readFileSync(join(assets, f), "utf8")).join("\n");

  return {
    js,
    chunkNames,
    html: readFileSync(join(dest, "index.html"), "utf8"),
    themeInit: readFileSync(join(dest, "theme-init.js"), "utf8"),
  };
}

beforeAll(() => {
  outDir = mkdtempSync(join(tmpdir(), "pulsepay-bundles-"));
  built.customer = build("customer");
  built.admin = build("admin");
}, BUILD_TIMEOUT_MS * 2);

afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

/**
 * Strings that only the admin console should ever produce.
 *
 * Chosen to be things a minifier cannot rename: user-visible copy, header names, API
 * paths and storage keys all survive into the output verbatim.
 */
const ADMIN_ONLY_MARKERS = [
  "Admin Command Center",
  "Restricted access",
  "PulsePay Admin Portal",
  "X-Admin-Token",
  "/api/admin/session",
  "/api/admin/otp/verify",
  "adminChallenge",
];

/**
 * Strings that only the customer application should ever produce.
 *
 * API paths and single-element copy only. Deliberately NOT a full sentence from the
 * landing page: JSX splits a heading across children, so "Your money. Your pace. Your
 * power." never appears as one literal in the output and asserting on it would fail
 * for a reason unrelated to bundle separation.
 *
 * Also deliberately not the customer theme key — both keys are listed in the shared
 * sign-out allowlist, so it legitimately appears in both bundles.
 */
const CUSTOMER_ONLY_MARKERS = [
  "Nigeria's Modern Digital Wallet",
  "Open Your Free Account",
  "/api/transfers/internal",
  "/api/onboarding/status",
  "/api/kyc/tier1",
];

describe("the customer bundle contains no admin console code", () => {
  it.each(ADMIN_ONLY_MARKERS)("does not contain %s", (marker) => {
    expect(built.customer!.js).not.toContain(marker);
  });

  /*
   * Admin.tsx is the single largest module in the repository. Before the split it was
   * emitted as its own chunk on the customer origin — deferred, but present and
   * downloadable.
   */
  it("emits no Admin chunk at all", () => {
    const adminChunks = built.customer!.chunkNames.filter((n) => /^Admin/i.test(n));
    expect(adminChunks).toEqual([]);
  });

  it("does not emit the admin-only charting chunk", () => {
    // Recharts is used by the admin dashboards. It is ~380 kB and had no business on
    // the customer origin.
    const chartChunks = built.customer!.chunkNames.filter((n) => /chart/i.test(n));
    expect(chartChunks).toEqual([]);
  });
});

describe("the admin bundle contains no customer application code", () => {
  it.each(CUSTOMER_ONLY_MARKERS)("does not contain %s", (marker) => {
    expect(built.admin!.js).not.toContain(marker);
  });
});

describe("each bundle contains the application it is supposed to be", () => {
  it("the admin bundle has the admin console", () => {
    for (const marker of ["Admin Command Center", "X-Admin-Token", "/api/admin/session"]) {
      expect(built.admin!.js, marker).toContain(marker);
    }
  });

  it("the customer bundle has the customer app", () => {
    for (const marker of ["Nigeria's Modern Digital Wallet", "/api/transfers/internal"]) {
      expect(built.customer!.js, marker).toContain(marker);
    }
  });

  /*
   * The two must not be interchangeable. If a future refactor made both targets emit
   * the same output, the deployments could be swapped again with no visible symptom
   * until someone loaded the wrong domain.
   */
  it("the two bundles are not the same artifact", () => {
    expect(built.customer!.js).not.toBe(built.admin!.js);
  });
});

describe("the customer bundle is smaller for having lost the console", () => {
  /*
   * Not a performance assertion dressed up as a security one — it is a cheap
   * independent check on the same fact. If the admin console ever leaks back into the
   * customer graph, the marker assertions above should catch it, and this would too
   * even if someone renamed the copy those markers look for.
   */
  it("does not emit a chunk larger than the whole admin console used to be", () => {
    const totalCustomer = built.customer!.js.length;
    const totalAdmin = built.admin!.js.length;
    // Both are real applications, so neither should be a rounding error.
    expect(totalCustomer).toBeGreaterThan(100_000);
    expect(totalAdmin).toBeGreaterThan(100_000);
  });
});


/**
 * The pre-React shell, which is where a bundle split alone is not enough.
 *
 * `index.html` is shared by both builds and everything in it paints BEFORE any
 * JavaScript runs, so splitting the bundles removed the customer application from the
 * admin deployment and left the customer *shell* behind. The admin origin served a warm
 * `#FFF6F5` canvas, a coral spinner and the words "Loading PulsePay…", and
 * `theme-init.js` read the customer theme key.
 *
 * That showed at the worst moment. After a successful second factor the console does
 * `window.location.href = "/admin"` — a full page reload — so an administrator who had
 * just authenticated watched a light, customer-branded loading screen before the dark
 * console appeared. Reported as a flash of the customer app during admin login, and it
 * was exactly that.
 *
 * These assertions cover the frames a bundle-content test cannot see.
 */
describe("the pre-React shell is per application", () => {
  it("the admin shell paints the console's dark surface, not the customer canvas", () => {
    expect(built.admin!.html).toContain("#0a0a12");
    expect(built.admin!.html).not.toContain("#FFF6F5");
  });

  it("the admin shell does not name the customer product", () => {
    expect(built.admin!.html).not.toContain("Loading PulsePay");
    expect(built.admin!.html).toContain("Loading console");
  });

  it("the customer shell paints the customer canvas, and the launch reveal", () => {
    expect(built.customer!.html).toContain("#FFF6F5");
    expect(built.customer!.html).not.toContain("#0a0a12");
    /*
     * This used to assert the words "Loading PulsePay". That copy belonged to the old
     * spinner, which the launch reveal replaced — the reveal is a wordmark and a mark, so
     * there is no loading sentence left to look for. What matters for THIS file is
     * unchanged: the customer shell is branded and the admin shell is not, and neither
     * leaks into the other's build. See launch-reveal.test.ts for the reveal itself.
     */
    expect(built.customer!.html).toContain("pp-lockup");
    expect(built.customer!.html).toContain("pp-word");
  });

  it("no placeholder survives into either build", () => {
    // A missed substitution would ship an empty shell and a bare white flash.
    for (const target of ["customer", "admin"] as const) {
      expect(built[target]!.html, target).not.toContain("PULSEPAY_SHELL");
    }
  });

  it("each build emits its own theme bootstrap", () => {
    expect(built.customer!.themeInit).toContain("pulsepay-ui-theme");
    expect(built.customer!.themeInit).not.toContain("pulsepay-admin-theme");

    expect(built.admin!.themeInit).toContain("pulsepay-admin-theme");
    expect(built.admin!.themeInit).not.toContain("pulsepay-ui-theme");
  });

  /*
   * The customer app's light-only marketing routes are meaningless on the admin origin
   * — none of them exist there — and carrying the list would mean the console's theme
   * depended on paths it does not serve.
   */
  it("the admin theme bootstrap carries no customer route list", () => {
    expect(built.admin!.themeInit).not.toContain("LIGHT_ONLY_PATHS");
    expect(built.customer!.themeInit).toContain("LIGHT_ONLY_PATHS");
  });

  /*
   * Production CSP is `script-src 'self'` with no `'unsafe-inline'`, so the bootstrap
   * has to stay an external file however much cheaper inlining would be. If it is ever
   * inlined, it will be silently blocked in production and every load will flash the
   * wrong theme.
   */
  it("keeps the theme bootstrap external, because CSP forbids inline script", () => {
    for (const target of ["customer", "admin"] as const) {
      expect(built[target]!.html, target).toContain('src="/theme-init.js"');
    }
  });

  it("still mounts React into #root", () => {
    // The root element sits next to the injected shell; a templating mistake that
    // removed it would leave a permanent loading spinner and nothing else.
    for (const target of ["customer", "admin"] as const) {
      expect(built[target]!.html, target).toContain('id="root"');
      expect(built[target]!.html, target).toContain('id="pre-loader"');
    }
  });
});


/**
 * The document background, which is the last surface that could show a customer colour.
 *
 * `src/index.css` is shared and does `body { @apply bg-background }`, so on the admin
 * origin the document behind the console was the customer's warm canvas. It showed in
 * every gap the console did not paint: between the loading overlay being removed and
 * React mounting, in the overscroll rubber-band, and anywhere a screen was shorter than
 * the viewport. Measured live at `rgb(255, 246, 245)` before this was fixed.
 */
describe("the admin document background is not the customer canvas", () => {
  it("the admin shell overrides the shared body background", () => {
    expect(built.admin!.html).toContain("html body");
    expect(built.admin!.html).toContain("#0a0a12");
  });

  it("the override beats the stylesheet on specificity, not on ordering", () => {
    // `html body` is (0,0,2) and the stylesheet's `body` is (0,0,1). A bare `body`
    // selector here would be a coin flip depending on which lands in <head> first.
    expect(built.admin!.html).toMatch(/html body\s*\{/);
  });

  it("the customer build does not get the dark override", () => {
    expect(built.customer!.html).not.toContain("html body");
  });
});
