/**
 * Error classification.
 *
 * This is the highest-consequence logic in the provider layer. Getting a timeout
 * wrong on a money-moving call is the difference between charging a customer once
 * and charging them twice, so every branch is asserted explicitly rather than
 * inferred from a happy-path test.
 */
import { describe, expect, it } from "vitest";
import { createFlutterwaveClient } from "./client.js";
import { BANKS, TRANSFERS, TRANSACTIONS } from "./endpoints.js";
import {
  DOC_ERROR_ENVELOPE,
  createTransportDouble,
  timeoutError,
} from "../../../__tests__/support/providerDouble.js";
import type { FlutterwaveSettings } from "../../../config/flutterwave.js";

const settings: FlutterwaveSettings = {
  baseUrl: "https://api.flutterwave.test",
  timeoutMs: 5_000,
  environment: "sandbox",
  referencePrefix: "PPC",
  vaMode: "dynamic_only",
  egress: { mode: "direct", proxyUrl: null },
};

const credentials = {
  secretKey: "FLWSECK_TEST-abc123-X",
  publicKey: null,
  secretHash: "test-hash",
};

function client() {
  const transport = createTransportDouble();
  return { transport, client: createFlutterwaveClient(credentials, settings, transport.fetch) };
}

describe("request construction", () => {
  it("sends the secret key as a bearer token", async () => {
    const { transport, client: sut } = client();
    transport.reply(200, { status: "success", data: [] });
    await sut.request({ endpoint: BANKS.list, pathParams: { country: "NG" }, semantics: "read" });
    expect(transport.lastCall()!.headers.Authorization).toBe(`Bearer ${credentials.secretKey}`);
  });

  it("substitutes path parameters and appends query parameters", async () => {
    const { transport, client: sut } = client();
    transport.reply(200, { status: "success", data: {} });
    await sut.request({
      endpoint: TRANSACTIONS.verifyByReference,
      query: { tx_ref: "PPC-INV-001" },
      semantics: "read",
    });
    expect(transport.lastCall()!.url).toBe(
      "https://api.flutterwave.test/v3/transactions/verify_by_reference?tx_ref=PPC-INV-001",
    );
  });

  it("url-encodes a path parameter", async () => {
    const { transport, client: sut } = client();
    transport.reply(200, { status: "success", data: {} });
    await sut.request({
      endpoint: TRANSACTIONS.verifyById,
      pathParams: { id: "a/b c" },
      semantics: "read",
    });
    expect(transport.lastCall()!.url).toContain("a%2Fb%20c");
  });

  it("omits undefined query parameters rather than sending the string undefined", async () => {
    const { transport, client: sut } = client();
    transport.reply(200, { status: "success", data: [] });
    await sut.request({
      endpoint: TRANSACTIONS.list,
      query: { page: 1, from: undefined },
      semantics: "read",
    });
    expect(transport.lastCall()!.url).not.toContain("undefined");
  });

  it("refuses a money-moving call with no reference", async () => {
    // Without a reference an indeterminate outcome cannot be resolved, which turns a
    // recoverable situation into a manual investigation. A programmer error worth
    // being strict about.
    const { client: sut } = client();
    await expect(
      sut.request({ endpoint: TRANSFERS.create, semantics: "money_moving", body: {} }),
    ).rejects.toThrow(/must supply a reference/);
  });
});

