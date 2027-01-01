#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2030,SC2031
# Tests for update.sh shell script logic
#
# Run with: bash scripts/update.test.sh
# Or: npm test (after adding to package.json)

set -euo pipefail

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
NC='\033[0m' # No Color

PASSED=0
FAILED=0

# Test helper functions
pass() {
	echo -e "${GREEN}✓${NC} $1"
	PASSED=$((PASSED + 1))
}

fail() {
	echo -e "${RED}✗${NC} $1"
	echo "  Expected: $2"
	echo "  Got: $3"
	FAILED=$((FAILED + 1))
}

assert_equals() {
	local expected="$1"
	local actual="$2"
	local description="$3"

	if [ "$expected" = "$actual" ]; then
		pass "$description"
	else
		fail "$description" "$expected" "$actual"
	fi
}

assert_contains() {
	local haystack="$1"
	local needle="$2"
	local description="$3"

	if [[ "$haystack" == *"$needle"* ]]; then
		pass "$description"
	else
		fail "$description" "string containing '$needle'" "$haystack"
	fi
}

# Create temp directory for tests
TEMP_DIR=$(mktemp -d)
# shellcheck disable=SC2329
cleanup() {
	rm -rf "$TEMP_DIR"
}
trap cleanup EXIT

echo "=== Shell Script Tests for update.sh ==="
echo ""

# ============================================
# Test: NDJSON piping via stdin
# ============================================
echo "--- NDJSON Stdin Piping Tests ---"

# Test that while read loop produces valid NDJSON
test_ndjson_generation() {
	local versions_file="$TEMP_DIR/test_versions"
	echo -e "1.0.0\n2.0.0\n3.0.0" >"$versions_file"

	local result
	result=$(while read -r version || [ -n "$version" ]; do
		if [ -n "$version" ]; then
			jq -c -n --arg v "$version" '{"version": $v}'
		fi
	done <"$versions_file")

	# Should produce valid NDJSON (compact, one per line)
	assert_contains "$result" '{"version":"1.0.0"}' "NDJSON contains version 1.0.0"
	assert_contains "$result" '{"version":"2.0.0"}' "NDJSON contains version 2.0.0"
	assert_contains "$result" '{"version":"3.0.0"}' "NDJSON contains version 3.0.0"
}
test_ndjson_generation

# Test empty version lines are skipped
test_ndjson_skips_empty() {
	local versions_file="$TEMP_DIR/test_versions_empty"
	printf "1.0.0\n\n2.0.0\n\n" >"$versions_file"

	local count
	count=$(while read -r version || [ -n "$version" ]; do
		if [ -n "$version" ]; then
			echo "x"
		fi
	done <"$versions_file" | wc -l | tr -d ' ')

	assert_equals "2" "$count" "Empty lines are skipped in NDJSON generation"
}
test_ndjson_skips_empty

# Test special characters in versions
test_ndjson_special_chars() {
	local versions_file="$TEMP_DIR/test_versions_special"
	echo -e "v1.0.0-beta.1\ntemurin-21.0.1+12\n2024.01.15" >"$versions_file"

	local result
	result=$(while read -r version || [ -n "$version" ]; do
		if [ -n "$version" ]; then
			jq -c -n --arg v "$version" '{"version": $v}'
		fi
	done <"$versions_file")

	# Verify jq properly escapes special characters
	assert_contains "$result" '"version":"v1.0.0-beta.1"' "NDJSON handles dash and dot"
	assert_contains "$result" '"version":"temurin-21.0.1+12"' "NDJSON handles plus sign"
}
test_ndjson_special_chars

# Test piping to generate-toml.js works
test_pipe_to_generate_toml() {
	local versions_file="$TEMP_DIR/test_versions_pipe"
	echo -e "1.0.0\n2.0.0" >"$versions_file"

	local toml_output
	toml_output=$(while read -r version || [ -n "$version" ]; do
		if [ -n "$version" ]; then
			jq -c -n --arg v "$version" '{"version": $v}'
		fi
	done <"$versions_file" | node scripts/generate-toml.js test-tool 2>/dev/null)

	assert_contains "$toml_output" "[versions]" "Piped output produces valid TOML structure"
	assert_contains "$toml_output" '"1.0.0"' "Piped output contains version 1.0.0"
	assert_contains "$toml_output" '"2.0.0"' "Piped output contains version 2.0.0"
}
test_pipe_to_generate_toml

