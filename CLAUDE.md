# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

mise-versions is a service that tracks and stores version numbers for tools supported by [mise](https://mise.jdx.dev/). It consists of:

1. **Version collection**: Shell scripts run via GitHub Actions (every 15 min) that fetch versions using `mise ls-remote` in Docker
2. **Version data files**: Plain text version files and TOML files (with timestamps) committed under `docs/`
3. **Web app**: Astro-based frontend deployed to Cloudflare Workers at `mise-versions.jdx.dev`
4. **Analytics API**: Download tracking and statistics via Cloudflare D1 database

## Common Commands

```bash
# Install dependencies
aube install

# Run tests
aube run test              # Run all tests (JS + shell)
aube run test:js           # JS unit tests only
aube run test:shell        # Shell script tests only

# Run a single JS test file
node --test scripts/generate-toml.test.js

# Web development (from web/ directory)
aube --dir web run dev     # Start Astro dev server
aube --dir web run build   # Build for production

# TypeScript checking
aube exec tsc              # Check types (root)
aube --dir web exec tsc    # Check types (web)

# Linting (or use `mise run lint` / `mise run lint:fix`)
oxfmt --check .

# Local development
mise run dev               # or: aube --dir web exec cf dev

# Deploy
mise run deploy            # builds, copies python-precompiled lists (needs CLOUDFLARE_ACCOUNT_ID + PYTHON_PRECOMPILED_R2_* creds), then deploys
```

## Architecture

### Data Flow

1. **Version Collection** (`scripts/update.sh`):
   - Runs `mise ls-remote <tool>` in Docker for each tool
   - Writes plain text to `docs/<tool>` and TOML with timestamps to `docs/<tool>.toml`
   - Syncs tool metadata to D1 via `scripts/sync-to-d1.js` (reads TOML files + mise commands)
   - Syncs version data to D1 via `scripts/sync-versions-to-d1.js`
   - Looks up security details once a day, and at once for new tools (`scripts/lib/registry-security.js`). The Actions cache keeps them between runs

2. **Metadata Collection** (`scripts/fetch-metadata.js`, weekly):
   - Fetches license, homepage, authors from GitHub/npm/crates.io/PyPI/RubyGems
   - Syncs directly to D1 via `/api/admin/metadata/sync`

3. **Storage**:
   - **Git repository** (`docs/`): Plain text and TOML version files used as the source for sync jobs and raw GitHub-backed data endpoints
   - **Cloudflare R2** (`DATA_BUCKET`): Binary .gz files only (python-precompiled); deploys also copy them to static `/data/python-precompiled*.gz` and the legacy `/tools/python-precompiled*.gz` (`run_worker_first` excludes that path, so the Worker never serves it)
   - **Cloudflare D1** (`ANALYTICS_DB`): Tool metadata, version data, and download analytics

4. **Web Frontend** (`web/`):
   - Astro + Preact + Tailwind
   - Pages: index (tool search), tool detail pages, stats, admin
   - API routes under `web/src/pages/api/`

### Key Files

- `src/analytics/`: Drizzle ORM schema and analytics functions for D1 (schema, tracking, stats, trends, rollups)
- `src/worker.ts`: Custom worker wrapper for scheduled tasks (token-pool observability, update workflow dispatch)
- `src/logpush-watch.ts`: Every 15 minutes, lists `mise-logs` for a request log newer than 30 minutes for `jdx.dev` and `en.dev` each, and mails once when there is none, again every 12 hours, and when they are back. State is in `logpush_alerts` (the `DB` database). Replacing the Logpush key: README, "Request logs (Logpush)"
- `.github/workflows/maintenance.yml`: Nightly analytics maintenance; the `scripts/refresh-*-direct.js` scripts roll Analytics Engine events up into the D1 daily and summary tables
- `scripts/refresh-logpush-analytics-direct.js`: Nightly shadow rollup of Cloudflare Logpush `http_requests` logs (R2 bucket `mise-logs`) into `logpush_*` D1 tables: DAU/MAU of every mise client (static asset requests included), installs from the static `/t` beacon, and tool lookups (`scripts/lib/tool-lookups.js`: distinct non-CI machines per tool that fetched its version list, GitHub mirror data or mise-java metadata, a beacon-free measure of tool usage; GitHub paths are credited to tools through `mise registry`; when the registry cannot be read, lookups are not written for that run). `scripts/compare-tool-lookups.js` compares lookups with beacon installs per tool. Each run also checks its runtime, peak RSS and daily log lines against the job's limits (`scripts/lib/logpush-capacity.js`) and emails a warning through Resend when it nears them
- `web/src/lib/data-loader.ts`: Centralized data loading from D1
- `scripts/update.sh`: Main version fetching logic with token management
- `scripts/sync-to-d1.js`: Syncs tool metadata from TOML files to D1
- `scripts/sync-versions-to-d1.js`: Syncs version data to D1
- `scripts/fetch-metadata.js`: Fetches external metadata (license, homepage) and syncs to D1
- `scripts/generate-toml.js`: TOML file generation with timestamp preservation
- `web/cloudflare.config.ts`: Cloudflare Workers configuration (D1, R2, KV bindings, routes, crons), read by the Astro adapter's Vite plugin and `cf deploy`. The build writes to `web/.cloudflare/output/v1/` (static assets under `workers/default/assets`), which the deploy scripts add to before `cf deploy --prebuilt`. `src/worker.ts` is the Worker entrypoint and wraps the Astro handler. Bindings types are generated into `web/.cloudflare/types` (`mise run types`). The archive-list consumer has its own config, `archive-list/cloudflare.config.ts`

### D1 Database Schema

The `ANALYTICS_DB` contains:

- `tools`: Tool metadata (name, latest_version, description, backends, etc.)
- `versions`: Per-tool version data with created_at timestamps
- `backends`, `platforms`: Dimension tables that rollups resolve Analytics Engine names against
- Daily rollup tables: `daily_stats`, `daily_combined_stats`, `daily_tool_stats`, `daily_backend_stats`, `daily_tool_backend_stats`, `daily_tool_version_stats`, `daily_tool_platform_stats`, `daily_mau_stats`, `daily_version_stats`
- Summary tables: `tool_download_summaries`, `tool_platform_download_summaries`, `tool_version_download_summaries`, `backend_tool_summaries`, `trending_tool_summaries`

- Logpush shadow tables: `logpush_daily_dau`, `logpush_daily_mau`, `logpush_daily_marked_dau` / `logpush_daily_marked_mau` (the same for mise 2026.10.11 and later only, whose CI is marked and left out; user sets under `rollups/mise-ci-marked-users/v1`; `/stats` draws full-window marked MAU as the low end of an MAU range), `logpush_daily_tool_lookups` / `logpush_daily_tool_lookup_platforms` / `logpush_daily_lookup_stats` (tool lookups; the stats row marks a day complete; nothing reads them yet), and `logpush_daily_*` mirrors of the download rollups, the site's DAU/MAU come from these (older dates fall back to the Analytics Engine rollups), and from the `LOGPUSH_CUTOVER_DATE` Actions variable on, the download rollups add the beacon installs

- mise release downloads: `mise_release_daily_downloads` (per UTC day and `mise.jdx.dev`/`mise.en.dev` release folder `/v<version>/`, binary vs other files) and `mise_release_download_days` (one row per fully covered day), written by the Logpush rollup through `scripts/lib/mise-release-downloads.js` and served by `GET /api/mise-releases/downloads?days=N`, which jdx/mise uses to prune release folders nobody downloads; `GET /api/mise-releases/daily` serves the per-day binary totals, which jdx.dev adds to mise's GitHub downloads; `/stats` also reads the daily `binary_requests` totals from `mise_release_download_days` to add CDN downloads to the GitHub release-asset downloads in the mise adoption section

- Lost logs: `src/analytics/logpush-gaps.js` lists the stretches whose Logpush logs are gone for good, and is the only place to add one.
  - Writers: a day wholly inside a gap gets no rows (never zeros); a day partly inside one is stored from the logs it has. A day with no logs, or with a hole of more than an hour in the usage zones' logs (`dayCoverage`), that is not listed fails the run after the other days are done and is not stored.
  - Readers must not show such a day as a real count (`isLogpushDayIncomplete`). DAU, daily downloads, sparklines, version trends and the daily digest leave it blank. Trending skips it. Growth (`src/analytics/period-growth.ts`) compares the average complete day and is null when a period lost more than a tenth of its days, so week-over-week is blank while either week has one. 30-day, monthly and all-time totals and the rankings by them include what was counted; the site says they are too low and the badges add a `+`. MAU is kept for windows that contain one (`mau_incomplete`), since most users show up on another day too.
  - Not affected: `daily_mau_stats` and the raw download events (Analytics Engine), GitHub release downloads, Homebrew, stars and version updates. The Analytics Engine part of a day's downloads covers only older clients, so it is never shown on its own. mise release downloads have their own marker, `mise_release_download_days`

Raw download events from `/api/tools/<tool>` are written to Cloudflare Analytics Engine (`ANALYTICS_EVENTS`), not D1. The legacy TOML routes no longer write `version_request` events; every mise client is counted from Logpush instead, so `daily_version_stats` and the version-request part of the Analytics Engine MAU/combined-DAU rollups only describe dates before that change. Analytics Engine data starts at `ANALYTICS_ENGINE_CUTOVER_DATE`; rollups for earlier dates cannot be recomputed.

## Archive Lists (`verify_installs`)

With mise's experimental `verify_installs`, `mise lock` records a tree digest of each tool install in `mise.lock`. For an artifact on GitHub, on `gitlab.com`, `codeberg.org`, or `code.forgejo.org`, or on a host the aqua registry downloads from, it asks `GET /api/archive-list/v1/sha256/<hex>?format=<format>&url=<url>` for a list of the artifact's entries (path, kind, mode, link target, sha256) and computes the digest from that instead of downloading the artifact. Every answer but a 200 makes mise unpack the artifact itself.

- **Endpoint** (`src/archive-list/endpoint.ts`, route `web/src/pages/api/archive-list/v1/sha256/[sha256].ts`): a stored list is a 200, immutable and edge-cached by checksum and format (the URL is not part of the key). A recorded failure is a 404/422/502. A miss writes a pending marker, sends `{sha256, format, url}` to the `mise-archive-list` queue and answers 202. Lookups the edge cache can't answer, which read R2, are limited per IP (`ARCHIVE_LIST_READ_LIMITER`, 600 a minute), and misses that queue work more tightly (`ARCHIVE_LIST_LIMITER`, 10 a minute). The URL must pass the same host rule as mise's (`allowedUrl` in `shared.ts`).
- **Consumer** (`src/archive-list/worker.ts` + `consumer.ts`, deployed as the separate `mise-archive-list` Worker with `cf` from `archive-list/cloudflare.config.ts`; CI builds with `--mode version`, which leaves the queue out, so only a full `cf deploy` by hand changes the queue subscription): downloads the artifact (at most 256 MB, or 64 MB for a zip, within 5 minutes; every redirect must stay on an allowed host) and lists it as it streams in with mise's own archive reader compiled to WebAssembly (`mise_archive_list::Lister`), hashing it on the way to check its sha256, so it parses archives exactly as mise extracts them. Only a zip, whose entries are named at its end, is held whole.
- **Storage**: R2 `ARCHIVE_LIST_BUCKET` (bucket `mise-archive-lists`), apart from `DATA_BUCKET` so the consumer is bound to nothing else. Lookups cache in the named Cache API cache `archive-lists`, not `caches.default`. Lists at `archive-lists/v1/lists/sha256/<hex>/<format>.json.gz`, never rewritten or deleted. Markers under `archive-lists/v1/markers/sha256/<hex>/<format>`: `.failed.json` (the artifact can't be listed: unsupported, too large to unpack, unreadable), `.failed.<url hash>.json` (that URL didn't give the artifact: download error for an hour, wrong bytes or too large to unpack judged without a Content-Length for a day, not readable as it streams in though mise unpacks it for a week, over the download cap for good) and `.pending` (queued in the last hour, a unique token as its body). Markers only save work: the bucket's lifecycle rule `delete-old-markers` deletes everything under `archive-lists/v1/markers/` 30 days after it is written, so a failure marked for good is retried at most once a month.
- **Pre-warming** (`src/archive-list/prewarm.ts`, glue in `web/src/lib/archive-list-prewarm.ts`): the catalog sync (`POST /api/admin/versions/sync`) finds the versions it is about to add that are GitHub releases created in the last 3 days (not prereleases), looks each release up on GitHub with a pool token (`fetchGitHubRelease`, never through or into the mirror's public release cache, and only after the mirror's own access check `checkGitHubMirrorAccessVerified`; 5 s per lookup, and none starts after 15 s; the sync awaits pre-warming, so its response can still take that long plus the R2 and queue calls that follow), and queues the same `{sha256, format, url}` jobs a miss would, claiming the pending marker the same way (`claimAndQueue` in `endpoint.ts`), so the first `mise lock` of a new release finds the lists. Only assets with a GitHub `digest` of sha256, an allowed URL with no query, a format mise sends for that file name (`artifactFormat`, following mise's `ExtractionFormat::from_file_name`; `raw` only for names with no extension, a version-like one or `.exe`) and a platform `mise lock` records by default as far as the file name tells (`forLockedPlatform`: Linux, macOS or Windows named; other OSes, 32-bit, armv5-7, ppc, mips, s390x, riscv, ia64 and the like, debug symbols and sources denied; an architecture the denylist lacks gets through). Already listed, failed or pending artifacts are skipped. Bounds: 10 releases, 16 jobs per release and 40 jobs per sync request; each job is held back (`delaySeconds`) to its own slot 30 s after the one before, in a schedule shared by every request and run (R2 `archive-lists/v1/markers/prewarm-schedule`, the next free slot as `next_at` metadata, reserved with a conditional write) that reaches at most 30 minutes ahead. The slots, not the jobs' readiness, are 30 s apart: a job sent near the end of its slot is ready at once and the next one soon after, but the schedule still admits at most 60 jobs per half hour, even when a full sync posts many batches at once, so on-demand jobs keep most of the consumer's slots; a request that finds the schedule full queues nothing. A claim held back records `ready_at` on the pending marker; an on-demand miss before then queues the artifact at once over it instead of answering 202 (`scheduledLater` in `endpoint.ts`), and the job that runs second finds the list and stops. Each claim has an id (`claim` in the marker's metadata and in the queued job), so a job, a failed send or a late pre-warm slot only lets go of its own claim (rewritten as expired, conditionally: R2 cannot delete conditionally), and a job whose claim a newer, still fresh one replaced is retried later instead of downloading (on its last delivery it does the work itself, since a claim's job may never have been sent). A job records no failure while a newer claim holds, checked again just before writing it. A failure never fails the sync; the response's `archive_list_prewarm` reports what was queued.
- **Wasm**: `archive-list/build.sh` (`mise run archive-list:build`, needs rustup's `wasm32-unknown-unknown` target) fetches `crates/mise-archive-list` and the aqua registry from the jdx/mise revision in `archive-list/mise-rev`, builds `src/archive-list/mise_archive_list.wasm` (gitignored) and regenerates `src/archive-list/aqua-hosts.ts` (committed, so the main Worker's deploy needs no Rust). `.github/workflows/archive-list.yml` builds and tests it, checks `aqua-hosts.ts` is current, and deploys the consumer on main. To move to a newer mise, change `mise-rev` and rerun the build.
- Tests: `src/archive-list/archive-list.test.ts` (and `web/src/lib/archive-list-prewarm.test.ts` for the sync glue); the ones that run the Wasm module skip when it is not built.

## GitHub Token Management

The update workflow uses a token rotation system:

- `TOKEN_MANAGER_URL` / `TOKEN_POOL_SECRET`: Worker URL and checkout-only key
- `TOKEN_MANAGER_SECRET`: Worker admin key for rate-limit reports, stats and sync
- `scripts/github-token.js`: Gets tokens, marks rate-limited tokens
- Tokens rotate automatically when rate limited

## GitHub Mirror Snippet

`/api/github/repos/<owner>/<repo>/...` is a GitHub API mirror and most of the Worker's traffic. A free Cloudflare Snippet (`snippets/github-mirror-cache.js`) runs before the Worker on `mise-versions.jdx.dev` and `mise-tools.jdx.dev` and answers cache hits for attestations by digest, releases by tag (including `latest`), release-list pages, packslip lists and agent skills by commit, so those hits never invoke the billed Worker. Everything else, and every miss, goes on to the Worker via `fetch(request)`.

- **Keys**: `https://mise-versions.jdx.dev/__snippet-cache/v1/<owner>/<repo>/attestations/<digest>`, `.../releases/<tag as in the URL>` `.../releases?page=<1-10>` `.../packslip-list[/<sub>]` and `.../skill/<sha>[/<dir>]` (host dropped; query dropped except a release list's `page`, which defaults to 1). A release-list request with any other query (`per_page`, repeats, `page=01`) is not cached and goes to the Worker. The key and response helpers live in the snippet file and the Worker imports them.
- **Entries**: each carries `x-mise-mirror-expires-at` (content expiry), `x-mise-mirror-verified-at` (when GitHub last confirmed the repo public) and `x-mise-mirror-verified-until` (until when that confirmation holds), all epoch seconds, plus `x-mise-cache-control` (the client Cache-Control). Only 200s the Worker itself caches are written; stale fallbacks and errors never are.
  - Immutable (attestations, exact tags): the Worker keeps its edge copy under the snippet key (`putGitHubMirrorSnippetCache` / `matchGitHubMirrorSnippetCache` in `web/src/lib/github/mirror.ts`), with its own edge TTL as the expiry. Attestations use what is left of the KV entry's freshness (`attestationFreshMs`: 30 minutes, growing to a day for a digest whose answer has stopped changing), so stable digests stop reaching the Worker from every data center each half hour.
  - Packslip lists use the same single entry, with their ten-minute edge TTL (`PACKSLIP_LIST_EDGE_TTL_SECONDS`) as the expiry, so the snippet adds no delay.
  - Agent skills (`web/src/lib/github/skill-bundle.ts`) are immutable too, and keep the same single entry for a year. The route takes a directory that is a skill, within size limits, and never a single file; keep it that way, so the mirror does not become a proxy for GitHub's files. (The packslip-list route also returns a file's text, but only of the one path it is for.) Entries carry a tag (`x-mise-mirror-entry-tag`) with the bundle version and GitHub's ID for the repository, and the Worker ignores one whose tag is out of date. `GITHUB_SKILL_BUNDLES` set to `off` in `web/cloudflare.config.ts` and deployed turns it off (the snippet's copies last up to an hour longer).
  - Mutable (`latest`, list pages): the Worker keeps its generation-keyed entry and also writes a short-lived snippet copy of whatever it served for the current generation (`MirrorSnippetCopy`), on a miss or a hit. The copy expires `GITHUB_MIRROR_SNIPPET_TTL_SECONDS` (Worker var, set to 900; the code default is 300, `0` disables, at most 3600) after it is written, never later than the Worker's own entry (`x-mise-mirror-expires-at` on the Worker's edge entries). A newly published release can therefore take up to that TTL longer to show through the mirror than through the Worker alone (for a tracked repo, `latest` and page 1 follow the catalog's generation rotation, which every colo picks up within about five minutes (`GENERATION_MEMO_TTL_MS` in `release-generation.ts`, plus KV propagation); for an untracked one they refresh after a quarter of how long they have been unchanged, between 10 minutes and an hour).
- **Private-repo cutoff**: the snippet serves an entry only while `now < verified-until`, capped at `verified-at + MAX_VISIBILITY_TTL_SECONDS` (24 hours); an entry without a parsable `verified-until` gets `verified-at + VISIBILITY_TTL_SECONDS` (1 hour). Both constants are kept equal to `web/src/lib/github/visibility.ts` by a test. The Worker sets `verified-until` to the visibility answer's TTL after the GitHub check (24 hours for a repo with more than 100 stars or seen public for over 30 days, 1 hour otherwise), but never more than an hour after its own access check. So a repo that turns private stops being served within the same window as through the Worker (an hour, or up to a day for established repos), and switching `GITHUB_MIRROR_ACCESS` to `registry` or `off` still takes up to an hour to reach the snippet; for an immediate cutoff remove its rule (below). Past that the request reaches the Worker, which checks access again and rewrites the entry's verification (never extending its content expiry).
- **404s**: a request the Worker answers 404 because the repo is private or missing, or because GitHub has no such release tag, gets a snippet entry too (status 404, marked `x-mise-mirror-not-found: 1`), so clients that retry it, or try several spellings of a tag, stop reaching the Worker. It expires when the Worker's own answer would (the private/missing visibility answer's TTL, or the 30-minute negative release cache), and never more than `MAX_NOT_FOUND_TTL_SECONDS` (an hour) after it was written. A 404 reveals nothing, so these entries need no visibility check; a repo that turns public is served once its entry expires, as with the Worker alone. Other errors (403, 429, 5xx) are never stored.
- **Debug**: responses carry `x-mise-mirror: snippet` or `x-mise-mirror: worker`.
- **Limits**: 5 ms CPU, 2 MB memory, 32 KB package, no imports; keep it to one cache lookup and header checks.
- **Deploy**: the deploy workflow does it after the Worker, so entries exist, and only warns when it fails (`CLOUDFLARE_MISE_VERSIONS_SNIPPET_TOKEN` needs Zone > Snippets > Edit and Zone > Zone > Read). It is not part of `mise run deploy`. `CLOUDFLARE_API_TOKEN=... node scripts/deploy-snippet.js [--dry-run]` uploads the snippet as `github_mirror_cache` and upserts its snippet rule on the `jdx.dev` zone (set `CLOUDFLARE_ZONE_ID` to skip the zone lookup). The rules API replaces all snippet rules, so the script reads them and replaces only its own. **Rollback**: set the repository variable `MIRROR_SNIPPET` to `off` and run the deploy workflow, which deletes only its rule before it builds anything (`node scripts/deploy-snippet.js --remove`). Without the variable, the next deploy puts the rule back.

## Replies about fixes

When you reply to someone about a fix for a problem they reported, end the reply with this text, above any AI disclosure: "If this works for you, a 👍 is all we need. No need to write up what you tested or how the fix works. If something's still broken or you need something else, say so in the first line, and put any supporting detail in a `<details>` block." Don't list what you haven't tested unless the maintainer needs that person to check it.
