import { Hono } from "hono";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import {
  getDownloadStatistics,
  getLibraryStatistics,
  getListeningStatistics,
} from "../../../services/libraryStatistics.ts";

export default new Hono<AppEnv>()
  .basePath("/library")
  .get("/statistics", requireAuth, noCache, (c) => {
    const user = c.get("user");
    return c.json(
      {
        library: getLibraryStatistics(),
        listening: user?.id ? getListeningStatistics(user.id) : null,
        downloads: user?.role === "admin" ? getDownloadStatistics() : null,
      },
      200,
    );
  });
