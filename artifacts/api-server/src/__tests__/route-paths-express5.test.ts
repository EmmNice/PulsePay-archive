/**
 * Every route path compiles under Express 5 (path-to-regexp 8).
 *
 * ## The production outage this exists to prevent
 *
 * `/api/vault/auto-fund/:id/:action(pause|resume|cancel)` shipped on `main`. That inline-regex
 * param is Express-4 / path-to-regexp-v6 syntax. This server runs Express 5, whose path-to-regexp 8
 * REJECTS it at route-registration time:
 *
 *     TypeError: Unexpected ( at index 32: /api/vault/auto-fund/:id/:action(pause|resume|cancel)
 *
 * Route registration happens during boot. The throw was uncaught, the process exited, and Railway —
 * correctly — kept the last healthy build serving. So production sat frozen on an old commit while
 * every deploy after it crashed on startup, and the newly-added vault auto-fund endpoints answered
 * 404 in production even though they were present in the code. A customer hit exactly that:
 * "Endpoint not found" on the auto-fund PIN screen.
 *
 * ## Why nothing caught it
 *
 * - `tsc` type-checks source, not route-pattern validity — path strings are just strings.
 * - Unit tests import handlers directly; they never register the routes on an Express app.
 * - `verify:bundle` boots the artefact against a BLACKHOLE `DATABASE_URL`, so the migrations that
 *   run BEFORE `registerRoutes` hang for ever and route registration is never reached. It proves
 *   the bundle loads and `/api/health` answers during boot; it cannot prove the routes compile.
 * - CI (which runs `verify:bundle`) has never started successfully on this repo, so even that
 *   partial signal never ran.
 *
 * This test closes the gap directly and cheaply: it feeds every route path the app registers to the
 * SAME Express 5 the app runs, and fails if any of them throws — no database, no boot, no network.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import express from "express";

const SRC = join(__dirname, "..");

/** Every `.ts` under src, minus tests and type declarations. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules") continue;
      out.push(...sourceFiles(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Route paths registered on an Express app or router.
 *
 * Matches `.get(`, `.post(`, `.use(`, … followed (allowing whitespace and newlines, because these
 * calls are frequently wrapped over several lines) by a quoted path that starts with `/`. The
 * leading-slash requirement keeps this to genuine route paths and off unrelated `.get("someKey")`
 * calls on maps and caches.
 *
 * Template literals carrying `${}` are skipped: their runtime value is not the literal, and a route
 * path with an interpolation in it is vanishingly rare and not what this guards.
 */
const ROUTE_CALL =
  /\.(get|post|put|patch|delete|all|options|head|use)\(\s*(['"`])(\/[^'"`]*)\2/g;

interface FoundRoute {
  method: string;
  path: string;
  file: string;
}

function routesIn(file: string): FoundRoute[] {
  const text = readFileSync(file, "utf8");
  const found: FoundRoute[] = [];
  for (const m of text.matchAll(ROUTE_CALL)) {
    const path = m[3]!;
    if (path.includes("${")) continue;
    found.push({ method: m[1]!, path, file: file.slice(SRC.length + 1) });
  }
  return found;
}

const allRoutes = sourceFiles(SRC).flatMap(routesIn);

describe("every registered route path is valid under Express 5", () => {
  it("finds a meaningful number of routes to check (the scanner still works)", () => {
    // A guard on the guard: if a refactor moved route registration into a shape this regex no
    // longer matches, the test would pass vacuously. It must keep seeing the bulk of the API.
    expect(allRoutes.length).toBeGreaterThan(100);
  });

  it("compiles on the real Express 5 router without throwing", () => {
    const noop = (_req: unknown, _res: unknown) => {};
    const failures: string[] = [];
    for (const r of allRoutes) {
      try {
        // The real Express the app runs. `.use`/`.get` both drive path-to-regexp 8 through the
        // identical compile that crashed the server; using the route's own method keeps it honest.
        const router = express.Router();
        (router as any)[r.method](r.path, noop);
      } catch (e: any) {
        failures.push(`${r.method.toUpperCase()} ${r.path} (${r.file}) → ${String(e?.message).split(";")[0]}`);
      }
    }
    expect(failures, `Express-5-incompatible route path(s):\n${failures.join("\n")}`).toEqual([]);
  });

  it("has no inline-regex params — the exact antipattern that took production down", () => {
    // `:name(...)` — valid in Express 4, a hard throw in Express 5. Belt to the compile check's
    // braces: this names the specific mistake so a future reviewer sees why, not just that.
    const offenders = allRoutes.filter((r) => /:[A-Za-z_]+\(/.test(r.path));
    expect(
      offenders.map((r) => `${r.path} (${r.file})`),
      "inline-regex route params are not supported under Express 5",
    ).toEqual([]);
  });

  it("still registers the vault auto-fund action route (now with a plain param)", () => {
    // The route that crashed, proven present and valid in its fixed form so the fix cannot be
    // silently reverted.
    const action = allRoutes.find((r) => r.path === "/api/vault/auto-fund/:id/:action");
    expect(action, "the pause/resume/cancel route must exist as a plain :action param").toBeTruthy();
  });
});
