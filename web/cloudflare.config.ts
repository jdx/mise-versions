import { bindings, defineConfig, triggers } from "cf/config";

// Token pool and request log alerts. The sender's domain has to be set up for
// Email Sending in Cloudflare, which a deploy doesn't check.
const TOKEN_ALERT_FROM = "mise-versions@facteur.jdx.dev";
const TOKEN_ALERT_TO = "mise-versions@ci.jdx.dev";

// Configuration for the `mise-versions` Worker, read by @cloudflare/vite-plugin
// (through @astrojs/cloudflare) and by `cf deploy`. The consumer Worker for
// archive lists is separate (archive-list/cloudflare.config.ts).
export default defineConfig({
  worker: {
    name: "mise-versions",
    // The wrapper around Astro's handler that also serves the cron triggers.
    entrypoint: "../src/worker.ts",
    compatibilityDate: "2025-04-18",
    compatibilityFlags: ["nodejs_compat"],
    domains: ["mise-tools.jdx.dev", "mise-versions.jdx.dev"],
    assets: {
      // Keep dynamic routes Worker-first while allowing generated /data/*.toml
      // assets to bypass Worker billing. Legacy root routes such as /node.toml,
      // /python-precompiled.gz, and /tools.json intentionally fall through from
      // asset lookup to the Worker because they share the root namespace.
      // The /t install beacon and /data/python-precompiled*.gz lists are static
      // assets too and must stay out of this list so they never invoke the
      // Worker; installs are counted from Logpush instead.
      //
      // "!/tools/*.toml" sends the legacy version-list URL used by mise clients
      // older than v2026.6.6 to the static copies the build publishes next to
      // /data/*.toml (scripts/build-static-version-files.js). Negative patterns
      // take precedence over positive ones, and `*` also matches `/`, so a
      // namespaced path is excluded too. A negative match goes straight to the
      // asset worker without falling back to the Worker, so a tool with no
      // docs/<tool>.toml gets a 404, as /data/<tool>.toml does for current
      // clients (mise then lists versions upstream). "!/tools/python-precompiled*.gz"
      // does the same for the python-precompiled lists the deploy copies there
      // (scripts/fetch-python-precompiled-assets.js). /tools/<tool> pages stay
      // Worker-first.
      runWorkerFirst: [
        "/api/*",
        "/admin*",
        "/badge/*",
        "/badge.svg",
        "/github/*",
        "/health",
        "/stats*",
        "/tools/*",
        "!/tools/*.toml",
        "!/tools/python-precompiled*.gz",
        "/webhooks/*",
      ],
    },
    observability: {
      enabled: true,
      // Keep Workers Logs below the included tier; per-request invocation logs
      // dominate log volume on high-traffic version endpoints.
      logs: {
        enabled: true,
        headSamplingRate: 0.01,
        invocationLogs: false,
      },
      // Temporary: a 1% trace sample shows which GITHUB_CACHE keys the Worker
      // reads (KV spans carry the key names), to attribute the ~1.2M not_found
      // reads a day. Turned off again before traces start counting toward
      // Observability billing on 2026-12-01.
      traces: {
        enabled: true,
        headSamplingRate: 0.01,
      },
    },
    triggers: [
      // Match the dashboard order for strict version uploads.
      // */10: the GitHub version-list refresher (web/src/lib/github/versions.ts).
      triggers.scheduled({ schedule: "*/10 * * * *" }),
      // */15: the token-pool observability check and the watch over the
      // request logs (src/logpush-watch.ts).
      triggers.scheduled({ schedule: "*/15 * * * *" }),
      // 23 4: the dead-token cleanup.
      triggers.scheduled({ schedule: "23 4 * * *" }),
      // 7,37: the update.yml workflow dispatcher.
      triggers.scheduled({ schedule: "7,37 * * * *" }),
    ],
    env: {
      GITHUB_CACHE: bindings.kv({ id: "4f4aae307f5e4dfda604e16f239a047b" }),
      DOWNLOAD_DEDUPE: bindings.kv({ id: "812c4a213f404e4badedfc04d63c1ef9" }),
      // Remote D1 bindings expose only IDs, in binding-name order.
      ANALYTICS_DB: bindings.d1({
        id: "21a8b89a-c2cc-4a8a-9805-b4bcfcd4f6c8",
      }),
      DB: bindings.d1({
        id: "c484af77-97c7-4d1d-b9d0-0d7743c6f4e5",
      }),
      DATA_BUCKET: bindings.r2({ name: "mise-versions-data" }),
      // Archive lists (src/archive-list), kept apart from DATA_BUCKET so the
      // consumer Worker that writes them is not bound to the data mise trusts.
      ARCHIVE_LIST_BUCKET: bindings.r2({ name: "mise-archive-lists" }),
      // Cloudflare's request logs, which hold IP addresses. Only for
      // src/logpush-watch.ts, which lists object names: never read an object
      // in the Worker.
      LOG_BUCKET: bindings.r2({ name: "mise-logs" }),
      ANALYTICS_EVENTS: bindings.analyticsEngineDataset({
        name: "mise_analytics_events",
      }),
      // Artifacts to list for mise's verify_installs, consumed by the
      // mise-archive-list Worker (archive-list/cloudflare.config.ts). The queue must
      // exist before this deploys:
      // `cf queues create --queue-name mise-archive-list`.
      ARCHIVE_LIST_QUEUE: bindings.queue({ name: "mise-archive-list" }),
      // Uncached GitHub visibility lookups per client IP (see
      // web/src/lib/github/visibility.ts). Cached answers are not counted.
      GITHUB_VISIBILITY_LIMITER: bindings.rateLimit({
        namespace: "1001",
        simple: { limit: 60, period: 60 },
      }),
      // Archive-list lookups that queue work, per client IP
      // (src/archive-list/endpoint.ts). Hits and known failures are not
      // counted. The binding only takes 10- or 60-second periods.
      ARCHIVE_LIST_LIMITER: bindings.rateLimit({
        namespace: "1002",
        simple: { limit: 10, period: 60 },
      }),
      // Archive-list lookups the edge cache could not answer, which read R2,
      // per client IP (src/archive-list/endpoint.ts).
      ARCHIVE_LIST_READ_LIMITER: bindings.rateLimit({
        namespace: "1003",
        simple: { limit: 600, period: 60 },
      }),
      // Uncached skill bundles built per client IP
      // (web/src/lib/github/skill-bundle.ts). Each reads up to 256 files from
      // GitHub. Cached bundles and refusals are not counted.
      GITHUB_SKILL_LIMITER: bindings.rateLimit({
        namespace: "1004",
        simple: { limit: 30, period: 60 },
      }),

      ENVIRONMENT: bindings.text("production"),
      ANALYTICS_ENGINE_DATASET: bindings.text("mise_analytics_events"),
      ANALYTICS_ENGINE_CUTOVER_DATE: bindings.text("2026-06-12"),
      TOKEN_ALERT_TO: bindings.text(TOKEN_ALERT_TO),
      TOKEN_ALERT_FROM: bindings.text(TOKEN_ALERT_FROM),
      TOKEN_ALERT_EMAIL: bindings.sendEmail({
        allowedSenderAddresses: [TOKEN_ALERT_FROM],
        allowedDestinationAddresses: [TOKEN_ALERT_TO],
      }),
      // Which repos the /api/github/repos mirror serves: "public" (any public
      // github.com repo), "registry" (mise registry repos only) or "off".
      // Restricted or disabled answers are 403s, which mise clients warn about.
      GITHUB_MIRROR_ACCESS: bindings.text("public"),
      // Whether the mirror serves agent skills (.../skill/{sha}/{dir}): "on" or
      // "off", which answers 404 and sends mise to GitHub for them. Copies the
      // snippet holds are served for up to an hour longer.
      GITHUB_SKILL_BUNDLES: bindings.text("on"),
      // How long the GitHub-mirror snippet (snippets/github-mirror-cache.js)
      // may serve `releases/latest` and release-list pages after the Worker
      // wrote them, capped by the Worker's own freshness for each. "0" stops
      // writing snippet entries for these mutable endpoints. 15 minutes: the
      // snippet's cache is per data center, so each popular repo reached the
      // Worker from every data center on every expiry.
      GITHUB_MIRROR_SNIPPET_TTL_SECONDS: bindings.text("900"),

      // Secrets, set outside this file (see .env.example).
      GITHUB_APP_ID: bindings.secret(),
      GITHUB_PRIVATE_KEY: bindings.secret(),
      GITHUB_CLIENT_ID: bindings.secret(),
      GITHUB_CLIENT_SECRET: bindings.secret(),
      GITHUB_WEBHOOK_SECRET: bindings.secret(),
      API_SECRET: bindings.secret(),
      TOKEN_POOL_SECRET: bindings.secret(),
      IP_HASH_SECRET: bindings.secret(),
      // Signs session cookies. Apart from API_SECRET, which CI also holds.
      SESSION_SECRET: bindings.secret(),
      GITHUB_ACTIONS_TOKEN: bindings.secret(),
    },
  },
});
