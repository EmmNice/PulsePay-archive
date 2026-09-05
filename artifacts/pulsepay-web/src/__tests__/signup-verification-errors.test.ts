/**
 * A failed verification must say WHY it failed.
 *
 * ## What was wrong
 *
 * `apiRequest` calls `throwIfResNotOk(res)` before it returns, so a non-2xx THROWS an
 * `ApiError`. The signup OTP handler was written as though it returned:
 *
 *     const res = await apiRequest("POST", "/api/auth/verify-phone", { email, code });
 *     const data = await res.json();
 *     if (!res.ok) { ...OTP_EXPIRED / "Invalid code"... }   // unreachable
 *     onVerified();
 *   } catch {
 *     setVerifyError("Network error. Please try again.");    // everything lands here
 *   }
 *
 * The `if (!res.ok)` branch could never run. So a wrong code, an expired code, an
 * exhausted code and a genuinely dropped connection all displayed "Network error.
 * Please try again." — and that was the only one of the four that was not true. It sent
 * a customer to check their signal while the server was telling them, correctly, that
 * their code was wrong. `handleResend` had the identical dead-`else`, so a throttled
 * resend (the OTP limiter answers 429) also reported a connection problem.
 *
 * These are source assertions rather than a rendered-component test, matching the other
 * audits in this directory: the property is "the failure path reads the thrown error",
 * which is a fact about the handler, and the repo has no DOM harness for Signup.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const signup = readFileSync(join(SRC, "pages", "Signup.tsx"), "utf8");
const queryClient = readFileSync(join(SRC, "lib", "queryClient.ts"), "utf8");

const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const code = stripComments(signup);

/** The handler body for one of the two async functions under test. */
function fn(name: string): string {
  const at = code.indexOf(name);
  expect(at, `${name} could not be found in Signup.tsx`).toBeGreaterThan(-1);
  // Both are followed by the next `const ` declaration at the same nesting level.
  const next = code.indexOf("\n  const ", at + name.length);
  return code.slice(at, next === -1 ? at + 2600 : next);
}

describe("apiRequest really does throw, which is the premise for all of this", () => {
  it("calls throwIfResNotOk before returning the response", () => {
    /*
     * If this ever stops being true the handlers below become wrong in the opposite
     * direction — they would swallow a non-2xx as success. Pinned so the premise is
     * checked rather than assumed.
     */
    const at = queryClient.indexOf("export async function apiRequest");
    expect(at).toBeGreaterThan(-1);
    const body = queryClient.slice(at, at + 900);
    expect(body).toContain("await throwIfResNotOk(res)");
  });

  it("throws an ApiError carrying the server's code and message", () => {
    expect(queryClient).toMatch(/throw new ApiError\(\s*json\.message \|\| text,\s*json\.code/);
    expect(queryClient).toContain("export class ApiError");
  });
});

describe("submitOtp reports the real reason", () => {
  const submitOtp = fn("const submitOtp =");

  it("does not test res.ok, which is unreachable after a throw", () => {
    expect(submitOtp).not.toContain("!res.ok");
    expect(submitOtp).not.toContain("await res.json()");
  });

  it("reads the thrown ApiError rather than assuming a network fault", () => {
    expect(submitOtp).toContain("err instanceof ApiError");
    expect(submitOtp).toContain("reportError(err");
  });

  it("still handles an expired code as a distinct, actionable state", () => {
    // This branch existed before and was dead; it has to survive the fix, because an
    // expired code needs a resend rather than another attempt.
    expect(submitOtp).toContain('"OTP_EXPIRED"');
    expect(submitOtp).toContain("setIsExpired(true)");
  });

  it("says 'Network error' ONLY when there was no response at all", () => {
    /*
     * The specific regression: reintroducing an unconditional
     * `setVerifyError("Network error...")` in the catch. It must be reachable only for a
     * non-ApiError throw, i.e. an actual fetch failure.
     */
    const at = submitOtp.indexOf('"Network error. Please try again."');
    expect(at, "the network branch is missing entirely").toBeGreaterThan(-1);

    // The guard immediately preceding it must exclude ApiError.
    const before = submitOtp.slice(0, at);
    expect(before).toMatch(/!\(err instanceof ApiError\)\)\s*\{\s*$/m);
  });
});

describe("handleResend reports the real reason too", () => {
  const handleResend = fn("const handleResend =");

  it("no longer has the unreachable else that read res.json()", () => {
    expect(handleResend).not.toContain("await res.json()");
    expect(handleResend).not.toMatch(/if \(res\.ok\)/);
  });

  it("distinguishes a refused resend from a connection failure", () => {
    // A throttled resend is a 429 with a wait time — worth showing, and not a network fault.
    expect(handleResend).toContain("err instanceof ApiError");
    expect(handleResend).toContain("reportError(err");
    expect(handleResend).toContain('"Could not resend"');
  });
});

describe("the sandbox code shown on screen is whatever the server issued", () => {
  it("renders state.sandboxCode rather than a hardcoded value", () => {
    /*
     * This is what lets the code be changed with an env var and no redeploy of the web
     * app. A literal here would drift from the server the moment SANDBOX_PHONE_OTP was
     * set, and the screen would instruct customers to type the wrong code.
     */
    expect(code).toContain("{state.sandboxCode}");
    expect(code).not.toMatch(/Use code\s*<[^>]*>\s*1234/);
  });

  it("the form requires all six boxes, which is why a short code cannot be submitted", () => {
    /*
     * Pinned as the REASON the server now refuses a sandbox code that is not six digits
     * (see sandbox-phone-otp.test.ts). If this form ever accepts a short code, that
     * server-side restriction can be relaxed — and this assertion is where someone will
     * find out that the two are connected.
     */
    expect(code).toContain("otp.some((c) => !c)");
    expect(code).toMatch(/otp\.map\(/);
  });
});
