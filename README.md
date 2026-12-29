# mise-versions

stores version numbers of common mise plugins

## Static version data

mise reads these static files from `https://mise-versions.jdx.dev/data/`:

- `<tool>.toml`: every known version of one tool, with `created_at` and flags.
- `index.v1.json`: one file covering every tool, with enough entries for `latest`
  and common prefixes such as `22` or `3.12`. See
  [docs/versions-index.md](docs/versions-index.md) for the client contract.
- `github/{owner}/{repo}/releases.json` and `tags.json`: a GitHub repo's whole
  release or tag list, baked at deploy time for the repos clients have asked
  for (others are answered by the Worker at the same URL). See
  [docs/github-versions.md](docs/github-versions.md) for the client contract.

## Tool Update Analysis

This repository tracks tool updates through git history analysis. The chart below shows the daily number of tool updates over the last 30 days.

### Daily Tool Updates (Last 30 Days)

![Tools Updated](charts/tools_updated.png)

_Timeline showing the number of tools updated each day over the last 30 days_

## Worker credentials and rollout

| Worker secret       | mise-versions Actions secret | Use                                                                               |
| ------------------- | ---------------------------- | --------------------------------------------------------------------------------- |
| `TOKEN_POOL_SECRET` | `TOKEN_POOL_SECRET`          | Only `GET /api/token`. Treat it like the credentials it can retrieve.             |
| `API_SECRET`        | `TOKEN_MANAGER_SECRET`       | Trusted operations including sync, migrations, pool stats and rate-limit reports. |
| `IP_HASH_SECRET`    | `IP_HASH_SECRET`             | Stable analytics HMAC key shared by the Worker and Logpush maintenance.           |
| `SESSION_SECRET`    | None                         | Worker session cookies.                                                           |

Store these Actions secrets in the `production` environment restricted to
the `main` branch. Remove repository-level copies after migration. The
Python workflow explicitly passes the secret names required by the reusable
deploy job, which gets their values from the environment.

Two other production secrets authorize Cloudflare operations in deploy jobs.

- `CLOUDFLARE_MISE_VERSIONS_DEPLOY_TOKEN` needs Workers Editor on the
  existing `mise-versions` Worker only. Treat this as access to its runtime
  secrets and data, since it can publish code that reads them.
- `CLOUDFLARE_MISE_VERSIONS_SNIPPET_TOKEN` needs Snippets Edit and Zone Read
  on `jdx.dev` only. This permits edits to other snippets on the same zone.

CI uploads and activates the built Worker version. It leaves existing domains
and schedules in place. Apply changes to those triggers separately with a
suitably authorized operator and keep `web/cloudflare.config.ts` in sync.

Use independent random values. Keep the admin and analytics keys out of
downstream repositories. Keep all four out of jobs that run PR code.
The checkout route fails closed when its key is absent or matches the admin
key. It never accepts the admin key as a fallback.

For the initial cutover, merging to main can deploy the Worker automatically.

1. Before merging, provision the two new bindings on the Worker and in
   mise-versions Actions. Coordinate the analytics key change at a UTC day
   boundary. A fresh key changes historical user identifiers, so counts across
   that boundary can include the same user twice. Reprocess overlapping
   Logpush windows where source logs are available.
2. Pause scheduled consumers during deployment and drain old runs. Remove the
   old shared key from downstream CI. Migrate trusted checkout callers to
   the checkout key only. Callers without it must tolerate unavailable checkout.
3. Deploy the Worker and matching workflows together. Rotate the admin key
   on the Worker and in mise-versions Actions before resuming jobs. Check the
   next update, sync and analytics runs for authorization errors.
4. If checkout fails, pause dependent jobs and correct the matching bindings.
   Do not restore the old shared credential or use it as a fallback.

## Token pool observability

The scheduled Worker records GitHub core-rate-limit snapshots every 15 minutes,
and the authenticated `/admin` dashboard displays them. It shows aggregate
quota headroom, quota burn per hour, token checkout rate, estimated time until
the 1,000-request-per-token reserve, and the latest headroom for each pool token.

Each run checks at most 45 tokens to stay within the Workers Free-plan external
subrequest limit while leaving room for alerts. Larger pools rotate through
batches and are shown as incomplete rather than being classified as critical.

The monitor warns only when the pool is at risk: only one token is available,
10% or more of the checked tokens fail their check (and at least 10 tokens, or
10% of a smaller pool, so a few dead tokens in one early batch don't count),
less than 35% of lendable quota remains, or the pool is within six hours of
reserve. It becomes critical at
zero available tokens, 15% lendable quota, or two hours to reserve. A few
rate-limited, below-reserve or unreachable tokens, or a rotation that has not
yet covered the whole pool, do not warn on their own; the dashboard still
shows them.

Alerts use Resend. `TOKEN_ALERT_TO` and `TOKEN_ALERT_FROM` are non-secret Worker
variables in `web/cloudflare.config.ts`; configure `RESEND_API_KEY` as a Worker secret:

```sh
aube exec wrangler secret put RESEND_API_KEY --name mise-versions
```

Alerts are sent on warning/critical transitions, repeated after 12 hours while
unhealthy, and followed by a recovery notification. The deploy workflow syncs
the existing GitHub Actions `RESEND_API_KEY` secret into the Worker.
