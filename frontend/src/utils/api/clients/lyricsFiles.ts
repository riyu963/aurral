import { hc } from "hono/client";
import type lyricsFiles from "../../../../../backend/routes/library/handlers/lyricsFiles.ts";
import { API_BASE_URL, apiFetch } from "../core.ts";

export const lyricsFilesClient = hc<typeof lyricsFiles>(API_BASE_URL, {
  fetch: apiFetch,
}).library;
