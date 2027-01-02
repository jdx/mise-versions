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

## Worker credentials

Merging to `main` can deploy the Worker automatically. Before merging, set
`TOKEN_POOL_SECRET` and `IP_HASH_SECRET` on the Worker and in the GitHub
Actions `production` environment. Each secret must match its counterpart.
The deploy workflow does not copy these values to Cloudflare.

At deployment, switch trusted checkout callers to `TOKEN_POOL_SECRET` and
rotate the Worker's `API_SECRET` together with `production`'s `TOKEN_MANAGER_SECRET`.
Until rotation, the old checkout key still grants admin access.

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
The one exception is the checkout key in jdx/mise: the e2e jobs of pull requests
by maintainers use it, and only their test step gets the tokens. Never give it to
other pull requests.
The checkout route fails closed when its key is absent or matches the admin
key. It never accepts the admin key as a fallback.

Keep `IP_HASH_SECRET` stable across admin rotations. Switching from the old
shared key to a fresh analytics key can count the same user twice in a
30-day Logpush window. Rebuild the affected daily user sets from retained
logs with the new key, or flag mixed windows until all 30 days use it.

## Request logs (Logpush)

Users and downloads are counted from Cloudflare's request logs. A Logpush job
each on `jdx.dev` and `en.dev` writes them to the R2 bucket `mise-logs`, about
two objects a minute. Cloudflare does not deliver missed logs later.

The scheduled Worker looks for new objects every 15 minutes. It mails when a
domain has had none for 30 minutes, every 12 hours while that lasts, and once
they are back.

### When logs stop

See what Cloudflare reports for the job. `last_error` and `error_message` say
why it failed. This needs an API token with Logs Edit on both zones:

```bash
curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/zones/ZONE_ID/logpush/jobs" |
  jq '.result[] | {id, enabled, last_complete, last_error, error_message}'
```

`destination_conf` in the full answer holds the job's R2 key, so don't paste
it anywhere.

### Replace the key

The dashboard can't change the key of an existing job. The API can, with a
`PUT` that has only `destination_conf` and `enabled`; the job keeps its fields,
filter and file names.

1. Create an R2 API token with Object Read & Write on `mise-logs` only. Don't
   revoke the old one yet.
2. Copy the job's present `destination_conf` and replace only
   `access-key-id` and `secret-access-key` in it. Percent-encode characters
   such as `/` and `+` in the values. Write the request to a file, so that the
   key stays out of the shell history:

   ```json
   {
     "destination_conf": "r2://mise-logs/http_requests/ZONE_NAME/{DATE}?account-id=ACCOUNT_ID&access-key-id=KEY_ID&secret-access-key=SECRET",
     "enabled": true
   }
   ```

3. Send it, once for the job of each zone, and delete the files:

   ```bash
   curl -X PUT -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
     -H "Content-Type: application/json" --data @job.json \
     "https://api.cloudflare.com/client/v4/zones/ZONE_ID/logpush/jobs/JOB_ID"
   ```

4. Check that new objects arrive under both
   `http_requests/jdx.dev/` and `http_requests/en.dev/`, then revoke the old
   token. `enabled` has to be in the request, since Cloudflare turns off a job
   that keeps failing.

The nightly rollup reads the bucket with its own key
(`LOGPUSH_R2_ACCESS_KEY_ID`), which this does not change.

### After a gap

Add the time without logs to `src/analytics/logpush-gaps.js`, from the end of
the last object before it to the start of the first one after it. The object
names have both times. Until then the nightly run fails on a day without logs.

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

Alerts are mailed through Cloudflare's Email Service, which needs no key. The
`TOKEN_ALERT_EMAIL` binding in `web/cloudflare.config.ts` only takes the sender and
recipient named there. "Send test mail" on the admin page shows whether mails arrive.

Alerts are sent on warning/critical transitions, repeated after 12 hours while
unhealthy, and followed by a recovery notification.
