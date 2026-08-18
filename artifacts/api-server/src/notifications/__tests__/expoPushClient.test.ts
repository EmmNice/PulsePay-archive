import http from "http";
import type { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chunk, getPushReceipts, sendPushNotifications, type ExpoMessage } from "../expoPushClient";
import { MAX_MESSAGES_PER_SEND, MAX_TICKETS_PER_RECEIPT_QUERY } from "../config";

/**
 * Driven against a real HTTP server rather than a stubbed `fetch`, matching
 * session-regeneration-mechanism.test.ts. It exercises the actual request the client
 * builds — method, headers, JSON body, chunk boundaries — which a stub would only
 * assert about.
 */

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

interface Received {
  path: string;
  auth: string | undefined;
  body: unknown;
}

let server: http.Server;
let received: Received[] = [];
/** Queue of responses; when empty, 200 with an echo of one ok ticket per message. */
let responses: { status: number; body: unknown }[] = [];
const saved = process.env.EXPO_ACCESS_TOKEN;

async function start(): Promise<void> {
  received = [];
  responses = [];
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      received.push({
        path: req.url ?? "",
        auth: req.headers.authorization,
        body,
      });

      const queued = responses.shift();
      if (queued) {
        res.writeHead(queued.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(queued.body));
        return;
      }

      const messages = Array.isArray(body) ? body : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: messages.map((_m, i) => ({ status: "ok", id: `tk-${received.length}-${i}` })),
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  process.env.EXPO_PUSH_SEND_URL = `http://127.0.0.1:${port}/send`;
  process.env.EXPO_PUSH_RECEIPTS_URL = `http://127.0.0.1:${port}/receipts`;
}

const message = (i: number): ExpoMessage => ({
  to: `ExponentPushToken[${i}]`,
  title: "t",
  body: "b",
});

beforeEach(async () => {
  delete process.env.EXPO_ACCESS_TOKEN;
  await start();
});

