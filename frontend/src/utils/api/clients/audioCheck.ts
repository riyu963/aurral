import { hc } from "hono/client";
import type audioCheck from "../../../../../backend/routes/library/handlers/audioCheck.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const audioCheckClient = hc<typeof audioCheck>(API_BASE_URL, {
  fetch: apiFetch,
}).library;
