import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import express from "express";

const SRC = join(__dirname, "..");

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
    expect(allRoutes.length).toBeGreaterThan(100);
  });

  it("compiles on the real Express 5 router without throwing", () => {
    const noop = (_req: unknown, _res: unknown) => {};
    const failures: string[] = [];
    for (const r of allRoutes) {
      try {
        const router = express.Router();
        (router as any)[r.method](r.path, noop);
      } catch (e: any) {
        failures.push(`${r.method.toUpperCase()} ${r.path} (${r.file}) → ${String(e?.message).split(";")[0]}`);
      }
    }
    expect(failures, `Express-5-incompatible route path(s):\n${failures.join("\n")}`).toEqual([]);
  });

  it("has no inline-regex params — the exact antipattern that took production down", () => {
    const offenders = allRoutes.filter((r) => /:[A-Za-z_]+\(/.test(r.path));
    expect(
      offenders.map((r) => `${r.path} (${r.file})`),
      "inline-regex route params are not supported under Express 5",
    ).toEqual([]);
  });

  it("still registers the vault auto-fund action route (now with a plain param)", () => {
    const action = allRoutes.find((r) => r.path === "/api/vault/auto-fund/:id/:action");
    expect(action, "the pause/resume/cancel route must exist as a plain :action param").toBeTruthy();
  });
});
