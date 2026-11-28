import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAdmin, requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  getAlbumDownloadHistory,
  getTrackDownloadHistory,
} from "../../../services/downloadHistory.ts";

const idParam = v.object({
  id: v.pipe(v.string(), v.toNumber(), v.integer(), v.minValue(1)),
});

export default new Hono<AppEnv>()
  .basePath("/library")
  .get(
    "/albums/:id/download-history",
    requireAuth,
    requireAdmin,
    noCache,
    validate("param", idParam),
    (c) => c.json({ entries: getAlbumDownloadHistory(c.req.valid("param").id) }, 200),
  )
  .get(
    "/tracks/:id/download-history",
    requireAuth,
    requireAdmin,
    noCache,
    validate("param", idParam),
    (c) => c.json({ entries: getTrackDownloadHistory(c.req.valid("param").id) }, 200),
  );
