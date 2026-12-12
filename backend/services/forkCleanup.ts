// Removes what earlier fork builds stored for features the fork no longer has: the Library audio
// check, search pacing, and its queue. Each statement is a no-op once done, so this runs at every
// start instead of taking a numbered migration that would collide with upstream's list.

import { db } from "../config/db-sqlite.ts";
import { logger } from "./logger.ts";

export function removeDroppedForkData() {
  try {
    db.transaction(() => {
      db.exec("DROP TABLE IF EXISTS audio_integrity");
      db.prepare(
        "DELETE FROM settings WHERE key IN ('audio-check:state', 'audio-check:paused') OR key LIKE 'search-backoff:%'",
      ).run();
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'metadata_provider_budget'").get())
        db.prepare(
          "DELETE FROM metadata_provider_budget WHERE base_url LIKE 'download-search:%'",
        ).run();
      db.prepare("DELETE FROM jobs WHERE queue = 'system-task-audio-check'").run();
    })();
  } catch (error) {
    logger.warn("startup", "Could not remove data left by dropped fork features", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
