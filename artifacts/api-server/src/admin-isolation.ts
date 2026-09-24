import type { NextFunction, Request, Response } from "express";

import { LEGACY_SESSION_COOKIE, USER_SESSION_COOKIE } from "./integrations/auth/oidcAuth";

export function legacySessionCookieShim(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.cookie;
  if (!header) return next();
  if (header.includes(`${USER_SESSION_COOKIE}=`)) return next();

  const legacy = header
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${LEGACY_SESSION_COOKIE}=`));
  if (!legacy) return next();

  const value = legacy.slice(`${LEGACY_SESSION_COOKIE}=`.length);
  if (!value) return next();

  req.headers.cookie = `${header}; ${USER_SESSION_COOKIE}=${value}`;
  next();
}

export function isAdminPath(pathname: string): boolean {
  return isAdminUiPath(pathname) || isAdminApiPath(pathname);
}

export function isAdminUiPath(pathname: string): boolean {
  return (
    pathname === "/admin" ||
    pathname === "/admin-login" ||
    pathname.startsWith("/admin/")
  );
}

export function isAdminApiPath(pathname: string): boolean {
  return pathname.startsWith("/api/admin/");
}

export function configuredAdminHost(): string | null {
  const raw = (process.env.ADMIN_HOST ?? "").trim().toLowerCase();
  return raw || null;
}

function requestHost(req: Request): string {
  const raw = (req.headers.host ?? "").toString().toLowerCase();
  return raw.split(":")[0] ?? "";
}

export function adminHostGuard(req: Request, res: Response, next: NextFunction): void {
  const adminHost = configuredAdminHost();
  if (!adminHost) return next();

  const host = requestHost(req);
  const onAdminHost = host === adminHost;
  const wantsAdmin = isAdminPath(req.path);

  if (isAdminApiPath(req.path)) return next();

  if (isAdminUiPath(req.path) && !onAdminHost) return next();

  if (!wantsAdmin && onAdminHost) {
    const exempt =
      req.path === "/health" ||
      req.path === "/api/health" ||
      req.path.startsWith("/assets/") ||
      req.path === "/favicon.ico" ||
      req.path === "/api/auth/login" ||
      req.path === "/api/auth/logout" ||
      req.path === "/api/auth/user";
    if (!exempt) {
      res.status(404);
      if (req.path.startsWith("/api/")) {
        res.json({ message: "Not found" });
      } else {
        res.type("html").send("<!doctype html><title>Not found</title><h1>404 Not found</h1>");
      }
      return;
    }
  }

  next();
}

export function adminHostBootMessage(): string {
  const adminHost = configuredAdminHost();
  if (!adminHost) {
    return (
      "[admin] ADMIN_HOST is not set — the admin panel is served from the same host as " +
      "the customer app. Set ADMIN_HOST (e.g. admin.pulsepay.com.ng) to serve it only " +
      "there and return 404 for /admin and /api/admin/* everywhere else."
    );
  }
  return `[admin] ADMIN_HOST=${adminHost} — /admin, /admin-login and /api/admin/* are served only on that host.`;
}
