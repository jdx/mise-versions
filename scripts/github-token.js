#!/usr/bin/env node

// get-token uses TOKEN_POOL_SECRET. Reporting and stats require the admin key.
import https from "https";
import http from "http";
import { hasBudget, hasEmergencyBudget } from "../src/token-budget.ts";

async function makeRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const client = urlObj.protocol === "https:" ? https : http;

    const req = client.request(
      url,
      {
        method: options.method || "GET",
        signal: options.signal,
        headers: {
          "Content-Type": "application/json",
          ...options.headers,
        },
      },
      (res) => {
        res.on("error", reject);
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

    if (options.body) {
      req.write(options.body);
    }

    req.end();
  });
}

async function markRateLimited(baseUrl, secret, tokenId, resetTime) {
  const rateLimitUrl = `${baseUrl}/api/token/rate-limit`;

  const reset_at = resetTime
    ? new Date(resetTime).toISOString() // resetTime is in YYYY-MM-DD HH:MM:SS +timezone format
    : new Date(Date.now() + 10 * 60 * 1000).toISOString(); // Default to 10 minutes from now

  const payload = JSON.stringify({
    token_id: tokenId,
    reset_at: reset_at,
  });

  return makeRequest(rateLimitUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Length": Buffer.byteLength(payload),
    },
    body: payload,
  });
}

// Only controlled diagnostics may reach worker logs.
export class CheckoutError extends Error {}

export async function checkoutToken(baseUrl, secret, signal) {
  if (!baseUrl || !secret)
    throw new CheckoutError("Missing token checkout configuration");
  const response = await makeRequest(`${baseUrl}/api/token`, {
    signal,
    headers: {
      Authorization: `Bearer ${secret}`,
    },
  });

  if (response.status !== 200) {
    throw new CheckoutError(`Failed to fetch token: ${response.status}`);
  }

  // /api/token already checked GitHub live. Reject missing or insufficient
  // quota rather than sending a second /rate_limit request per listing.
  const { token, installation_id, token_id, rate_limit_remaining, emergency } =
    response.data ?? {};
  const id = token_id ?? installation_id;
  const withinBudget = emergency === true ? hasEmergencyBudget : hasBudget;
  if (
    typeof token !== "string" ||
    !token ||
    /\s/.test(token) ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    !Number.isSafeInteger(rate_limit_remaining) ||
    !withinBudget(rate_limit_remaining)
  ) {
    throw new CheckoutError("Invalid token checkout or insufficient quota");
  }

  // Set GitHub Actions outputs
  if (process.env.GITHUB_ACTIONS === "true") {
    // Mask the token in logs
    console.error(`::add-mask::${token}`);
  }

  // Return token and token_id
  return `${token} ${id}`;
}

async function main() {
  const baseUrl = process.env.TOKEN_MANAGER_URL;
  const action = process.argv[2] || "get-token";
  const key =
    action === "get-token" ? "TOKEN_POOL_SECRET" : "TOKEN_MANAGER_SECRET";
  const secret = process.env[key];

  if (!baseUrl || !secret) {
    console.error(
      `❌ Missing required environment variables: TOKEN_MANAGER_URL, ${key}`,
    );
    process.exit(1);
  }

  try {
    if (action === "get-token") {
      console.log(await checkoutToken(baseUrl, secret));
    } else if (action === "mark-rate-limited") {
      const tokenId = process.argv[3];
      const resetTime = process.argv[4]; // Optional reset time (e.g. 2025-07-28 04:18:45 +10:00)

      if (!tokenId) {
        console.error(
          "❌ Usage: node github-token.js mark-rate-limited <token_id> [reset_time]",
        );
        process.exit(1);
      }

      const response = await markRateLimited(
        baseUrl,
        secret,
        parseInt(tokenId),
        resetTime,
      );

      if (response.status !== 200) {
        console.error(
          `❌ Failed to mark token ${tokenId} as rate-limited: ${response.status}`,
        );
        process.exit(1);
      }
    } else if (action === "stats") {
      console.error("📊 Fetching token statistics...");

      const response = await makeRequest(`${baseUrl}/api/stats`, {
        headers: {
          Authorization: `Bearer ${secret}`,
        },
      });

      if (response.status !== 200) {
        console.error(
          `❌ Failed to fetch stats: ${response.status} ${response.data}`,
        );
        process.exit(1);
      }

      console.error("📈 Token Statistics:");
      console.error(`   Active tokens: ${response.data.active}`);
      console.error(`   Total tokens: ${response.data.total}`);
    } else {
      console.error(
        "❌ Unknown action. Available actions: get-token, mark-rate-limited, stats",
      );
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

export { makeRequest, markRateLimited };
