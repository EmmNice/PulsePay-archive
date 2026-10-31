import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const signup = readFileSync(join(SRC, "pages", "Signup.tsx"), "utf8");
const queryClient = readFileSync(join(SRC, "lib", "queryClient.ts"), "utf8");

const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const code = stripComments(signup);

function fn(name: string): string {
  const at = code.indexOf(name);
  expect(at, `${name} could not be found in Signup.tsx`).toBeGreaterThan(-1);
  const next = code.indexOf("\n  const ", at + name.length);
  return code.slice(at, next === -1 ? at + 2600 : next);
}

describe("apiRequest really does throw, which is the premise for all of this", () => {
  it("calls throwIfResNotOk before returning the response", () => {
    const at = queryClient.indexOf("export async function apiRequest");
    expect(at).toBeGreaterThan(-1);
    // Wide enough to include the step-up retry, which sits between the first fetch and the throw.
    const body = queryClient.slice(at, at + 1600);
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
    expect(submitOtp).toContain('"OTP_EXPIRED"');
    expect(submitOtp).toContain("setIsExpired(true)");
  });

  it("says 'Network error' ONLY when there was no response at all", () => {
    const at = submitOtp.indexOf('"Network error. Please try again."');
    expect(at, "the network branch is missing entirely").toBeGreaterThan(-1);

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
    expect(handleResend).toContain("err instanceof ApiError");
    expect(handleResend).toContain("reportError(err");
    expect(handleResend).toContain('"Could not resend"');
  });
});

describe("the sandbox code shown on screen is whatever the server issued", () => {
  it("renders state.sandboxCode rather than a hardcoded value", () => {
    expect(code).toContain("{state.sandboxCode}");
    expect(code).not.toMatch(/Use code\s*<[^>]*>\s*1234/);
  });

  it("the form requires all six boxes, which is why a short code cannot be submitted", () => {
    expect(code).toContain("otp.some((c) => !c)");
    expect(code).toMatch(/otp\.map\(/);
  });
});
