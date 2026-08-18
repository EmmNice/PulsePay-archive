/**
 * HTTP test support.
 *
 * Builds a real app over the in-process Postgres and a `CollectionProvider` double, and
 * calls it as a function. No port, no socket, no supertest — which is possible only
 * because the HTTP layer is written against `CollectRequest`/`HttpResponse` rather than
 * against `node:http`.
 *
 * The provider is typed as the INTERFACE. A test cannot reach for the Flutterwave
 * adapter even by accident, so the invariant that only the registry imports it keeps
 * holding through the test suite as well.
 */
import { randomUUID } from "node:crypto";
import { type CollectApp, createApp } from "../../app.js";
import { type BackgroundTasks, type RateLimiter, backgroundTasks } from "../../http/pipeline.js";
import type { CollectRequest, HttpMethod, HttpResponse } from "../../http/request.js";
import type { CollectionProvider } from "../../providers/CollectionProvider.js";
import type {
  Capability,
  NormalizedInboundEvent,
  ProviderResult,
  VerifiedCollection,
  VirtualAccountDetails,
} from "../../providers/types.js";
import { fromDecimalString } from "../../money/index.js";
import type { TestDatabase } from "./database.js";

/**
 * ONE collector shared by every app a test file builds.
 *
 * Tests construct several apps (different provider doubles), and each would otherwise
 * have its own untracked collector — so draining one would not drain the others and the
 * teardown hang would come back for whichever app happened to have work in flight.
 */
const sharedBackground = backgroundTasks();

/** Await every app's best-effort work. Call before closing the test database. */
export const drainBackground = () => sharedBackground.drain();

export const TEST_PEPPER = "test-pepper-at-least-16-chars";
/** A fixed 32-byte AES key for tests. Not a real key; encryption at rest still runs. */
export const TEST_ENCRYPTION_KEY = Buffer.from("0".repeat(64), "hex");
export const TEST_ORIGIN = "https://dashboard.test";

const ngn = (value: string) => fromDecimalString(value, "NGN");

export interface RequestOptions {
  readonly body?: unknown;
  /** Sent raw, bypassing JSON serialisation. For malformed-body tests. */
  readonly rawBody?: string;
  readonly headers?: Record<string, string | string[]>;
  readonly apiKey?: string;
  readonly sessionToken?: string;
  readonly idempotencyKey?: string;
  readonly origin?: string;
  readonly secure?: boolean;
}

export function makeRequest(
  method: HttpMethod,
  url: string,
  options: RequestOptions = {},
): CollectRequest {
  const headers: Record<string, string | string[] | undefined> = {
    ...(options.body !== undefined || options.rawBody !== undefined
      ? { "content-type": "application/json" }
      : {}),
    ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
    ...(options.sessionToken
      ? { cookie: `pulse_collect_session=${options.sessionToken}` }
      : {}),
    ...(options.idempotencyKey ? { "x-idempotency-key": options.idempotencyKey } : {}),
    ...(options.origin ? { origin: options.origin } : {}),
  };
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }

  const rawBody =
    options.rawBody !== undefined
      ? Buffer.from(options.rawBody, "utf8")
      : options.body !== undefined
        ? Buffer.from(JSON.stringify(options.body), "utf8")
        : Buffer.alloc(0);

  const queryStart = url.indexOf("?");
  const path = queryStart === -1 ? url : url.slice(0, queryStart);
  const query = new Map<string, string>();
  if (queryStart !== -1) {
    for (const [key, value] of new URLSearchParams(url.slice(queryStart + 1))) {
      query.set(key, value);
    }
  }

  return {
    method,
    path,
    query,
    headers,
    rawBody,
    ip: "203.0.113.10",
    requestId: randomUUID(),
    // Default true so tests exercise the normal path; the HTTPS guard has its own test
    // that sets this false deliberately.
    secure: options.secure ?? true,
  };
}

export interface ProviderDoubleBehaviour {
  readonly capabilities?: readonly Capability[];
  readonly authenticated?: boolean;
  readonly event?: Partial<NormalizedInboundEvent>;
  readonly createAccount?: ProviderResult<VirtualAccountDetails>;
  readonly verify?: ProviderResult<VerifiedCollection>;
  readonly onCreateAccount?: () => void;
  readonly onVerify?: () => void;
}

