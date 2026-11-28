import { Hono } from "hono";
import * as v from "valibot";
import { noCache } from "../../../middleware/cacheHeaders.ts";
import { requireAdmin, requireAuth } from "../../../middleware/guards.ts";
import type { AppEnv } from "../../../middleware/requestUser.ts";
import { validate } from "../../../middleware/validate.ts";
import {
  describeAudioCheck,
  recheckLibraryFile,
  restartAudioCheck,
  setAudioCheckPaused,
} from "../../../services/audioIntegrityScan.ts";
import { enqueueSystemTask } from "../../../services/jobs/systemTasks.ts";

const startNow = () =>
  enqueueSystemTask({ kind: "audio-integrity-scan" }, { dedupeKey: "audio-integrity-scan" });

export default new Hono<AppEnv>()
  .basePath("/library")
  .get("/audio-check", requireAuth, requireAdmin, noCache, (c) => c.json(describeAudioCheck()))
  .post(
    "/audio-check/paused",
    requireAuth,
    requireAdmin,
    validate("json", v.object({ paused: v.boolean() })),
    (c) => {
      const { paused } = c.req.valid("json");
      setAudioCheckPaused(paused);
      if (!paused) startNow();
      return c.json(describeAudioCheck());
    },
  )
  .post("/audio-check/restart", requireAuth, requireAdmin, (c) => {
    restartAudioCheck();
    setAudioCheckPaused(false);
    startNow();
    return c.json(describeAudioCheck());
  })
  .post(
    "/audio-check/recheck",
    requireAuth,
    requireAdmin,
    validate("json", v.object({ path: v.pipe(v.string(), v.minLength(1)) })),
    async (c) => {
      const checked = await recheckLibraryFile(c.req.valid("json").path);
      if (!checked) return c.json({ error: "This file is not in the Library" }, 404);
      return c.json({ result: checked, check: describeAudioCheck() });
    },
  );
