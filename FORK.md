# This fork

The `stable` branch is upstream Aurral's latest release ([lklynet/aurral](https://github.com/lklynet/aurral) `stable`) plus the changes below. Upstream's `main` is nightly; this fork tracks releases only.

## Changes from upstream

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

| Workflow                          | When                                 | What                                                                                                                                                                                                            |
| --------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Fork image** (`fork-image.yml`) | Push to `stable`, weekly, or by hand | Runs the checks, unit and integration tests, then builds and publishes the image. Creates a GitHub release the first time a new upstream version is built. The weekly run picks up base-image security updates. |
| **Fork sync** (`fork-sync.yml`)   | Daily, or by hand                    | Merges a new upstream release into `stable`, keeping the fork's commits, then triggers Fork image. On a conflict it opens an issue with the commands to merge by hand.                                          |
| **CI** (upstream's `ci.yml`)      | Pull requests                        | Checks and tests a pull request before you merge it.                                                                                                                                                            |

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
