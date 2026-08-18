/**
 * The `node:http` adapter.
 *
 * The ONLY file that touches a socket. Everything above it is functions over
 * `CollectRequest` and `HttpResponse`, which is what makes the rest of the HTTP layer
 * testable without binding a port — and what would make putting Express or a different
 * runtime in front an adapter change rather than a rewrite.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { CollectApp } from "../app.js";
import {
  type CollectRequest,
  MAX_BODY_BYTES,
  isHttpMethod,
  splitUrl,
} from "./request.js";

/**
 * Read the body with a hard ceiling, enforced while reading.
 *
 * Checking the length after buffering would mean a caller could make us hold an
 * arbitrary amount of memory before we objected, which is the whole attack. The socket
 * is destroyed rather than merely responded to: a client streaming gigabytes is not
 * going to read our polite 413.
 */
async function readBody(incoming: IncomingMessage): Promise<Buffer | "too_large"> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of incoming) {
    const buffer = chunk as Buffer;
    total += buffer.byteLength;
    if (total > MAX_BODY_BYTES) {
      incoming.destroy();
      return "too_large";
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Which client address to record.
 *
 * `X-Forwarded-For` is honoured only when the deployment declares it is behind a proxy
 * we control, and then only its FIRST entry — the leftmost is the original client, and
 * anything a client appends itself lands to the right of what our proxy wrote.
 * Trusting the header unconditionally would let any caller choose what we log and what
 * an IP-based control sees.
 */
function clientIp(incoming: IncomingMessage, trustProxy: boolean): string | null {
  if (trustProxy) {
    const forwarded = incoming.headers["x-forwarded-for"];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const candidate = first?.split(",")[0]?.trim();
    if (candidate) return candidate;
  }
  return incoming.socket.remoteAddress ?? null;
}

export interface ServeOptions {
  readonly port: number;
  readonly host?: string;
  readonly trustProxy?: boolean;
}

export function toCollectRequest(
  incoming: IncomingMessage,
  rawBody: Buffer,
  options: { readonly trustProxy: boolean },
): CollectRequest | null {
  const method = (incoming.method ?? "GET").toUpperCase();
  if (!isHttpMethod(method)) return null;

  const { path, query } = splitUrl(incoming.url ?? "/");

  return {
    method,
    path,
    query,
    headers: incoming.headers as Record<string, string | string[] | undefined>,
    rawBody,
    ip: clientIp(incoming, options.trustProxy),
    /*
     * A caller-supplied request id is echoed rather than trusted for anything.
     *
     * It makes a merchant's logs correlate with ours, which is genuinely useful during
     * an integration. It is bounded and sanitised because it ends up in a response
     * header and in log lines, and an unbounded value with control characters in it is a
     * log-injection primitive.
     */
    requestId: sanitiseRequestId(incoming.headers["x-request-id"]) ?? randomUUID(),
    // `encrypted` is present on a TLS socket. The proxy case is handled by the transport
    // middleware, which knows whether the forwarded header may be trusted.
    secure: Boolean((incoming.socket as { encrypted?: boolean }).encrypted),
  };
}

function sanitiseRequestId(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  if (!first) return null;
  const cleaned = first.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

export function serve(app: CollectApp, options: ServeOptions): Server {
  const trustProxy = options.trustProxy ?? false;

  const server = createServer(async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    try {
      const body = await readBody(incoming);
      if (body === "too_large") {
        outgoing.writeHead(413, { "content-type": "application/json; charset=utf-8" });
        outgoing.end(
          JSON.stringify({
            error: {
              code: "validation_error",
              message: `The request body exceeds the ${MAX_BODY_BYTES} byte limit.`,
              retryable: false,
            },
          }),
        );
        return;
      }

      const request = toCollectRequest(incoming, body, { trustProxy });
      if (!request) {
        outgoing.writeHead(405, { "content-type": "application/json; charset=utf-8" });
        outgoing.end(
          JSON.stringify({
            error: {
              code: "not_found",
              message: "Unsupported HTTP method.",
              retryable: false,
            },
          }),
        );
        return;
      }

      const response = await app.handle(request);
      const serialised = response.body === undefined ? "" : JSON.stringify(response.body);
      outgoing.writeHead(response.status, {
        ...response.headers,
        ...(serialised ? { "content-length": String(Buffer.byteLength(serialised)) } : {}),
      });
      outgoing.end(serialised);
    } catch (thrown) {
      /*
       * The last resort. `handleRequest` already converts anything thrown into a
       * response, so reaching here means the failure was in this adapter — a socket error
       * or a serialisation failure.
       *
       * The message is generic and the original is not written to the response. A driver
       * error here quotes SQL and connection details, and a stack trace names file paths.
       */
      if (!outgoing.headersSent) {
        outgoing.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        outgoing.end(
          JSON.stringify({
            error: {
              code: "internal_error",
              message: "An unexpected error occurred.",
              retryable: false,
            },
          }),
        );
      } else {
        outgoing.end();
      }
      // eslint-disable-next-line no-console
      console.error("collect-api transport failure", thrown);
    }
  });

  // Slightly above a typical 60s load-balancer idle timeout, so the balancer closes
  // connections rather than us racing it and producing spurious 502s.
  server.headersTimeout = 65_000;
  server.requestTimeout = 65_000;

  server.listen(options.port, options.host ?? "0.0.0.0");
  return server;
}
