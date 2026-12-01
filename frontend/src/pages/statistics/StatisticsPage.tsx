import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Navigate, useParams } from "react-router";
import { parseResponse, type InferResponseType } from "hono/client";
import { AlertCircle, Music } from "../../components/icons";
import { PageSectionMobileNav } from "../../components/PageSectionMobileNav";
import { SkeletonText } from "../../components/Skeletons";
import StatePanel from "../../components/StatePanel";
import { useAuth } from "../../contexts/AuthContext";
import { useDocumentTitle } from "../../hooks/useDocumentTitle";
import {
  STATISTICS_VIEWS,
  normalizeStatisticsView,
  statisticsPath,
  statisticsViewsFor,
} from "../../navigation/statisticsNav.ts";
import { statisticsClient } from "../../utils/api/clients/statistics.ts";
import { downloadSourceName } from "../../utils/downloadSourceName.ts";
import "./statistics.css";

const getStatistics = statisticsClient.statistics.$get;
type Statistics = InferResponseType<typeof getStatistics, 200>;

const QUALITY_LABELS: Record<string, string> = {
  hires: "Hi-res",
  cd: "CD quality",
  lossy: "Lossy",
};

const SOURCE_LABELS: Record<string, string> = {
  aurral: "Library folder",
  readonly: "Read-only folders",
};

const number = (value: number) => value.toLocaleString();
const percent = (value: number) =>
  value > 0 && value < 1 ? "<1%" : `${Math.round(value).toLocaleString()}%`;

