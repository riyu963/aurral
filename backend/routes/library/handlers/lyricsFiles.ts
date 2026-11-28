import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAdmin, requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import { savesLyricsFiles, setSavesLyricsFiles } from "../../../services/lyricsFilesSetting.ts";

export default new Hono<AppEnv>()
  .basePath("/library")
  .get("/lyrics-files", requireAuth, requireAdmin, noCache, (c) =>
    c.json({ saveFiles: savesLyricsFiles() }, 200),
  )
  .put(
    "/lyrics-files",
    requireAuth,
    requireAdmin,
    validate("json", v.object({ saveFiles: v.boolean() })),
    (c) => {
      setSavesLyricsFiles(c.req.valid("json").saveFiles);
      return c.json({ saveFiles: savesLyricsFiles() }, 200);
    },
  );
