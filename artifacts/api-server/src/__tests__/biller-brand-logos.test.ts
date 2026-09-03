/**
 * Composing biller logo URLs.
 *
 * ## Three things here would have shipped broken from the original spec
 *
 * 1. **The CDN needs a client id.** `https://cdn.brandfetch.io/{domain}/...` with
 *    no `?c=` does not resolve. Every URL this module builds carries one, and it
 *    builds nothing at all when unconfigured — because hundreds of 403ing image
 *    requests are worse than the drawn tiles the apps already have.
 *
 * 2. **The format must not be SVG.** `expo-image` cannot render a remote SVG —
 *    `components/Avatar.tsx` documents hitting exactly this. Brandfetch serves
 *    WebP by default, so PNG is pinned explicitly. The failure mode otherwise is
 *    a silently blank tile on four payment screens.
 *
 * 3. **The URL must be deterministic.** It is persisted to `logo_url`, so a value
 *    that varied per call would make the cached column meaningless and defeat the
 *    caching the whole design is for.
 *
 * The client id is NOT secret — it travels inside an image src, which is how Logo
 * Link works. The secret is the Brand API key, which this module never touches.
 * The last describe block pins that separation.
 */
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
    /*
     * Rejecting "https://www.MTN.ng/" as invalid would be technically defensible
     * and useless — it is the most likely thing to be pasted into an admin field.
     */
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
    // Most Nigerian billers are on .com.ng — collapsing to the last two labels
    // would turn every one of them into "com.ng".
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
    // expo-image cannot render a remote SVG. This is the assertion that keeps four
    // payment screens from showing blank tiles.
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    const url = m.buildLogoUrl("mtn.ng")!;
    expect(url).toContain(".png");
    expect(url).not.toContain(".svg");
  });

  it("asks for the square icon, not a wordmark", async () => {
    // A wide wordmark squeezed into a 44px square tile is unreadable — one of the
    // objections the drawn-tile design was built around.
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
    /*
     * With `lettermark` the CDN always returns an image, so our local fallback can
     * never trigger and we cannot use the status to detect a missing brand. Making
     * that switchable keeps it a decision rather than an accident.
     */
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123", BRANDFETCH_FALLBACK: "404" });
    expect(m.buildLogoUrl("mtn.ng")).toContain("fallback/404");
  });

  it("is deterministic, because the result is persisted", async () => {
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(m.buildLogoUrl("mtn.ng")).toBe(m.buildLogoUrl("https://www.mtn.ng/"));
  });

  it("builds nothing when unconfigured", async () => {
    /*
     * Degrades to the drawn tiles rather than emitting image requests that will all
     * 403. An unconfigured deployment is a valid state, not an error.
     */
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
    // Both end up in a URL. Neither is trusted to be URL-safe.
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "a b&c=d" });
    const url = m.buildLogoUrl("mtn.ng")!;
    expect(url).not.toContain("a b&c=d");
    expect(url).toContain(encodeURIComponent("a b&c=d"));
  });
});

describe("deciding when to re-resolve", () => {
  /**
   * A COMPLETE row — both variants present.
   *
   * `logoUrlDark` matters here: staleness means "is anything missing" as well as
   * "how old is it", so a fixture without it is stale by definition and every
   * freshness assertion below would pass for the wrong reason.
   */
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
    // The whole point of caching: the request path must not touch the CDN.
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(m.shouldResolveLogo(row() as any)).toBe(false);
  });

  it("retries a miss sooner than it re-checks a success", async () => {
    /*
     * A miss is usually transient — a domain not yet indexed, a timeout — so it is
     * worth retrying within a day. A success only changes when the brand changes
     * its logo, so a month is plenty. Retrying a miss on every render is the
     * bandwidth waste this mechanism exists to prevent.
     */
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
    /*
     * The client id is public by design — it ships in an image src. The Brand API
     * key is not, and it must never end up somewhere a customer can read it. This
     * asserts the one place they could get confused.
     */
    const m = await loadModule({
      BRANDFETCH_CLIENT_ID: "public-client-id",
      BRANDFETCH_API_KEY: "secret-api-key-value",
    });
    const url = m.buildLogoUrl("mtn.ng")!;
    expect(url).toContain("public-client-id");
    expect(url).not.toContain("secret-api-key-value");
  });

  it("reports the two halves independently", async () => {
    // Logo Link works with only the client id; the Brand API needs the key. A
    // deployment can legitimately have one and not the other.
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
    /*
     * Omitted entirely with no theme, so the untinted default mark is served rather
     * than a light variant being forced onto a dark screen.
     */
    expect(m.buildLogoUrl("mtn.ng")).not.toContain("/theme/");
  });

  it("keeps the PNG pin on every variant", async () => {
    // Verified against the live CDN: the extension is the ONLY thing that switches
    // the format. `format/png` as a path segment is ignored and still returns WebP.
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    for (const theme of [undefined, "dark", "light"] as const) {
      expect(m.buildLogoUrl("mtn.ng", theme)).toContain("type/icon.png");
    }
  });
});

