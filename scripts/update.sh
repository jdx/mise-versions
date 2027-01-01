#!/usr/bin/env bash
# shellcheck disable=SC2129
set -euo pipefail

export MISE_NODE_MIRROR_URL="https://nodejs.org/dist/"
export MISE_USE_VERSIONS_HOST=0
export MISE_LIST_ALL_VERSIONS=1
export MISE_LOG_HTTP=1

# GitHub Token Manager configuration
export TOKEN_MANAGER_URL="$TOKEN_MANAGER_URL"
export TOKEN_MANAGER_SECRET="$TOKEN_MANAGER_SECRET"
export TOKEN_POOL_SECRET="${TOKEN_POOL_SECRET:?checkout key required}"

# ============================================================================
# Structured Logging
# ============================================================================
# Outputs structured log messages with timestamps and levels.
# In GitHub Actions, logs are formatted for better visibility in the UI.
# ============================================================================

LOG_LEVEL="${LOG_LEVEL:-INFO}"
PARALLEL_FETCHES="${PARALLEL_FETCHES:-10}"

# Get log level priority (works in subshells without associative arrays)
get_log_priority() {
	case "$1" in
	DEBUG) echo 0 ;;
	INFO) echo 1 ;;
	WARN) echo 2 ;;
	ERROR) echo 3 ;;
	*) echo 1 ;;
	esac
}

# Check if we should log at a given level
should_log() {
	local level="$1"
	local current_priority
	local msg_priority
	current_priority=$(get_log_priority "$LOG_LEVEL")
	msg_priority=$(get_log_priority "$level")
	[ "$msg_priority" -ge "$current_priority" ]
}

# Format timestamp in ISO 8601
log_timestamp() {
	date -u '+%Y-%m-%dT%H:%M:%SZ'
}

# Main logging function
# Usage: log LEVEL "message" [key=value ...]
log() {
	local level="$1"
	shift
	local message="$1"
	shift

	# Check if we should log at this level
	if ! should_log "$level"; then
		return
	fi

	local timestamp
	timestamp=$(log_timestamp)

	# Build context string from remaining args
	local context=""
	if [ $# -gt 0 ]; then
		context=" [$*]"
	fi

	# Format based on environment
	# All log output goes to stderr to avoid polluting command substitution
	if [ -n "${GITHUB_ACTIONS:-}" ]; then
		# GitHub Actions format with grouping support
		case "$level" in
		ERROR)
			echo "::error::[$timestamp] $message$context" >&2
			;;
		WARN)
			echo "::warning::[$timestamp] $message$context" >&2
			;;
		DEBUG)
			echo "::debug::[$timestamp] $message$context" >&2
			;;
		*)
			echo "[$timestamp] [$level] $message$context" >&2
			;;
		esac
	else
		# Standard terminal format with colors
		local color=""
		local reset="\033[0m"
		case "$level" in
		ERROR) color="\033[0;31m" ;; # Red
		WARN) color="\033[0;33m" ;;  # Yellow
		INFO) color="\033[0;32m" ;;  # Green
		DEBUG) color="\033[0;36m" ;; # Cyan
		esac
		echo -e "${color}[$timestamp] [$level]${reset} $message$context" >&2
	fi
}

# Convenience functions
log_debug() { log DEBUG "$@"; }
log_info() { log INFO "$@"; }
log_warn() { log WARN "$@"; }
log_error() { log ERROR "$@"; }

# Start a log group (GitHub Actions collapsible section)
log_group_start() {
	local title="$1"
	if [ -n "${GITHUB_ACTIONS:-}" ]; then
		echo "::group::$title" >&2
	else
		log_info "=== $title ==="
	fi
}

# End a log group
log_group_end() {
	if [ -n "${GITHUB_ACTIONS:-}" ]; then
		echo "::endgroup::" >&2
	fi
}

# Statistics tracking variables - now using files
STATS_DIR="/tmp/mise_stats_$$"
mkdir -p "$STATS_DIR"

# Counter files (append-only, one byte per increment for atomic parallel writes)
# Appending a single byte under PIPE_BUF is atomic on POSIX systems, which lets
# many parallel workers race on the same counter without locks.
COUNTERS=(
	total_tools_checked
	total_tools_fetched_successfully
	total_tools_updated
	total_tools_skipped
	total_tools_failed
	total_tools_no_versions
	total_tokens_used
	total_rate_limits_hit
	total_json_metadata_fallbacks
)
for counter in "${COUNTERS[@]}"; do
	: >"$STATS_DIR/$counter"
done

# String stats and append-only lists.
# Initialized with empty (zero-byte) files so the get_stat heuristic below
# — which falls through to wc -c when content is empty — matches the
# initialization style used for counter files.
: >"$STATS_DIR/total_tools_available"
: >"$STATS_DIR/updated_tools_list"
: >"$STATS_DIR/failed_tools_list"
: >"$STATS_DIR/no_versions_tools_list"
: >"$STATS_DIR/json_metadata_fallback_tools_list"
: >"$STATS_DIR/fallback_new_versions_list"
: >"$STATS_DIR/summary_generated"
: >"$STATS_DIR/fetch_times"
START_TIME=$(date +%s)
echo "$START_TIME" >"$STATS_DIR/start_time"
SUMMARY_LIST_LIMIT="${SUMMARY_LIST_LIMIT:-50}"

