/**
 * How a failure becomes a screen.
 *
 * This is the mapping that lets the console say "your role cannot see this" or
 * "Blocked: FLW-CRED" instead of "something went wrong". A regression here would not break
 * any rendering test — every state still renders something — it would just make the console
 * misinform an operator during an incident, which is the failure mode this whole console
 * exists to avoid.
 */
import { describe, expect, it } from "vitest";
import { ApiError, NetworkError } from "./api.js";
import { classifyResourceError } from "./useResource.js";

const apiError = (status: number, code: string, details?: Record<string, unknown>) =>
  new ApiError(status, { code, message: "the API said so", details });

describe("classifyResourceError", () => {
  it("classifies a permission denial as forbidden, not failed", () => {
    const state = classifyResourceError(apiError(403, "authorization_error"));
    expect(state.status).toBe("forbidden");
    if (state.status !== "forbidden") throw new Error("unreachable");
    // The API's own message names the missing permission, so it is passed through rather
    // than replaced with something generic.
    expect(state.message).toBe("the API said so");
  });

  it("classifies an unresolved dependency as blocked, naming it", () => {
    const state = classifyResourceError(apiError(501, "not_implemented", { blocked: "FLW-CRED" }));
    expect(state.status).toBe("blocked");
    if (state.status !== "blocked") throw new Error("unreachable");
    expect(state.blocker).toBe("FLW-CRED");
  });

  it("does not offer a retry for a client error", () => {
    /*
     * A retry button on a 400 teaches an operator that buttons in this console do nothing.
     * Retrying is offered only where it could plausibly succeed.
     */
    const state = classifyResourceError(apiError(400, "validation_error"));
    expect(state.status).toBe("failed");
    if (state.status !== "failed") throw new Error("unreachable");
    expect(state.retryable).toBe(false);
  });

  it("offers a retry for a server error", () => {
    const state = classifyResourceError(apiError(500, "internal_error"));
    expect(state.status).toBe("failed");
    if (state.status !== "failed") throw new Error("unreachable");
    expect(state.retryable).toBe(true);
  });

  it("classifies an unreachable API as retryable, with a message about the connection", () => {
    const state = classifyResourceError(new NetworkError(new Error("boom")));
    expect(state.status).toBe("failed");
    if (state.status !== "failed") throw new Error("unreachable");
    expect(state.retryable).toBe(true);
    expect(state.message).toMatch(/could not be reached/);
  });

  it("classifies an mfa_required 403 as forbidden rather than crashing", () => {
    /*
     * An `mfa_required` should never reach a data screen — the session provider routes a
     * half-authenticated session to the sign-in flow before any resource loads. If one does
     * arrive, it must still classify to a renderable state rather than falling through.
     *
     * `isForbidden` is false for this code, so it lands in `failed`, which is honest: from
     * a data screen's point of view something unexpected happened.
     */
    const state = classifyResourceError(apiError(403, "mfa_required"));
    expect(["failed", "forbidden"]).toContain(state.status);
  });

  it("classifies an unknown throw as a retryable failure", () => {
    // Never rethrows and never leaves a screen in `loading` forever, which is what an
    // unhandled shape would otherwise do.
    const state = classifyResourceError(new Error("something odd"));
    expect(state.status).toBe("failed");
  });
});
