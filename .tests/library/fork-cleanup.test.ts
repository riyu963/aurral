import assert from "node:assert/strict";
import { afterAll, test } from "vite-plus/test";
import { cleanupIsolatedState, setupIsolatedBackend } from "../helpers/backendTestHarness.ts";

const [state, { db }] = await setupIsolatedBackend(
  "fork-cleanup",
  () => import("../../backend/config/db-sqlite.ts"),
);
afterAll(() => cleanupIsolatedState(state));

test("data left by dropped fork features is removed, and what the fork keeps stays", async () => {
  await import("../../backend/services/metadataProviderBudget.ts");
  db.exec("CREATE TABLE audio_integrity (path TEXT PRIMARY KEY)");
  const setting = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
  for (const key of [
    "audio-check:state",
    "audio-check:paused",
    "search-backoff:slskd",
    "lyrics:saveFiles",
  ])
    setting.run(key, "x");
  db.prepare(
    "INSERT INTO metadata_provider_budget (base_url, next_request_at) VALUES (?, 0), (?, 0)",
  ).run("download-search:slskd", "https://musicbrainz.org");
  const queued = db.prepare(
    "INSERT INTO jobs (queue, kind, payload, state, run_at, max_attempts, created_at) VALUES (?, 'task', '{}', 'pending', 0, 1, 0)",
  );
  queued.run("system-task-audio-check");
  queued.run("system-task-maintenance");

  const { removeDroppedForkData } = await import("../../backend/services/forkCleanup.ts");
  removeDroppedForkData();
  removeDroppedForkData();

  const names = (sql: string) =>
    db
      .prepare<[], { name: string }>(sql)
      .all()
      .map((row) => row.name);
  assert.deepEqual(names("SELECT name FROM sqlite_master WHERE name = 'audio_integrity'"), []);
  assert.deepEqual(
    names(
      "SELECT key AS name FROM settings WHERE key LIKE 'audio-check:%' OR key LIKE 'search-backoff:%' OR key = 'lyrics:saveFiles'",
    ),
    ["lyrics:saveFiles"],
  );
  assert.deepEqual(names("SELECT base_url AS name FROM metadata_provider_budget"), [
    "https://musicbrainz.org",
  ]);
  assert.deepEqual(
    names("SELECT DISTINCT queue AS name FROM jobs WHERE queue LIKE 'system-task-%'"),
    ["system-task-maintenance"],
  );
});
