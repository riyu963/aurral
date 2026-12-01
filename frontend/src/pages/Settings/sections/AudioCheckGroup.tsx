import { useState } from "react";
import { parseResponse } from "hono/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ListFilter, RefreshCw, Search } from "../../../components/icons";
import { ConfirmModal } from "../../../components/ConfirmModal";
import { DotLoader } from "../../../components/DotLoader";
import TooltipButton from "../../../components/TooltipButton";
import { audioCheckClient } from "../../../utils/api/clients/audioCheck.ts";
import {
  getLibraryTrackReplacementJob,
  reSearchLibraryTrack,
} from "../../../utils/api/endpoints/library.ts";
import ManualMissingSearchModal, {
  type ManualSearchJob,
} from "../../activity/ManualMissingSearchModal.tsx";
import { readApiError } from "../../../utils/api/errors.ts";
import { formatRelativeTime } from "../../../utils/dateTime.ts";
import { queryKeys } from "../../../queryClient.ts";
import { useToast } from "../../../contexts/ToastContext";
import { useServerSettings } from "../SettingsProviders";
import { SettingsActions, SettingsGroup, SettingsNote, SettingsRow } from "../SettingsLayout";

const HOUR = 3_600_000;

const errorMessage = (error: unknown, fallback: string) => {
  const failure = readApiError(error);
  return failure.message || failure.text || fallback;
};

function timeLeft(ms: number) {
  if (ms < HOUR) return `about ${Math.max(1, Math.round(ms / 60_000))} min left`;
  if (ms < 48 * HOUR) return `about ${Math.round(ms / HOUR)} h left`;
  return `about ${Math.round(ms / (24 * HOUR))} days left`;
}