afterEach(async () => {
  if (saved === undefined) delete process.env.EXPO_ACCESS_TOKEN;
  else process.env.EXPO_ACCESS_TOKEN = saved;
  delete process.env.EXPO_PUSH_SEND_URL;
  delete process.env.EXPO_PUSH_RECEIPTS_URL;
  if (server?.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("chunk", () => {
  it("splits exactly on the boundary", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([1, 2, 3, 4], 2)).toEqual([[1, 2], [3, 4]]);
  });

  it("returns nothing for nothing, and refuses a nonsense size", () => {
    expect(chunk([], 10)).toEqual([]);
    expect(() => chunk([1], 0)).toThrow();
  });
});

describe("sending", () => {
  /*
   * Exceeding 100 is a 400 for the WHOLE request, so an over-long array loses every
   * message in it rather than the surplus. That makes this boundary the difference
   * between all notifications arriving and none.
   */
  it("never puts more than 100 messages in one request", async () => {
    const messages = Array.from({ length: 250 }, (_, i) => message(i));
    const tickets = await sendPushNotifications(messages);

    expect(received).toHaveLength(3);
    for (const request of received) {
      expect((request.body as unknown[]).length).toBeLessThanOrEqual(MAX_MESSAGES_PER_SEND);
    }
    expect((received[0].body as unknown[]).length).toBe(100);
    expect((received[2].body as unknown[]).length).toBe(50);
    // One ticket per message, so the caller can align them positionally.
    expect(tickets).toHaveLength(250);
  });

  it("sends a single request for a single message", async () => {
    const tickets = await sendPushNotifications([message(1)]);
    expect(received).toHaveLength(1);
    expect(tickets).toHaveLength(1);
    expect(tickets[0].status).toBe("ok");
  });

  it("makes no request at all for an empty batch", async () => {
    expect(await sendPushNotifications([])).toEqual([]);
    expect(received).toHaveLength(0);
  });

  it("sends the access token when configured, and omits it when not", async () => {
    await sendPushNotifications([message(1)]);
    expect(received[0].auth).toBeUndefined();

    process.env.EXPO_ACCESS_TOKEN = "  secret-token  ";
    await sendPushNotifications([message(2)]);
    // Trimmed, because a pasted value arrives with whitespace.
    expect(received[1].auth).toBe("Bearer secret-token");
  });

  /*
   * A failed chunk must yield error tickets for its whole slice rather than a shorter
   * array. A short array silently misaligns every ticket after the gap, which
   * attributes failures — and token disabling — to the wrong devices.
   */
  it("keeps the ticket array aligned when a chunk fails outright", async () => {
    responses = [{ status: 400, body: { errors: [{ code: "BAD" }] } }];
    const messages = Array.from({ length: 150 }, (_, i) => message(i));

    const tickets = await sendPushNotifications(messages);

    expect(tickets).toHaveLength(150);
    const failed = tickets.filter((t) => t.status === "error");
    expect(failed.length).toBe(100);
  });

  it("does not retry a 400", async () => {
    responses = [{ status: 400, body: { errors: [] } }];
    await sendPushNotifications([message(1)]);
    // One attempt only; repeating a malformed request cannot help.
    expect(received).toHaveLength(1);
  });

  it("retries a 503 and succeeds on a later attempt", async () => {
    responses = [
      { status: 503, body: { errors: [] } },
      { status: 503, body: { errors: [] } },
    ];
    const tickets = await sendPushNotifications([message(1)]);

    expect(received.length).toBeGreaterThanOrEqual(3);
    expect(tickets[0].status).toBe("ok");
  });

  it("retries a 429", async () => {
    responses = [{ status: 429, body: { errors: [] } }];
    const tickets = await sendPushNotifications([message(1)]);
    expect(received.length).toBeGreaterThanOrEqual(2);
    expect(tickets[0].status).toBe("ok");
  });

  it("pads rather than misaligns when Expo returns the wrong ticket count", async () => {
    responses = [{ status: 200, body: { data: [{ status: "ok", id: "only-one" }] } }];
    const tickets = await sendPushNotifications([message(1), message(2), message(3)]);

    expect(tickets).toHaveLength(3);
    expect(tickets.every((t) => t.status === "error")).toBe(true);
  });

  it("treats an undocumented 200 body as transient and retries it", async () => {
    /*
     * In practice this is a proxy or gateway page rather than Expo, so it is retried.
     * One malformed response followed by a good one must therefore still succeed.
     */
    responses = [{ status: 200, body: "not the documented shape" }];
    const tickets = await sendPushNotifications([message(1)]);

    expect(received.length).toBeGreaterThanOrEqual(2);
    expect(tickets[0].status).toBe("ok");
  });

  it("degrades to an error ticket rather than throwing when every attempt fails", async () => {
    // Enough to exhaust the retries, so the failure has to be reported not raised.
    responses = Array.from({ length: 6 }, () => ({
      status: 200,
      body: "not the documented shape",
    }));

    const tickets = await sendPushNotifications([message(1)]);

    expect(tickets).toHaveLength(1);
    expect(tickets[0].status).toBe("error");
  });
});

describe("receipts", () => {
  it("never asks about more than 1000 tickets in one request", async () => {
    const ids = Array.from({ length: 2400 }, (_, i) => `tk-${i}`);
    responses = [
      { status: 200, body: { data: {} } },
      { status: 200, body: { data: {} } },
      { status: 200, body: { data: {} } },
    ];

    await getPushReceipts(ids);

    expect(received).toHaveLength(3);
    for (const request of received) {
      const { ids: sent } = request.body as { ids: string[] };
      expect(sent.length).toBeLessThanOrEqual(MAX_TICKETS_PER_RECEIPT_QUERY);
    }
  });

  it("returns receipts keyed by ticket id", async () => {
    responses = [
      {
        status: 200,
        body: {
          data: {
            "tk-1": { status: "ok" },
            "tk-2": { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } },
          },
        },
      },
    ];

    const receipts = await getPushReceipts(["tk-1", "tk-2", "tk-3"]);

    expect(receipts["tk-1"].status).toBe("ok");
    expect(receipts["tk-2"].status).toBe("error");
    /*
     * Absent, not errored. Expo omits tickets it has no answer for yet, and reading
     * that as a failure would disable a live device on the strength of silence.
     */
    expect(receipts["tk-3"]).toBeUndefined();
  });

  it("makes no request for an empty list", async () => {
    expect(await getPushReceipts([])).toEqual({});
    expect(received).toHaveLength(0);
  });

  it("returns nothing rather than inventing errors when the query fails", async () => {
    responses = [{ status: 400, body: { errors: [] } }];
    // An unresolved ticket is retried next sweep; a synthetic error would disable
    // tokens because of a network fault.
    expect(await getPushReceipts(["tk-1"])).toEqual({});
  });
});
