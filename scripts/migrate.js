#!/usr/bin/env node

/**
 * Database Migration CLI
 *
 * Usage:
 *   node scripts/migrate.js run       - Run migrations
 *   node scripts/migrate.js status    - Check migration status
 *
 * Environment Variables:
 *   TOKEN_MANAGER_URL      - URL of the token manager API
 *   TOKEN_MANAGER_SECRET   - API secret for authentication
 */

import https from "https";
import http from "http";

async function makeRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const client = urlObj.protocol === "https:" ? https : http;

    const req = client.request(
      url,
      {
        method: options.method || "GET",
        headers: {
          "Content-Type": "application/json",
          ...options.headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(data);
            resolve({
              status: res.statusCode,
              data: parsed,
              headers: res.headers,
            });
          } catch (e) {
            resolve({ status: res.statusCode, data, headers: res.headers });
          }
        });
      },
    );

    req.on("error", reject);
    req.end();
  });
}

async function getMigrationStatus(baseUrl, secret) {
  const response = await makeRequest(`${baseUrl}/api/migrations`, {
    headers: {
      Authorization: `Bearer ${secret}`,
    },
  });

  if (response.status !== 200) {
    throw new Error(
      `Failed to get migration status: ${response.status} ${response.data}`,
    );
  }

  return response.data;
}

// Right after `wrangler deploy` the new Worker version can take a few seconds
// to reach every edge location, so the first call may hit the old version
// (404 for a route that only exists in the new one) or fail to connect.
//
// The migration runner has no lock and records a migration only after it
// finishes, so a retry must never overlap a request that may still be running.
// Only retry failures where the handler provably did not start: statuses an
// edge or router returns before the Worker runs, and errors raised while
// connecting. Ambiguous failures (500, 502, 504, 52x, a reset mid-request)
// fail the step so a person can check `migrate.js status` first.
const RETRY_STATUSES = new Set([404, 408, 425, 429, 503]);
const isRetryableStatus = (status) => RETRY_STATUSES.has(status);
const CONNECT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

// Node's dual-stack connect (autoSelectFamily) reports a failed attempt on
// several addresses as an AggregateError, whose own `code` may be missing or
// belong to just one address. Retry only if every underlying error is a
// connect-phase error.
function isConnectError(error) {
  if (Array.isArray(error?.errors) && error.errors.length > 0) {
    return error.errors.every(isConnectError);
  }
  // ETIMEDOUT is also raised for `read`/`write` on an established connection,
  // after the request may have been received; only a connect timeout is safe.
  if (error?.code === "ETIMEDOUT") return error.syscall === "connect";
  return CONNECT_ERROR_CODES.has(error?.code);
}

const MAX_TIMER_MS = 2 ** 31 - 1;

function readRetrySettings() {
  const read = (name, fallback, valid, rule) => {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!valid(value)) {
      throw new Error(`Invalid ${name}=${JSON.stringify(raw)}: ${rule}`);
    }
    return value;
  };
  const maxAttempts = read(
    "MIGRATE_MAX_ATTEMPTS",
    6,
    (n) => Number.isInteger(n) && n >= 1,
    "must be a positive integer",
  );
  const delayMs = read(
    "MIGRATE_RETRY_DELAY_MS",
    5000,
    (n) => Number.isFinite(n) && n >= 0,
    "must be a non-negative number",
  );
  if (delayMs * maxAttempts > MAX_TIMER_MS) {
    throw new Error(
      "MIGRATE_RETRY_DELAY_MS * MIGRATE_MAX_ATTEMPTS is too large for a timer",
    );
  }
  return { maxAttempts, delayMs };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runMigrations(baseUrl, secret) {
  const { maxAttempts: MAX_ATTEMPTS, delayMs: RETRY_DELAY_MS } =
    readRetrySettings();
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let retryable = true;
    try {
      const response = await makeRequest(`${baseUrl}/api/admin/migrate`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
        },
      });

      if (response.status === 200) {
        return response.data;
      }

      retryable = isRetryableStatus(response.status);
      const body =
        typeof response.data === "string"
          ? response.data
          : JSON.stringify(response.data);
      lastError = new Error(
        `Failed to run migrations: ${response.status} ${body}`,
      );
    } catch (error) {
      // Only connect-phase errors are safe to retry; see above.
      retryable = isConnectError(error);
      lastError = error;
    }

    if (!retryable || attempt === MAX_ATTEMPTS) break;

    const delay = RETRY_DELAY_MS * attempt;
    console.log(
      `⏳ ${lastError.message} (attempt ${attempt}/${MAX_ATTEMPTS}); retrying in ${delay / 1000}s...`,
    );
    await sleep(delay);
  }
  throw lastError;
}

async function main() {
  const baseUrl = process.env.TOKEN_MANAGER_URL;
  const secret = process.env.TOKEN_MANAGER_SECRET;
  const action = process.argv[2] || "status";

  if (!baseUrl || !secret) {
    console.error(
      "❌ Missing required environment variables: TOKEN_MANAGER_URL, TOKEN_MANAGER_SECRET",
    );
    process.exit(1);
  }

  try {
    if (action === "run") {
      console.log("🚚 Running migrations...");

      const result = await runMigrations(baseUrl, secret);
      console.log(`✅ ${result.message || "Migrations completed"}`);
    } else if (action === "status") {
      console.log("📊 Checking migration status...");

      const status = await getMigrationStatus(baseUrl, secret);

      console.log("\n📈 Migration Status:");
      console.log(`   Total migrations: ${status.total}`);
      console.log(`   Applied: ${status.applied}`);
      console.log(`   Pending: ${status.pending}`);

      if (status.appliedMigrations.length > 0) {
        console.log("\n✅ Applied Migrations:");
        status.appliedMigrations.forEach((migration) => {
          console.log(
            `   ${migration.id}: ${migration.name} (${migration.applied_at})`,
          );
        });
      }

      if (status.pending > 0) {
        console.log(
          "\n⏳ Pending migrations will be applied automatically on next server start",
        );
        console.log(
          "   Or restart the Worker to trigger migrations immediately",
        );
      } else {
        console.log("\n✅ All migrations are up to date!");
      }
    } else {
      console.error("❌ Unknown action. Available actions: run, status");
      process.exit(1);
    }
  } catch (error) {
    console.error("❌ Error:", error.message);
    process.exit(1);
  }
}

// ES module equivalent of require.main === module
if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