# Preserve stdout (checkout returns a credential) and the command's status.
# Only fixed phase names and timestamps go to the shared timing file.
measure_fetch() {
	local phase="$1" started="${EPOCHREALTIME:-$SECONDS}" rc=0
	shift
	"$@" || rc=$?
	printf '%s %s %s\n' "$phase" "$started" "${EPOCHREALTIME:-$SECONDS}" >>"$STATS_DIR/fetch_times"
	return "$rc"
}

# Atomic increment — appends a single byte to the counter file.
increment_stat() {
	printf '.' >>"$STATS_DIR/$1"
}

# Read a stat. Counter files contain only dots; we return the byte count.
# String files contain arbitrary text; we return the content. Empty files
# (zero bytes) return "0", which aligns with the counter representation
# for unset numeric stats.
get_stat() {
	local stat_file="$STATS_DIR/$1"
	[ -e "$stat_file" ] || {
		echo "0"
		return
	}
	local content
	content=$(cat "$stat_file" 2>/dev/null || echo "")
	if [ -z "$content" ] || [[ "$content" =~ ^\.+$ ]]; then
		wc -c <"$stat_file" | tr -d ' '
	else
		echo "$content"
	fi
}

# Append a stat list item. One item per line.
# Short-line appends are atomic under PIPE_BUF on POSIX.
add_to_list() {
	local list_name="updated_tools_list"
	local item="$1"
	if [ "$#" -ge 2 ]; then
		list_name="$1"
		item="$2"
	fi
	printf '%s\n' "$item" >>"$STATS_DIR/$list_name"
}

set_stat() {
	local stat_file="$STATS_DIR/$1"
	local value="$2"
	# Silently fail if stats directory was cleaned up
	[ -d "$STATS_DIR" ] && echo "$value" >"$stat_file" || true
}

count_list_items() {
	local list_file="$STATS_DIR/$1"
	if [ ! -s "$list_file" ]; then
		echo "0"
		return
	fi
	awk 'NF { count++ } END { print count + 0 }' "$list_file"
}

format_summary_item() {
	local item_format="$1"
	local item="$2"
	local commit_hash="$3"

	case "$item_format" in
	docs_link)
		echo "- [$item](https://github.com/jdx/mise-versions/blob/${commit_hash}/docs/${item}.toml)"
		;;
	fallback_version)
		local tool="${item%% *}"
		local version="${item#* }"
		if [ "$tool" = "$version" ]; then
			echo "- \`$item\`"
		else
			echo "- \`$tool\`: \`$version\`"
		fi
		;;
	*)
		echo "- \`$item\`"
		;;
	esac
}

append_summary_list_section() {
	local title="$1"
	local list_name="$2"
	local empty_message="$3"
	local item_format="$4"
	local commit_hash="$5"
	local list_file="$STATS_DIR/$list_name"
	local list_count
	list_count=$(count_list_items "$list_name")

	{
		echo ""
		echo "## $title ($list_count)"
		echo ""
	} >>summary.md

	if [ "$list_count" -eq 0 ]; then
		echo "$empty_message" >>summary.md
		return
	fi

	while IFS= read -r item; do
		[ -n "$item" ] || continue
		format_summary_item "$item_format" "$item" "$commit_hash"
	done < <(awk -v limit="$SUMMARY_LIST_LIMIT" 'NF { print; count++; if (count >= limit) exit }' "$list_file") >>summary.md

	if [ "$list_count" -gt "$SUMMARY_LIST_LIMIT" ]; then
		echo "" >>summary.md
		echo "... and $((list_count - SUMMARY_LIST_LIMIT)) more" >>summary.md
	fi
}

# Cleanup function
cleanup_stats() {
	rm -rf "$STATS_DIR"
	[ -n "${RESULTS_DIR:-}" ] && rm -rf "$RESULTS_DIR"
}

# Set trap to cleanup on exit
trap cleanup_stats EXIT

if [ "${DRY_RUN:-}" == 0 ]; then
	git config --local user.email "189793748+mise-en-versions@users.noreply.github.com"
	git config --local user.name "mise-en-versions"
fi

