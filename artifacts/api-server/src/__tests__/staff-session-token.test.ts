import { describe, it, expect, beforeEach } from "vitest";

process.env.SESSION_SECRET = "test-session-secret-at-least-16-chars-long";

import {
  STAFF_SESSION_COOKIE,
  STAFF_SESSION_PATH,
  STAFF_IDLE_TIMEOUT_MS,
  STAFF_SESSION_TTL_MS,
  mintStaffSession,
  readStaffSession,
  readStaffSessionForRequest,
} from "../staff/staff-session";
import {
  issueStaffChallengeToken,
  issueStaffToken,
  verifyStaffChallengeToken,
  verifyStaffToken,
} from "../staff/staff-token";

function flipFirstChar(segment: string): string {
  const first = segment[0];
  const replacement = first === "A" ? "B" : "A";
  return replacement + segment.slice(1);
}

function reqWith(cookie: string | undefined, ip = "1.2.3.4", ua = "test-agent"): any {
  return {
    ip,
    headers: { "user-agent": ua, ...(cookie ? { cookie: `${STAFF_SESSION_COOKIE}=${cookie}` } : {}) },
    cookies: cookie ? { [STAFF_SESSION_COOKIE]: cookie } : {},
  };
}

describe("staff session cookie", () => {
  const now = 1_000_000_000_000;
  const base = { staffAccountId: "staff-uuid-1", verifiedAt: now, lastActivityAt: now, ip: "1.2.3.4", uaHash: "" };

  it("mints and verifies a well-formed cookie", () => {
    const value = mintStaffSession(base)!;
    expect(value).toBeTruthy();
    const claim = readStaffSession(value, now + 1000);
    expect(claim?.staffAccountId).toBe("staff-uuid-1");
  });

  it("rejects a tampered payload or signature", () => {
    const value = mintStaffSession(base)!;
    const parts = value.split(".");

    const tamperedId = [flipFirstChar(parts[0]), ...parts.slice(1)].join(".");
    expect(readStaffSession(tamperedId, now + 1000)).toBeNull();

    const tamperedSig = [...parts.slice(0, -1), flipFirstChar(parts[parts.length - 1])].join(".");
    expect(readStaffSession(tamperedSig, now + 1000)).toBeNull();

    expect(readStaffSession(value, now + 1000)?.staffAccountId).toBe("staff-uuid-1");
  });

  it("expires after the hard 8h life regardless of activity", () => {
    const value = mintStaffSession(base)!;
    expect(readStaffSession(value, now + STAFF_SESSION_TTL_MS + 1)).toBeNull();
  });

  it("expires after idle timeout even inside the hard window", () => {
    const value = mintStaffSession(base)!;
    expect(readStaffSession(value, now + STAFF_IDLE_TIMEOUT_MS + 1)).toBeNull();
  });

  it("terminates when the browser (User-Agent) changes", () => {
    const value = mintStaffSession({ ...base, uaHash: "aaaaaaaaaaaaaaaa" })!;
    const res = readStaffSessionForRequest(reqWith(value, "1.2.3.4", "a-different-browser"), now + 1000);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("user_agent_changed");
  });

  it("is scoped to the API surface (covers /api/staff and the /api/admin console), not the whole site", () => {
    expect(STAFF_SESSION_PATH).toBe("/api");
  });
});

describe("staff tokens: purpose isolation", () => {
  beforeEach(() => {
    process.env.SESSION_SECRET = "test-session-secret-at-least-16-chars-long";
  });

  it("a challenge token cannot be used as a session token", () => {
    const challenge = issueStaffChallengeToken("staff-1")!;
    expect(verifyStaffChallengeToken(challenge)?.staffAccountId).toBe("staff-1");
    expect(verifyStaffToken(challenge)).toBeNull();
  });

  it("a session token cannot be used as a challenge token", () => {
    const session = issueStaffToken("staff-1")!;
    expect(verifyStaffToken(session)?.staffAccountId).toBe("staff-1");
    expect(verifyStaffChallengeToken(session)).toBeNull();
  });

  it("an expired token does not verify", () => {
    const t0 = Date.now();
    const session = issueStaffToken("staff-1", t0)!;
    expect(verifyStaffToken(session, t0 + 9 * 60 * 60 * 1000)).toBeNull();
  });

  it("tokens are unusable without an adequately strong secret", () => {
    process.env.SESSION_SECRET = "short";
    expect(issueStaffToken("staff-1")).toBeNull();
    expect(verifyStaffToken("anything")).toBeNull();
  });
});
