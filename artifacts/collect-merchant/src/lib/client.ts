import { CollectClient } from "./api.js";

/*
 * The single shared client.
 *
 * The base URL is injected at build time (`COLLECT_API_BASE_URL`) and falls back to the
 * same-origin `/api` proxy in development, where the dashboard and the API are one origin
 * so the session cookie is first-party.
 */
const baseUrl = import.meta.env.COLLECT_API_BASE_URL || "/api";

export const client = new CollectClient({ baseUrl });
