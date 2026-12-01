import { useState, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Navigate, useParams, useSearchParams } from "react-router";
import { parseResponse, type InferResponseType } from "hono/client";
import { AlertCircle, Music } from "../../components/icons";
import { PageSectionMobileNav } from "../../components/PageSectionMobileNav";
import RouteLink from "../../components/RouteLink";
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
const getListening = statisticsClient.statistics.listening.$get;
type Listening = InferResponseType<typeof getListening, 200>;

const RANGES = [
  { id: "all", label: "All time" },
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
  { id: "90d", label: "90d" },
  { id: "180d", label: "180d" },
  { id: "365d", label: "365d" },
] as const;
type Range = (typeof RANGES)[number]["id"];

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
const libraryArtistPath = (id: number | null) =>
  id == null ? null : `/library/artist/${encodeURIComponent(id)}`;
const libraryGenrePath = (name: string) => `/library/albums?genre=${encodeURIComponent(name)}`;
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

// `to` makes the label a link, such as an artist to their Library page.
type Bar = { label: string; value: number; detail: string; to?: string | null };

// One measure per row, each bar scaled to the largest (or to 100% for shares).
function Bars({ rows, scale }: { rows: Bar[]; scale?: number }) {
  const max = scale ?? Math.max(1, ...rows.map((row) => row.value));
  return (
    <ul className="statistics-bars">
      {rows.map((row) => (
        <li key={row.label} className="statistics-bar">
          {row.to ? (
            <RouteLink to={row.to} className="statistics-bar__label statistics-bar__link">
              {row.label}
            </RouteLink>
          ) : (
            <span className="statistics-bar__label">{row.label}</span>
          )}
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

type Slice = { label: string; value: number; detail: string };

const PIE_SLICES = 5;

// Keeps the largest slices and folds the rest into "Other", so every slice keeps its own shade.
function foldSlices(slices: Slice[], total: number) {
  if (slices.length <= PIE_SLICES) return slices;
  const kept = slices.slice(0, PIE_SLICES - 1);
  const rest = slices.slice(PIE_SLICES - 1).reduce((sum, slice) => sum + slice.value, 0);
  return [
    ...kept,
    { label: "Other", value: rest, detail: `${percent((rest / total) * 100)} · ${number(rest)}` },
  ];
}

function arc(start: number, end: number) {
  const point = (turn: number) => {
    const angle = turn * 2 * Math.PI - Math.PI / 2;
    return `${50 + 48 * Math.cos(angle)} ${50 + 48 * Math.sin(angle)}`;
  };
  return `M 50 50 L ${point(start)} A 48 48 0 ${end - start > 0.5 ? 1 : 0} 1 ${point(end)} Z`;
}

// A pie of one whole, with a legend that names every slice and gives its share and count.
function Pie({ label, slices }: { label: string; slices: Slice[] }) {
  const [active, setActive] = useState<number | null>(null);
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  // A slice of nothing stays in the legend, so "0 failed" still reads.
  const shown = foldSlices(slices, total);
  let start = 0;
  const marks = shown.map((slice, index) => {
    const end = start + slice.value / Math.max(total, 1);
    const mark = { ...slice, index, start, end };
    start = end;
    return mark;
  });
  const hover = (index: number | null) => () => setActive(index);
  return (
    <div className="statistics-pie">
      <svg viewBox="0 0 100 100" className="statistics-pie__chart" role="img" aria-label={label}>
        {marks
          .filter((mark) => mark.end > mark.start)
          .map((mark) =>
            mark.end - mark.start >= 0.9999 ? (
              <circle
                key={mark.label}
                cx="50"
                cy="50"
                r="48"
                className={`statistics-pie__slice statistics-shade-${mark.index}`}
                data-dimmed={active !== null && active !== mark.index}
                onPointerEnter={hover(mark.index)}
                onPointerLeave={hover(null)}
              />
            ) : (
              <path
                key={mark.label}
                d={arc(mark.start, mark.end)}
                className={`statistics-pie__slice statistics-shade-${mark.index}`}
                data-dimmed={active !== null && active !== mark.index}
                onPointerEnter={hover(mark.index)}
                onPointerLeave={hover(null)}
              >
                <title>{`${mark.label}: ${mark.detail}`}</title>
              </path>
            ),
          )}
      </svg>
      <ul className="statistics-pie__legend">
        {marks.map((mark) => (
          <li
            key={mark.label}
            className="statistics-pie__row"
            data-active={active === mark.index}
            onPointerEnter={hover(mark.index)}
            onPointerLeave={hover(null)}
          >
            <span
              className={`statistics-pie__swatch statistics-shade-${mark.index}`}
              aria-hidden="true"
            />
            <span className="statistics-pie__label">{mark.label}</span>
            <span className="statistics-pie__value">{mark.detail}</span>
          </li>
        ))}
      </ul>
    </div>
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
          <Pie
            label="Files by format"
            slices={library.formats.map((row) => ({
              label: row.format.toUpperCase(),
              value: row.share,
              detail: `${percent(row.share)} · ${number(row.files)}`,
            }))}
          />
        </Section>
        <Section title="Quality">
          <Pie
            label="Files by quality"
            slices={library.quality.map((row) => ({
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
                to: libraryGenrePath(row.name),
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
              to: libraryArtistPath(row.id),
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

function ListeningSections({ listening }: { listening: Listening }) {
  if (!listening.totals.plays) {
    return (
      <Section title="Overview">
        <Empty>
          {listening.range === "all" ? "Nothing played yet." : "Nothing played in this period."}
        </Empty>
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
              to: libraryArtistPath(row.id),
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
                to: libraryGenrePath(row.name),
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

function ListeningView() {
  const [searchParams, setSearchParams] = useSearchParams();
  const range: Range = RANGES.find((entry) => entry.id === searchParams.get("range"))?.id ?? "all";
  const query = useQuery({
    queryKey: ["library", "statistics", "listening", range],
    queryFn: ({ signal }) =>
      parseResponse(getListening({ query: { range } }, { init: { signal } })),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const selectRange = (next: Range) =>
    setSearchParams(
      (params) => {
        if (next === "all") params.delete("range");
        else params.set("range", next);
        return params;
      },
      { replace: true },
    );

  return (
    <>
      <div className="activity-status-tabs" role="group" aria-label="Time range">
        {RANGES.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className={`activity-status-tab${entry.id === range ? " is-active" : ""}`}
            aria-pressed={entry.id === range}
            onClick={() => selectRange(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.isError ? (
        <StatePanel
          icon={<AlertCircle />}
          role="alert"
          title="Couldn't load listening statistics"
          message="Aurral couldn't read your listening history."
          onRetry={() => query.refetch()}
          retrying={query.isFetching}
        />
      ) : (
        <ListeningSections listening={query.data} />
      )}
    </>
  );
}

const OUTCOMES = [
  { key: "downloaded", label: "Downloaded" },
  { key: "rejected", label: "Rejected" },
  { key: "failed", label: "Failed" },
] as const;

function DownloadSections({ downloads }: { downloads: NonNullable<Statistics["downloads"]> }) {
  const { totals } = downloads;
  const share = (part: number, whole: number) =>
    `${percent(whole ? (part / whole) * 100 : 0)} · ${number(part)}`;
  const downloadedTotal = downloads.sources.reduce((sum, row) => sum + row.downloaded, 0);
  const allAttempts = totals.downloaded + totals.rejected + totals.failed;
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
      {downloads.sources.length ? (
        <>
          <div className="statistics-columns">
            <Section title="Downloads by client">
              <Pie
                label="Downloaded files by download client"
                slices={downloads.sources
                  .filter((row) => row.downloaded > 0)
                  .map((row) => ({
                    label: downloadSourceName(row.source),
                    value: row.downloaded,
                    detail: share(row.downloaded, downloadedTotal),
                  }))}
              />
            </Section>
            <Section title="All clients" note={`${number(allAttempts)} attempts`}>
              <Pie
                label="All clients: downloaded, rejected, and failed"
                slices={OUTCOMES.map((outcome) => ({
                  label: outcome.label,
                  value: totals[outcome.key],
                  detail: share(totals[outcome.key], allAttempts),
                }))}
              />
            </Section>
          </div>
          <div className="statistics-clients">
            {downloads.sources.map((row) => {
              const attempts = row.downloaded + row.rejected + row.failed;
              const name = downloadSourceName(row.source);
              return (
                <Section key={row.source} title={name} note={`${number(attempts)} attempts`}>
                  <Pie
                    label={`${name}: downloaded, rejected, and failed`}
                    slices={OUTCOMES.map((outcome) => ({
                      label: outcome.label,
                      value: row[outcome.key],
                      detail: share(row[outcome.key], attempts),
                    }))}
                  />
                </Section>
              );
            })}
          </div>
        </>
      ) : (
        <Section title="Downloads by client">
          <Empty>No downloads recorded yet.</Empty>
        </Section>
      )}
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
    enabled: view !== "listening",
  });
  const data = query.data;

  if (viewParam !== view) return <Navigate to={statisticsPath(view)} replace />;

  let content: ReactNode;
  if (view === "listening") content = <ListeningView />;
  else if (query.isPending) content = <Loading />;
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
