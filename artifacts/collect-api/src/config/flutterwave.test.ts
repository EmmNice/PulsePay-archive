/**
 * Flutterwave configuration tests.
 *
 * The subject here is a single failure mode that has no other guard: Flutterwave v3
 * serves both environments from `api.flutterwave.com`, so the secret key is the ONLY
 * thing that distinguishes test from live. Nothing about the host, the request, or
 * the response reveals which one you are talking to.
 *
 * That means a deployment holding the wrong key looks completely healthy while
 * either moving real money against test data or accepting payments that do not
 * exist. These tests exist to make that state unreachable.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  KeyEnvironmentMismatchError,
  MERCHANT_STRUCTURES,
  assertKeyMatchesEnvironment,
  environmentOfSecretKey,
  merchantStructure,
  merchantStructureOrNull,
  readFlutterwaveConfig,
} from "./flutterwave.js";
import { ConfigError } from "./env.js";

/*
 * Fabricated key shapes.
 *
 * Assembled from parts at runtime so that no string in this file matches the
 * credential-literal scanner in `__tests__/security-invariants.test.ts`. A test
 * fixture that trips the secret scanner teaches the next person to relax the
 * scanner, which is the opposite of the intent.
 */
const BODY = "0123456789abcdef0123456789abcdef";
const TEST_KEY = ["FLWSECK", "TEST"].join("_") + `-${BODY}-X`;
const LIVE_KEY = "FLWSECK" + `-${BODY}-X`;

const FLW_VARS = [
  "COLLECT_FLW_SECRET_KEY",
  "COLLECT_FLW_PUBLIC_KEY",
  "COLLECT_FLW_SECRET_HASH",
  "COLLECT_FLW_BASE_URL",
  "COLLECT_FLW_TIMEOUT_MS",
  "COLLECT_FLW_REFERENCE_PREFIX",
  "COLLECT_FLW_MERCHANT_STRUCTURE",
  "COLLECT_FLW_EGRESS_MODE",
  "COLLECT_FLW_EGRESS_PROXY_URL",
  "COLLECT_VA_MODE",
] as const;

let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const name of FLW_VARS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of FLW_VARS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe("reading the environment from a key", () => {
  it("identifies a test key and a live key", () => {
    expect(environmentOfSecretKey(TEST_KEY)).toBe("sandbox");
    expect(environmentOfSecretKey(LIVE_KEY)).toBe("production");
  });

  it("tolerates surrounding whitespace, which a pasted value carries", () => {
    // A trailing newline from a copy out of a dashboard is the single most common
    // way a correct credential is entered incorrectly.
    expect(environmentOfSecretKey(`  ${TEST_KEY}\n`)).toBe("sandbox");
  });

  it("returns null for anything not recognisably a key", () => {
    /*
     * Null, not a guess. A truncated or wrong-field paste must be a configuration
     * error. If an unrecognised value defaulted to `production` it would refuse to
     * start in sandbox — annoying but safe — and if it defaulted to `sandbox` it
     * would boot a production deployment against nothing. Neither default is
     * defensible, so there is no default.
     */
    for (const value of ["", "   ", "sk_test_123", "FLWPUBK-abc", BODY, "flwseck-lowercase"]) {
      expect(environmentOfSecretKey(value), JSON.stringify(value)).toBeNull();
    }
  });

  it("does not treat the bare prefix as a live key", () => {
    // "FLWSECK" alone starts with the prefix but has no hyphen and no body.
    expect(environmentOfSecretKey("FLWSECK")).toBeNull();
  });
});