# Function to generate GitHub Actions summary
generate_summary() {
	# Only generate summary once
	if [ "$(get_stat "summary_generated")" = "true" ]; then
		return
	fi

	local end_time
	end_time=$(date +%s)
	local duration=$((end_time - START_TIME))
	local duration_minutes=$((duration / 60))
	local duration_seconds=$((duration % 60))
	local commit_hash
	commit_hash=$(git rev-parse HEAD 2>/dev/null || echo "main")
	local fallback_new_versions_count
	fallback_new_versions_count=$(count_list_items "fallback_new_versions_list")
	local parallel_fetches="$PARALLEL_FETCHES"
	local tools_checked
	tools_checked=$(get_stat "total_tools_checked")
	local average_processing_time
	average_processing_time=$(awk -v duration="$duration" -v parallel="$parallel_fetches" -v checked="$tools_checked" 'BEGIN {
		if (checked > 0) {
			printf "%.1fs/tool", duration * parallel / checked
		} else {
			printf "0s/tool"
		}
	}')
	local processing_speed_detail
	if [ "$tools_checked" -gt 0 ]; then
		processing_speed_detail="(${duration}s × ${parallel_fetches} / ${tools_checked} tools)"
	else
		processing_speed_detail="(no tools checked)"
	fi

	# Create summary file
	cat >summary.md <<SUMMARY_EOF
# 📊 Mise Versions Update Summary

**Generated**: $(date '+%Y-%m-%d %H:%M:%S UTC')
**Commit**: [${commit_hash}](https://github.com/jdx/mise-versions/commit/${commit_hash})

## 🎯 Health

| Metric | Value |
|--------|-------|
| Tools Available | $(get_stat "total_tools_available") |
| Tools Checked | ${tools_checked} |
| Fetched Successfully | $(get_stat "total_tools_fetched_successfully") |
| Updated | $(get_stat "total_tools_updated") |
| Skipped | $(get_stat "total_tools_skipped") |
| Failed | $(get_stat "total_tools_failed") |
| No Versions | $(get_stat "total_tools_no_versions") |
| Duration | ${duration_minutes}m ${duration_seconds}s |
| Rate limits reported | $(get_stat "total_rate_limits_hit") |
| Parallel Workers | ${parallel_fetches} |
| Processing Speed | ${average_processing_time} average ${processing_speed_detail} |
| Mise Version | ${CUR_MISE_VERSION:-not set} |

## Fetch timings

| Phase | Wall seconds |
|-------|-------------:|
| Setup | ${setup_seconds:-$((SECONDS - phase_start))} |
| Cleanup | ${cleanup_seconds:-0} |
| Parallel fetch | ${fetch_seconds:-0} |
| Aggregation and commit | ${aggregation_seconds:-0} |

Worker times include completed attempts and overlap across workers.

| Phase | Calls | Total worker seconds | Mean ms | Max ms |
|-------|------:|---------------------:|--------:|-------:|
$(awk 'NF == 3 {
	ms = ($3 - $2) * 1000
	count[$1]++
	total[$1] += ms
	if (ms > max[$1]) max[$1] = ms
}
END {
	for (phase in count)
		printf "| %s | %d | %.1f | %.0f | %.0f |\n", phase, count[phase], total[phase]/1000, total[phase]/count[phase], max[phase]
}' "$STATS_DIR/fetch_times" | sort)

## 🧪 Metadata Quality

| Metric | Value |
|--------|-------|
| JSON Metadata Fallbacks | $(get_stat "total_json_metadata_fallbacks") |
| New Versions Rejected Without Metadata | ${fallback_new_versions_count} |
SUMMARY_EOF

	append_summary_list_section "📦 Updated Tools" "updated_tools_list" "No tools were updated in this run." "docs_link" "$commit_hash"
	append_summary_list_section "❌ Failed Tools" "failed_tools_list" "No tools failed in this run." "code" "$commit_hash"
	append_summary_list_section "📭 No Versions" "no_versions_tools_list" "No tools returned an empty version list." "code" "$commit_hash"
	append_summary_list_section "🔁 JSON Metadata Fallbacks" "json_metadata_fallback_tools_list" "No tools needed a plain-text fallback after a JSON metadata failure." "docs_link" "$commit_hash"
	append_summary_list_section "🚫 New Versions Rejected Without Metadata" "fallback_new_versions_list" "No new versions were rejected because of missing metadata." "fallback_version" "$commit_hash"

	# Output to GitHub Actions summary
	if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
		cat summary.md >>"$GITHUB_STEP_SUMMARY"
	fi

	echo "📊 Summary generated:"
	cat summary.md
	set_stat "summary_generated" "true"
}

# Function to mark a token as rate-limited
mark_token_rate_limited() {
	local token_id="$1"

	if [ -z "$TOKEN_MANAGER_URL" ] || [ -z "$TOKEN_MANAGER_SECRET" ]; then
		return
	fi

	increment_stat "total_rate_limits_hit"

	# Mark token as rate-limited asynchronously
	{
		node scripts/github-token.js mark-rate-limited "$token_id" || true
	} &
}

collect_fallback_new_versions() {
	local tool="$1"
	local versions_file="docs/$tool"
	local toml_file="docs/$tool.toml"

	[ -s "$versions_file" ] || return

	local fetched_versions
	local existing_versions
	local filtered_toml
	fetched_versions=$(mktemp)
	existing_versions=$(mktemp)
	filtered_toml=$(mktemp)

	# Use the canonical generator to apply ignored-versions.toml before
	# deciding whether the plain-text fallback contains a new version.
	if ! jq -R -c 'select(length > 0) | {version: .}' "$versions_file" |
		node scripts/generate-toml.js "$tool" >"$filtered_toml"; then
		rm -f "$fetched_versions" "$existing_versions" "$filtered_toml"
		return 1
	fi
	if ! yq -p=toml -o=json '.versions // {}' "$filtered_toml" 2>/dev/null | jq -r 'keys[]' >"$fetched_versions"; then
		rm -f "$fetched_versions" "$existing_versions" "$filtered_toml"
		return 1
	fi

	if [ -s "$toml_file" ] && yq -p=toml -o=json '.versions // {}' "$toml_file" 2>/dev/null | jq -r 'keys[]' >"$existing_versions"; then
		awk 'NR == FNR { existing[$0] = 1; next } !($0 in existing)' "$existing_versions" "$fetched_versions"
	else
		cat "$fetched_versions"
	fi

	rm -f "$fetched_versions" "$existing_versions" "$filtered_toml"
}

record_fallback_new_versions() {
	local tool="$1"
	local new_versions="$2"

	[ -n "$new_versions" ] || return

	(
		flock 200
		while IFS= read -r version; do
			[ -n "$version" ] || continue
			printf '%s %s\n' "$tool" "$version"
		done <<VERSIONS_EOF >>"$STATS_DIR/fallback_new_versions_list"
$new_versions
VERSIONS_EOF
	) 200>"$STATS_DIR/fallback_new_versions_list.lock"
}

# Build the committed TOML from the JSON metadata listing.
# Does NOT run `git add` — the git index is a shared resource and must be
# updated serially in the parent after all parallel workers finish.
#
# Refuses to overwrite the existing TOML with an empty `[versions]` table:
# even with a per-tool rotated token, transient API failures could
# theoretically still produce empty output. Prior to this check, an empty
# result would wipe out hundreds of tools' version history and trip the
# D1 sync safety check on the next run.
#
# Returns 0 when the TOML was written, 1 on a hard failure, and
# $NEEDS_PLAIN_TEXT_FALLBACK when the caller should collect the plain-text
# listing and take the fallback path (reason in $json_metadata_fallback_reason).
NEEDS_PLAIN_TEXT_FALLBACK=2
generate_toml_from_json() {
	local tool="$1"
	local json_file="$2"
	local toml_file="docs/$tool.toml"

	json_metadata_fallback_reason=""

	if [ ! -s "$json_file" ]; then
		json_metadata_fallback_reason="empty JSON metadata response"
		return "$NEEDS_PLAIN_TEXT_FALLBACK"
	fi

	local json_type json_count
	read -r json_type json_count < <(jq -r '[type, (if type == "array" then length else 0 end)] | @tsv' "$json_file" 2>/dev/null || echo "invalid 0")
	if [ "$json_type" != "array" ]; then
		json_metadata_fallback_reason="invalid JSON metadata response"
		return "$NEEDS_PLAIN_TEXT_FALLBACK"
	fi
	if [ "${json_count:-0}" -eq 0 ]; then
		json_metadata_fallback_reason="empty JSON metadata array"
		return "$NEEDS_PLAIN_TEXT_FALLBACK"
	fi

	local error_output
	error_output=$(mktemp)
	# Convert JSON array to NDJSON and pipe to generate-toml.js
	if jq -c '.[]' "$json_file" 2>/dev/null | node scripts/generate-toml.js "$tool" "$toml_file" >"$toml_file.tmp" 2>"$error_output"; then
		if toml_has_versions "$toml_file.tmp"; then
			mv "$toml_file.tmp" "$toml_file"
			rm -f "$error_output"
			return
		fi
		rm -f "$toml_file.tmp"
	fi
	if [ -s "$error_output" ]; then
		cat "$error_output" >&2
	fi
	rm -f "$toml_file.tmp" "$error_output"
	json_metadata_fallback_reason="failed to generate TOML from JSON metadata"
	return "$NEEDS_PLAIN_TEXT_FALLBACK"
}

# Handle a tool whose JSON metadata listing did not produce a TOML, using the
# plain-text listing in docs/$tool that the caller has just collected.
generate_toml_from_plain_text() {
	local tool="$1"
	local toml_file="docs/$tool.toml"
	local versions_file="docs/$tool"

	if [ ! -f "$versions_file" ]; then
		log_error "Versions file disappeared before TOML generation" "tool=$tool"
		return 1
	fi

	local error_output
	local fallback_new_versions=""
	error_output=$(mktemp)

	# Fall back to plain text only when it cannot introduce incomplete metadata.
	# Existing versions retain their stored metadata, but a newly discovered
	# version would otherwise receive the current time and lose fields such as
	# release_url and prerelease. Skip the tool and retry it on the next run.
	log_warn "Using plain-text fallback after metadata failure" "tool=$tool" "reason=$json_metadata_fallback_reason"
	if ! fallback_new_versions=$(collect_fallback_new_versions "$tool"); then
		log_error "Failed to compare fallback versions" "tool=$tool"
		rm -f "$toml_file.tmp" "$error_output"
		return 1
	fi
	if [ -n "$fallback_new_versions" ]; then
		record_fallback_new_versions "$tool" "$fallback_new_versions"
		log_error "Refusing to add new versions without metadata" "tool=$tool"
		rm -f "$toml_file.tmp" "$error_output"
		return 1
	fi
	if jq -R -c 'select(length > 0) | {version: .}' "$versions_file" | node scripts/generate-toml.js "$tool" "$toml_file" >"$toml_file.tmp" 2>"$error_output"; then
		if toml_has_versions "$toml_file.tmp"; then
			mv "$toml_file.tmp" "$toml_file"
			rm -f "$error_output"
		else
			log_warn "Generated TOML had no versions, refusing to overwrite" "tool=$tool"
			rm -f "$toml_file.tmp" "$error_output"
			return 1
		fi
	else
		echo "Warning: Failed to generate TOML for $tool" >&2
		if [ -s "$error_output" ]; then
			cat "$error_output" >&2
		fi
		rm -f "$toml_file.tmp" "$error_output"
		return 1
	fi
}

# Returns 0 iff the given TOML file contains at least one actual version
# entry (a line starting with `"`). A file consisting only of the
# `[versions]` header is treated as empty and should not overwrite an
# existing populated TOML.
toml_has_versions() {
	[ -s "$1" ] && grep -q '^"' "$1"
}

# Function to get a fresh GitHub token from the token manager
get_github_token() {
	increment_stat "total_tokens_used"
	if [[ "${1:-}" == preflight ]]; then
		node scripts/github-token.js get-token
		return
	fi

	# The scheduler gives each tool a private pipe on descriptor 3.
	# Ask again on every retry, never reuse a previous checkout.
	local token_output
	printf 'checkout\n' >&3 || return 1
	IFS= read -r token_output <&3 || return 1
	[[ -n "$token_output" ]] || return 1
	printf '%s\n' "$token_output"
}

# Run `mise ls-remote` for one tool inside the Docker sandbox, writing stdout to
# $4 and stderr to $3. Every listing goes through the container: `mise ls-remote`
# may execute untrusted plugin code (asdf/vfox), and this is what contains it.
# `--minimum-release-age 0s` is always passed so a runner-level cutoff can never
# truncate the published catalog.
#
# Args: $1 = tool, $2 = token, $3 = stderr file, $4 = stdout file, rest = extra args
docker_ls_remote() {
	local tool="$1"
	local token="$2"
	local stderr_file="$3"
	local stdout_file="$4"
	shift 4

	docker run --rm -e GITHUB_TOKEN="$token" -e GITHUB_API_TOKEN="$token" -e MISE_USE_VERSIONS_HOST -e MISE_LIST_ALL_VERSIONS -e MISE_LOG_HTTP -e MISE_EXPERIMENTAL -e MISE_PRERELEASES -e MISE_TRUSTED_CONFIG_PATHS=/ \
		ghcr.io/jdx/mise:dev -y ls-remote --minimum-release-age 0s "$@" "$tool" >"$stdout_file" 2>"$stderr_file"
}

# Handle a rate-limited listing: retire the token and retry with a fresh one.
#
# Returns 0 when the failure was consumed (the tool's status file has been
# written, possibly by a retry) and 1 when this was not a rate limit, leaving the
# caller to decide. Removes $4 (the stderr file) only when it consumes it.
handle_rate_limit_failure() {
	local tool="$1"
	local attempt="$2"
	local token_id="$3"
	local stderr_file="$4"
	local status_file="$RESULTS_DIR/$tool.status"

	grep -q "403 Forbidden" "$stderr_file" || return 1

	mark_token_rate_limited "$token_id"
	rm -f "$stderr_file"

	# Cap retries so parallel workers can't chain-exhaust the token
	# pool in milliseconds when everyone hits rate limits at once.
	if [ "$attempt" -lt "$FETCH_MAX_ATTEMPTS" ]; then
		log_warn "Rate limited, retrying with new token" "tool=$tool" "token_id=$token_id" "attempt=$attempt"
		sleep 1
		# The retry records this tool's final status. Report success either
		# way: returning the retry's status would tell the caller the rate
		# limit went unhandled, and it would carry on with the token this
		# function just retired, overwriting the status the retry recorded.
		fetch "$tool" "$((attempt + 1))" || true
		return 0
	fi
	log_error "Rate limited, max retries reached" "tool=$tool" "attempts=$attempt"
	echo "failed" >"$status_file"
	return 0
}

# Fetch versions for a single tool. Safe for concurrent execution.
# Writes a status file to $RESULTS_DIR/$tool.status with one of:
#   skipped, failed, no_versions, fetched
# Does NOT touch the git index or mutate counters directly — aggregation
# happens in the parent after all workers finish.
#
# Args: $1 = tool name, $2 = attempt number (internal, defaults to 1)
FETCH_MAX_ATTEMPTS=3
fetch() {
	local tool="$1"
	local attempt="${2:-1}"
	local status_file="$RESULTS_DIR/$tool.status"

	# Keep only `tiny` out of the catalog: it is a fake vfox plugin that jdx/mise
	# uses in its own tests, not a real tool.
	case "$tool" in
	tiny)
		echo "skipped" >"$status_file"
		return
		;;
	esac

	# Get a fresh token for this fetch operation
	local token_info
	if ! token_info=$(measure_fetch checkout get_github_token); then
		log_warn "No tokens available, skipping" "tool=$tool"
		echo "failed" >"$status_file"
		return 1
	fi
	local token token_id
	read -r token token_id <<<"$token_info"
	if [[ -z "$token" || -z "$token_id" ]]; then
		log_error "No valid token received, skipping" "tool=$tool"
		echo "failed" >"$status_file"
		return 1
	fi

	log_info "Fetching versions" "tool=$tool"

	# Create a temporary file to capture stderr and check for rate limiting.
	local stderr_file
	stderr_file=$(mktemp)

	# The JSON listing carries timestamps, release URLs and prerelease flags,
	# and is what produces the committed TOML. Collect the prerelease superset
	# and let clients filter on the flag. `--minimum-release-age 0s` keeps the
	# published catalog complete regardless of the runner's configured cutoff.
	local json_file json_status=0
	json_file=$(mktemp)
	if measure_fetch json_listing docker_ls_remote "$tool" "$token" "$stderr_file" "$json_file" \
		--prerelease --json --no-versions-host --strict-metadata; then
		rm -f "$stderr_file"
		measure_fetch json_toml generate_toml_from_json "$tool" "$json_file" || json_status=$?
	else
		log_error "Failed to fetch version metadata" "tool=$tool"
		cat "$stderr_file" >&2
		if handle_rate_limit_failure "$tool" "$attempt" "$token_id" "$stderr_file"; then
			rm -f "$json_file"
			return
		fi
		rm -f "$stderr_file"
		# Not a rate limit. The ordinary listing may still work, and the
		# fallback below is safe: it keeps stored metadata for known versions
		# and refuses to add a version whose metadata we never saw.
		json_metadata_fallback_reason="mise ls-remote --json failed"
		json_status="$NEEDS_PLAIN_TEXT_FALLBACK"
	fi
	rm -f "$json_file"

	case "$json_status" in
	0)
		echo "fetched" >"$status_file"
		return
		;;
	"$NEEDS_PLAIN_TEXT_FALLBACK") ;;
	*)
		echo "failed" >"$status_file"
		return 1
		;;
	esac

	# The JSON listing produced nothing usable. Collect the plain-text listing
	# so the fallback path can tell "this tool genuinely has no versions" from
	# "the listing failed", and so `collect_fallback_new_versions` can refuse to
	# add a version whose metadata we never saw.
	#
	# Record the fallback here rather than where it succeeds: a tool whose
	# plain-text listing also fails still needed one, and the summary reports
	# which tools needed a fallback.
	increment_stat "total_json_metadata_fallbacks"
	add_to_list "json_metadata_fallback_tools_list" "$tool"
	stderr_file=$(mktemp)
	if ! measure_fetch fallback_listing docker_ls_remote "$tool" "$token" "$stderr_file" "docs/$tool"; then
		rm -f "docs/$tool"
		log_error "Failed to fetch versions" "tool=$tool"
		cat "$stderr_file" >&2
		handle_rate_limit_failure "$tool" "$attempt" "$token_id" "$stderr_file" || {
			rm -f "$stderr_file"
			echo "failed" >"$status_file"
		}
		return
	fi
	rm -f "$stderr_file"

	local new_lines
	new_lines=$(wc -l <"docs/$tool")
	if [ "$new_lines" -eq 0 ]; then
		log_debug "No versions found" "tool=$tool"
		rm -f "docs/$tool"
		echo "no_versions" >"$status_file"
		return
	fi

	# Tool-specific post-processing of the plain text file before TOML generation
	case "$tool" in
	cargo-binstall)
		mv docs/cargo-binstall{,.tmp}
		grep -E '^[0-9]' docs/cargo-binstall.tmp >docs/cargo-binstall
		rm docs/cargo-binstall.tmp
		;;
	java)
		sort -V "docs/$tool" -o "docs/$tool"
		;;
	vault | consul | nomad | terraform | packer | vagrant | boundary | protobuf)
		mv "docs/$tool"{,.tmp}
		grep -E '^[0-9]' "docs/$tool.tmp" >"docs/$tool"
		rm "docs/$tool.tmp"
		sort -V "docs/$tool" -o "docs/$tool"
		;;
	esac

	if ! measure_fetch fallback_toml generate_toml_from_plain_text "$tool"; then
		rm -f "docs/$tool"
		echo "failed" >"$status_file"
		return 1
	fi
	rm -f "docs/$tool"
	echo "fetched" >"$status_file"
}

