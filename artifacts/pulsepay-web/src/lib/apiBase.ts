const envBase = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/$/, "");
const hostname = typeof window !== "undefined" ? window.location.hostname : "";

const isSameOriginBackend =
  hostname === "localhost" ||
  hostname === "127.0.0.1" ||
  hostname === "pulsepay.com.ng" ||
  hostname === "www.pulsepay.com.ng" ||
  hostname.endsWith(".railway.app") ||
  hostname.endsWith(".up.railway.app");

export const API_BASE = envBase || (isSameOriginBackend ? "" : "https://pulsepay.com.ng");