function bytes(value: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toLocaleString(undefined, { maximumFractionDigits: size < 10 && unit > 0 ? 1 : 0 })} ${units[unit]}`;
}

function length(ms: number) {
  const hours = ms / 3_600_000;
  if (hours >= 48) return `${Math.round(hours / 24).toLocaleString()} days`;
  if (hours >= 1) return `${Math.round(hours).toLocaleString()} h`;
  return `${Math.round(ms / 60_000).toLocaleString()} min`;
}

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="statistics-section">
      <div className="statistics-section__heading">
        <h2>{title}</h2>
        {note ? <span>{note}</span> : null}
      </div>
      {children}
    </section>
  );
}

function Tiles({ items }: { items: [string, string][] }) {
  return (
    <dl className="statistics-tiles">
      {items.map(([label, value]) => (
        <div key={label} className="statistics-tile">
          <dd>{value}</dd>
          <dt>{label}</dt>
        </div>
      ))}
    </dl>
  );
}

type Bar = { label: string; value: number; detail: string };

// One measure per row, each bar scaled to the largest (or to 100% for shares).
function Bars({ rows, scale }: { rows: Bar[]; scale?: number }) {
  const max = scale ?? Math.max(1, ...rows.map((row) => row.value));
  return (
    <ul className="statistics-bars">
      {rows.map((row) => (
        <li key={row.label} className="statistics-bar">
          <span className="statistics-bar__label">{row.label}</span>
          <span className="statistics-bar__track" aria-hidden="true">
            <span
              className="statistics-bar__fill"
              style={{ inlineSize: `${Math.max(row.value > 0 ? 1 : 0, (row.value / max) * 100)}%` }}
            />
          </span>
          <span className="statistics-bar__value">{row.detail}</span>
        </li>
      ))}
    </ul>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="statistics-empty">{children}</p>;
}

function LibrarySections({ library }: { library: Statistics["library"] }) {
  const { totals } = library;
  return (
    <>
      <Section title="Overview">
        <Tiles
          items={[
            ["Files", number(totals.files)],
            ["Size", bytes(totals.bytes)],
            ["Length", length(totals.durationMs)],
            ["Artists", number(totals.artists)],
            ["Albums", number(totals.albums)],
            ["Tracks", number(totals.tracks)],
          ]}
        />
      </Section>
      <div className="statistics-columns">
        <Section title="Formats">
          <Bars
            scale={100}
            rows={library.formats.map((row) => ({
              label: row.format.toUpperCase(),
              value: row.share,
              detail: `${percent(row.share)} · ${number(row.files)}`,
            }))}
          />
        </Section>
        <Section title="Quality">
          <Bars
            scale={100}
            rows={library.quality.map((row) => ({
              label: QUALITY_LABELS[row.quality] ?? row.quality,
              value: row.share,
              detail: `${percent(row.share)} · ${number(row.files)}`,
            }))}
          />
        </Section>
      </div>
      <div className="statistics-columns">
        <Section title="Top genres" note="Tracks">
          {library.genres.length ? (
            <Bars
              rows={library.genres.map((row) => ({
                label: row.name,
                value: row.tracks,
                detail: number(row.tracks),
              }))}
            />
          ) : (
            <Empty>No genre tags in the Library yet.</Empty>
          )}
        </Section>
        <Section title="Top artists" note="Tracks">
          <Bars
            rows={library.artists.map((row) => ({
              label: row.name,
              value: row.tracks,
              detail: number(row.tracks),
            }))}
          />
        </Section>
      </div>
      {library.sources.length > 1 ? (
        <Section title="Where files are">
          <Bars
            scale={100}
            rows={library.sources.map((row) => ({
              label: SOURCE_LABELS[row.source] ?? row.source,
              value: row.share,
              detail: `${percent(row.share)} · ${number(row.files)}`,
            }))}
          />
        </Section>
      ) : null}
    </>
  );
}

function ListeningSections({ listening }: { listening: NonNullable<Statistics["listening"]> }) {
  if (!listening.totals.plays) {
    return (
      <Section title="Overview">
        <Empty>Nothing played yet.</Empty>
      </Section>
    );
  }
  return (
    <>
      <Section title="Overview">
        <Tiles
          items={[
            ["Plays", number(listening.totals.plays)],
            ["Listening time", length(listening.totals.durationMs)],
            ["Artists", number(listening.totals.artists)],
          ]}
        />
      </Section>
      <div className="statistics-columns">
        <Section title="Most played artists" note="Plays">
          <Bars
            rows={listening.artists.map((row) => ({
              label: row.name,
              value: row.plays,
              detail: number(row.plays),
            }))}
          />
        </Section>
        <Section title="Most played genres" note="Plays">
          {listening.genres.length ? (
            <Bars
              rows={listening.genres.map((row) => ({
                label: row.name,
                value: row.plays,
                detail: number(row.plays),
              }))}
            />
          ) : (
            <Empty>No genre tags on the tracks you played.</Empty>
          )}
        </Section>
      </div>
    </>
  );
}

function DownloadSections({ downloads }: { downloads: NonNullable<Statistics["downloads"]> }) {
  const { totals } = downloads;
  return (
    <>
      <Section title="Overview">
        <Tiles
          items={[
            ["Downloaded", number(totals.downloaded)],
            ["Rejected", number(totals.rejected)],
            ["Failed", number(totals.failed)],
          ]}
        />
      </Section>
      <Section title="By source">
        {downloads.sources.length ? (
          <Bars
            rows={downloads.sources.map((row) => ({
              label: downloadSourceName(row.source),
              value: row.downloaded,
              detail: [
                `${number(row.downloaded)} downloaded`,
                row.rejected ? `${number(row.rejected)} rejected` : null,
                row.failed ? `${number(row.failed)} failed` : null,
              ]
                .filter(Boolean)
                .join(" · "),
            }))}
          />
        ) : (
          <Empty>No downloads recorded yet.</Empty>
        )}
      </Section>
    </>
  );
}

function Loading() {
  return (
    <div className="statistics" aria-busy="true" aria-label="Loading statistics">
      <section className="statistics-section">
        <dl className="statistics-tiles">
          {[0, 1, 2, 3, 4, 5].map((tile) => (
            <div key={tile} className="statistics-tile">
              <dd>
                <SkeletonText width="60%" />
              </dd>
              <dt>
                <SkeletonText width="40%" />
              </dt>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}

export default function StatisticsPage() {
  const { view: viewParam } = useParams();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const view = normalizeStatisticsView(viewParam, isAdmin);
  const label = STATISTICS_VIEWS.find((entry) => entry.id === view)?.label ?? "Statistics";
  useDocumentTitle(`${label} - Statistics`);
  const query = useQuery({
    queryKey: ["library", "statistics"],
    queryFn: ({ signal }) => parseResponse(getStatistics({}, { init: { signal } })),
    staleTime: 60_000,
  });
  const data = query.data;

  if (viewParam !== view) return <Navigate to={statisticsPath(view)} replace />;

  let content: ReactNode;
  if (query.isPending) content = <Loading />;
  else if (query.isError || !data) {
    content = (
      <StatePanel
        icon={<AlertCircle />}
        role="alert"
        title="Couldn't load statistics"
        message="Aurral couldn't read the statistics."
        onRetry={() => query.refetch()}
        retrying={query.isFetching}
      />
    );
  } else if (view === "library") {
    content = data.library.totals.files ? (
      <LibrarySections library={data.library} />
    ) : (
      <StatePanel
        icon={<Music />}
        title="No music yet"
        message="Library statistics appear once the Library has music."
      />
    );
  } else if (view === "listening") {
    content = data.listening ? <ListeningSections listening={data.listening} /> : null;
  } else {
    content = data.downloads ? <DownloadSections downloads={data.downloads} /> : null;
  }

  return (
    <div className="statistics-page">
      <header className="statistics-page__header">
        <h1 className="page-title">{label}</h1>
      </header>
      <PageSectionMobileNav
        sections={statisticsViewsFor(isAdmin)}
        activeId={view}
        label="Statistics"
        getSectionPath={statisticsPath}
        selectId="statistics-view-select"
      />
      <div className="statistics">{content}</div>
    </div>
  );
}