# Seconds one tool may spend in `fetch`. Tools with a huge /releases listing
# (openai/codex is ~12 MB, and GitHub 504s per_page=100) need far longer than the
# 60s default; with it they timed out on every run and stopped being updated.
# jdx/mise#15676
fetch_timeout() {
	case "$1" in
	codex | llama.cpp) echo "${SLOW_FETCH_TIMEOUT:-300}" ;;
	*) echo "${FETCH_TIMEOUT:-60}" ;;
	esac
}

# Wrapper used by fetch-tools.js. Ensures a non-empty status file exists even if
# `fetch` times out or crashes, so the parent's aggregation sees every tool.
# The tool name is passed as a positional argument (not interpolated into the
# -c string) to avoid shell injection if a name ever contains quotes.
run_fetch() {
	local tool="$1"
	local status_file="$RESULTS_DIR/$tool.status"
	# The `$1` inside the single-quoted bash -c refers to the positional arg
	# after `--` (the tool name), not a variable in this shell.
	# shellcheck disable=SC2016
	if ! timeout "$(fetch_timeout "$tool")s" bash -c 'fetch "$1"' -- "$tool"; then
		log_error "Fetch timed out or failed" "tool=$tool"
	fi
	# If fetch exited without writing a status (timeout/SIGKILL), record it.
	[ -s "$status_file" ] || echo "failed" >"$status_file"
}

