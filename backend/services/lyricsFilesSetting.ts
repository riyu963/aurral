// Whether new downloads get their lyrics saved as .lrc files beside them. On unless an admin turns
// it off. It lives in its own settings key rather than the shared settings object so it stays
// independent of upstream's settings shape.

import { db } from "../config/db-sqlite.ts";
import type { SettingsRow } from "../db/rows.ts";
import { libraryFolderOwner } from "./libraryFolders.ts";

const KEY = "lyrics:saveFiles";

const read = db.prepare<[string], Pick<SettingsRow, "value">>(
  "SELECT value FROM settings WHERE key = ?",
);
const write = db.prepare<[string, string]>(
  "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
);

export const savesLyricsFiles = () => read.get(KEY)?.value !== "false";

export function setSavesLyricsFiles(on: boolean) {
  write.run(KEY, on ? "true" : "false");
}

/** Who owns the folder a lyrics file would go in; nobody while saving lyrics files is off. */
export const lyricsFolderOwner = (filePath: string) =>
  savesLyricsFiles() ? libraryFolderOwner(filePath) : null;