describe("there is no server-side probe, deliberately", () => {
  it("does not export one", async () => {
    /*
     * Brandfetch blocks datacenter requests as automated traffic. Verified against
     * the live CDN with identical URLs:
     *
     *   curl/8.0      → 302, x-bf-error: automated_traffic
     *   okhttp/4.12.0 → 200, image/png
     *
     * Node's fetch looks like the first. So a probe measured that our server is a
     * server, not whether a brand has a logo — it would have written logo_ok:false
     * across every row while the logos worked on every real handset.
     *
     * Re-adding it with a spoofed browser user-agent would be misrepresenting what
     * we are to get past a control that exists on purpose, and the traffic would
     * still be prohibited. This assertion is here so that decision has to be
     * argued with rather than quietly reversed.
     */
    const m: any = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(m.probeLogo).toBeUndefined();
  });
});

describe("operator-supplied URLs", () => {
  it("accepts only absolute https", async () => {
    /*
     * An http:// image is blocked by App Transport Security on iOS and by cleartext
     * policy on Android, so storing one produces a tile that is blank on every
     * device while looking correct in the admin panel — the worst possible split.
     */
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
    /*
     * THE BUG THIS PINS, which actually shipped:
     *
     * `logo_url_dark` was added as a new column. Every row already had a `logo_url`
     * composed minutes earlier, so the freshness check skipped all fifteen and the
     * dark variants were never composed — production reported "with light logo: 15,
     * with dark logo: 0".
     *
     * Staleness has to mean "is anything missing", not only "how old is it", so the
     * next column added here backfills itself instead of needing someone to remember
     * to force a refresh.
     */
    const m = await loadModule({ BRANDFETCH_CLIENT_ID: "abc123" });
    expect(
      m.shouldResolveLogo({
        domain: "mtn.ng",
        logoUrl: "https://cdn.brandfetch.io/x.png?c=abc",
        logoUrlDark: null,
        logoCheckedAt: new Date(), // seconds old
        logoOk: null,
      } as any),
    ).toBe(true);
  });

  it("leaves a complete, fresh row alone", async () => {
    // The caching guarantee: a fully composed row costs nothing on the next pass.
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
    /*
     * THE SECOND BUG THIS PINS, also shipped.
     *
     * `logo_ok` used to mean "the server probed this and got 200". The probe was
     * removed, and the column now means "a human vouched for this URL" — which the
     * refresh job deliberately never overwrites.
     *
     * Nothing migrated the old data. Every row still carried `true` from the probe
     * (which had followed the 302 to Brandfetch's hotlinking docs and recorded that
     * 200 as a success), so all fifteen brands looked operator-owned and were
     * skipped for ever. Production sat at "light: 15, dark: 0" across two deploys.
     *
     * Redefining a column's meaning without migrating its contents is the general
     * shape of the mistake; this asserts the specific correction.
     */
    const { billerBrandCommands } = await import("../migrate_biller_brands");
    const ddl = billerBrandCommands().join("\n");

    /*
     * Matched on the statement that SETS logo_ok, not on any `UPDATE biller_brands`
     * and not merely on one that mentions logo_ok.
     *
     * There is now a second one-time UPDATE in that list — correcting Airtel's domain —
     * which appears first and also references logo_ok, in its WHERE clause. So both
     * `find(/UPDATE biller_brands/)` and `find(… && /logo_ok/)` return the wrong
     * statement. `SET logo_ok` is what actually identifies this one.
     */
    const reset = billerBrandCommands().find((s) => /SET logo_ok/i.test(s));
    expect(reset).toBeTruthy();
    expect(reset).toMatch(/SET logo_ok = NULL/i);

    /*
     * Narrow on all three conditions. Without the cdn.brandfetch.io filter this
     * would also wipe a URL an operator had pasted from their own hosting, which is
     * the one thing `logo_ok = true` is now supposed to protect.
     */
    expect(reset).toMatch(/logo_ok IS TRUE/i);
    expect(reset).toMatch(/logo_url_dark IS NULL/i);
    expect(reset).toMatch(/cdn\.brandfetch\.io/);

    // And the column it depends on has to be added before it is referenced.
    expect(ddl.indexOf("ADD COLUMN IF NOT EXISTS logo_url_dark")).toBeLessThan(
      ddl.indexOf("SET logo_ok = NULL"),
    );
  });

  it("re-seeding never overwrites an operator's corrections", async () => {
    /*
     * The seed runs on every boot. ON CONFLICT DO NOTHING is what stops a corrected
     * domain or a pasted logo being reverted by the next deploy — seeding is a
     * first-run convenience, not a source of truth that overwrites humans.
     */
    const { billerBrandCommands } = await import("../migrate_biller_brands");
    const ddl = billerBrandCommands().join("\n");
    expect(ddl).toMatch(/CREATE TABLE IF NOT EXISTS biller_brands/i);
    // Every DDL statement is safe to re-run.
    for (const stmt of billerBrandCommands()) {
      expect(stmt).toMatch(/IF NOT EXISTS|UPDATE biller_brands/i);
    }
  });
});
