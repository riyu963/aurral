// Statistics has its own section, like Activity: one tab per kind of statistics.
export const STATISTICS_VIEWS = [
  { id: "library", label: "Library", adminOnly: false },
  { id: "listening", label: "Listening", adminOnly: false },
  { id: "downloads", label: "Downloads", adminOnly: true },
];

export const DEFAULT_STATISTICS_VIEW = "library";

export const statisticsPath = (view: string) => `/statistics/${view}`;

export const statisticsViewsFor = (isAdmin: boolean) =>
  STATISTICS_VIEWS.filter((view) => isAdmin || !view.adminOnly);

export function normalizeStatisticsView(view: string | null | undefined, isAdmin: boolean) {
  return statisticsViewsFor(isAdmin).some((entry) => entry.id === view)
    ? String(view)
    : DEFAULT_STATISTICS_VIEW;
}

export function statisticsSectionNav(pathname: string, inherited: boolean, isAdmin: boolean) {
  const segment = inherited ? undefined : pathname.split("/")[2] || DEFAULT_STATISTICS_VIEW;
  return {
    id: "statistics" as const,
    root: !inherited,
    title: "Statistics",
    label: "Statistics views",
    items: statisticsViewsFor(isAdmin).map((view) => ({
      id: view.id,
      label: view.label,
      path: statisticsPath(view.id),
      active: segment === view.id,
    })),
  };
}
