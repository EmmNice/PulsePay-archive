import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import esbuildPluginPino from "esbuild-plugin-pino";
import { rm } from "node:fs/promises";

// Plugins (e.g. 'esbuild-plugin-pino') may use `require` to resolve dependencies
globalThis.require = createRequire(import.meta.url);

const artifactDir = path.dirname(fileURLToPath(import.meta.url));

async function buildAll() {
  const distDir = path.resolve(artifactDir, "dist");
  await rm(distDir, { recursive: true, force: true });

  await esbuild({
    entryPoints: [
      path.resolve(artifactDir, "src/index.ts"),
      /*
       * The KYC document backfill is a second entry point so it can be run as a
       * one-off (`node dist/migrate_kyc_docs_to_s3.mjs --apply`) without booting
       * the server. It is NOT imported by index.ts on purpose — see the header of
       * that file for why it must not run at boot.
       */
      path.resolve(artifactDir, "src/migrate_kyc_docs_to_s3.ts"),
      /*
       * The funding-identity rollout is a deployment CLI, never an application import. The deploy
       * runs its prepare phase before starting a new server, and operators invoke finalize only
       * after every old instance has drained.
       */
      path.resolve(artifactDir, "src/migrate_card_transaction_identity.ts"),
      /*
       * The statement PDF renderer, bundled as its own entry so it can be run in a
       * worker thread. `renderStatementPdf` is synchronous and blocks the event loop for
       * up to 2.4 seconds at the 2,000-row cap (measured), during which this process
       * serves nobody — including inbound 9PSB credit webhooks, which they retry only
       * five times.
       *
       * Deliberately NOT imported by index.ts. A worker entry that is also reachable
       * in-process is one careless import away from doing the work back on the main
       * thread, which is the thing this fixes. `statementPdfOffThread.ts` locates the
       * built file by URL at runtime and falls back to inline rendering if it is absent,
       * so a missing bundle degrades rather than breaks.
       */
      path.resolve(artifactDir, "src/statementPdfWorker.ts"),
      /*
       * The live Fin model evaluation, run as a one-off in the migrate task
       * (`node dist/finEval.mjs`). Not imported by index.ts; it writes nothing.
       */
      path.resolve(artifactDir, "src/finEval.ts"),
    ],
    platform: "node",
    bundle: true,
    format: "esm",
    outdir: distDir,
    outExtension: { ".js": ".mjs" },
    logLevel: "info",
    // Some packages may not be bundleable, so we externalize them, we can add more here as needed.
    // Some of the packages below may not be imported or installed, but we're adding them in case they are in the future.
    // Examples of unbundleable packages:
    // - uses native modules and loads them dynamically (e.g. sharp)
    // - use path traversal to read files (e.g. @google-cloud/secret-manager loads sibling .proto files)
    external: [
      "*.node",
      /*
       * pdfkit MUST stay external. It is the textbook case this list exists for.
       *
       * Bundling it broke production silently and completely:
       *
       *   1. pdfkit -> fontkit -> @swc/helpers/cjs/_define_property.cjs could not be
       *      resolved inside the bundle, so `import PDFDocument from "pdfkit"` threw
       *      MODULE_NOT_FOUND at module load. statements.ts imports it at the top
       *      level, so the process died before the server ever listened, the platform
       *      health check failed, and the previous deploy kept serving. Nothing was
       *      down, so nothing alerted — five subsequent merges queued up behind a
       *      build that could never boot.
       *
       *   2. Even past that, pdfkit reads its standard-font metrics with a path
       *      relative to its own package directory (data/Helvetica.afm and 13
       *      others). Bundled, those resolve against dist/, which has no data/
       *      directory, so every PDF would have failed with ENOENT.
       *
       * External means Node resolves it from node_modules at runtime, where both its
       * font data and fontkit's own dependencies are present.
       */
      "pdfkit",
      "fontkit",
      "pg",
      "pg-pool",
      "pg-types",
      "ws",
      "zod",
      "zod/v4",
      "sharp",
      "better-sqlite3",
      "sqlite3",
      "canvas",
      "bcrypt",
      "argon2",
      "fsevents",
      "re2",
      "farmhash",
      "xxhash-addon",
      "bufferutil",
      "utf-8-validate",
      "ssh2",
      "cpu-features",
      "dtrace-provider",
      "isolated-vm",
      "lightningcss",
      "pg-native",
      "oracledb",
      "mongodb-client-encryption",
      "nodemailer",
      "handlebars",
      "knex",
      "typeorm",
      "protobufjs",
      "onnxruntime-node",
      "@tensorflow/*",
      "@prisma/client",
      "@mikro-orm/*",
      "@grpc/*",
      "@swc/*",
      "@aws-sdk/*",
      "@azure/*",
      "@opentelemetry/*",
      "@google-cloud/*",
      "@google/*",
      "googleapis",
      "firebase-admin",
      "@parcel/watcher",
      "@sentry/profiling-node",
      "@tree-sitter/*",
      "aws-sdk",
      "classic-level",
      "dd-trace",
      "ffi-napi",
      "grpc",
      "hiredis",
      "kerberos",
      "leveldown",
      "miniflare",
      "mysql2",
      "newrelic",
      "odbc",
      "piscina",
      "realm",
      "ref-napi",
      "rocksdb",
      "sass-embedded",
      "sequelize",
      "serialport",
      "snappy",
      "tinypool",
      "usb",
      "workerd",
      "wrangler",
      "zeromq",
      "zeromq-prebuilt",
      "playwright",
      "puppeteer",
      "puppeteer-core",
      "electron",
    ],
    sourcemap: "linked",
    plugins: [
      // pino relies on workers to handle logging, instead of externalizing it we use a plugin to handle it
      esbuildPluginPino({ transports: ["pino-pretty"] })
    ],
    // Make sure packages that are cjs only (e.g. express) but are bundled continue to work in our esm output file
    banner: {
      js: `import { createRequire as __bannerCrReq } from 'node:module';
import __bannerPath from 'node:path';
import __bannerUrl from 'node:url';

globalThis.require = __bannerCrReq(import.meta.url);
globalThis.__filename = __bannerUrl.fileURLToPath(import.meta.url);
globalThis.__dirname = __bannerPath.dirname(globalThis.__filename);
    `,
    },
  });
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
