import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { createSectionParents } from "../../frontend/src/navigation/sectionParent.ts";
import {
  normalizeStatisticsView,
  statisticsSectionNav,
} from "../../frontend/src/navigation/statisticsNav.ts";

test("Statistics is its own section, and only admins get the Downloads tab", () => {
  const resolve = createSectionParents();
  assert.equal(resolve("a", "/statistics/listening")?.id, "statistics");
  assert.equal(resolve("b", "/artist/1")?.id, "statistics");

  const tabs = (isAdmin: boolean) =>
    statisticsSectionNav("/statistics/listening", false, isAdmin).items.map(
      ({ id, active }) => `${id}${active ? "*" : ""}`,
    );
  assert.deepEqual(tabs(true), ["library", "listening*", "downloads"]);
  assert.deepEqual(tabs(false), ["library", "listening*"]);
  assert.equal(normalizeStatisticsView("downloads", false), "library");
  assert.equal(normalizeStatisticsView(undefined, true), "library");
});