# Enhanced token management setup
setup_token_management() {
	log_group_start "Token Management Setup"

	if [ -z "$TOKEN_MANAGER_URL" ] || [ -z "$TOKEN_MANAGER_SECRET" ]; then
		log_error "Token manager not configured"
		log_group_end
		return 1
	fi

	# Check token manager health
	if ! curl -f -s "$TOKEN_MANAGER_URL/health" >/dev/null 2>&1; then
		log_error "Token manager health check failed" "url=$TOKEN_MANAGER_URL"
		log_group_end
		return 1
	fi
	log_info "Token manager health check passed"

	# Get token statistics
	if STATS=$(curl -s -H "Authorization: Bearer $TOKEN_MANAGER_SECRET" "$TOKEN_MANAGER_URL/api/stats" 2>/dev/null); then
		ACTIVE_TOKENS=$(echo "$STATS" | jq -r '.active // 0' 2>/dev/null || echo "0")
		log_info "Token pool status" "active_tokens=$ACTIVE_TOKENS"
		if [ "$ACTIVE_TOKENS" -eq 0 ]; then
			log_error "No active tokens available"
			log_group_end
			return 1
		fi
	fi

	log_group_end
}

# Pull the mise image once before anything runs it. The image comes from GHCR,
# not Docker Hub (jdxcode/mise:dev is the same image), because anonymous Docker
# Hub pulls failed often enough to end runs: failed token exchanges, timeouts,
# the anonymous rate limit. Any registry can still fail now and then, and
# without this the first `docker run` would pull the image and one failure
# would end the whole update, so retry with a growing pause.
pull_mise_image() {
	local attempt
	for attempt in 1 2 3 4; do
		if docker pull --quiet ghcr.io/jdx/mise:dev >/dev/null; then
			return 0
		fi
		log_warn "Pulling the mise image failed, retrying" "attempt=$attempt"
		sleep $((attempt * 15))
	done
	docker pull --quiet ghcr.io/jdx/mise:dev >/dev/null
}

