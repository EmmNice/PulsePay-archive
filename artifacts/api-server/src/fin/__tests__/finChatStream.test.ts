import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NdjsonDecoder } from "@workspace/fin-voice";
import { CLOUDFRONT_ORIGIN_READ_TIMEOUT_MS, FIN_PLAIN_RESPONSE_WATCHDOG_MS, FIN_STREAM_PING_MS } from "../../ai/finTimeouts.js";
import { cleanRequestId, clearRuns, runFor, sendFinRunAsJson, streamFinRun } from "../chatRuns.js";

/** Enough of an Express response to capture what is written. */
class FakeRes extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  written = "";
  writableEnded = false;
  destroyed = false;
  headersSent = false;
  jsonBody: unknown = null;
  status(code: number) {
    this.statusCode = code;
    return this;
  }
  setHeader(k: string, v: string) {
    this.headers[k.toLowerCase()] = v;
  }
  flushHeaders() {
    this.headersSent = true;
  }
  write(chunk: string) {
    this.written += chunk;
    return true;
  }
  end() {
    this.writableEnded = true;
    this.emit("close");
  }
  json(body: unknown) {
    this.headersSent = true;
    this.jsonBody = body;
  }
  events() {
    const d = new NdjsonDecoder();
    return [...d.push(this.written), ...d.end()] as Array<Record<string, unknown>>;
  }
}

afterEach(() => {
  clearRuns();
  vi.useRealTimers();
});

describe("streamed Fin answers", () => {
  it("sends each sentence as it is ready, then the final answer with its sentences", () => {
    const res = new FakeRes();
    const { run } = runFor("u1", "fr_abcdefgh12");
    streamFinRun(res, run);
    run.sentence("Clear Fairmoney first.");
    run.sentence("It charges 10% a month.");
    run.responder().json({ reply: "Clear Fairmoney first. It charges 10% a month.", actions: [{ id: "fa_1" }] });
    const events = res.events();
    expect(events.map((e) => e.type)).toEqual(["start", "sentence", "sentence", "final"]);
    expect(events[1]).toEqual({ type: "sentence", index: 0, text: "Clear Fairmoney first." });
    expect(events[3]).toMatchObject({ status: 200, actions: [{ id: "fa_1" }], sentences: ["Clear Fairmoney first.", "It charges 10% a month."] });
    expect(res.headers["content-type"]).toContain("application/x-ndjson");
    // Keeps the compression middleware from buffering the stream.
    expect(res.headers["cache-control"]).toContain("no-transform");
    expect(res.writableEnded).toBe(true);
  });

  it("pings while Fin is working, so CloudFront and the phone see a live connection", () => {
    vi.useFakeTimers();
    const res = new FakeRes();
    const { run } = runFor("u1", "fr_abcdefgh12");
    streamFinRun(res, run, FIN_STREAM_PING_MS);
    vi.advanceTimersByTime(FIN_STREAM_PING_MS * 3 + 10);
    expect(res.events().filter((e) => e.type === "ping")).toHaveLength(3);
    expect(FIN_STREAM_PING_MS).toBeLessThan(CLOUDFRONT_ORIGIN_READ_TIMEOUT_MS / 3);
  });

  it("lets a retry after a dropped connection pick up the same answer, without asking again", () => {
    const first = new FakeRes();
    const a = runFor("u1", "fr_abcdefgh12");
    expect(a.existing).toBe(false);
    streamFinRun(first, a.run);
    a.run.sentence("Clear Fairmoney first.");
    first.emit("close"); // the phone lost signal

    const retry = new FakeRes();
    const b = runFor("u1", "fr_abcdefgh12");
    expect(b.existing).toBe(true);
    expect(b.run).toBe(a.run);
    streamFinRun(retry, b.run);
    a.run.sentence("It charges 10% a month.");
    a.run.responder().json({ reply: "Clear Fairmoney first. It charges 10% a month." });
    expect(retry.events().filter((e) => e.type === "sentence").map((e) => e.index)).toEqual([0, 1]);
    expect(retry.events().at(-1)).toMatchObject({ type: "final", status: 200 });
  });

  it("answers a retry after completion straight from the stored answer", () => {
    const { run } = runFor("u1", "fr_abcdefgh12");
    run.responder().status(200).json({ reply: "Done." });
    const late = new FakeRes();
    const again = runFor("u1", "fr_abcdefgh12");
    expect(again.existing).toBe(true);
    sendFinRunAsJson(late, again.run);
    expect(late.jsonBody).toEqual({ reply: "Done." });
  });

  it("keeps runs private to their customer", () => {
    runFor("u1", "fr_abcdefgh12").run.responder().json({ reply: "Private." });
    expect(runFor("u2", "fr_abcdefgh12").existing).toBe(false);
  });

  it("accepts only well-formed request ids", () => {
    expect(cleanRequestId("fr_abcdefgh12")).toBe("fr_abcdefgh12");
    for (const bad of ["short", "has space here", "x".repeat(65), 42, null, "../../etc"]) expect(cleanRequestId(bad)).toBeNull();
    // Without an id there is nothing to resume, and nothing is stored.
    expect(runFor("u1", null).existing).toBe(false);
  });

  it("carries an error status inside the stream rather than as a broken connection", () => {
    const res = new FakeRes();
    const { run } = runFor("u1", null);
    streamFinRun(res, run);
    run.responder().status(404).json({ reply: "Wallet not found." });
    expect(res.statusCode).toBe(200);
    expect(res.events().at(-1)).toMatchObject({ type: "final", status: 404, reply: "Wallet not found." });
  });
});

describe("plain answers fit inside CloudFront's read timeout", () => {
  it("answers a non-streamed question before CloudFront would give up", () => {
    expect(FIN_PLAIN_RESPONSE_WATCHDOG_MS).toBeLessThan(CLOUDFRONT_ORIGIN_READ_TIMEOUT_MS);
    const infra = readFileSync(join(import.meta.dirname, "..", "..", "..", "..", "..", "infra", "lib", "environment-stack.ts"), "utf8");
    expect(infra).toContain(`readTimeout: Duration.seconds(${CLOUDFRONT_ORIGIN_READ_TIMEOUT_MS / 1000})`);
  });

  it("the money-chat route streams when asked and resumes by request id", () => {
    const routes = readFileSync(join(import.meta.dirname, "..", "..", "routes", "routes.ts"), "utf8");
    const at = routes.indexOf('app.post("/api/ai/money-chat"');
    const block = routes.slice(at, at + 3000);
    expect(block).toContain("req.body?.stream === true");
    expect(block).toContain("runFor(getUserId(req), cleanRequestId(req.body?.requestId))");
    expect(block).toContain("if (existing) return;");
    expect(block).toContain("onSentence: streaming ? (text) => run.sentence(text) : undefined");
  });
});
