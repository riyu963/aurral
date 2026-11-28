import { useState } from "react";
import { parseResponse } from "hono/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import PillToggle from "../../../components/PillToggle";
import { lyricsFilesClient } from "../../../utils/api/clients/lyricsFiles.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { useServerSettings } from "../SettingsProviders";
import { SettingsGroup, SettingsNote, SettingsRow } from "../SettingsLayout";

const LYRICS_FILES_KEY = ["settings", "lyrics-files"];

export function LyricsFilesGroup() {
  const { showError } = useServerSettings();
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);
  const query = useQuery({
    queryKey: LYRICS_FILES_KEY,
    queryFn: ({ signal }) =>
      parseResponse(lyricsFilesClient["lyrics-files"].$get({}, { init: { signal } })),
  });

  const save = async (saveFiles: boolean) => {
    setSaving(true);
    try {
      const saved = await parseResponse(
        lyricsFilesClient["lyrics-files"].$put({ json: { saveFiles } }),
      );
      queryClient.setQueryData(LYRICS_FILES_KEY, saved);
    } catch (error) {
      const failure = readApiError(error);
      showError(failure.message || failure.text || "Couldn't save the lyrics setting");
    } finally {
      setSaving(false);
    }
  };

  if (query.isError) {
    return (
      <SettingsGroup title="Lyrics files">
        <SettingsNote tone="warning">
          Couldn&apos;t load the lyrics setting.{" "}
          <button type="button" className="settings-link" onClick={() => query.refetch()}>
            Try again
          </button>
        </SettingsNote>
      </SettingsGroup>
    );
  }
  if (!query.data) return null;
  return (
    <SettingsGroup title="Lyrics files">
      <SettingsRow
        label="Save lyrics files"
        htmlFor="library-save-lyrics-files"
        help="Saves each new download's lyrics from LRCLIB as an .lrc file beside it, for media servers that read them. Files already saved stay."
      >
        <PillToggle
          id="library-save-lyrics-files"
          checked={query.data.saveFiles}
          disabled={saving}
          aria-label="Save lyrics files"
          onChange={(event) => save(event.target.checked)}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
