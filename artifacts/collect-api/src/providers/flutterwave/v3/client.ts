/**
 * Flutterwave v3 HTTP client.
 *
 * Its whole job is turning transport reality into the four outcomes the provider
 * boundary defines, and getting the indeterminate case right.
 *
 * THE CLASSIFICATION THAT MATTERS
 *
 *   A timeout or a dropped connection tells you nothing about whether the server
 *   acted. For a read that is harmless — retry it. For a call that moves money it
 *   is the difference between a customer being charged once and twice.
 *
 *   So every request declares its semantics. A `read` that fails in transport is a
 *   retryable error. A `money_moving` call that fails in transport is
 *   **indeterminate**, carrying the reference to resolve it with. The consumer
 *   platform learned this the hard way and documents an httpStatus of 0 as
 *   "INDETERMINATE — never as a failure that justifies refunding a wallet"; the
 *   same rule is enforced here by the type system rather than by a comment.
 *
 * THE SECRET IS NEVER LOGGED, never included in an error, and never returned. The
 * only thing that leaves this module is a classified outcome.
 */
import type { FlutterwaveCredentials, FlutterwaveSettings } from "../../../config/flutterwave.js";
import {
  type ProviderResult,
  declined,
  failed,
  indeterminate,
  ok,
} from "../../types.js";
import { type EndpointSpec, buildPath } from "./endpoints.js";

/** v3 wraps everything in this envelope. */
export interface FlutterwaveEnvelope<T = unknown> {
  readonly status?: string;
  readonly message?: string;
  readonly data?: T;
}

/**
 * Whether a failed call may have changed state at the provider.
 *
 * `read`        — safe to retry; a transport failure means nothing happened.
 * `money_moving`— a transport failure leaves the outcome unknown.
 */
export type RequestSemantics = "read" | "money_moving";

export interface RequestOptions {
  readonly endpoint: EndpointSpec;
  readonly pathParams?: Readonly<Record<string, string | number>>;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
  readonly semantics: RequestSemantics;
  /**
   * The reference to quote when resolving an indeterminate outcome.
   *
   * Required for money-moving calls: an indeterminate result with nothing to query
   * by is unresolvable, which turns a recoverable situation into a manual
   * investigation.
   */
  readonly reference?: string;
}

export interface FlutterwaveClient {
  request<T>(options: RequestOptions): Promise<ProviderResult<T>>;
  readonly settings: FlutterwaveSettings;
}

/**
 * A fetch-shaped function.
 *
 * Injected so tests can drive the client without a network, and so payout traffic
 * can be routed through a fixed-IP egress transport without the client knowing.
 */
export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

function buildUrl(
  baseUrl: string,
  endpoint: EndpointSpec,
  pathParams: Readonly<Record<string, string | number>> | undefined,
  query: Readonly<Record<string, string | number | undefined>> | undefined,
): string {
  const path = buildPath(endpoint, pathParams ?? {});
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) search.set(key, String(value));
  }
  const suffix = search.toString();
  return `${baseUrl}${path}${suffix ? `?${suffix}` : ""}`;
}

/**
 * Map a transport-level failure.
 *
 * The one branch in this file that would be catastrophic to get wrong.
 */
function classifyTransportFailure(
  error: unknown,
  semantics: RequestSemantics,
  reference: string | undefined,
): ProviderResult<never> {
  const detail =
    error instanceof Error && error.name === "TimeoutError"
      ? "the request timed out"
      : error instanceof Error
        ? `the request failed: ${error.message}`
        : "the request failed";

  if (semantics === "money_moving") {
    return indeterminate(
      `Flutterwave did not respond and ${detail}. Whether the operation took effect is ` +
        `unknown; it must be resolved by querying the provider, not by assuming either outcome.`,
      reference ?? null,
    );
  }
  return failed("transport_failure", `Flutterwave request failed because ${detail}.`, true);
}

/**
 * Map an HTTP status and envelope.
 *
 * A 5xx on a money-moving call is indeterminate for the same reason a timeout is:
 * the request reached the provider and we do not know what it did with it.
 */