describe("asserting the key against the environment", () => {
  it("accepts a matching pair in both directions", () => {
    expect(() => assertKeyMatchesEnvironment(TEST_KEY, "sandbox")).not.toThrow();
    expect(() => assertKeyMatchesEnvironment(LIVE_KEY, "production")).not.toThrow();
  });

  it("refuses a live key in the sandbox environment", () => {
    // The expensive direction: real money moving against test data.
    expect(() => assertKeyMatchesEnvironment(LIVE_KEY, "sandbox")).toThrow(
      KeyEnvironmentMismatchError,
    );
    try {
      assertKeyMatchesEnvironment(LIVE_KEY, "sandbox");
    } catch (error) {
      expect((error as Error).message).toMatch(/LIVE key/);
      expect((error as Error).message).toMatch(/move real money against test data/);
    }
  });

  it("refuses a test key in production", () => {
    // The other direction: payments accepted that never happened.
    try {
      assertKeyMatchesEnvironment(TEST_KEY, "production");
      throw new Error("should have refused");
    } catch (error) {
      expect(error).toBeInstanceOf(KeyEnvironmentMismatchError);
      expect((error as Error).message).toMatch(/TEST key/);
      expect((error as Error).message).toMatch(/accept payments that do not exist/);
    }
  });

  it("names the variable and the expected shape, and never the value", () => {
    /*
     * An error message is the only channel an operator has here, so it must be
     * actionable — and it must not echo the credential, because configuration errors
     * are exactly the events that get pasted into a chat while debugging.
     */
    for (const [key, environment] of [
      [LIVE_KEY, "sandbox"],
      [TEST_KEY, "production"],
      ["nonsense", "sandbox"],
    ] as const) {
      try {
        assertKeyMatchesEnvironment(key, environment);
        throw new Error("should have refused");
      } catch (error) {
        const message = (error as Error).message;
        expect(message).toContain("COLLECT_FLW_SECRET_KEY");
        expect(message).not.toContain(BODY);
        expect(message).not.toContain(key);
      }
    }
  });

  it("is a ConfigError, so the registry can distinguish it from a bug", () => {
    // The registry catches this specific class to return an unconfigured provider
    // instead of crashing. A plain Error would be indistinguishable from a defect
    // and would take the service down.
    expect(new KeyEnvironmentMismatchError("x")).toBeInstanceOf(ConfigError);
    expect(new KeyEnvironmentMismatchError("x").name).toBe("KeyEnvironmentMismatchError");
  });
});

describe("reading the configuration", () => {
  it("reports itself unconfigured rather than throwing when there is no key", () => {
    /*
     * We do not have sandbox credentials yet (`FLW-CRED`), and that is a legitimate
     * running state: the API boots, the dashboard serves, diagnostics say the
     * provider is unavailable, and every provider call fails closed with a named
     * error. Throwing at import would mean the whole platform cannot be developed
     * until a third party replies to an email.
     */
    const config = readFlutterwaveConfig("sandbox");
    expect(config.configured).toBe(false);
    if (!config.configured) {
      expect(config.missing).toContain("COLLECT_FLW_SECRET_KEY");
      expect(config.reason).toMatch(/FLW-CRED/);
      expect(config.reason).toMatch(/fail closed/);
    }
  });

  it("lists the webhook secret separately from the key", () => {
    // A deployment can legitimately make outbound calls before it can receive
    // callbacks. But the gap must be visible, because without the hash every real
    // delivery is rejected and collections silently stop being credited.
    process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
    const config = readFlutterwaveConfig("sandbox");
    expect(config.configured).toBe(true);
    if (config.configured) expect(config.credentials.secretHash).toBeNull();
  });

  it("surfaces the mismatch as a throw the registry handles, not as unconfigured", () => {
    // Deliberately different from "no credentials": a wrong key is an active
    // misconfiguration, and conflating the two would hide it in the same message as
    // the expected FLW-CRED state.
    process.env.COLLECT_FLW_SECRET_KEY = LIVE_KEY;
    expect(() => readFlutterwaveConfig("sandbox")).toThrow(KeyEnvironmentMismatchError);
  });

  it("defaults the host and namespaces our references", () => {
    process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
    const config = readFlutterwaveConfig("sandbox");
    if (!config.configured) throw new Error("expected configured");
    expect(config.settings.baseUrl).toBe("https://api.flutterwave.com");
    // The prefix keeps Collect references from colliding with the consumer app's in
    // the same provider account, which matters because `tx_ref` is how a webhook is
    // attributed and the two products share nothing else.
    expect(config.settings.referencePrefix).toBe("PPC");
  });

  it("strips a trailing slash from a configured host", () => {
    // Otherwise every path becomes a double slash, which some gateways 404.
    process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
    process.env.COLLECT_FLW_BASE_URL = "https://api.flutterwave.com///";
    const config = readFlutterwaveConfig("sandbox");
    if (!config.configured) throw new Error("expected configured");
    expect(config.settings.baseUrl).toBe("https://api.flutterwave.com");
  });

  it("refuses a timeout outside a sane band", () => {
    /*
     * A one-millisecond timeout on a money-moving call is not a fast failure — it is
     * an `indeterminate` outcome on every request, meaning payouts that may or may
     * not have been sent. An unbounded one holds a connection open indefinitely.
     */
    process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
    for (const value of ["0", "1", "999", "120001", "abc", "30.5", "-1"]) {
      process.env.COLLECT_FLW_TIMEOUT_MS = value;
      expect(() => readFlutterwaveConfig("sandbox"), value).toThrow(ConfigError);
    }
    process.env.COLLECT_FLW_TIMEOUT_MS = "15000";
    const config = readFlutterwaveConfig("sandbox");
    if (!config.configured) throw new Error("expected configured");
    expect(config.settings.timeoutMs).toBe(15_000);
  });

  it("requires a proxy url once proxy egress is selected", () => {
    // Selecting proxy mode without a url would silently fall back to direct egress,
    // which is the exact case the static-egress work exists to prevent: the payout
    // leaves from an unwhitelisted address and is rejected by the provider.
    process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
    process.env.COLLECT_FLW_EGRESS_MODE = "proxy";
    expect(() => readFlutterwaveConfig("sandbox")).toThrow(ConfigError);
    process.env.COLLECT_FLW_EGRESS_PROXY_URL = "https://egress.internal";
    const config = readFlutterwaveConfig("sandbox");
    if (!config.configured) throw new Error("expected configured");
    expect(config.settings.egress).toEqual({
      mode: "proxy",
      proxyUrl: "https://egress.internal",
    });
  });

  it("refuses an unrecognised egress mode or virtual-account mode", () => {
    process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
    process.env.COLLECT_FLW_EGRESS_MODE = "tunnel";
    expect(() => readFlutterwaveConfig("sandbox")).toThrow(ConfigError);
    delete process.env.COLLECT_FLW_EGRESS_MODE;
    process.env.COLLECT_VA_MODE = "static_only";
    expect(() => readFlutterwaveConfig("sandbox")).toThrow(ConfigError);
  });

  it("defaults virtual accounts to dynamic only", () => {
    // Static accounts depend on how the provider identifies their owner, which is
    // unconfirmed (`FLW-VA-STATIC-IDENTITY`). Dynamic is the mode we can reason about.
    process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
    const config = readFlutterwaveConfig("sandbox");
    if (!config.configured) throw new Error("expected configured");
    expect(config.settings.vaMode).toBe("dynamic_only");
  });

  it("never puts a credential into the settings half of the result", () => {
    // Settings are safe to log and to expose through diagnostics; credentials are
    // not. Keeping them in separate objects makes "log the settings" safe by shape
    // rather than by remembering to redact.
    process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
    process.env.COLLECT_FLW_SECRET_HASH = "hash-value";
    const config = readFlutterwaveConfig("sandbox");
    if (!config.configured) throw new Error("expected configured");
    const serialised = JSON.stringify(config.settings);
    expect(serialised).not.toContain(BODY);
    expect(serialised).not.toContain("hash-value");
  });
});

