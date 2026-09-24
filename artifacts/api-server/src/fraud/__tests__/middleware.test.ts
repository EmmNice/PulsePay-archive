import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

let assessResult: any = { decision: "ALLOW", score: 0, fired: [] };
const gatherContextCalls: any[] = [];

vi.mock("../engine.js", () => ({
  assess: vi.fn(() => assessResult),
  gatherContext: vi.fn(async (input: any) => {
    gatherContextCalls.push(input);
    return { ...input };
  }),
  recordAlert: vi.fn(async () => 1),
}));

vi.mock("../../compliance.js", () => ({
  logComplianceAudit: vi.fn(async () => {}),
}));

vi.mock("../../securityTelemetry.js", () => ({
  logSecurityEvent: vi.fn(async () => {}),
  getClientIp: () => "127.0.0.1",
}));

vi.mock("../../db.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () => [{ riskRating: "LOW" }],
      }),
    }),
    update: () => ({
      set: () => ({
        where: async () => {},
      }),
    }),
  },
}));

const { enforceFraudControls } = await import("../middleware.js");

function fakeReqRes(body: Record<string, any>) {
  const req: any = { localUser: { id: "user-1" }, body, originalUrl: "/api/test" };
  const res: any = {
    statusCode: 200,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json: vi.fn(),
  };
  return { req, res };
}

beforeEach(() => {
  assessResult = { decision: "ALLOW", score: 0, fired: [] };
  gatherContextCalls.length = 0;
});

describe("the default amount reader — used by every route that debits a client-stated figure", () => {
  it("scores using body.amount", async () => {
    const { req, res } = fakeReqRes({ amount: "5000" });
    const next = vi.fn();
    await enforceFraudControls("bill.airtime")(req, res, next);
    expect(gatherContextCalls[0]?.amount).toBe(5000);
    expect(next).toHaveBeenCalled();
  });

  it("falls back to body.amountNgn", async () => {
    const { req, res } = fakeReqRes({ amountNgn: "12000" });
    const next = vi.fn();
    await enforceFraudControls("card.fund")(req, res, next);
    expect(gatherContextCalls[0]?.amount).toBe(12000);
  });

  it("skips scoring entirely when no amount is present — proceeds, but assesses nothing", async () => {
    const { req, res } = fakeReqRes({});
    const next = vi.fn();
    await enforceFraudControls("bill.airtime")(req, res, next);
    expect(gatherContextCalls.length).toBe(0);
    expect(next).toHaveBeenCalled();
  });
});

describe("a resolveAmount override — used by routes priced server-side", () => {
  it("scores the resolved amount instead of anything in the body", async () => {
    const { req, res } = fakeReqRes({ amount: "1", planId: "20gb-30day" });
    const next = vi.fn();
    const resolveAmount = vi.fn(async () => 25000);
    await enforceFraudControls("bill.data", resolveAmount)(req, res, next);
    expect(resolveAmount).toHaveBeenCalledWith(req);
    expect(gatherContextCalls[0]?.amount).toBe(25000);
    expect(next).toHaveBeenCalled();
  });

  it("supports a synchronous resolver as well as an async one", async () => {
    const { req, res } = fakeReqRes({});
    const next = vi.fn();
    await enforceFraudControls("bill.data", () => 4500)(req, res, next);
    expect(gatherContextCalls[0]?.amount).toBe(4500);
  });

  it("proceeds unscored, not with an error response, when the resolver cannot determine a price", async () => {
    const { req, res } = fakeReqRes({ planId: "not-a-real-plan" });
    const next = vi.fn();
    const resolveAmount = vi.fn(async () => NaN);
    await enforceFraudControls("bill.data", resolveAmount)(req, res, next);
    expect(gatherContextCalls.length).toBe(0);
    expect(next).toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it("proceeds unscored rather than failing the request when the resolver itself throws", async () => {
    const { req, res } = fakeReqRes({ planId: "20gb-30day" });
    const next = vi.fn();
    const resolveAmount = vi.fn(async () => {
      throw new Error("provider unreachable");
    });
    await enforceFraudControls("bill.data", resolveAmount)(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it("still blocks when the resolved amount trips the engine, even though the body understated it", async () => {
    assessResult = {
      decision: "BLOCK",
      score: 90,
      fired: [{ code: "VELOCITY_EXCEEDED", weight: 90 }],
    };
    const { req, res } = fakeReqRes({ amount: "1" });
    const next = vi.fn();
    await enforceFraudControls("bill.data", async () => 80000)(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "TRANSACTION_BLOCKED_RISK" }),
    );
  });
});
