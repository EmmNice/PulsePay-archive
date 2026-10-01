import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  pendingRequest,
  pendingReviewNotice,
  statusPresentation,
  validateDocument,
  DOCUMENT_MAX_BYTES,
} from "../index";

const SERVER = fs.readFileSync(
  path.resolve(__dirname, "../../../../artifacts/api-server/src/profileChangeRequests.ts"),
  "utf8",
);

const listFrom = (name: string): string[] => {
  const at = SERVER.indexOf(name);
  expect(at, `${name} not found in the server`).toBeGreaterThan(-1);
  // From the initializer, not the type annotation: `readonly ChangeRequestStatus[] = [...]`.
  const open = SERVER.indexOf("= [", at);
  const block = SERVER.slice(open, SERVER.indexOf("]", open));
  return [...block.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]!);
};

const request = (status: string) => ({
  id: 1,
  status,
  createdAt: "2026-09-28T10:00:00.000Z",
  changes: [],
});

describe("the client knows every status the server can send", () => {
  it("presents each one deliberately, never as an unknown", () => {
    for (const status of listFrom("CHANGE_REQUEST_STATUSES")) {
      const p = statusPresentation(status);
      expect(p.label, status).toBeTruthy();
      expect(p.label.toLowerCase(), status).not.toMatch(/unknown/);
    }
  });

  it("treats exactly the server's in-flight statuses as pending", () => {
    /*
     * The server sets PROCESSING while an administrator is acting on a request. Web's copy did not know
     * it, so it treated that request as finished and offered the form to raise a second one.
     */
    const inFlight = listFrom("IN_FLIGHT_STATUSES");
    expect(inFlight).toContain("PROCESSING");

    for (const status of listFrom("CHANGE_REQUEST_STATUSES")) {
      const found = pendingRequest([request(status)] as any);
      expect(found !== null, status).toBe(inFlight.includes(status));
    }
  });

  it("tells the customer a PROCESSING request is being applied, not still under review", () => {
    expect(pendingReviewNotice(request("PROCESSING"))).toMatch(/applying it/);
    expect(pendingReviewNotice(request("PENDING"))).toMatch(/under review/);
  });
});

describe("document size", () => {
  it("refuses a file over the limit", () => {
    const result = validateDocument({ name: "id.pdf", size: DOCUMENT_MAX_BYTES + 1 }, "NIN_SLIP");
    expect(result).not.toBeNull();
  });

  it("accepts a file whose size the platform cannot report", () => {
    // React Native's picker does not always give a size. The server enforces the limit regardless.
    expect(validateDocument({ name: "id.pdf" }, "NIN_SLIP")).toBeNull();
  });
});
