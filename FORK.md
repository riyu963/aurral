# This fork

The `stable` branch is upstream Aurral's latest release ([lklynet/aurral](https://github.com/lklynet/aurral) `stable`) plus the changes below. Upstream's `main` is nightly; this fork tracks releases only.

## Changes from upstream

### Deeper audio check on downloads

- **Each download gets one audio check, stricter than upstream's.** Upstream decodes a download once with ffmpeg. This fork replaces that decode with format-aware checks. FLAC: every frame's CRC-8 and CRC-16 (each frame's end is found by reading its subframes), sample positions and total length, then the decoded audio against the MD5 the encoder stored. MP3: frames must chain with no garbage between them and match the Xing/Info frame count. Ogg (Vorbis, Opus, Ogg FLAC): every page's CRC-32 and sequence number. MP3 and Ogg are then fully decoded and must reach their whole length with at most 3 decoder errors; other formats get that decode alone. Stray tags, padding and junk a downloader appended are ignored: a file is damaged only when its music is.
- **At most two files are checked at once**, because each is held in memory (up to 256 MB) while it's checked.
- **A damaged download is rejected like upstream rejects one:** that file is denied for that source, and the pipeline tries the next candidate, then the next source.

### Download history

- **Album and track menus have Manage → Download history (admins).** It lists every outcome for that album or track: downloaded, upgraded, rejected and failed, each with its source (Soulseek user and file, release, indexer), quality and reason. It stays after finished jobs are cleared. Rejected files from album downloads are included.

### Save lyrics files switch

- **Settings → Library → Lyrics files** turns off saving each new download's lyrics as an `.lrc` file beside it. On by default, as upstream.

### Missing-track search limits

- **At most 75 albums a day, 4 an hour.** The hourly automatic search takes those waiting longest first, so a backlog is spread over the day instead of searched in bulk. The 75 holds over any 24 hours. Retry and manual searches aren't limited.
- **Releases more than 3 months old are searched once a month** instead of once a day. A partial date counts as its last possible day ("2026" is 31 December 2026), and albums with no release date are still searched daily.
- **Failed songs requested on their own have a separate limit: 75 a day, 4 an hour**, longest waiting first. Each is retried at most once a day, whatever its age.

### Removed in the 3.4.0 update

The Library background audio check, search pacing and back-off, Statistics, pausing the missing-track search, and the worker busy-database fix (upstream now ships it) were removed. Their stored data (the `audio_integrity` table, their settings, and queued audio-check jobs) is deleted when Aurral starts.

## Docker image

```yaml
services:
  aurral:
    image: ghcr.io/riyu963/aurral:latest
```

| Tag                | Meaning                                                 |
| ------------------ | ------------------------------------------------------- |
| `latest`, `stable` | Newest build of the `stable` branch                     |
| `3.1.0`            | Newest build on that upstream release                   |
| `sha-abc1234`      | One exact build, never moves (pin or roll back with it) |

Images are built for `linux/amd64` and `linux/arm64`.

## Automation (GitHub Actions)

| Workflow                          | When                                 | What                                                                                                                                                                                                                                                                                                  |
| --------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Fork image** (`fork-image.yml`) | Push to `stable`, weekly, or by hand | Runs the checks, unit and integration tests, then builds and publishes the image. Publishes a GitHub release named after the upstream version (e.g. `v3.1.0`), updated on every build to point at the newest commit and list the fork's changes. The weekly run picks up base-image security updates. |
| **Fork sync** (`fork-sync.yml`)   | Daily, or by hand                    | Merges a new upstream release into `stable`, keeping the fork's commits, then triggers Fork image. On a conflict it opens an issue with the commands to merge by hand.                                                                                                                                |
| **CI** (upstream's `ci.yml`)      | Pull requests                        | Checks and tests a pull request before you merge it.                                                                                                                                                                                                                                                  |

### One-time setup

1. **Default branch:** Settings → General → Default branch → `stable`. Scheduled workflows only run from the default branch.
2. **Enable Actions:** open the Actions tab and accept the prompt (forks start with Actions off).
3. **Sync token (recommended):** upstream often changes workflow files, and GitHub won't let the built-in token push those. Create a fine-grained token (GitHub → Settings → Developer settings → Fine-grained tokens) for only this repository, with **Contents: Read and write** and **Workflows: Read and write**, and save it as the repository secret `SYNC_TOKEN` (Settings → Secrets and variables → Actions). Without it, such syncs open an issue for you to merge by hand.
4. **Issues:** Settings → General → Features → Issues, so Fork sync can tell you about conflicts.
5. **Image visibility:** after the first build, the package is private. Either make it public (your profile → Packages → aurral → Package settings → Change visibility), or log in on the server with `docker login ghcr.io` and a token that has `read:packages`.
6. **Disable upstream-only workflows** in the Actions tab (… → Disable workflow): **Nightly**, **Release**, **Hosted**, **Hub**, **Preview**, **Eden** and **Scorecard**. They deploy upstream's site, need upstream's secrets, or build from `main`. Keep **CI**, **Container image scan** (weekly vulnerability scan of your `:latest`), **Fork image** and **Fork sync**.

### Updating by hand

```bash
git checkout stable
git fetch https://github.com/lklynet/aurral.git stable
git merge FETCH_HEAD
git push origin stable
```
