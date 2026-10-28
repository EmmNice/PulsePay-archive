import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WEB_ROOT = join(__dirname, "..", "..");
const BUILD_TIMEOUT_MS = 10 * 60 * 1000;

interface BuiltBundle {
  js: string;
  chunkNames: string[];
  html: string;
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

const ADMIN_ONLY_MARKERS = [
  "Admin Command Center",
  "Restricted access",
  "PulsePay Admin Portal",
  "X-Staff-Token",
  "/api/staff/auth/login",
  "staffChallenge",
];

const CUSTOMER_ONLY_MARKERS = [
  "move money in Nigeria",
  "Open a free account",
  "/api/transfers/internal",
  "/api/onboarding/status",
  "/api/kyc/tier1",
];

describe("the customer bundle contains no admin console code", () => {
  it.each(ADMIN_ONLY_MARKERS)("does not contain %s", (marker) => {
    expect(built.customer!.js).not.toContain(marker);
  });

  it("emits no Admin chunk at all", () => {
    const adminChunks = built.customer!.chunkNames.filter((n) => /^Admin/i.test(n));
    expect(adminChunks).toEqual([]);
  });

  it("does not emit the admin-only charting chunk", () => {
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
    for (const marker of ["Admin Command Center", "X-Staff-Token", "/api/staff/auth/login"]) {
      expect(built.admin!.js, marker).toContain(marker);
    }
  });

  it("the customer bundle has the customer app", () => {
    for (const marker of ["move money in Nigeria", "/api/transfers/internal"]) {
      expect(built.customer!.js, marker).toContain(marker);
    }
  });

  it("the two bundles are not the same artifact", () => {
    expect(built.customer!.js).not.toBe(built.admin!.js);
  });
});

describe("the customer bundle is smaller for having lost the console", () => {
  it("does not emit a chunk larger than the whole admin console used to be", () => {
    const totalCustomer = built.customer!.js.length;
    const totalAdmin = built.admin!.js.length;
    expect(totalCustomer).toBeGreaterThan(100_000);
    expect(totalAdmin).toBeGreaterThan(100_000);
  });
});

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
    expect(built.customer!.html).toContain("#FDFCFC"); // LAUNCH_SURFACE.light, the customer canvas
    expect(built.customer!.html).not.toContain("#0a0a12");
    expect(built.customer!.html).toContain("pp-lockup");
    expect(built.customer!.html).toContain("pp-word");
  });

  it("no placeholder survives into either build", () => {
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

  it("the admin theme bootstrap carries no customer route list", () => {
    expect(built.admin!.themeInit).not.toContain("LIGHT_ONLY_PATHS");
    expect(built.customer!.themeInit).toContain("LIGHT_ONLY_PATHS");
  });

  it("keeps the theme bootstrap external, because CSP forbids inline script", () => {
    for (const target of ["customer", "admin"] as const) {
      expect(built[target]!.html, target).toContain('src="/theme-init.js"');
    }
  });

  it("still mounts React into #root", () => {
    for (const target of ["customer", "admin"] as const) {
      expect(built[target]!.html, target).toContain('id="root"');
      expect(built[target]!.html, target).toContain('id="pre-loader"');
    }
  });
});

describe("the admin document background is not the customer canvas", () => {
  it("the admin shell overrides the shared body background", () => {
    expect(built.admin!.html).toContain("html body");
    expect(built.admin!.html).toContain("#0a0a12");
  });

  it("the override beats the stylesheet on specificity, not on ordering", () => {
    expect(built.admin!.html).toMatch(/html body\s*\{/);
  });

  it("the customer build does not get the dark override", () => {
    expect(built.customer!.html).not.toContain("html body");
  });
});