function classifyHttpFailure(
  status: number,
  envelope: FlutterwaveEnvelope | null,
  rawBody: string,
  semantics: RequestSemantics,
  reference: string | undefined,
): ProviderResult<never> {
  const message = envelope?.message?.trim() || truncate(rawBody);

  if (status === 401 || status === 403) {
    // A credential problem, not a payment problem. Retrying cannot help, and it
    // must be distinguishable so it surfaces as configuration rather than as a
    // declined payment.
    return failed(
      "provider_unauthorized",
      "Flutterwave rejected our credentials. Check COLLECT_FLW_SECRET_KEY for this environment.",
      false,
    );
  }

  if (status === 404) {
    return failed("provider_not_found", message || "The provider has no such record.", false);
  }

  if (status === 429) {
    return failed("provider_rate_limited", "Flutterwave rate-limited the request.", true);
  }

  if (status >= 500) {
    if (semantics === "money_moving") {
      return indeterminate(
        `Flutterwave returned ${status}. The request reached the provider and its effect is ` +
          `unknown; it must be resolved by querying, not assumed.`,
        reference ?? null,
      );
    }
    return failed("provider_unavailable", `Flutterwave returned ${status}.`, true);
  }

  // A 4xx with an envelope is the provider stating a business reason: an invalid
  // account, an unsupported currency, insufficient balance. That is a decision, so
  // it is a decline rather than an error, and retrying it is pointless.
  return declined(
    "provider_declined",
    message || `Flutterwave declined the request with status ${status}.`,
  );
}

function truncate(value: string, limit = 300): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
}

export function createFlutterwaveClient(
  credentials: FlutterwaveCredentials,
  settings: FlutterwaveSettings,
  fetchImpl: FetchLike,
): FlutterwaveClient {
  return {
    settings,

    async request<T>(options: RequestOptions): Promise<ProviderResult<T>> {
      if (options.semantics === "money_moving" && !options.reference) {
        // A programmer error, and worth being strict about: without a reference an
        // indeterminate outcome cannot be resolved, so the recoverable case becomes
        // a manual investigation.
        throw new Error(
          `${options.endpoint.method} ${options.endpoint.path} is money-moving and must supply ` +
            `a reference so an indeterminate outcome can be resolved.`,
        );
      }

      const url = buildUrl(settings.baseUrl, options.endpoint, options.pathParams, options.query);

      let response: { status: number; text(): Promise<string> };
      try {
        response = await fetchImpl(url, {
          method: options.endpoint.method,
          headers: {
            // The only place the secret appears. Never logged, never echoed.
            Authorization: `Bearer ${credentials.secretKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          signal: AbortSignal.timeout(settings.timeoutMs),
        });
      } catch (error) {
        return classifyTransportFailure(error, options.semantics, options.reference);
      }

      const rawBody = await response.text().catch(() => "");

      let envelope: FlutterwaveEnvelope<T> | null = null;
      if (rawBody.length > 0) {
        try {
          envelope = JSON.parse(rawBody) as FlutterwaveEnvelope<T>;
        } catch {
          envelope = null;
        }
      }

      if (response.status >= 400) {
        return classifyHttpFailure(
          response.status,
          envelope,
          rawBody,
          options.semantics,
          options.reference,
        );
      }

      if (!envelope) {
        // A 2xx that is not JSON usually means a proxy or an error page in front of
        // the API. For a money-moving call that is indeterminate: the request may
        // never have reached Flutterwave, or may have.
        if (options.semantics === "money_moving") {
          return indeterminate(
            "Flutterwave returned a success status with an unreadable body, so the effect of " +
              "the request is unknown.",
            options.reference ?? null,
          );
        }
        return failed(
          "provider_unreadable_response",
          "Flutterwave returned a success status with a body that was not JSON.",
          true,
        );
      }

      // v3 can return HTTP 200 with `status: "error"`, so the envelope is
      // authoritative over the status code.
      if (envelope.status && envelope.status !== "success") {
        return declined(
          "provider_declined",
          envelope.message?.trim() || "Flutterwave declined the request.",
        );
      }

      if (envelope.data === undefined || envelope.data === null) {
        if (options.semantics === "money_moving") {
          return indeterminate(
            "Flutterwave reported success but returned no data, so the outcome cannot be read.",
            options.reference ?? null,
          );
        }
        return failed(
          "provider_empty_response",
          "Flutterwave reported success but returned no data.",
          false,
        );
      }

      return ok(envelope.data);
    },
  };
}

/** The default transport: Node's global fetch. */
export const nodeFetch: FetchLike = (url, init) =>
  fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: init.signal,
  });