describe("transport failure", () => {
  it("is a retryable error for a read", async () => {
    const { transport, client: sut } = client();
    transport.failWith(timeoutError());
    const result = await sut.request({
      endpoint: BANKS.list,
      pathParams: { country: "NG" },
      semantics: "read",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") {
      expect(result.retryable).toBe(true);
      expect(result.message).toMatch(/timed out/);
    }
  });

  it("is INDETERMINATE for a money-moving call", async () => {
    // The single most important assertion in this file. A timeout on a transfer
    // tells us nothing about whether money moved, and treating it as failure invites
    // a retry that pays twice.
    const { transport, client: sut } = client();
    transport.failWith(timeoutError());
    const result = await sut.request({
      endpoint: TRANSFERS.create,
      semantics: "money_moving",
      reference: "PPC-PO-1",
      body: {},
    });
    expect(result.outcome).toBe("indeterminate");
    if (result.outcome === "indeterminate") {
      expect(result.reference).toBe("PPC-PO-1");
      expect(result.reason).toMatch(/unknown/i);
      // It must not read as a failure to anyone skimming a log.
      expect(result.reason).not.toMatch(/\bfailed\b/i);
    }
  });

  it("is indeterminate for a dropped connection too, not only a timeout", async () => {
    const { transport, client: sut } = client();
    transport.failWith(new Error("socket hang up"));
    const result = await sut.request({
      endpoint: TRANSFERS.create,
      semantics: "money_moving",
      reference: "PPC-PO-2",
      body: {},
    });
    expect(result.outcome).toBe("indeterminate");
  });
});

describe("HTTP status classification", () => {
  it("treats 401 and 403 as a non-retryable credential problem", async () => {
    for (const status of [401, 403]) {
      const { transport, client: sut } = client();
      transport.reply(status, { status: "error", message: "Unauthorized" });
      const result = await sut.request({
        endpoint: BANKS.list,
        pathParams: { country: "NG" },
        semantics: "read",
      });
      expect(result.outcome).toBe("error");
      if (result.outcome === "error") {
        expect(result.code).toBe("provider_unauthorized");
        expect(result.retryable).toBe(false);
        // Must point at configuration, not read as a declined payment.
        expect(result.message).toMatch(/COLLECT_FLW_SECRET_KEY/);
      }
    }
  });

  it("treats 429 as retryable", async () => {
    const { transport, client: sut } = client();
    transport.reply(429, { status: "error", message: "Too many requests" });
    const result = await sut.request({
      endpoint: BANKS.list,
      pathParams: { country: "NG" },
      semantics: "read",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") expect(result.retryable).toBe(true);
  });

  it("treats a 5xx on a read as retryable", async () => {
    const { transport, client: sut } = client();
    transport.reply(503, { status: "error", message: "Service unavailable" });
    const result = await sut.request({
      endpoint: BANKS.list,
      pathParams: { country: "NG" },
      semantics: "read",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") expect(result.retryable).toBe(true);
  });

  it("treats a 5xx on a money-moving call as indeterminate", async () => {
    // The request reached Flutterwave. What it did with it is unknown.
    const { transport, client: sut } = client();
    transport.reply(500, { status: "error", message: "Internal error" });
    const result = await sut.request({
      endpoint: TRANSFERS.create,
      semantics: "money_moving",
      reference: "PPC-PO-3",
      body: {},
    });
    expect(result.outcome).toBe("indeterminate");
    if (result.outcome === "indeterminate") expect(result.reference).toBe("PPC-PO-3");
  });

  it("treats a 4xx with a message as a decline, not an error", async () => {
    // A stated business reason is a decision. Retrying it is pointless, and calling
    // it an error would suggest otherwise.
    const { transport, client: sut } = client();
    transport.reply(400, { status: "error", message: "Invalid account number provided" });
    const result = await sut.request({
      endpoint: TRANSFERS.create,
      semantics: "money_moving",
      reference: "PPC-PO-4",
      body: {},
    });
    expect(result.outcome).toBe("declined");
    if (result.outcome === "declined") {
      expect(result.message).toBe("Invalid account number provided");
    }
  });

  it("treats 404 as a non-retryable not-found", async () => {
    const { transport, client: sut } = client();
    transport.reply(404, { status: "error", message: "No such transaction" });
    const result = await sut.request({
      endpoint: TRANSACTIONS.verifyById,
      pathParams: { id: "1" },
      semantics: "read",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") {
      expect(result.code).toBe("provider_not_found");
      expect(result.retryable).toBe(false);
    }
  });
});

describe("envelope handling", () => {
  it("honours status:error even on HTTP 200", async () => {
    // v3 does this, so the envelope is authoritative over the status code.
    const { transport, client: sut } = client();
    transport.reply(200, DOC_ERROR_ENVELOPE);
    const result = await sut.request({
      endpoint: BANKS.list,
      pathParams: { country: "NG" },
      semantics: "read",
    });
    expect(result.outcome).toBe("declined");
    if (result.outcome === "declined") {
      expect(result.message).toBe("Invalid account number provided");
    }
  });

  it("returns the data payload on success", async () => {
    const { transport, client: sut } = client();
    transport.reply(200, { status: "success", data: { hello: "world" } });
    const result = await sut.request<{ hello: string }>({
      endpoint: BANKS.list,
      pathParams: { country: "NG" },
      semantics: "read",
    });
    expect(result.outcome).toBe("success");
    if (result.outcome === "success") expect(result.value.hello).toBe("world");
  });

  it("treats an unreadable 2xx body as indeterminate for a money-moving call", async () => {
    // Usually a proxy or an error page in front of the API. The request may or may
    // not have reached Flutterwave.
    const { transport, client: sut } = client();
    transport.replyRaw(200, "<html>gateway</html>");
    const result = await sut.request({
      endpoint: TRANSFERS.create,
      semantics: "money_moving",
      reference: "PPC-PO-5",
      body: {},
    });
    expect(result.outcome).toBe("indeterminate");
  });

  it("treats an unreadable 2xx body as a retryable error for a read", async () => {
    const { transport, client: sut } = client();
    transport.replyRaw(200, "<html>gateway</html>");
    const result = await sut.request({
      endpoint: BANKS.list,
      pathParams: { country: "NG" },
      semantics: "read",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") expect(result.retryable).toBe(true);
  });

  it("treats success-with-no-data as indeterminate for a money-moving call", async () => {
    const { transport, client: sut } = client();
    transport.reply(200, { status: "success", message: "ok" });
    const result = await sut.request({
      endpoint: TRANSFERS.create,
      semantics: "money_moving",
      reference: "PPC-PO-6",
      body: {},
    });
    expect(result.outcome).toBe("indeterminate");
  });
});

describe("secret handling", () => {
  it("never puts the secret key in a returned message", async () => {
    const { transport, client: sut } = client();
    transport.reply(401, { status: "error", message: "Unauthorized" });
    const result = await sut.request({
      endpoint: BANKS.list,
      pathParams: { country: "NG" },
      semantics: "read",
    });
    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain(credentials.secretKey);
    expect(serialised).not.toContain("FLWSECK");
  });

  it("does not echo a raw error body verbatim when it is enormous", async () => {
    const { transport, client: sut } = client();
    transport.replyRaw(400, "x".repeat(5000));
    const result = await sut.request({
      endpoint: TRANSACTIONS.verifyById,
      pathParams: { id: "1" },
      semantics: "read",
    });
    expect(JSON.stringify(result).length).toBeLessThan(1200);
  });
});