# Read the registry from the exact revision of the locally pulled mise image.
# The plain registry CLI output does not expose min/max_version. Fetch only
# the registry directory from the public source, never execute that checkout.
update_version_host_fallbacks() (
	local revision registry_checkout attempt
	revision=$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' ghcr.io/jdx/mise:dev)
	[[ "$revision" =~ ^[0-9a-f]{40}$ ]] || {
		log_error "Missing mise image source revision"
		return 1
	}
	registry_checkout=$(mktemp -d)
	trap 'rm -rf "$registry_checkout"' EXIT
	git init -q "$registry_checkout"
	git -C "$registry_checkout" remote add origin https://github.com/jdx/mise.git
	git -C "$registry_checkout" config remote.origin.promisor true
	git -C "$registry_checkout" config remote.origin.partialclonefilter blob:none
	git -C "$registry_checkout" sparse-checkout set registry
	# Checkout can fetch blobs lazily, so retry both operations together.
	for attempt in 1 2 3; do
		if git -C "$registry_checkout" fetch --depth=1 --filter=blob:none origin "$revision" &&
			git -C "$registry_checkout" -c core.hooksPath=/dev/null checkout --detach --force FETCH_HEAD; then
			node scripts/update-version-host-fallbacks.js "$registry_checkout/registry" docs/version-host-fallbacks.json
			return
		fi
		if ((attempt < 3)); then
			log_warn "Fetching the mise registry failed, retrying" "attempt=$attempt"
			sleep $((attempt * 15))
		fi
	done
	log_error "Could not fetch the mise registry"
	return 1
)

