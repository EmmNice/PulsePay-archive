// Fin's destination links: every id the server offers must map to a route here, and every route must
// be a real screen. Same approach as bannerDestinations.test.ts.

import fs from "node:fs";
import path from "node:path";

import { describe, it, expect } from "vitest";

import {
  knownFinDestinationIds,
  resolveFinDestination,
  isRenderableFinDestination,
} from "../finDestinations";

const MOBILE = path.resolve(__dirname, "../..");
const REPO = path.resolve(MOBILE, "../..");

/** The ids the server may send, parsed from its own frozen list. */
const serverIds = (): string[] => {
  const raw = fs.readFileSync(
    path.join(REPO, "artifacts/api-server/src/fin/destinations.ts"),
    "utf8",
  );
  const block = raw.slice(
    raw.indexOf("export const FIN_DESTINATIONS"),
    raw.indexOf("] as const);"),
  );
  return [...block.matchAll(/^\s*"([a-z0-9_]+)",$/gm)].map((m) => m[1]!);
};

const pathOf = (href: unknown): string =>
  typeof href === "string" ? href : String((href as { pathname?: string })?.pathname ?? "");

describe("the two sides of the registry agree", () => {
  it("every id the server offers has a route in this app", () => {
    const ids = serverIds();
    expect(ids.length, "no ids parsed from the server module").toBeGreaterThan(2);

    const missing = ids.filter(
      (id) => !isRenderableFinDestination({ destination: id, label: "x", summary: "x", vaultId: 1 }),
    );
    expect(missing, `server offers ids the app cannot open: ${missing.join(", ")}`).toEqual([]);
  });

  it("maps no id the server does not offer", () => {
    const ids = serverIds();
    const orphaned = knownFinDestinationIds().filter((id) => !ids.includes(id));
    expect(orphaned, `the app maps ids the server never sends: ${orphaned.join(", ")}`).toEqual([]);
  });
});

describe("every route is a screen that exists", () => {
  const screenExists = (route: string): boolean => {
    const rel = route.replace(/^\//, "");
    return (
      fs.existsSync(path.join(MOBILE, "app", `${rel}.tsx`)) ||
      fs.existsSync(path.join(MOBILE, "app", rel, "index.tsx"))
    );
  };

  it.each(serverIds())("%s resolves to a real screen", (id) => {
    const href = resolveFinDestination({
      destination: id,
      label: "x",
      summary: "x",
      vaultId: 7,
    });
    expect(href, `${id} resolved to nothing`).toBeTruthy();
    const route = pathOf(href);
    expect(screenExists(route), `${id} -> ${route} is not a screen in app/`).toBe(true);
  });
});

describe("the Auto Fund link lands on the step it promises", () => {
  it("carries the vault id and the auto-fund mode", () => {
    const href = resolveFinDestination({
      destination: "vault_auto_fund",
      label: "Set up automatic saving",
      summary: "x",
      vaultId: 42,
    }) as { pathname: string; params: Record<string, string> };

    expect(href.pathname).toBe("/vault-detail");
    expect(href.params).toEqual({ id: "42", mode: "auto-fund" });
  });

  it("is read by vault-detail, so the mode is not silently ignored", () => {
    // The screen must read this param, or the customer lands on the view without the right card.
    const screen = fs.readFileSync(path.join(MOBILE, "app/vault-detail.tsx"), "utf8");
    expect(screen).toMatch(/useLocalSearchParams<\{\s*id:\s*string;\s*mode\?:\s*string\s*\}>/);
    expect(screen).toContain("params.mode === 'auto-fund'");
    expect(screen).toContain("startAutoFund()");
  });

  it("falls back to the Vault list rather than opening a detail screen with no id", () => {
    for (const vaultId of [undefined, 0, -1, Number.NaN]) {
      const href = resolveFinDestination({
        destination: "vault_auto_fund",
        label: "x",
        summary: "x",
        vaultId: vaultId as number,
      });
      expect(pathOf(href), String(vaultId)).toBe("/vault");
    }
  });
});

describe("default-deny", () => {
  it("resolves nothing for an id it does not know", () => {
    for (const id of [
      "",
      "home",
      "send_bank",
      "transfer",
      "settings",
      "../../etc/passwd",
      "/vault",
      "https://example.com",
    ]) {
      expect(
        resolveFinDestination({ destination: id, label: "x", summary: "x" }),
        id,
      ).toBeNull();
    }
  });

  it("resolves nothing for a missing destination", () => {
    expect(resolveFinDestination(null)).toBeNull();
    expect(resolveFinDestination(undefined)).toBeNull();
  });

  it("opens no screen money can leave from", () => {
    for (const id of knownFinDestinationIds()) {
      const route = pathOf(
        resolveFinDestination({ destination: id, label: "x", summary: "x", vaultId: 1 }),
      );
      expect(route, id).not.toMatch(/send|transfer|withdraw|add-money|card/);
    }
  });
});
