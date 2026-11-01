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
       * KYC document backfill, run as a one-off (`node dist/migrate_kyc_docs_to_s3.mjs --apply`).
       * Not imported by index.ts; see that file's header for why it must not run at boot.
       */
      path.resolve(artifactDir, "src/migrate_kyc_docs_to_s3.ts"),
      /*
       * The funding-identity rollout is a deployment CLI, never an application import. The deploy
       * runs its prepare phase before starting a new server, and operators invoke finalize only
       * after every old instance has drained.
       */
      path.resolve(artifactDir, "src/migrate_card_transaction_identity.ts"),
      /*
       * Statement PDF renderer, run in a worker thread. `renderStatementPdf` is synchronous and
       * blocks for up to 2.4 s at the 2,000-row cap, which would stall 9PSB credit webhooks (retried
       * only five times). Must not be imported by index.ts. `statementPdfOffThread.ts` finds the
       * built file at runtime and falls back to inline rendering if it is missing.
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
       * pdfkit must stay external. Bundled, fontkit's @swc/helpers import fails with
       * MODULE_NOT_FOUND at load (statements.ts imports it at top level, so the server never
       * starts), and pdfkit's font metrics (data/*.afm) resolve against dist/ and fail with ENOENT.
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
