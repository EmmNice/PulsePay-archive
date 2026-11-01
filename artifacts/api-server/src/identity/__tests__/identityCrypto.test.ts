import { afterEach, describe, expect, it, vi } from "vitest";

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

afterEach(() => {
  delete process.env.IDENTITY_INDEX_KEY;
  vi.resetModules();
  vi.doUnmock("../../env");
});

async function load() {
  return import("../identityCrypto");
}

describe("blind index", () => {
  it("is deterministic for the same number and key", async () => {
    process.env.IDENTITY_INDEX_KEY = KEY_A;
    const c = await load();
    expect(c.blindIndex("BVN", "22212345678")).toBe(c.blindIndex("BVN", "222 1234 5678"));
  });

  it("depends on the key, so a database dump alone cannot enumerate it", async () => {
    process.env.IDENTITY_INDEX_KEY = KEY_A;
    const a = (await load()).blindIndex("BVN", "22212345678");
    process.env.IDENTITY_INDEX_KEY = KEY_B;
    const b = (await load()).blindIndex("BVN", "22212345678");
    expect(a).not.toBe(b);
  });

  it("separates BVN and NIN namespaces", async () => {
    process.env.IDENTITY_INDEX_KEY = KEY_A;
    const c = await load();
    expect(c.blindIndex("BVN", "22212345678")).not.toBe(c.blindIndex("NIN", "22212345678"));
  });

  it("does not contain the number", async () => {
    process.env.IDENTITY_INDEX_KEY = KEY_A;
    const idx = (await load()).blindIndex("BVN", "22212345678")!;
    expect(idx).not.toContain("22212345678");
    expect(idx).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses anything that is not 11 digits", async () => {
    const c = await load();
    expect(c.blindIndex("BVN", "1234")).toBeNull();
    expect(c.blindIndex("BVN", "")).toBeNull();
    expect(c.blindIndex("BVN", null)).toBeNull();
    expect(c.last4("123")).toBeNull();
    expect(c.last4("22212345678")).toBe("5678");
  });

  it("in production with no key, produces no index rather than using a fallback", async () => {
    vi.doMock("../../env", () => ({ isProduction: true }));
    const c = await load();
    expect(c.blindIndex("BVN", "22212345678")).toBeNull();
    expect(c.identityIndexConfigured()).toBe(false);
  });
});

describe("masking and identifiers", () => {
  it("masks to the last four digits", async () => {
    expect((await load()).maskIdentityNumber("5678")).toBe("•••••••5678");
  });

  it("provider subject ids are random and unrelated to the user", async () => {
    const c = await load();
    const a = c.newProviderSubjectId();
    const b = c.newProviderSubjectId();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^pp_[0-9a-f]{32}$/);
  });

  it("constant-time compare", async () => {
    const c = await load();
    expect(c.constantTimeEqual("abc", "abc")).toBe(true);
    expect(c.constantTimeEqual("abc", "abd")).toBe(false);
    expect(c.constantTimeEqual("abc", "ab")).toBe(false);
  });
});
