import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const ORIGINAL = { ...process.env };

async function loadModule(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return import("../billers/brandLogo");
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  process.env = { ...ORIGINAL };
  vi.resetModules();
});

describe("normalising a domain", () => {
  it("accepts what an operator would actually type", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    for (const input of [
      "mtn.ng",
      "MTN.ng",
      "www.mtn.ng",
      "https://mtn.ng",
      "https://www.mtn.ng/",
      "http://www.MTN.ng/personal/home",
      "  mtn.ng  ",
      "mtn.ng:443",
      "https://mtn.ng?utm_source=x",
    ]) {
      expect(m.normaliseDomain(input)).toBe("mtn.ng");
    }
  });

  it("preserves multi-label domains rather than truncating them", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(m.normaliseDomain("airtel.com.ng")).toBe("airtel.com.ng");
    expect(m.normaliseDomain("www.startimes.com.ng")).toBe("startimes.com.ng");
  });

  it("returns null for anything unresolvable", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    for (const bad of ["", "   ", "not a domain", "localhost", "mtn", "http://", null, undefined]) {
      expect(m.normaliseDomain(bad as any)).toBeNull();
    }
  });
});

describe("building the URL", () => {
  it("includes the client id, without which nothing resolves", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    const url = m.buildLogoUrl("mtn.ng")!;
    expect(url).toContain("?c=abc123");
  });

  it("asks for PNG, never SVG or WebP", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    const url = m.buildLogoUrl("mtn.ng")!;
    expect(url).toContain(".png");
    expect(url).not.toContain(".svg");
  });

  it("asks for the square icon, not a wordmark", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(m.buildLogoUrl("mtn.ng")).toContain("type/icon");
  });

  it("carries the requested size and fallback", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    const url = m.buildLogoUrl("mtn.ng")!;
    expect(url).toContain("/w/400/h/400");
    expect(url).toContain("fallback/lettermark");
  });

  it("honours BRANDFETCH_FALLBACK=404 for callers who want our own tile instead", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123", BRANDFETCH_FALLBACK: "404" });
    expect(m.buildLogoUrl("mtn.ng")).toContain("fallback/404");
  });

  it("is deterministic, because the result is persisted", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(m.buildLogoUrl("mtn.ng")).toBe(m.buildLogoUrl("https://www.mtn.ng/"));
  });

  it("builds nothing when unconfigured", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: undefined });
    expect(m.brandfetchEnabled).toBe(false);
    expect(m.buildLogoUrl("mtn.ng")).toBeNull();
  });

  it("builds nothing for an unusable domain", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    for (const bad of [null, "", "not a domain", "localhost"]) {
      expect(m.buildLogoUrl(bad as any)).toBeNull();
    }
  });

  it("escapes the domain and the client id", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "a b&c=d" });
    const url = m.buildLogoUrl("mtn.ng")!;
    expect(url).not.toContain("a b&c=d");
    expect(url).toContain(encodeURIComponent("a b&c=d"));
  });
});

describe("deciding when to re-resolve", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    domain: "mtn.ng",
    logoUrl: "https://cdn.brandfetch.io/x.png?c=abc",
    logoUrlDark: "https://cdn.brandfetch.io/x-dark.png?c=abc",
    logoCheckedAt: new Date(),
    logoOk: true,
    ...over,
  });

  it("resolves a brand that has never been attempted", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(m.shouldResolveLogo(row({ logoCheckedAt: null, logoUrl: null, logoOk: null }) as any)).toBe(true);
  });

  it("does not re-resolve a fresh success", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(m.shouldResolveLogo(row() as any)).toBe(false);
  });

  it("retries a miss sooner than it re-checks a success", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    expect(m.shouldResolveLogo(row({ logoCheckedAt: twoDaysAgo, logoOk: false }) as any)).toBe(true);
    expect(m.shouldResolveLogo(row({ logoCheckedAt: twoDaysAgo, logoOk: true }) as any)).toBe(false);

    const twoMonthsAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    expect(m.shouldResolveLogo(row({ logoCheckedAt: twoMonthsAgo, logoOk: true }) as any)).toBe(true);
  });

  it("never resolves without a domain or a client id", async () => {
    const configured = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(configured.shouldResolveLogo(row({ domain: null }) as any)).toBe(false);

    const unconfigured = await loadModule({ BRANDFETCH_CLIENT_ID: undefined });
    expect(unconfigured.shouldResolveLogo(row({ logoCheckedAt: null }) as any)).toBe(false);
  });
});

