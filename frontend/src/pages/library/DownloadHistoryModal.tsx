import { useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { AlertCircle, Clock } from "../../components/icons";
import { ModalShell } from "../../components/PlaylistModals";
import { SkeletonText } from "../../components/Skeletons";
import StatePanel from "../../components/StatePanel";
import Tooltip from "../../components/Tooltip";
import { downloadHistoryClient } from "../../utils/api/clients/downloadHistory.ts";
import { formatDateTime, formatRelativeTime } from "../../utils/dateTime.ts";
import "./DownloadHistoryModal.css";

export type DownloadHistoryTarget = { kind: "album" | "track"; id: number | string; title: string };

const albumHistory = downloadHistoryClient.albums[":id"]["download-history"].$get;
const trackHistory = downloadHistoryClient.tracks[":id"]["download-history"].$get;
type Entry = InferResponseType<typeof trackHistory, 200>["entries"][number];

const EVENTS: Record<string, { label: string; tone: string }> = {
  downloaded: { label: "Downloaded", tone: "success" },
  upgraded: { label: "Upgraded", tone: "success" },
  rejected: { label: "Rejected", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
};

const SOURCES: Record<string, string> = {
  slskd: "Soulseek",
  usenet: "Usenet",
  qbittorrent: "Torrent",
  ytdlp: "YouTube",
  tidarr: "Tidarr",
  deemix: "Deezer",
  share: "Share link",
};

const sourceName = (source: string | null) => {
  if (!source) return "Unknown source";
  if (source.startsWith("plugin:")) return `Plugin ${source.slice("plugin:".length)}`;
  return SOURCES[source] ?? source;
};

// The last two parts of a remote path name the file and the folder it was in.
const shortPath = (value: string) => value.replace(/\\/g, "/").split("/").slice(-2).join("/");

const origin = (entry: Entry) =>
  [
    sourceName(entry.source),
    entry.username && `user ${entry.username}`,
    entry.remoteFile && shortPath(entry.remoteFile) !== entry.releaseTitle
      ? shortPath(entry.remoteFile)
      : null,
    entry.releaseTitle,
    entry.indexer && `via ${entry.indexer}`,
    entry.client && entry.client !== entry.source && `client ${entry.client}`,
  ]
    .filter(Boolean)
    .join(" · ");

const quality = ({ quality: q }: Entry) =>
  [
    q.format?.toUpperCase(),
    q.bitrateKbps && `${q.bitrateKbps} kbps`,
    q.sampleRateHz && `${q.sampleRateHz / 1000} kHz`,
    q.bitDepth && `${q.bitDepth}-bit`,
  ]
    .filter(Boolean)
    .join(" · ");

function HistoryRow({ entry, showTrack }: { entry: Entry; showTrack: boolean }) {
  const event = EVENTS[entry.event] ?? { label: entry.event, tone: "muted" };
  const at = new Date(entry.at);
  const details = quality(entry);
  return (
    <li className="download-history__row">
      <div className="download-history__main">
        <p className="download-history__title">
          <span className={`download-history__event download-history__event--${event.tone}`}>
            {event.label}
          </span>
          {showTrack && entry.track ? (
            <span className="download-history__track">{entry.track}</span>
          ) : null}
        </p>
        <p className="download-history__origin">{origin(entry)}</p>
        {entry.reason ? <p className="download-history__reason">{entry.reason}</p> : null}
      </div>
      <div className="download-history__side">
        <Tooltip content={formatDateTime(at)}>
          <span className="download-history__date">{formatRelativeTime(at)}</span>
        </Tooltip>
        {details ? <span className="download-history__quality">{details}</span> : null}
      </div>
    </li>
  );
}

export default function DownloadHistoryModal({
  target,
  onClose,
}: {
  target: DownloadHistoryTarget | null;
  onClose: () => void;
}) {
  const history = useQuery({
    queryKey: ["download-history", target?.kind, target?.id],
    queryFn: ({ signal }) => {
      const request = { param: { id: String(target!.id) } };
      const init = { init: { signal } };
      return parseResponse(
        target!.kind === "album" ? albumHistory(request, init) : trackHistory(request, init),
      );
    },
    enabled: Boolean(target),
    staleTime: 10_000,
  });

  const entries = history.data?.entries ?? [];
  return (
    <ModalShell
      open={Boolean(target)}
      title="Download history"
      description={target?.title}
      onClose={onClose}
      className="download-history-modal"
    >
      {history.isPending ? (
        <ul className="download-history" aria-label="Loading download history">
          {[0, 1, 2].map((row) => (
            <li key={row} className="download-history__row">
              <div className="download-history__main">
                <SkeletonText width="40%" />
                <SkeletonText width="75%" />
              </div>
            </li>
          ))}
        </ul>
      ) : history.isError ? (
        <StatePanel
          icon={<AlertCircle />}
          role="alert"
          title="Couldn't load download history"
          message="Aurral couldn't read where these files came from."
          onRetry={() => history.refetch()}
          retrying={history.isFetching}
        />
      ) : entries.length === 0 ? (
        <StatePanel
          icon={<Clock />}
          title="No download history"
          message="Aurral didn't download this, or it was downloaded before Aurral kept a history."
        />
      ) : (
        <ul className="download-history">
          {entries.map((entry) => (
            <HistoryRow key={entry.id} entry={entry} showTrack={target?.kind === "album"} />
          ))}
        </ul>
      )}
    </ModalShell>
  );
}