echo ""

# ============================================
# Test: update skip list
# ============================================
echo "--- Skip List Tests ---"

skip_list_contains() {
	local tool="$1"
	local skipped_tools
	skipped_tools=$(awk '
		/^fetch\(\) \{/ { in_fetch = 1; next }
		in_fetch && /case "\$tool" in/ { getline; print; exit }
	' scripts/update.sh |
		tr '|' '\n' |
		sed -E 's/^[[:space:]]+|[[:space:]]+$//g; s/\)$//' |
		grep -v '^$')

	grep -Fxq "$tool" <<<"$skipped_tools"
}

assert_skip_list_membership() {
	local tool="$1"
	local expected="$2"
	local description="$3"
	local actual="false"
	if skip_list_contains "$tool"; then
		actual="true"
	fi

	assert_equals "$expected" "$actual" "$description"
}

test_phase_2_unskips_stable_tools() {
	local tool
	for tool in awscli-local jfrog-cli minio teleport-ent flyctl flyway checkov snyk rebar dasel cockroach vim aws aws-cli awscli chromedriver sui; do
		assert_skip_list_membership "$tool" "false" "$tool is no longer hard-skipped"
	done
}
test_phase_2_unskips_stable_tools

test_phase_2_keeps_unresolved_tools_skipped() {
	local tool
	assert_skip_list_membership "tiny" "true" "tiny remains hard-skipped (fake test plugin)"
}
test_phase_2_keeps_unresolved_tools_skipped

test_skip_list_parser_ignores_other_case_blocks() {
	assert_skip_list_membership "cargo-binstall" "false" "cargo-binstall post-processing is not treated as hard-skipped"
}
test_skip_list_parser_ignores_other_case_blocks

echo ""

# ============================================
# Test: version collection disables release age filtering
# ============================================
echo "--- Version Collection Release Age Tests ---"

test_json_collection_disables_release_age_filtering() {
	local collection_function
	collection_function=$(sed -n '/^docker_ls_remote() {/,/^}/p' scripts/update.sh)

	assert_contains "$collection_function" 'ls-remote --minimum-release-age 0s "$@" "$tool"' \
		"Every listing disables minimum_release_age"
}
test_json_collection_disables_release_age_filtering

test_json_collection_requires_upstream_metadata() {
	local command
	command=$(grep -F -A 1 'docker_ls_remote "$tool" "$token" "$stderr_file" "$json_file"' scripts/update.sh)

	assert_contains "$command" '--json' \
		"Catalog collection uses the JSON metadata listing"
	assert_contains "$command" '--prerelease' \
		"Catalog collection gathers the prerelease superset"
	assert_contains "$command" '--no-versions-host' \
		"JSON metadata collection explicitly bypasses the versions host"
	assert_contains "$command" '--strict-metadata' \
		"JSON metadata collection fails when upstream metadata fails"
}
test_json_collection_requires_upstream_metadata

test_every_listing_runs_in_the_docker_sandbox() {
	# Drop comments and plain literal-string assignments (log/reason text that
	# merely names the command) so only real invocations are counted; an
	# assignment capturing a command substitution still counts.
	local invocations
	invocations=$(grep -vE '^[[:space:]]*#' scripts/update.sh |
		grep -vE '^[[:space:]]*[a-z_]+="[^$`]*"[[:space:]]*$' |
		grep -c 'ls-remote')

	assert_equals "1" "$invocations" \
		"ls-remote is only ever invoked through the Docker sandbox helper"

	# The count alone would not notice the helper itself dropping the sandbox.
	local helper
	helper=$(sed -n '/^docker_ls_remote() {/,/^}/p' scripts/update.sh)
	assert_contains "$helper" 'docker run --rm' \
		"The listing helper runs the container"
	assert_contains "$helper" 'ghcr.io/jdx/mise:dev -y ls-remote' \
		"The listing helper lists versions inside the container"
}
test_every_listing_runs_in_the_docker_sandbox

test_every_image_reference_uses_the_dev_tag() {
	# jdx/mise:latest is a scratch image holding only the mise binary; the full
	# image the updater needs (git, bash, node, python) is published under the
	# dev tag. It is pulled from GHCR because anonymous Docker Hub pulls failed
	# runs. Check every invocation, not just the listing helper, so the version
	# probe and registry load cannot drift back to the bare image or Docker Hub.
	local references pinned
	references=$(grep -vE '^[[:space:]]*#' scripts/update.sh | grep -cE '(jdxcode|jdx)/mise:')
	pinned=$(grep -vE '^[[:space:]]*#' scripts/update.sh | grep -c 'ghcr.io/jdx/mise:dev')

	assert_equals "6" "$references" \
		"The updater pulls and inspects the mise image, then runs it for the version probe, registry load and listings"
	assert_equals "$references" "$pinned" \
		"Every mise image reference is ghcr.io/jdx/mise:dev"
}
test_every_image_reference_uses_the_dev_tag

# Run pull_mise_image from update.sh with docker failing the first $1 pulls.
# Prints the pull count, the pauses taken, and the function's exit status.
run_pull_mise_image() {
	local failures="$1"
	(
		eval "$(sed -n '/^pull_mise_image() {/,/^}/p' scripts/update.sh)"
		pulls=0
		pauses=""
		# shellcheck disable=SC2329
		docker() {
			pulls=$((pulls + 1))
			[ "$pulls" -gt "$failures" ]
		}
		# shellcheck disable=SC2329
		sleep() { pauses="$pauses $1"; }
		# shellcheck disable=SC2329
		log_warn() { :; }
		status=0
		pull_mise_image || status=$?
		echo "pulls=$pulls pauses=${pauses# } status=$status"
	)
}

test_pull_mise_image_retries_failed_pulls() {
	assert_equals "pulls=1 pauses= status=0" "$(run_pull_mise_image 0)" \
		"A pull that works the first time is not retried"
	assert_equals "pulls=3 pauses=15 30 status=0" "$(run_pull_mise_image 2)" \
		"Failed pulls are retried with a growing pause until one works"
	assert_equals "pulls=5 pauses=15 30 45 60 status=0" "$(run_pull_mise_image 4)" \
		"The last of five pulls can still succeed"
	assert_equals "pulls=5 pauses=15 30 45 60 status=1" "$(run_pull_mise_image 5)" \
		"Five failed pulls make the function fail"
}
test_pull_mise_image_retries_failed_pulls

test_new_versions_are_rejected_during_metadata_fallback() {
	local fallback_block
	fallback_block=$(sed -n '/fallback_new_versions=$(collect_fallback_new_versions/,/if jq -R -c/p' scripts/update.sh)

	assert_contains "$fallback_block" 'if [ -n "$fallback_new_versions" ]; then' \
		"Metadata fallback detects newly discovered versions"
	assert_contains "$fallback_block" 'Refusing to add new versions without metadata' \
		"Metadata fallback rejects incomplete new versions"
	assert_contains "$fallback_block" 'return 1' \
		"Metadata fallback fails the tool update"
}
test_new_versions_are_rejected_during_metadata_fallback

test_fallback_new_versions_ignore_denied_tags() {
	local test_root="$TEMP_DIR/fallback_versions"
	local collect_function
	local yq_bin
	collect_function=$(sed -n '/^collect_fallback_new_versions() {/,/^}/p' scripts/update.sh)
	yq_bin=$(mise which yq 2>/dev/null || command -v yq)
	mkdir -p "$test_root/docs"
	ln -s "$PWD/scripts" "$test_root/scripts"
	printf '1.0.0\nnightly\n' >"$test_root/docs/crush"
	printf '[versions]\n"1.0.0" = { created_at = 2026-01-01T00:00:00.000Z }\n' >"$test_root/docs/crush.toml"

	local result
	result=$(
		cd "$test_root"
		PATH="$(dirname "$yq_bin"):$PATH"
		eval "$collect_function"
		collect_fallback_new_versions crush
	)
	assert_equals "" "$result" "Ignored tags do not block metadata fallback"

	printf '1.0.0\n2.0.0\nnightly\n' >"$test_root/docs/crush"
	result=$(
		cd "$test_root"
		PATH="$(dirname "$yq_bin"):$PATH"
		eval "$collect_function"
		collect_fallback_new_versions crush
	)
	assert_equals "2.0.0" "$result" "Fallback comparison still reports real new versions"
}
test_fallback_new_versions_ignore_denied_tags

test_generate_toml_missing_versions_file_fails() {
	local missing_file_block
	missing_file_block=$(sed -n '/Versions file disappeared before TOML generation/,/fi/p' scripts/update.sh)

	assert_contains "$missing_file_block" 'return 1' \
		"Missing versions files fail TOML generation"
}
test_generate_toml_missing_versions_file_fails

test_json_generation_errors_are_reported() {
	local json_function
	json_function=$(sed -n '/^generate_toml_from_json() {/,/^}/p' scripts/update.sh)

	assert_contains "$json_function" 'cat "$error_output" >&2' \
		"JSON-to-TOML generation errors are printed before fallback"
}
test_json_generation_errors_are_reported

# `fetch` used to make two full upstream listings per tool: a plain-text one for
# a file it discarded on the happy path, then the JSON one that actually
# produces the TOML. On repos with very large `/releases` responses (openai/codex,
# ggml-org/llama.cpp) two listings exceeded the 60s per-tool timeout and the tool
# stopped being updated at all. jdx/mise#12543
MEASURE_FETCH_FUNCTION=$(sed -n '/^measure_fetch() {/,/^}/p' scripts/update.sh)
run_fetch_with_stubbed_listings() {
	local json_body="$1"
	local json_exit="${2:-0}"
	local test_root="$TEMP_DIR/fetch_listings"

	rm -rf "$test_root"
	mkdir -p "$test_root/docs" "$test_root/results"

	(
		cd "$test_root"
		set +e
		# Read by the `fetch` body eval'd in below, not by this function.
		# shellcheck disable=SC2034
		RESULTS_DIR="$test_root/results"
		# shellcheck disable=SC2034
		FETCH_MAX_ATTEMPTS=3
		NEEDS_PLAIN_TEXT_FALLBACK=2
		# shellcheck disable=SC2329
		get_github_token() { echo "tok tok-id"; }
		# shellcheck disable=SC2329
		log_info() { :; }
		# shellcheck disable=SC2329
		log_warn() { :; }
		# shellcheck disable=SC2329
		log_debug() { :; }
		# shellcheck disable=SC2329
		log_error() { :; }
		# shellcheck disable=SC2329
		increment_stat() { :; }
		# shellcheck disable=SC2329
		add_to_list() { :; }
		# shellcheck disable=SC2329
		docker_ls_remote() {
			echo "call" >>"$test_root/listing_calls"
			if [[ " $* " == *" --json "* ]]; then
				printf '%s' "$json_body" >"$4"
				: >"$3"
				return "$json_exit"
			fi
			printf '1.0.0\n' >"$4"
		}
		# shellcheck disable=SC2329
		generate_toml_from_json() {
			[ -s "$2" ] && [ "$(jq -r 'length' "$2")" -gt 0 ] && return 0
			# shellcheck disable=SC2034
			json_metadata_fallback_reason="empty JSON metadata array"
			return "$NEEDS_PLAIN_TEXT_FALLBACK"
		}
		# shellcheck disable=SC2329
		generate_toml_from_plain_text() { return 0; }

		# shellcheck disable=SC2034
		STATS_DIR="$test_root"
		eval "$MEASURE_FETCH_FUNCTION"
		eval "$FETCH_FUNCTION"
		fetch tool-under-test >/dev/null 2>&1

		printf '%s %s\n' \
			"$(wc -l <"$test_root/listing_calls" 2>/dev/null || echo 0)" \
			"$(cat "$test_root/results/tool-under-test.status")"
	)
}

test_successful_json_listing_skips_the_plain_text_listing() {
	FETCH_FUNCTION=$(sed -n '/^fetch() {/,/^}/p' scripts/update.sh)
	export FETCH_FUNCTION

	assert_equals "1 fetched" "$(run_fetch_with_stubbed_listings '[{"version":"1.0.0"}]')" \
		"A usable JSON listing costs exactly one upstream listing"
	local timings="$TEMP_DIR/fetch_listings/fetch_times"
	assert_equals "checkout json_listing json_toml" "$(cut -d' ' -f1 "$timings" | paste -sd ' ' -)" \
		"Each completed phase is timed once"
	assert_equals "" "$(grep -F tok "$timings" || true)" "Phase timings contain no token or token ID"
}
test_successful_json_listing_skips_the_plain_text_listing

test_unusable_json_listing_falls_back_to_the_plain_text_listing() {
	FETCH_FUNCTION=$(sed -n '/^fetch() {/,/^}/p' scripts/update.sh)
	export FETCH_FUNCTION

	assert_equals "2 fetched" "$(run_fetch_with_stubbed_listings '[]')" \
		"An unusable JSON listing still collects the plain-text listing"
	assert_equals "fallback_listing fallback_toml" "$(tail -2 "$TEMP_DIR/fetch_listings/fetch_times" | cut -d' ' -f1 | paste -sd ' ' -)" \
		"Fallback listing and TOML generation are timed separately"
}
test_unusable_json_listing_falls_back_to_the_plain_text_listing

# A tool whose metadata listing fails outright (e.g. --strict-metadata rejecting
# an incomplete upstream response) must still reach the plain-text fallback,
# which keeps stored metadata and refuses metadata-poor new versions. Failing
# the tool outright would leave its catalog stale — the bug this PR fixes.
test_failed_json_listing_still_falls_back() {
	FETCH_FUNCTION=$(sed -n '/^fetch() {/,/^}/p' scripts/update.sh)
	export FETCH_FUNCTION

	assert_equals "2 fetched" "$(run_fetch_with_stubbed_listings '' 1)" \
		"A failed JSON listing falls back instead of failing the tool"
}
test_failed_json_listing_still_falls_back

test_metadata_fallback_is_counted_once() {
	local increments
	increments=$(grep -c 'increment_stat "total_json_metadata_fallbacks"' scripts/update.sh)

	assert_equals "1" "$increments" \
		"A tool taking the metadata fallback is counted once per run"
}
test_metadata_fallback_is_counted_once

# A recognized rate limit is always consumed: the retry records the tool's
# final status, so reporting the retry's exit status would tell the caller the
# rate limit went unhandled. The caller would then carry on with the token this
# function just retired and overwrite the status the retry recorded.
run_handle_rate_limit_failure() {
	local retry_exit="$1"
	local test_root="$TEMP_DIR/rate_limit"

	rm -rf "$test_root"
	mkdir -p "$test_root/results"

	(
		set +e
		RESULTS_DIR="$test_root/results"
		# Read by the eval'd function below, not by this one.
		# shellcheck disable=SC2034
		FETCH_MAX_ATTEMPTS=3
		# shellcheck disable=SC2329
		log_warn() { :; }
		# shellcheck disable=SC2329
		log_error() { :; }
		# shellcheck disable=SC2329
		mark_token_rate_limited() { :; }
		# shellcheck disable=SC2329
		sleep() { :; }
		# shellcheck disable=SC2329
		fetch() {
			echo "failed" >"$RESULTS_DIR/$1.status"
			return "$retry_exit"
		}

		local stderr_file="$test_root/stderr"
		echo "HTTP 403 Forbidden" >"$stderr_file"

		eval "$RATE_LIMIT_FUNCTION"
		handle_rate_limit_failure tool-under-test 1 tok-id "$stderr_file"
		echo "$?"
	)
}

test_consumed_rate_limit_reports_success() {
	RATE_LIMIT_FUNCTION=$(sed -n '/^handle_rate_limit_failure() {/,/^}/p' scripts/update.sh)
	export RATE_LIMIT_FUNCTION

	assert_equals "0" "$(run_handle_rate_limit_failure 0)" \
		"A consumed rate limit reports success when the retry succeeds"
	assert_equals "0" "$(run_handle_rate_limit_failure 1)" \
		"A consumed rate limit reports success even when the retry fails"
}
test_consumed_rate_limit_reports_success

test_unrecognized_failure_is_not_consumed() {
	RATE_LIMIT_FUNCTION=$(sed -n '/^handle_rate_limit_failure() {/,/^}/p' scripts/update.sh)
	export RATE_LIMIT_FUNCTION

	local test_root="$TEMP_DIR/rate_limit_other"
	rm -rf "$test_root"
	mkdir -p "$test_root/results"
	local result
	result=$(
		set +e
		RESULTS_DIR="$test_root/results"
		echo "500 Internal Server Error" >"$test_root/stderr"
		eval "$RATE_LIMIT_FUNCTION"
		handle_rate_limit_failure tool-under-test 1 tok-id "$test_root/stderr"
		echo "$?"
	)

	assert_equals "1" "$result" \
		"A non-rate-limit failure is left for the caller to handle"
}
test_unrecognized_failure_is_not_consumed

# Workers run `fetch` in a fresh `bash -c`, so every function it reaches has to
# be in the `export -f` list. A name in that list that is no longer a function
# is worse than a missing one: `export -f` fails, and under `set -e` that kills
# the whole updater before a single tool is fetched.
update_sh_defined_functions() {
	grep -oE '^[a-z_]+\(\) \{' scripts/update.sh | sed 's/() {$//' | sort -u
}

update_sh_exported_functions() {
	grep -E '^\s*export -f ' scripts/update.sh | sed -E 's/^\s*export -f //' | tr ' ' '\n' | sed '/^$/d' | sort -u
}

# Body of $1 with comments and the `local` declarations stripped, so a function
# name that only appears in prose is not mistaken for a call.
update_sh_function_body() {
	sed -n "/^$1() {/,/^}/p" scripts/update.sh | sed -E 's/(^|[[:space:]])#.*$//'
}

test_exported_functions_all_exist() {
	local missing=""
	local fn
	while IFS= read -r fn; do
		if ! grep -qx "$fn" < <(update_sh_defined_functions); then
			missing="$missing $fn"
		fi
	done < <(update_sh_exported_functions)

	assert_equals "" "$missing" "Every exported function name is a defined function"
}
test_exported_functions_all_exist

test_worker_reachable_functions_are_exported() {
	local defined exported
	defined=$(update_sh_defined_functions)
	exported=$(update_sh_exported_functions)

	# Breadth-first walk of the call graph from the worker entry point.
	local seen="run_fetch"
	local queue="run_fetch"
	local current body callee
	while [ -n "$queue" ]; do
		current=$(printf '%s\n' "$queue" | head -1)
		queue=$(printf '%s\n' "$queue" | tail -n +2)
		body=$(update_sh_function_body "$current")
		while IFS= read -r callee; do
			[ -n "$callee" ] || continue
			grep -qx "$callee" <<<"$seen" && continue
			grep -qE "(^|[^[:alnum:]_\"])$callee([[:space:]]|$)" <<<"$body" || continue
			seen="$seen"$'\n'"$callee"
			queue="$queue"$'\n'"$callee"
		done < <(printf '%s\n' "$defined")
	done

	local unexported=""
	while IFS= read -r callee; do
		[ -n "$callee" ] || continue
		grep -qx "$callee" <<<"$exported" || unexported="$unexported $callee"
	done < <(printf '%s\n' "$seen" | sort -u)

	assert_equals "" "$unexported" "Every function a worker can reach is exported"
}
test_worker_reachable_functions_are_exported

test_slow_tools_get_longer_fetch_timeout() {
	eval "$(update_sh_function_body fetch_timeout)"
	# The caller's environment may set the overrides; the defaults are checked without them.
	# Read by the `fetch_timeout` body eval'd in above, not by this function.
	# shellcheck disable=SC2034
	local FETCH_TIMEOUT="" SLOW_FETCH_TIMEOUT=""
	assert_equals "60" "$(fetch_timeout ripgrep)" "ordinary tools keep the 60s timeout"
	assert_equals "300" "$(fetch_timeout codex)" "codex gets the long timeout"
	assert_equals "300" "$(fetch_timeout llama.cpp)" "llama.cpp gets the long timeout"
	# shellcheck disable=SC2034
	FETCH_TIMEOUT=90
	# shellcheck disable=SC2034
	SLOW_FETCH_TIMEOUT=600
	assert_equals "90" "$(fetch_timeout ripgrep)" "FETCH_TIMEOUT overrides the default"
	assert_equals "600" "$(fetch_timeout codex)" "SLOW_FETCH_TIMEOUT overrides the slow default"
}
test_slow_tools_get_longer_fetch_timeout

test_fallback_constant_is_exported() {
	assert_contains "$(grep -E '^\s*export NEEDS_PLAIN_TEXT_FALLBACK' scripts/update.sh)" \
		"export NEEDS_PLAIN_TEXT_FALLBACK" \
		"The fallback status constant reaches workers"
}
test_fallback_constant_is_exported

echo ""

# ============================================
# Test: Statistics helpers (isolated)
# ============================================
echo "--- Statistics Helper Tests ---"

# Test atomic increment via byte append (matches update.sh's increment_stat).
# Appending a single byte is atomic on POSIX, letting parallel workers share
# the same counter file without locks.
test_increment_stat_atomic() {
	local stats_dir="$TEMP_DIR/stats"
	mkdir -p "$stats_dir"
	: >"$stats_dir/counter"

	increment_test() {
		printf '.' >>"$stats_dir/counter"
	}

	increment_test
	increment_test
	increment_test

	local result
	result=$(wc -c <"$stats_dir/counter" | tr -d ' ')

	assert_equals "3" "$result" "increment_stat increments correctly"
}
test_increment_stat_atomic

# Stress the counter concurrently to confirm we don't lose increments.
test_increment_stat_parallel() {
	local stats_dir="$TEMP_DIR/stats_parallel"
	mkdir -p "$stats_dir"
	local counter_file="$stats_dir/counter"
	: >"$counter_file"

	for _ in $(seq 1 50); do
		(printf '.' >>"$counter_file") &
	done
	wait

	local result
	result=$(wc -c <"$counter_file" | tr -d ' ')

	assert_equals "50" "$result" "increment_stat loses no increments under concurrency"
}
test_increment_stat_parallel

# Test atomic append-style add_to_list (matches update.sh).
# Short-line appends fit within PIPE_BUF and are atomic on POSIX.
test_add_to_list() {
	local stats_dir="$TEMP_DIR/stats2"
	mkdir -p "$stats_dir"
	: >"$stats_dir/list"

	add_to_list_test() {
		echo "$1" >>"$stats_dir/list"
	}

	add_to_list_test "node"
	add_to_list_test "python"
	add_to_list_test "go"

	local result
	result=$(tr '\n' ' ' <"$stats_dir/list" | sed -E 's/ +$//')

	assert_equals "node python go" "$result" "add_to_list appends tools correctly"
}
test_add_to_list

echo ""

# ============================================
# Test: Registry refresh retries
# ============================================
echo "--- Registry Refresh Retry Tests ---"

# Stub functions are called by the production function loaded with eval.
# shellcheck disable=SC2329
run_registry_refresh() (
	local scenario="$1"
	local events="$TEMP_DIR/registry-refresh-events"
	: >"$events"
	eval "$(sed -n '/^update_version_host_fallbacks() (/,/^)/p' scripts/update.sh)"
	docker() { printf '%040d\n' 1; }
	git() {
		case " $* " in
		*" fetch "*)
			echo fetch >>"$events"
			[[ "$scenario" != "always-fail" ]] || return 1
			if [[ "$scenario" == "fetch" && $(grep -c '^fetch$' "$events") == 1 ]]; then
				return 1
			fi
			;;
		*" checkout "*)
			echo checkout >>"$events"
			if [[ "$scenario" == "checkout" && $(grep -c '^checkout$' "$events") == 1 ]]; then
				return 1
			fi
			;;
		esac
		return 0
	}
	node() { echo publish >>"$events"; }
	sleep() { echo "sleep $1" >>"$events"; }
	log_warn() { :; }
	log_error() { :; }
	if update_version_host_fallbacks; then
		echo success >>"$events"
	else
		echo failure >>"$events"
	fi
	paste -sd ' ' "$events"
)

assert_equals "fetch sleep 15 fetch checkout publish success" "$(run_registry_refresh fetch)" \
	"Registry refresh retries a failed fetch"
assert_equals "fetch checkout sleep 15 fetch checkout publish success" "$(run_registry_refresh checkout)" \
	"Registry refresh retries a failed lazy-blob checkout"
assert_equals "fetch sleep 15 fetch sleep 30 fetch failure" "$(run_registry_refresh always-fail)" \
	"Registry refresh stops publication after three attempts"

echo ""

# ============================================
# Summary
# ============================================
echo "=== Test Summary ==="
echo -e "Passed: ${GREEN}${PASSED}${NC}"
echo -e "Failed: ${RED}${FAILED}${NC}"
echo ""

if [ "$FAILED" -gt 0 ]; then
	echo -e "${RED}Some tests failed!${NC}"
	exit 1
else
	echo -e "${GREEN}All tests passed!${NC}"
	exit 0
fi
