/**
 * The process entrypoint.
 *
 * Deliberately the only file that both constructs the world and starts things. Every
 * other module is importable from a test without a socket opening or a sweep beginning.
 *
 * WHAT SHUTDOWN HAS TO GET RIGHT
 *
 *   A deploy sends SIGTERM. Three things are in flight at that moment and each needs
 *   different handling:
 *
 *     · open HTTP requests   → stop accepting, let them finish. Killing one mid-payment
 *                              leaves an idempotency record `in_progress`, which blocks
 *                              the merchant's retry until it expires.
 *     · a sweep pass         → stop scheduling the next one. A pass in flight finishes;
 *                              it is idempotent, so a killed pass is merely repeated.
 *     · background writes    → drained. These are the `last_used_at` updates; dropping
 *                              them is harmless, but closing the pool underneath one
 *                              produces an alarming error at every deploy.
 */
import { connect } from "./db/connection.js";
import { appEnvironment, dataEnvironment } from "./config/env.js";
import { readHttpSettings } from "./config/http.js";
import { createApp } from "./app.js";
import { serve } from "./http/server.js";
import { startExpirySweep } from "./workers/expirySweep.js";
import { startWebhookDispatcher } from "./webhooks/dispatcher.js";
import { fetchWebhookTransport } from "./webhooks/transport.js";

const PORT = Number(process.env.PORT ?? 8080);

async function main(): Promise<void> {
  const environment = appEnvironment();
  const settings = readHttpSettings();
  const connection = connect();
  /*
   * Refuses to continue if the runtime connection is a superuser.
   *
   * The single most consequential misconfiguration available: row-level security does
   * not apply to a superuser even with FORCE ROW LEVEL SECURITY set, so every tenant
   * policy would remain visible in the schema and do nothing. Managed Postgres hands out
   * a superuser as the default user, so this is a live risk rather than a theoretical one.
   */
  await connection.verify();
  const db = connection.database;

  const app = createApp({ db, appEnvironment: environment });

  /*
   * Reported at boot, once, rather than discovered from a failing payment.
   *
   * An operator restarting the service is the person best placed to notice that the
   * provider is unconfigured, and this is the moment they are looking.
   */
  const health = await app.deps.provider.health();
  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify({
      message: "collect-api starting",
      environment,
      dataEnvironment: dataEnvironment(environment),
      port: PORT,
      provider: { configured: health.configured, reachable: health.reachable },
      // Absent capabilities are the ones an integrator will hit as 501s, so the list is
      // worth having in the boot log when diagnosing one.
      capabilities: [...app.deps.provider.capabilities()].sort(),
      allowedOrigins: settings.allowedOrigins.length,
    }),
  );
  if (!health.configured) {
    // eslint-disable-next-line no-console
    console.warn(
      `collect-api: the payment provider is NOT configured. ${health.detail ?? ""} ` +
        "The API is serving; every provider call will fail closed with a named error. " +
        "See docs/payment-collection/EXTERNAL-DEPENDENCIES.md.",
    );
  }

  const server = serve(app, { port: PORT, trustProxy: settings.trustProxy });
  const stopSweep = startExpirySweep(db, dataEnvironment(environment), {
    onError: (error) => {
      // eslint-disable-next-line no-console
      console.error("collect-api expiry sweep failed", error);
    },
  });

  /*
   * The outbound webhook dispatcher runs only when there is an encryption key to decrypt
   * signing secrets with. Without it, deliveries queue but cannot be signed — so rather
   * than fail every pass, the dispatcher simply does not start, and readiness already
   * reports the degraded configuration.
   */
  const stopDispatcher = app.deps.encryptionKey
    ? startWebhookDispatcher(
        {
          db,
          transport: fetchWebhookTransport(),
          encryptionKey: app.deps.encryptionKey,
          now: () => new Date(),
        },
        {
          onError: (error) => {
            // eslint-disable-next-line no-console
            console.error("collect-api webhook dispatcher failed", error);
          },
        },
      )
    : () => undefined;

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    // Guarded: a second SIGTERM during a slow drain must not start a second shutdown.
    if (shuttingDown) return;
    shuttingDown = true;
    // eslint-disable-next-line no-console
    console.log(`collect-api received ${signal}, draining`);

    stopSweep();
    stopDispatcher();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app.deps.background.drain();
    await connection.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

void main().catch((error: unknown) => {
  /*
   * A boot failure exits non-zero rather than serving in a broken state.
   *
   * This is the one place where refusing to start is right: a missing
   * `COLLECT_API_KEY_PEPPER` or an unparseable origin list means the security
   * configuration is not what anybody intended, and serving anyway would be worse than
   * a failed deploy. A missing PROVIDER credential is different and does not come
   * through here — that yields a refusing provider and a service that still runs.
   */
  // eslint-disable-next-line no-console
  console.error("collect-api failed to start", error);
  process.exit(1);
});
