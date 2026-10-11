import { describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const { hasSupportChatAccess } = await import("../wsServer.js");

describe("live-chat websocket staff authorization", () => {
  it("allows only active support or super-admin staff", () => {
    expect(hasSupportChatAccess({ status: "ACTIVE", roles: ["support"] })).toBe(true);
    expect(hasSupportChatAccess({ status: "ACTIVE", roles: ["super_admin"] })).toBe(true);
    expect(hasSupportChatAccess({ status: "ACTIVE", roles: ["finance"] })).toBe(false);
    expect(hasSupportChatAccess({ status: "SUSPENDED", roles: ["support"] })).toBe(false);
    expect(hasSupportChatAccess(null)).toBe(false);
  });
});