export function AudioCheckGroup() {
  const { showError } = useServerSettings();
  const { showSuccess } = useToast();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [queued, setQueued] = useState<Set<number>>(() => new Set());
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [manual, setManual] = useState<{ job: ManualSearchJob; trackId: number } | null>(null);
  const query = useQuery({
    queryKey: queryKeys.audioCheck,
    queryFn: ({ signal }) =>
      parseResponse(audioCheckClient["audio-check"].$get({}, { init: { signal } })),
    refetchInterval: (current) => (current.state.data?.running ? 5000 : false),
  });

  const act = async (key: string, action: () => Promise<unknown>, failure: string) => {
    setBusy(key);
    try {
      await action();
      await queryClient.invalidateQueries({ queryKey: queryKeys.audioCheck });
    } catch (error) {
      showError(errorMessage(error, failure));
    } finally {
      setBusy(null);
    }
  };

  if (query.isError) {
    return (
      <SettingsGroup title="Check audio files">
        <SettingsNote tone="warning">
          Couldn&apos;t load the audio check.{" "}
          <button type="button" className="settings-link" onClick={() => query.refetch()}>
            Try again
          </button>
        </SettingsNote>
      </SettingsGroup>
    );
  }
  const check = query.data;
  if (!check) return null;

  const progress = check.paused
    ? `Paused. ${check.checked.toLocaleString()} of ${check.total.toLocaleString()} files checked.`
    : check.remaining === 0
      ? `All ${check.total.toLocaleString()} files checked${check.finishedAt ? ` (finished ${formatRelativeTime(new Date(check.finishedAt))})` : ""}.`
      : `${check.checked.toLocaleString()} of ${check.total.toLocaleString()} files checked${check.estimatedMsLeft ? `, ${timeLeft(check.estimatedMsLeft)}` : ""}.`;

  return (
    <SettingsGroup
      title="Check audio files"
      note="Aurral checks every download before accepting it and works through the Library in the background, ten minutes at a time. A file is damaged only when its music is: stray tags and padding are ignored. A file is checked again when it changes."
    >
      <SettingsRow label="Progress" help={progress}>
        <SettingsActions>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy !== null}
            onClick={() =>
              act(
                "pause",
                () =>
                  parseResponse(
                    audioCheckClient["audio-check"].paused.$post({
                      json: { paused: !check.paused },
                    }),
                  ),
                "The audio check could not be changed.",
              )
            }
          >
            {busy === "pause" ? <DotLoader size="xs" label={null} /> : null}
            {check.paused ? "Resume" : check.remaining ? "Pause" : "Pause new checks"}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy !== null || check.checked === 0}
            onClick={() => setConfirmRestart(true)}
          >
            Check everything again
          </button>
        </SettingsActions>
      </SettingsRow>
      {check.skipped ? (
        <SettingsNote>
          {check.skipped.toLocaleString()} file{check.skipped === 1 ? "" : "s"} couldn&apos;t be
          checked (unreadable, or a format ffmpeg can&apos;t open).
        </SettingsNote>
      ) : null}
      {check.damagedFiles.length ? (
        <div className="settings-table-wrap">
          <table className="settings-table">
            <thead>
              <tr>
                <th scope="col">Damaged file ({check.damaged.toLocaleString()})</th>
                <th scope="col">Problem</th>
                <th scope="col" className="settings-table__actions">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {check.damagedFiles.map((file) => (
                <tr key={file.path}>
                  <td>
                    <div>
                      {file.trackTitle || "Unknown track"}
                      {file.artistName ? ` — ${file.artistName}` : ""}
                    </div>
                    <code className="settings-code">{file.path}</code>
                  </td>
                  <td>{file.reason}</td>
                  <td className="settings-table__actions">
                    <TooltipButton
                      label="Check again"
                      aria-label={`Check ${file.path} again`}
                      className="btn btn-ghost btn-icon btn-sm"
                      disabled={busy !== null}
                      onClick={() =>
                        act(
                          file.path,
                          () =>
                            parseResponse(
                              audioCheckClient["audio-check"].recheck.$post({
                                json: { path: file.path },
                              }),
                            ),
                          "This file could not be checked.",
                        )
                      }
                    >
                      {busy === file.path ? (
                        <DotLoader size="xs" label={null} />
                      ) : (
                        <RefreshCw aria-hidden="true" />
                      )}
                    </TooltipButton>
                    <TooltipButton
                      label={
                        queued.has(file.trackId)
                          ? "Replacement search queued"
                          : "Search for a replacement"
                      }
                      aria-label={`Search for a replacement for ${file.trackTitle || file.path}`}
                      className="btn btn-ghost btn-icon btn-sm"
                      disabled={busy !== null || queued.has(file.trackId)}
                      onClick={() =>
                        act(
                          `replace:${file.trackId}`,
                          async () => {
                            await reSearchLibraryTrack(file.trackId, {
                              albumId: file.albumId ?? undefined,
                            });
                            setQueued((current) => new Set(current).add(file.trackId));
                          },
                          "Aurral could not search for a replacement. Files in read-only folders can't be replaced.",
                        )
                      }
                    >
                      {busy === `replace:${file.trackId}` ? (
                        <DotLoader size="xs" label={null} />
                      ) : (
                        <Search aria-hidden="true" />
                      )}
                    </TooltipButton>
                    <TooltipButton
                      label="Search manually"
                      aria-label={`Search manually for a replacement for ${file.trackTitle || file.path}`}
                      className="btn btn-ghost btn-icon btn-sm"
                      disabled={busy !== null || queued.has(file.trackId)}
                      onClick={() =>
                        act(
                          `manual:${file.trackId}`,
                          async () =>
                            setManual({
                              job: await getLibraryTrackReplacementJob(file.trackId, {
                                albumId: file.albumId ?? undefined,
                              }),
                              trackId: file.trackId,
                            }),
                          "Aurral could not start a manual search. Files in read-only folders can't be replaced.",
                        )
                      }
                    >
                      {busy === `manual:${file.trackId}` ? (
                        <DotLoader size="xs" label={null} />
                      ) : (
                        <ListFilter aria-hidden="true" />
                      )}
                    </TooltipButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : check.checked ? (
        <SettingsNote>No damaged files found.</SettingsNote>
      ) : null}
      <ManualMissingSearchModal
        job={manual?.job ?? null}
        mode="replacement"
        onClose={() => setManual(null)}
        onQueued={(job) => {
          showSuccess(`Replacing ${job.trackName || "the selected track"}`);
          if (manual) setQueued((current) => new Set(current).add(manual.trackId));
        }}
      />
      <ConfirmModal
        open={confirmRestart}
        title="Check every file again?"
        body="Aurral forgets every result and checks the whole Library again in the background. This takes as long as the first check did."
        confirmLabel="Check again"
        busyLabel="Starting…"
        busy={busy === "restart"}
        onCancel={() => setConfirmRestart(false)}
        onConfirm={() =>
          act(
            "restart",
            async () => {
              await parseResponse(audioCheckClient["audio-check"].restart.$post());
              setConfirmRestart(false);
            },
            "The audio check could not restart.",
          )
        }
      />
    </SettingsGroup>
  );
}