describe("choosing a merchant structure", () => {
  it("has no default, because the choice decides where money goes", () => {
    /*
     * The three candidate structures differ in whether PulsePay ever holds a
     * merchant's funds, which changes the ledger and the regulatory posture. A
     * default would be a business decision made by omission, and it would produce an
     * integration that looks like it works while settling funds the wrong way.
     */
    expect(() => merchantStructure()).toThrow(ConfigError);
    try {
      merchantStructure();
    } catch (error) {
      expect((error as Error).message).toMatch(/FLW-MERCHANT-STRUCTURE/);
    }
  });

  it("accepts each documented candidate", () => {
    for (const structure of MERCHANT_STRUCTURES) {
      process.env.COLLECT_FLW_MERCHANT_STRUCTURE = structure;
      expect(merchantStructure()).toBe(structure);
    }
  });

  it("refuses a value outside the candidate set", () => {
    process.env.COLLECT_FLW_MERCHANT_STRUCTURE = "direct_settlement";
    expect(() => merchantStructure()).toThrow(ConfigError);
  });

  it("answers null without throwing, for diagnostics", () => {
    // The health endpoint must be able to report "undecided" without a try/catch,
    // because a diagnostic that throws is a diagnostic that stops being called.
    expect(merchantStructureOrNull()).toBeNull();
    process.env.COLLECT_FLW_MERCHANT_STRUCTURE = "nonsense";
    expect(merchantStructureOrNull()).toBeNull();
    process.env.COLLECT_FLW_MERCHANT_STRUCTURE = "platform_of_record";
    expect(merchantStructureOrNull()).toBe("platform_of_record");
  });
});
