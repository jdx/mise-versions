#!/usr/bin/env bash
# Deploy only the built version. Custom domains and cron schedules are managed
# separately so the deploy token needs Editor on just this existing Worker.
set -euo pipefail

: "${CLOUDFLARE_API_TOKEN:?Missing Worker deployment token}"
: "${CLOUDFLARE_ACCOUNT_ID:?Missing Cloudflare account ID}"

output=$(mktemp)
trap 'rm -f "$output"' EXIT

# Retry transport failures without deploying an unrelated or stale upload.
retry() {
	local attempt
	for attempt in 1 2 3; do
		if "$@"; then
			return 0
		fi
		if [ "$attempt" -lt 3 ]; then
			echo "::warning::Cloudflare request failed, retrying in $((attempt * 15))s"
			sleep "$((attempt * 15))"
		fi
	done
	return 1
}

upload() {
	: >"$output"
	WRANGLER_OUTPUT_FILE_PATH="$output" aube --dir web exec cf workers versions create --prebuilt
}

retry upload
versions=$(jq -cse '
  map(select(.type == "version-upload" and .worker_name == "mise-versions"))
  | if length == 1 and (.[0].version_id | strings | length > 0)
    then [{version_id: .[0].version_id, percentage: 100}]
    else error("Expected one mise-versions upload") end
' "$output")
retry aube --dir web exec cf workers deployments create --worker mise-versions \
	--strategy percentage --versions "$versions"
