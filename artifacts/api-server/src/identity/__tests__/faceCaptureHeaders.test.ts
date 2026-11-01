import { describe, expect, it } from "vitest";

// security.ts pulls in the shared rate-limit store, which needs a connection string to construct
// (no query is made by these tests).
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { securityHeaders } = await import("../../security");

function headersFor(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  const res: any = { setHeader: (k: string, v: string) => (out[k.toLowerCase()] = v) };
  securityHeaders({ path } as any, res, () => {});
  return out;
}

describe("the camera and Smile ID origins are allowed on the capture page only", () => {
  it("keeps the camera disabled and no third-party frames everywhere else", () => {
    for (const path of ["/", "/dashboard", "/kyc", "/identity", "/identity/face-capture/extra", "/api/identity/status"]) {
      const h = headersFor(path);
      expect(h["permissions-policy"]).toContain("camera=()");
      expect(h["content-security-policy"]).not.toContain("usesmileid");
    }
  });

  it("allows the Smile ID script, frame and camera on /identity/face-capture", () => {
    const h = headersFor("/identity/face-capture");
    expect(h["permissions-policy"]).toMatch(/camera=\(self "https:\/\/cdn\.usesmileid\.com"/);
    expect(h["permissions-policy"]).toContain("microphone=()");
    expect(h["content-security-policy"]).toContain("script-src 'self' https://cdn.usesmileid.com");
    expect(h["content-security-policy"]).toContain("frame-src https://cdn.usesmileid.com");
    expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(h["content-security-policy"]).not.toContain("unsafe-eval");
    expect(h["cache-control"]).toBe("no-store");
  });
});
