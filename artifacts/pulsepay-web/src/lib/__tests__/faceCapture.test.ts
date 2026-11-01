import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  buildAppReturnUrl,
  describeSessionStatus,
  extractJobId,
  parseCaptureFragment,
  resultWasCancelled,
} from "../faceCapture";
import { classifySearchTerm, confirmationLabel, environmentLabel, isValidAccessReason } from "../../components/admin/IdentityVaultPanel";

const SID = "0e186954-7e8f-4c2c-8105-1f48d740a5d7";
const TOKEN = "A".repeat(43);

describe("capture link parsing", () => {
  it("reads session, token and return target from the fragment", () => {
    expect(parseCaptureFragment(`#s=${SID}&c=${TOKEN}&r=app`)).toEqual({ sessionId: SID, captureToken: TOKEN, returnTo: "app" });
    expect(parseCaptureFragment(`#s=${SID}&c=${TOKEN}`)?.returnTo).toBe("web");
  });

  it("rejects a malformed link", () => {
    expect(parseCaptureFragment("")).toBeNull();
    expect(parseCaptureFragment(`#s=not-a-uuid&c=${TOKEN}`)).toBeNull();
    expect(parseCaptureFragment(`#s=${SID}&c=short`)).toBeNull();
  });
});

describe("the SDK result is a pointer, never a verdict", () => {
  it("extracts a job id from the documented shapes only", () => {
    expect(extractJobId({ status: "success", data: { job_id: "job_01h2xcejqtf2nbrexx3vqjhp41" } })).toBe("job_01h2xcejqtf2nbrexx3vqjhp41");
    expect(extractJobId({ jobId: "job_abc123" })).toBe("job_abc123");
    expect(extractJobId({ data: { job_id: "javascript:alert(1)" } })).toBeNull();
    expect(extractJobId(null)).toBeNull();
  });

  it("the deep link back to the app carries ids only — no outcome", () => {
    const url = buildAppReturnUrl(SID, "job_abc123", false);
    expect(url).toBe(`pulsepay://face-enrollment?session=${SID}&job=job_abc123`);
    expect(url).not.toMatch(/pass|success|verified|status/i);
    expect(buildAppReturnUrl(SID, null, true)).toContain("cancelled=1");
  });

  it("recognises a cancelled flow", () => {
    expect(resultWasCancelled({ status: "cancelled" })).toBe(true);
    expect(resultWasCancelled({ status: "success" })).toBe(false);
  });

  it("only PASSED is described as success", () => {
    for (const s of ["FAILED", "REVIEW", "ERROR", "EXPIRED", "SUBMITTED", "CREATED"]) {
      expect(describeSessionStatus(s).ok).toBe(false);
    }
    expect(describeSessionStatus("PASSED").ok).toBe(true);
  });

  it("the page itself never treats the SDK callback as a pass", () => {
    const src = readFileSync(join(__dirname, "..", "..", "pages", "FaceCapture.tsx"), "utf8");
    // The only thing done with the SDK result is extracting the job id and checking for cancel.
    expect(src).not.toMatch(/result\??\.(status|data)\s*===\s*["']success/);
    expect(src).toMatch(/history\.replaceState/);
  });
});

describe("admin identity console helpers", () => {
  it("routes an 11-digit term to the blind-index search", () => {
    expect(classifySearchTerm("222 1234 5678")).toEqual({ identityNumber: "22212345678" });
    expect(classifySearchTerm("ada@example.com")).toEqual({ email: "ada@example.com" });
    expect(classifySearchTerm("cust-1")).toEqual({ userId: "cust-1" });
    expect(classifySearchTerm("' OR 1=1")).toBeNull();
  });

  it("requires a real reason to open a record", () => {
    expect(isValidAccessReason("because")).toBe(false);
    expect(isValidAccessReason("Support ticket #1234")).toBe(true);
  });

  it("never labels a simulated result as live", () => {
    expect(environmentLabel("SIMULATED")).toMatch(/not a real verification/);
    expect(environmentLabel("SANDBOX")).toBe("Sandbox");
    expect(environmentLabel("LIVE")).toBe("Live");
  });
});

describe("confirmation source labels", () => {
  it("distinguishes how 9PSB's approval arrived, and never shows a backfill as a live confirmation", () => {
    expect(confirmationLabel("WEBHOOK")).toBe("9PSB webhook");
    expect(confirmationLabel("PROVIDER_RESPONSE")).toBe("9PSB response");
    expect(confirmationLabel("PROVIDER_REQUERY")).toBe("9PSB status query");
    expect(confirmationLabel("LEGACY_BACKFILL")).toMatch(/Backfilled/);
    expect(confirmationLabel(null)).toBe("—");
  });
});