export function providerDouble(behaviour: ProviderDoubleBehaviour = {}): CollectionProvider {
  const capabilities = new Set<Capability>(
    behaviour.capabilities ?? ["virtual_account.dynamic", "collection.verify", "webhook.verify"],
  );

  /*
   * A FRESH account number per call.
   *
   * `virtual_accounts` is unique on (provider, environment, account_number), which is
   * correct — two payments cannot share a collection account, or an inbound transfer
   * could not be attributed to one of them. A double returning a constant number made
   * every payment after the first fail, and made attribution pick whichever payment
   * shared the number. Real dynamic accounts are distinct, so the double must be too.
   */
  let issued = 0;
  const nextAccountNumber = () => `78250${String(36221 + (issued += 1)).padStart(5, "0")}`;
  /*
   * `virtual_accounts_tx_ref_key` is unique on the provider reference too, and
   * `virtual_accounts_number_key` on the account number. A double returning constants for
   * either made every payment after the first fail with a 500 — and a real provider
   * returns a distinct flw_ref per account, so the constants were the lie.
   */
  const nextProviderRef = () => `MOCKFLWREF-${issued}`;
  const nextAccountRef = () => `URF_TEST_${issued}`;

  const defaultAccount = (): VirtualAccountDetails => ({
    accountNumber: nextAccountNumber(),
    bankName: "MOCK-BANK",
    bankCode: "999",
    accountName: null,
    currency: "NGN",
    // Fee-inclusive, as a dynamic account genuinely is: the payer is quoted more than
    // the payment amount. Tests rely on this being different from the payment amount.
    amountToTransfer: ngn("5102.00"),
    expiresAt: new Date("2030-01-01T00:00:00Z"),
    providerAccountRef: nextAccountRef(),
    providerReference: nextProviderRef(),
    instruction: "Transfer to MOCK-BANK",
  });

  const defaultVerified: VerifiedCollection = {
    providerTransactionId: "4912345",
    reference: "REF-TEST",
    providerSessionRef: "SESSION-1",
    status: "successful",
    amount: ngn("5102.00"),
    amountCharged: ngn("5102.00"),
    providerFee: ngn("70.00"),
    method: "bank_transfer",
    paidAt: new Date("2026-08-18T12:00:00Z"),
    customerEmail: "payer@example.test",
    destinationAccountNumber: "7825036221",
    providerStatusRaw: "successful",
    declineReason: null,
  };

  const event: NormalizedInboundEvent = {
    kind: "collection.completed",
    providerEventId: "4912345",
    reference: "REF-TEST",
    providerSessionRef: "SESSION-1",
    reportedAmount: ngn("5102.00"),
    destinationAccountNumber: "7825036221",
    eventTypeRaw: "charge.completed",
    ...behaviour.event,
  };

  return {
    name: "flutterwave",
    environment: "sandbox",
    capabilities: () => capabilities,
    supports: (capability) => capabilities.has(capability),
    async createVirtualAccount() {
      behaviour.onCreateAccount?.();
      return behaviour.createAccount ?? { outcome: "success", value: defaultAccount() };
    },
    async verifyCollectionByProviderId() {
      behaviour.onVerify?.();
      return behaviour.verify ?? { outcome: "success", value: defaultVerified };
    },
    async verifyCollectionByReference() {
      behaviour.onVerify?.();
      return behaviour.verify ?? { outcome: "success", value: defaultVerified };
    },
    async listCollections() {
      return { outcome: "error", code: "unsupported", message: "Not used.", retryable: false };
    },
    authenticateWebhook: () =>
      behaviour.authenticated === false
        ? { authenticated: false, reason: "Signature did not match." }
        : { authenticated: true },
    parseWebhook: () => event,
    acknowledgeWebhook: () => ({ status: "success" }),
    async provisionMerchant() {
      return { outcome: "error", code: "unsupported", message: "Not used.", retryable: false };
    },
    payoutAvailability: () => ({ ready: false, blockedReason: "FLW-EGRESS-IP" }),
    async health() {
      return {
        provider: "flutterwave",
        environment: "sandbox",
        configured: true,
        reachable: true,
        detail: "Test double.",
        checkedAt: new Date("2026-08-18T12:00:00Z"),
      };
    },
  };
}

export interface TestApp {
  readonly app: CollectApp;
  send(method: HttpMethod, url: string, options?: RequestOptions): Promise<HttpResponse>;
  /** The response body, typed loosely, for reading assertions. */
  json(response: HttpResponse): Record<string, unknown>;
  /**
   * Await best-effort work before the test database closes.
   *
   * Without this the suite hung at teardown: `last_used_at` writes were still in
   * flight when the connection closed. Tracked tasks make that waitable.
   */
  drain(): Promise<void>;
}

/**
 * Build an app for a test.
 *
 * Environment variables are set here rather than in each test because `readHttpSettings`
 * and the API key pepper are read at construction — the same as production, where they
 * are read once at boot.
 */
export function createTestApp(
  database: TestDatabase,
  options: {
    readonly provider?: CollectionProvider;
    readonly now?: () => Date;
    readonly allowedOrigins?: string;
    readonly appEnvironment?: "development" | "sandbox" | "production";
    readonly background?: BackgroundTasks;
    readonly onInternalError?: (error: unknown, request: { requestId: string }) => void;
    readonly authRateLimiter?: RateLimiter;
    /** Off by default so behavioural tests do not each also assert an access-log write. */
    readonly requestLog?: boolean;
  } = {},
): TestApp {
  process.env.COLLECT_CORS_ALLOWED_ORIGINS = options.allowedOrigins ?? TEST_ORIGIN;
  process.env.COLLECT_API_KEY_PEPPER = TEST_PEPPER;
  // Development, so the HTTPS guard defaults off and a test opting into plaintext does
  // so explicitly rather than fighting the default.
  process.env.COLLECT_APP_ENV = options.appEnvironment ?? "development";

  const background: BackgroundTasks = options.background ?? sharedBackground;

  const app = createApp({
    db: database.collect,
    provider: options.provider ?? providerDouble(),
    appEnvironment: options.appEnvironment ?? "development",
    apiKeyPepper: TEST_PEPPER,
    encryptionKey: TEST_ENCRYPTION_KEY,
    now: options.now,
    background,
    authRateLimiter: options.authRateLimiter,
    requestLog: options.requestLog ?? false,
    /*
     * Rethrown by default in tests.
     *
     * A masked 500 is right for a caller and wrong for a test: the assertion becomes
     * "expected 500 to be 201" and the actual defect is nowhere. Surfacing it here means
     * a test failure names the real cause.
     */
    onInternalError:
      options.onInternalError ??
      ((error) => {
        // eslint-disable-next-line no-console
        console.error("[test] internal error:", error instanceof Error ? error.stack : error);
      }),
  });

  return {
    app,
    send: (method, url, requestOptions) => app.handle(makeRequest(method, url, requestOptions)),
    json: (response) => (response.body ?? {}) as Record<string, unknown>,
    drain: () => background.drain(),
  };
}
