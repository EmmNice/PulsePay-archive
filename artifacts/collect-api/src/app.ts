/**
 * Application assembly.
 *
 * The one place the pieces are wired together. Everything it builds is injectable, so
 * a test constructs an app with a provider double and an in-process database and calls
 * `app.handle(request)` — no socket, no port, no supertest.
 *
 * `createApp` does no I/O and starts nothing. `serve` (in `server.ts`) is the only
 * thing that touches a socket, so importing this module is safe from a test.
 */
import { readHttpSettings } from "./config/http.js";
import {
  type AppEnvironment,
  appEnvironment,
  dataEnvironment,
  isProduction,
  optionalString,
  requireString,
} from "./config/env.js";
import { parseEncryptionKey } from "./crypto/secrets.js";
import type { CollectDatabase } from "./db/client.js";
import type { CollectionProvider } from "./providers/CollectionProvider.js";
import { createCollectionProvider } from "./providers/registry.js";
import { buildPipeline, memoryRateLimiter } from "./http/middleware/index.js";
import {
  type AppDeps,
  type BackgroundTasks,
  type RateLimiter,
  type RequestContext,
  backgroundTasks,
  handleRequest,
} from "./http/pipeline.js";
import type { CollectRequest, HttpResponse } from "./http/request.js";
import type { Router } from "./http/router.js";
import { buildRouter } from "./routes/index.js";

export interface CollectApp {
  handle(request: CollectRequest): Promise<HttpResponse>;
  readonly router: Router<RequestContext>;
  readonly deps: AppDeps;
}

export interface CreateAppOptions {
  readonly db: CollectDatabase;
  /**
   * Overridden in tests with a `CollectionProvider` double.
   *
   * Typed as the interface, never the adapter, so a test cannot accidentally couple
   * itself to Flutterwave and the security invariant that only the registry imports the
   * adapter keeps holding.
   */
  readonly provider?: CollectionProvider;
  readonly appEnvironment?: AppEnvironment;
  readonly apiKeyPepper?: string;
  readonly encryptionKey?: Buffer | null;
  readonly now?: () => Date;
  readonly rateLimiter?: RateLimiter;
  readonly authRateLimiter?: RateLimiter;
  /** Write an `api_logs` row per request. Defaults on; a test can leave it off. */
  readonly requestLog?: boolean;
  readonly background?: BackgroundTasks;
  readonly onInternalError?: (error: unknown, request: { requestId: string }) => void;
}

export function createApp(options: CreateAppOptions): CollectApp {
  const environment = options.appEnvironment ?? appEnvironment();
  const settings = readHttpSettings();
  const router = buildRouter();
  const middleware = buildPipeline(settings);

  const deps: AppDeps = {
    db: options.db,
    // The registry is the only place a concrete provider is chosen. A missing
    // credential or an unset merchant structure yields a provider that refuses every
    // call with a named reason, so the app still boots and still serves.
    provider: options.provider ?? createCollectionProvider({ environment: dataEnvironment(environment) }),
    environment: dataEnvironment(environment),
    appEnvironment: environment,
    apiKeyPepper: options.apiKeyPepper ?? requireString(
      "COLLECT_API_KEY_PEPPER",
      "Mixed into the API key hash so a database leak yields no usable credential.",
    ),
    encryptionKey: options.encryptionKey ?? readEncryptionKey(environment),
    now: options.now ?? (() => new Date()),
    cookie: { secure: settings.requireHttps, sameSite: settings.sessionCookieSameSite },
    rateLimiter:
      options.rateLimiter ?? memoryRateLimiter(settings.rateLimit.max, settings.rateLimit.windowMs),
    authRateLimiter:
      options.authRateLimiter ??
      memoryRateLimiter(settings.authRateLimit.max, settings.authRateLimit.windowMs),
    requestLog: options.requestLog ?? true,
    background:
      options.background ??
      backgroundTasks((error) => {
        // Best-effort work failing is not a request failure, but it must be visible.
        // eslint-disable-next-line no-console
        console.warn("collect-api background task failed", error);
      }),
    onInternalError:
      options.onInternalError ??
      ((error, request) => {
        // eslint-disable-next-line no-console
        console.error(`collect-api internal error [${request.requestId}]`, error);
      }),
  };

  return {
    router,
    deps,
    handle: (request) => handleRequest(router, middleware, deps, request),
  };
}

/**
 * Read the encryption key, or return null in development.
 *
 * Required outside development, because MFA and every other data-at-rest feature is
 * inert without it and shipping a sandbox or production deployment that silently cannot
 * encrypt is worse than refusing to start. In development it may be absent, and the
 * routes that need it say so — the same posture the provider registry takes towards a
 * missing credential.
 */
function readEncryptionKey(environment: AppEnvironment): Buffer | null {
  const raw = optionalString("COLLECT_ENCRYPTION_KEY");
  if (raw) return parseEncryptionKey(raw);
  if (isProduction(environment) || environment === "sandbox") {
    return parseEncryptionKey(
      requireString(
        "COLLECT_ENCRYPTION_KEY",
        "AES-256 key for data at rest: MFA secrets, webhook signing secrets, director PII.",
      ),
    );
  }
  return null;
}
