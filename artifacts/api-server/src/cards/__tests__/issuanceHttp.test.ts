import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";

const ISSUANCE_ID = "f2612f24-89d6-4d2f-8a29-c40e4837ed9b";
const calls = vi.hoisted(() => ({
  owner: vi.fn(),
  queue: vi.fn(),
  link: vi.fn(),
  refund: vi.fn(),
}));

vi.mock("../issuance.js", () => {
  class IssuanceResolutionError extends Error {
    constructor(readonly code: string, message: string, readonly httpStatus = 409) { super(message); }
  }
  return {
    IssuanceResolutionError,
    isValidIssuanceId: (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value),
    getIssuanceForOwner: calls.owner,
    issuanceReviewQueue: calls.queue,
    linkConfirmedProviderCard: calls.link,
    approveAttestedIssuanceRefund: calls.refund,
  };
});

const http = await import("../issuanceHttp.js");
let server: Server;
let base = "";

const requireCustomer: express.RequestHandler = (req, res, next) => {
  const userId = req.header("x-test-user");
  if (!userId) return void res.status(401).json({ code: "UNAUTHENTICATED" });
  (req as any).testUserId = userId;
  next();
};
const requireAdmin: express.RequestHandler = (req, res, next) => {
  if (req.header("x-test-admin") !== "yes") return void res.status(401).json({ code: "STAFF_UNAUTHENTICATED" });
  next();
};
const requirePermission = (permission: string): express.RequestHandler => (req, res, next) => {
  if (req.header("x-test-permission") !== permission) return void res.status(403).json({ code: "STAFF_FORBIDDEN" });
  next();
};
const actorFor = () => ({ id: "admin-1", email: "admin@example.com", role: "CARD" });

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.post("/accepted", (_req, res) => void http.sendAcceptedIssuance(res, { issuanceId: ISSUANCE_ID, status: "QUEUED" }));
  app.get("/api/cards/issuances/:id", requireCustomer, http.ownerIssuanceStatusHandler((req) => String((req as any).testUserId)));
  app.get("/api/admin/card-issuances/review", requireAdmin, requirePermission("cards.read"), http.issuanceReviewQueueHandler);
  app.post("/api/admin/card-issuances/:issuanceId/link-card", requireAdmin, requirePermission("cards.manage"), http.linkProviderCardHandler(actorFor));
  app.post("/api/admin/card-issuances/:issuanceId/refund", requireAdmin, requirePermission("refunds.approve"), http.attestedRefundHandler(actorFor));
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(async () => { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); });
beforeEach(() => {
  vi.clearAllMocks();
  calls.owner.mockResolvedValue({ issuanceId: ISSUANCE_ID, status: "QUEUED" });
  calls.queue.mockResolvedValue([{ issuanceId: ISSUANCE_ID, status: "OUTCOME_UNKNOWN" }]);
  calls.link.mockResolvedValue({ issuanceId: ISSUANCE_ID, status: "SUCCEEDED" });
  calls.refund.mockResolvedValue({ issuanceId: ISSUANCE_ID, status: "REFUNDED" });
});

async function request(path: string, options: RequestInit = {}) {
  const response = await fetch(`${base}${path}`, options);
  return { response, body: await response.json() as any };
}

describe("issuance HTTP contracts", () => {
  it("returns every queued response as 202 with its owner polling Location", async () => {
    const { response, body } = await request("/accepted", { method: "POST" });
    expect(response.status).toBe(202);
    expect(response.headers.get("location")).toBe(`/api/cards/issuances/${ISSUANCE_ID}`);
    expect(body).toMatchObject({ issuanceId: ISSUANCE_ID, status: "QUEUED" });
  });

  it("rejects unauthenticated and malformed owner reads before lookup", async () => {
    expect((await request(`/api/cards/issuances/${ISSUANCE_ID}`)).response.status).toBe(401);
    const malformed = await request("/api/cards/issuances/not-a-uuid", { headers: { "x-test-user": "owner-a" } });
    expect(malformed.response.status).toBe(400);
    expect(malformed.body.code).toBe("INVALID_CARD_ISSUANCE_ID");
    expect(calls.owner).not.toHaveBeenCalled();
  });

  it("owner-scopes reads and returns 404 for a cross-owner issuance", async () => {
    calls.owner.mockResolvedValueOnce(null);
    const result = await request(`/api/cards/issuances/${ISSUANCE_ID}`, { headers: { "x-test-user": "other-owner" } });
    expect(result.response.status).toBe(404);
    expect(result.body.code).toBe("CARD_ISSUANCE_NOT_FOUND");
    expect(calls.owner).toHaveBeenCalledWith(ISSUANCE_ID, "other-owner");
  });

  it("requires staff authentication and the exact operator permission", async () => {
    expect((await request("/api/admin/card-issuances/review")).response.status).toBe(401);
    expect((await request("/api/admin/card-issuances/review", { headers: { "x-test-admin": "yes", "x-test-permission": "cards.manage" } })).response.status).toBe(403);
    const allowed = await request("/api/admin/card-issuances/review", { headers: { "x-test-admin": "yes", "x-test-permission": "cards.read" } });
    expect(allowed.response.status).toBe(200);
    expect(allowed.body).toMatchObject({ count: 1 });
  });

  it("passes explicit link and refund evidence only after permission checks", async () => {
    const linkBody = { providerCardId: "provider-card-1", provider: "swerv", reason: "PROVIDER_CARD_CONFIRMED" };
    const link = await request(`/api/admin/card-issuances/${ISSUANCE_ID}/link-card`, {
      method: "POST", headers: { "content-type": "application/json", "x-test-admin": "yes", "x-test-permission": "cards.manage" }, body: JSON.stringify(linkBody),
    });
    expect(link.response.status).toBe(200);
    expect(calls.link).toHaveBeenCalledWith(expect.objectContaining({ issuanceId: ISSUANCE_ID, ...linkBody, actor: expect.objectContaining({ id: "admin-1" }) }));

    const refundBody = { providerDidNotIssue: true, reason: "PROVIDER_CONFIRMED_NOT_ISSUED" };
    const refund = await request(`/api/admin/card-issuances/${ISSUANCE_ID}/refund`, {
      method: "POST", headers: { "content-type": "application/json", "x-test-admin": "yes", "x-test-permission": "refunds.approve" }, body: JSON.stringify(refundBody),
    });
    expect(refund.response.status).toBe(200);
    expect(calls.refund).toHaveBeenCalledWith(expect.objectContaining({ issuanceId: ISSUANCE_ID, ...refundBody }));
  });
});
