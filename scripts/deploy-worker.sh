#!/usr/bin/env bash
# Deploy only the built version. Domains, queues and schedules are managed
# separately so the deploy token needs Editor on just this existing Worker.
set -euo pipefail

: "${CLOUDFLARE_API_TOKEN:?Missing Worker deployment token}"
: "${CLOUDFLARE_ACCOUNT_ID:?Missing Cloudflare account ID}"

worker=${1:-mise-versions}
case "$worker" in
mise-versions) upload_cmd=(aube --dir web exec cf workers versions create --prebuilt) ;;
mise-archive-list) upload_cmd=(aube --dir archive-list exec cf workers versions create --prebuilt --mode version) ;;
*) exit 2 ;;
esac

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
	WRANGLER_OUTPUT_FILE_PATH="$output" "${upload_cmd[@]}"
}

retry upload
versions=$(jq -cse --arg worker "$worker" '
  map(select(.type == "version-upload" and .worker_name == $worker))
  | if length == 1 and (.[0].version_id | strings | length > 0)
    then [{version_id: .[0].version_id, percentage: 100}]
    else error("Expected one upload for the selected Worker") end
' "$output")
retry aube --dir web exec cf workers deployments create --worker "$worker" \
	--strategy percentage --versions "$versions"
