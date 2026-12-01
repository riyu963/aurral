import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  LISTENING_RANGES,
  getDownloadStatistics,
  getLibraryStatistics,
  getListeningStatistics,
} from "../../../services/libraryStatistics.ts";

const listeningQuery = v.object({ range: v.optional(v.picklist(LISTENING_RANGES), "all") });

export default new Hono<AppEnv>()
  .basePath("/library")
  .get("/statistics", requireAuth, noCache, (c) => {
    const user = c.get("user");
    return c.json(
      {
        library: getLibraryStatistics(),
        downloads: user?.role === "admin" ? getDownloadStatistics() : null,
      },
      200,
    );
  })
  .get("/statistics/listening", requireAuth, noCache, validate("query", listeningQuery), (c) => {
    const userId = c.get("user")?.id;
    if (!userId) return c.json({ error: "Sign in to see listening statistics" }, 401);
    return c.json(getListeningStatistics(userId, c.req.valid("query").range), 200);
  });
