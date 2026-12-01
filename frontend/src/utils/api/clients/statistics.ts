import { hc } from "hono/client";
import type statistics from "../../../../../backend/routes/library/handlers/statistics.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const statisticsClient = hc<typeof statistics>(API_BASE_URL, {
  fetch: apiFetch,
}).library;
