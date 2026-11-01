import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const src = readFileSync(join(import.meta.dirname, "..", "security.ts"), "utf8");

describe("headers for Fin's voice on the web", () => {
  it("allows the microphone for this origin only", () => {
    expect(src).toContain("microphone=(self)");
    expect(src).not.toContain("microphone=*");
    // Everything else stays off.
    expect(src).toContain("geolocation=(), microphone=(self), camera=(), payment=()");
  });

  it("lets audio play from the blob URLs the clips are loaded into, and nothing else new", () => {
    expect(src).toContain("`media-src 'self' blob: data:`");
    expect(src).toContain("`object-src 'none'`");
  });
});
