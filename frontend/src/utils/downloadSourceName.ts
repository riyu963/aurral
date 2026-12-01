const SOURCES: Record<string, string> = {
  slskd: "Soulseek",
  usenet: "Usenet",
  qbittorrent: "Torrent",
  ytdlp: "YouTube",
  tidarr: "Tidarr",
  deemix: "Deezer",
  share: "Share link",
};

export function downloadSourceName(source: string | null) {
  if (!source || source === "unknown") return "Unknown source";
  if (source.startsWith("plugin:")) return `Plugin ${source.slice("plugin:".length)}`;
  return SOURCES[source] ?? source;
}
