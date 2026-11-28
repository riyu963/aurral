import { hc } from "hono/client";
import type downloadHistory from "../../../../../backend/routes/library/handlers/downloadHistory.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const downloadHistoryClient = hc<typeof downloadHistory>(API_BASE_URL, {
  fetch: apiFetch,
}).library;
