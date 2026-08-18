/**
 * The request and response types the whole HTTP layer is written against.
 *
 * WHY NOT EXPRESS
 *
 *   Express 5 is already in this monorepo and `artifacts/api-server` uses it, so this
 *   is a deliberate divergence rather than an unavailable dependency. The cost is
 *   real: a developer moving between the two packages meets two HTTP styles. Three
 *   things bought it.
 *
 *   1. THE RAW BODY IS PART OF THE TYPE. `InboundWebhookContext` requires `rawBody`,
 *      and the confirmed Flutterwave signature scheme may turn out to be an HMAC over
 *      the exact bytes (`FLW-WEBHOOK-SIG` is still open). `express.json()` consumes
 *      the stream; the standard workaround is a `verify` callback that stashes the
 *      buffer, which works and is invisible in review — and the day someone adds a
 *      second body parser or reorders middleware, `rawBody` becomes `undefined` and
 *      the likely "fix" is to verify against re-serialised JSON, which is not the same
 *      bytes. Here it cannot go missing, because a request cannot be constructed
 *      without it.
 *
 *   2. HANDLERS ARE FUNCTIONS. A test calls one with a `CollectRequest` and asserts on
 *      the returned `HttpResponse` — no socket, no port, no supertest. That matches
 *      how the rest of this package is tested and keeps the suite fast and
 *      deterministic.
 *
 *   3. THE MIDDLEWARE ORDER IS A LITERAL ARRAY. It is the security boundary, so it
 *      should be one reviewable list rather than `app.use()` calls whose effective
 *      order depends on import order and router mounting.
 *
 * A `node:http` adapter sits at the edge (`server.ts`). Nothing above it knows about
 * sockets, so putting Express in front later would be an adapter change.
 */
import { ApiError, errors } from "./errors.js";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export function isHttpMethod(value: string): value is HttpMethod {
  return (HTTP_METHODS as readonly string[]).includes(value);
}

/**
 * One inbound request.
 *
 * `rawBody` is always present — empty for a GET — so signature verification has the
 * exact bytes and never a re-serialisation of them.
 */
export interface CollectRequest {
  readonly method: HttpMethod;
  /** Path only, no query string. NOT percent-decoded: the router decodes per segment. */
  readonly path: string;
  readonly query: ReadonlyMap<string, string>;
  /** Lower-cased keys, as `node:http` provides them. */
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly rawBody: Buffer;
  readonly ip: string | null;
  /** Correlates log lines, audit rows and the response header. */
  readonly requestId: string;
  /** Whether the connection reached us over TLS, directly or via a trusted proxy. */
  readonly secure: boolean;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** Serialised as JSON. `undefined` sends no body at all. */
  readonly body: unknown;
}

export const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): HttpResponse => ({ status, body, headers });

export const noContent = (headers: Record<string, string> = {}): HttpResponse => ({
  status: 204,
  body: undefined,
  headers,
});

/**
 * Read a single header value.
 *
 * A repeated header arrives as an array, and taking the first is the only safe
 * reading: joining them would let an attacker who can inject a second `Authorization`
 * or `X-Idempotency-Key` produce a value neither the proxy nor we intended. Header
 * names are matched case-insensitively because HTTP does not distinguish them.
 */
export function header(request: CollectRequest, name: string): string | null {
  const value = request.headers[name.toLowerCase()];
  if (value === undefined) return null;
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined ? null : first;
}

/** Whether a header appeared more than once. Some are a hard error when repeated. */
export function headerRepeated(request: CollectRequest, name: string): boolean {
  const value = request.headers[name.toLowerCase()];
  return Array.isArray(value) && value.length > 1;
}

/**
 * The largest body any route accepts.
 *
 * Enforced while reading the socket as well as here. A merchant's payload is a few
 * kilobytes; a provider's webhook is smaller. The limit exists so a single request
 * cannot buffer megabytes of memory before validation gets a say.
 */
export const MAX_BODY_BYTES = 256 * 1024;

export class BodyTooLargeError extends ApiError {
  constructor(limit: number) {
    super("validation_error", `The request body exceeds the ${limit} byte limit.`);
  }
}

/**
 * Parse a JSON body.
 *
 * Deliberately strict about the top level being an object. A JSON body of `null`,
 * `7` or `"text"` is syntactically valid and semantically meaningless to every route
 * here, and letting it through means each handler re-discovers that its `body.amount`
 * read threw on a non-object.
 */
export function parseJsonBody(request: CollectRequest): Record<string, unknown> {
  if (request.rawBody.byteLength === 0) {
    // An absent body is an empty object rather than an error, so a POST whose fields
    // are all optional does not need a `{}` from the caller. Validation still runs.
    return {};
  }
  if (request.rawBody.byteLength > MAX_BODY_BYTES) throw new BodyTooLargeError(MAX_BODY_BYTES);

  const contentType = header(request, "content-type");
  if (contentType && !/^application\/(\w+\+)?json\b/i.test(contentType)) {
    throw errors.validation(
      `Content-Type must be application/json, received "${contentType}".`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(request.rawBody.toString("utf8"));
  } catch {
    /*
     * The parser's own message is not returned. It quotes the offending input, which
     * on this API could echo part of a request body back into a response and into
     * whatever log captures it.
     */
    throw errors.validation("The request body is not valid JSON.");
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw errors.validation("The request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

/** Split a URL into a path and its query parameters, without decoding the path. */
export function splitUrl(url: string): { path: string; query: Map<string, string> } {
  const queryStart = url.indexOf("?");
  const path = queryStart === -1 ? url : url.slice(0, queryStart);
  const query = new Map<string, string>();
  if (queryStart !== -1) {
    const params = new URLSearchParams(url.slice(queryStart + 1));
    // Last value wins for a repeated key, matching URLSearchParams.get, and recorded
    // as a single value so no handler has to consider the array case.
    for (const [key, value] of params) query.set(key, value);
  }
  // A trailing slash is normalised away so `/v1/payments` and `/v1/payments/` are one
  // route rather than two, the second of which would 404 for no reason a caller can see.
  const normalised = path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/, "") : path;
  return { path: normalised === "" ? "/" : normalised, query };
}
