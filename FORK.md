# This fork

The `stable` branch is upstream Aurral's latest release ([lklynet/aurral](https://github.com/lklynet/aurral) `stable`) plus the changes below. Upstream's `main` is nightly; this fork tracks releases only.

## Changes from upstream

### Audio check (replaces the Audio Check plugin and patch)

- **Every download is checked before it's accepted.** FLAC: each frame's CRC-8 and CRC-16 (with the frame's end found by reading its subframes), sample positions, total length, and the decoded audio against the MD5 the encoder stored. MP3: frames must chain with no garbage between them and match the Xing/Info frame count. Ogg (Vorbis, Opus, Ogg FLAC): each page's CRC-32 and sequence number. Then every format is fully decoded by ffmpeg and must decode to its whole length with at most 3 decoder errors. Stray tags, padding and junk appended by a downloader are ignored: a file is damaged only when its music is.
- **A damaged download is rejected like a wrong one.** The file is denied for that source (that Soulseek user and file, that release) and the pipeline tries the next candidate, then the next source.
- **The Library is checked in the background.** Settings → Library → Check audio files shows progress, an estimate of the time left, and the damaged files, each with Check again and Search for a replacement. It runs ten minutes in every fifteen on its own queue, checks a file again only when it changes, and can be paused or restarted. Files in read-only folders are checked but can't be replaced.

### Search pacing

- **Each provider waits between its own searches:** 20 seconds for the Tidal plugin, 5 seconds for every other provider, including Soulseek. Falling back to another provider starts straight away.
- **Only an answer with no usable results moves on to the next provider.** A search that fails (HTTP 429, rate limited, timed out, provider down) puts that provider on a backoff: 1 minute, doubling to at most 30. The job then tries the same provider again. The job is rescheduled rather than held, so it doesn't block other downloads while it waits.
- **Rate limits and timeouts retry until they end.** Any other error gives up on that provider after 10 retries and moves on.
- **A plugin that's only slow to answer is never turned off for it.** Plugin timeouts don't count towards Aurral disabling the plugin.
- **"Trying next download source" log lines name the artist, track and album**, along with the provider it's leaving, the next one, and why.

### Waiting on upstream

- **Titles in another script** (a file titled "Daijobu" for 大丈夫) are matched by upstream's ISRC matching ([lklynet/aurral#2373](https://github.com/lklynet/aurral/pull/2373)) once the next upstream release merges. The fork had its own rule for this and dropped it, so don't bring it back when that release lands. Until then, such a file is rejected as a different song.

### Fixes

- **The downloads worker survives a busy database.** A long library-scan write could hold SQLite past its busy timeout; the job heartbeat threw `SQLITE_BUSY` from a timer and took the whole worker down. Now that heartbeat is skipped and the next one renews the claim.
- **Activity works with any number of download jobs.** Custom-artwork lookups used one SQL variable per job and failed with `too many SQL variables` past ~32k jobs (`/api/playlists/jobs` returned 500). They now pass one JSON parameter.
- **The hourly missing-track search can be paused.** Set `MISSING_TRACK_SEARCH=off`, or create an empty file named `pause-missing-search` in the data folder (`/config`) to pause it without a restart. Manual searches, Retry and upgrades still run.

## Docker image

```yaml
services:
  aurral:
    image: ghcr.io/riyu963/aurral:latest
    # environment:
    #   - MISSING_TRACK_SEARCH=off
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