# Setup token management before starting
phase_start=$SECONDS
if setup_token_management; then
	log_group_start "Initialization"

	if ! pull_mise_image; then
		log_error "Could not pull the mise image"
		log_group_end
		exit 1
	fi

	# Abort publication if we cannot determine which version lists are ambiguous.
	update_version_host_fallbacks

	CUR_MISE_VERSION=$(docker run --rm ghcr.io/jdx/mise:dev -v)
	export CUR_MISE_VERSION
	log_info "Mise version detected" "version=$CUR_MISE_VERSION"

	tools="$(docker run --rm -e MISE_EXPERIMENTAL=1 -e MISE_VERSION="$CUR_MISE_VERSION" ghcr.io/jdx/mise:dev registry | awk '{print $1}')"
	total_tools=$(echo "$tools" | wc -w)
	set_stat "total_tools_available" "$total_tools"
	log_info "Tool registry loaded" "total_tools=$total_tools"

	# Check if tokens are available before starting processing
	if ! get_github_token preflight >/dev/null 2>&1; then
		log_warn "No tokens available - stopping early"
		log_group_end
		generate_summary
		exit 0
	fi

	log_group_end

	setup_seconds=$((SECONDS - phase_start))
	phase_start=$SECONDS
	log_group_start "Processing Tools"

	# Cleanup old tools that are no longer in the registry
	log_info "Cleaning up old tools"
	for file in docs/*.toml; do
		if [[ ! -f "$file" ]]; then
			continue
		fi
		tool_name=$(basename "$file" .toml)
		# specialized files we want to keep around
		if [[ "$tool_name" == python-precompiled* ]]; then
			continue
		fi
		if ! grep -q "^$tool_name$" <<<"$tools"; then
			log_info "Removing old tool" "tool=$tool_name"
			rm -f "$file" "docs/$tool_name"
			git rm --ignore-unmatch "$file" "docs/$tool_name" 2>/dev/null || true
		fi
	done

	# Fetch all tools in parallel. Each worker writes a status file to
	# RESULTS_DIR; the parent aggregates counts and stages git changes afterward.
	RESULTS_DIR=$(mktemp -d -t mise_results.XXXXXX)
	export FETCH_MAX_ATTEMPTS
	export NEEDS_PLAIN_TEXT_FALLBACK
	export RESULTS_DIR

	# Pre-seed empty status files for every tool. If a worker is hard-killed
	# (SIGKILL/OOM) before it can write a status, the empty file is still
	# visible to the aggregator and counted as "failed" rather than silently
	# dropped from total_tools_checked.
	while IFS= read -r t; do
		[ -n "$t" ] || continue
		: >"$RESULTS_DIR/$t.status"
	done <<<"$tools"

	cleanup_seconds=$((SECONDS - phase_start))
	phase_start=$SECONDS
	log_info "Fetching tools in parallel" "workers=$PARALLEL_FETCHES" "tools=$total_tools"

	export -f measure_fetch fetch run_fetch fetch_timeout get_github_token mark_token_rate_limited docker_ls_remote handle_rate_limit_failure generate_toml_from_json generate_toml_from_plain_text collect_fallback_new_versions record_fallback_new_versions toml_has_versions increment_stat get_stat add_to_list set_stat
	export -f log log_debug log_info log_warn log_error should_log log_timestamp get_log_priority
	export STATS_DIR LOG_LEVEL

	printf '%s\n' "$tools" | node scripts/fetch-tools.js "$PARALLEL_FETCHES"

	log_group_end

	fetch_seconds=$((SECONDS - phase_start))
	phase_start=$SECONDS
	log_group_start "Aggregating Results"

	# Count status outcomes from worker output. Empty status files indicate
	# a worker was hard-killed before it could write a result; treat as failed.
	for status_file in "$RESULTS_DIR"/*.status; do
		[ -f "$status_file" ] || continue
		tool=$(basename "$status_file" .status)
		increment_stat "total_tools_checked"
		status=$(cat "$status_file")
		[ -n "$status" ] || status="failed"
		case "$status" in
		skipped) increment_stat "total_tools_skipped" ;;
		failed)
			increment_stat "total_tools_failed"
			add_to_list "failed_tools_list" "$tool"
			;;
		no_versions)
			increment_stat "total_tools_no_versions"
			add_to_list "no_versions_tools_list" "$tool"
			;;
		fetched) increment_stat "total_tools_fetched_successfully" ;; # counted as updated below iff the TOML actually changed
		esac
	done

	# Stage all TOML changes at once, then determine which actually changed.
	# Git index mutation must be serialized — this runs after all workers finish.
	# We stage TOMLs and the fallback list; stray plain-text files are cleaned up by the
	# workflow's `git checkout docs && git clean -df docs` step.
	git add 'docs/*.toml' docs/version-host-fallbacks.json
	# `--diff-filter=d` excludes deletions so obsolete tools removed by the
	# cleanup loop above aren't miscounted as updates (and aren't written
	# into updated_tools.txt, which sync-versions-to-d1.js would then try
	# to read as existing TOMLs).
	while IFS= read -r changed_file; do
		[ -n "$changed_file" ] || continue
		[[ "$changed_file" == *.toml ]] || continue
		tool=$(basename "$changed_file" .toml)
		add_to_list "$tool"
		increment_stat "total_tools_updated"
	done < <(git diff --cached --name-only --diff-filter=d -- 'docs/*.toml' 2>/dev/null)

	log_group_end

	if [ "${DRY_RUN:-}" == 0 ] && ! git diff-index --cached --quiet HEAD; then
		git diff --compact-summary --cached

		# Get the list of updated tools for the commit message (newline-separated
		# from concurrent appends — flatten to a space-separated string).
		# `|| true` guards against any stage failing under `set -eo pipefail`
		# (e.g. the stats file missing) so the assignment still produces "".
		updated_tools_list=$({ cat "$STATS_DIR/updated_tools_list" 2>/dev/null | tr '\n' ' ' | sed -E 's/ +/ /g; s/^ //; s/ $//'; } || true)
		tools_updated_count=$(get_stat "total_tools_updated")

		commit_msg=""
		if [ -n "$updated_tools_list" ] && [ "$tools_updated_count" -gt 0 ]; then
			# Create a more descriptive commit message with updated tools
			if [ "$tools_updated_count" -le 10 ]; then
				# If 10 or fewer tools, list them all
				commit_msg="versions: update $tools_updated_count tools ($updated_tools_list)"
			else
				# If more than 10 tools, just show the count
				commit_msg="versions: update $tools_updated_count tools"
			fi
		else
			# Fallback to original message
			commit_msg="versions: update"
		fi

		git commit -m "$commit_msg"
		# Push is deferred to the workflow so it only happens after D1 sync
		# succeeds, preventing orphaned commits when sync fails.
	fi

	# Save updated tools list for D1 sync (one tool per line).
	# add_to_list already writes one tool per line; just drop any blanks.
	grep -v '^$' "$STATS_DIR/updated_tools_list" >updated_tools.txt 2>/dev/null || : >updated_tools.txt
	updated_count=$(wc -l <updated_tools.txt | tr -d ' ')
	aggregation_seconds=$((SECONDS - phase_start))
	log_info "Updated tools saved" "file=updated_tools.txt" "count=$updated_count"
else
	log_error "Token management setup failed"
	generate_summary
	exit 0
fi

# Always generate and display summary
generate_summary

log_info "Update complete" "tools_checked=$(get_stat total_tools_checked)" "tools_updated=$(get_stat total_tools_updated)"
