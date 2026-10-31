import { afterEach, describe, expect, it, vi } from "vitest";

import { apiRequest } from "@/lib/queryClient";
import { setStepUpHandler } from "@/lib/stepUp";

const challenge = {
  code: "STEP_UP_REQUIRED",
  action: "pricing.change",
  actionLabel: "Change prices, fees or discounts",
  target: "PATCH /api/admin/pricing-tiers/7",
};

function respond(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a sensitive console request", () => {
  it("asks for confirmation on 428, then retries once with the grant", async () => {
    const calls: Array<Record<string, string>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      calls.push(headers);
      return headers["X-Staff-Step-Up"] ? respond(200, { ok: true }) : respond(428, challenge);
    }));
    const handler = vi.fn(async () => "grant-123");
    const off = setStepUpHandler(handler);
    try {
      const r = await apiRequest("PATCH", "/api/admin/pricing-tiers/7", { fee: 10 });
      expect(r.status).toBe(200);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ target: challenge.target, action: "pricing.change" }));
      expect(calls).toHaveLength(2);
      expect(calls[1]!["X-Staff-Step-Up"]).toBe("grant-123");
    } finally {
      off();
    }
  });

  it("does nothing and says so when the staff member cancels", async () => {
    const f = vi.fn(async () => respond(428, challenge));
    vi.stubGlobal("fetch", f);
    const off = setStepUpHandler(async () => null);
    try {
      await expect(apiRequest("PATCH", "/api/admin/pricing-tiers/7", {})).rejects.toMatchObject({ code: "STEP_UP_CANCELLED" });
      expect(f).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it("is an ordinary error where no dialog is mounted (the customer app)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => respond(428, challenge)));
    await expect(apiRequest("PATCH", "/api/admin/pricing-tiers/7", {})).rejects.toMatchObject({ code: "STEP_UP_REQUIRED", status: 428 });
  });

  it("leaves other 428s (dual control) to the caller", async () => {
    const handler = vi.fn(async () => "x");
    const off = setStepUpHandler(handler);
    vi.stubGlobal("fetch", vi.fn(async () => respond(428, { code: "DUAL_CONTROL_SOLE_ADMINISTRATOR", message: "needs override" })));
    try {
      await expect(apiRequest("PATCH", "/api/admin/users/u/pnd", {})).rejects.toMatchObject({ code: "DUAL_CONTROL_SOLE_ADMINISTRATOR" });
      expect(handler).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });
});
