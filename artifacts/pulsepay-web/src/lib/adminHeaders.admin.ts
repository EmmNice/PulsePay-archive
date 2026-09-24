import { API_BASE } from "./apiBase";

function adminBearerHeaders(): Record<string, string> {
  if (!API_BASE) return {};
  if (typeof window === "undefined") return {};

  const headers: Record<string, string> = {};
  const token = sessionStorage.getItem("staffToken") || "";
  if (token) headers["X-Staff-Token"] = token;
  return headers;
}

function isAdminApiUrl(url: string): boolean {
  const path = url.startsWith("http") ? url.replace(/^https?:\/\/[^/]+/, "") : url;
  return (
    path.startsWith("/api/admin/") ||
    path === "/api/admin" ||
    path.startsWith("/api/staff/") ||
    path === "/api/staff"
  );
}

export function adminHeadersFor(url: string): Record<string, string> {
  return isAdminApiUrl(url) ? adminBearerHeaders() : {};
}