describe("the secret and the public identifier are kept separate", () => {
  it("never puts the API key in a URL", async () => {
    const m = await loadModule({
      BRANDFETCH_CLIENT_ID: "public-client-id",
      BRANDFETCH_API_KEY: "secret-api-key-value",
    });
    const url = m.buildLogoUrl("mtn.ng")!;
    expect(url).toContain("public-client-id");
    expect(url).not.toContain("secret-api-key-value");
  });

  it("reports the two halves independently", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc", BRANDFETCH_API_KEY: undefined });
    expect(m.brandfetchEnabled).toBe(true);
    expect(m.brandApiConfigured).toBe(false);
  });
});

describe("theme variants", () => {
  it("adds the theme segment only when asked", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(m.buildLogoUrl("mtn.ng", "dark")).toContain("/theme/dark/");
    expect(m.buildLogoUrl("mtn.ng", "light")).toContain("/theme/light/");
    expect(m.buildLogoUrl("mtn.ng")).not.toContain("/theme/");
  });

  it("keeps the PNG pin on every variant", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    for (const theme of [undefined, "dark", "light"] as const) {
      expect(m.buildLogoUrl("mtn.ng", theme)).toContain("type/icon.png");
    }
  });
});

describe("there is no server-side probe, deliberately", () => {
  it("does not export one", async () => {
    const m: any = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(m.probeLogo).toBeUndefined();
  });
});

describe("operator-supplied URLs", () => {
  it("accepts only absolute https", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(m.isRenderableLogoUrl("https://example.com/logo.png")).toBe(true);
    for (const bad of [
      "http://example.com/logo.png",
      "//example.com/logo.png",
      "example.com/logo.png",
      "data:image/png;base64,AAAA",
      "javascript:alert(1)",
      "",
      "   ",
      null,
      undefined,
    ]) {
      expect(m.isRenderableLogoUrl(bad as any)).toBe(false);
    }
  });
});

describe("a row missing any expected URL is stale", () => {
  it("re-resolves when the dark variant is absent, however fresh the row is", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(
      m.shouldResolveLogo({
        domain: "mtn.ng",
        logoUrl: "https://cdn.brandfetch.io/x.png?c=abc",
        logoUrlDark: null,
        logoCheckedAt: new Date(),
        logoOk: null,
      } as any),
    ).toBe(true);
  });

  it("leaves a complete, fresh row alone", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(
      m.shouldResolveLogo({
        domain: "mtn.ng",
        logoUrl: "https://cdn.brandfetch.io/x.png?c=abc",
        logoUrlDark: "https://cdn.brandfetch.io/x-dark.png?c=abc",
        logoCheckedAt: new Date(),
        logoOk: null,
      } as any),
    ).toBe(false);
  });
});

describe("the logo_ok semantic change is migrated, not just redefined", () => {
  it("resets the values the removed probe wrote", async () => {
    const { billerBrandCommands } = await import("../migrate_biller_brands");
    const ddl = billerBrandCommands().join("\n");

    const reset = billerBrandCommands().find((s) => /SET logo_ok/i.test(s));
    expect(reset).toBeTruthy();
    expect(reset).toMatch(/SET logo_ok = NULL/i);

    expect(reset).toMatch(/logo_ok IS TRUE/i);
    expect(reset).toMatch(/logo_url_dark IS NULL/i);
    expect(reset).toMatch(/cdn\.brandfetch\.io/);

    expect(ddl.indexOf("ADD COLUMN IF NOT EXISTS logo_url_dark")).toBeLessThan(
      ddl.indexOf("SET logo_ok = NULL"),
    );
  });

  it("re-seeding never overwrites an operator's corrections", async () => {
    const { billerBrandCommands } = await import("../migrate_biller_brands");
    const ddl = billerBrandCommands().join("\n");
    expect(ddl).toMatch(/CREATE TABLE IF NOT EXISTS biller_brands/i);
    for (const stmt of billerBrandCommands()) {
      expect(stmt).toMatch(/IF NOT EXISTS|UPDATE biller_brands/i);
    }
  });
});
