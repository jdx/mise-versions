#!/bin/bash

# GitHub Token Manager Deployment Script
# This script helps you deploy the GitHub Token Manager to Cloudflare Workers

set -e

echo "🚀 GitHub Token Manager Deployment Script"
echo "=========================================="

# Install dependencies
echo "📦 Installing dependencies..."
aube ci

# Check if user is logged in to Cloudflare. `cf auth whoami` exits 0 even when
# nobody is, so read its answer.
if ! aube --dir web exec cf auth whoami --json | jq -e .authenticated >/dev/null; then
	echo "🔐 Please log in to Cloudflare first:"
	echo "   aube --dir web exec cf auth login"
	exit 1
fi

echo "✅ You're logged in to Cloudflare"

# Function to prompt for secret
prompt_for_secret() {
	local secret_name=$1
	local description=$2

	echo ""
	echo "🔑 Setting up $secret_name"
	echo "   Description: $description"

	if aube --dir web exec cf workers secrets list --worker mise-versions | grep -q "\"$secret_name\""; then
		echo "   ✅ $secret_name already exists"
	else
		echo "   Please enter the value:"
		aube --dir web exec cf workers secrets update "$secret_name" --worker mise-versions --type secret_text
	fi
}

echo ""
echo "🔐 Setting up secrets..."
echo "You'll need the following information from your GitHub App:"

prompt_for_secret "GITHUB_APP_ID" "Your GitHub App ID (numeric)"
prompt_for_secret "GITHUB_PRIVATE_KEY" "Your GitHub App private key (PEM format, including -----BEGIN/END----- lines)"
prompt_for_secret "GITHUB_CLIENT_ID" "Your GitHub App client ID"
prompt_for_secret "GITHUB_CLIENT_SECRET" "Your GitHub App client secret"
prompt_for_secret "GITHUB_WEBHOOK_SECRET" "Your GitHub App webhook secret"
prompt_for_secret "API_SECRET" "A secure random string for API authentication (generate one with: openssl rand -hex 32)"
prompt_for_secret "TOKEN_POOL_SECRET" "Independent random string for token checkout"
prompt_for_secret "IP_HASH_SECRET" "Independent stable random string for analytics"
prompt_for_secret "SESSION_SECRET" "A different random string for signing session cookies (generate one with: openssl rand -hex 32)"

echo ""
echo "🏗️  Deploying to Cloudflare Workers..."
mise run deploy

# A custom domain in web/cloudflare.config.ts.
WORKER_URL=https://mise-versions.jdx.dev

echo ""
echo "🎉 Deployment successful!"
echo "📍 Worker URL: $WORKER_URL"
echo ""
echo "✅ Database will auto-initialize on first request"

echo ""
echo "📝 Next steps:"
echo "1. Update your GitHub App settings:"
echo "   - Webhook URL: $WORKER_URL/webhooks/github"
echo "   - Homepage URL: $WORKER_URL"
echo ""
echo "2. Install your GitHub App on the repositories you want to manage"
echo ""
echo "3. Add these secrets to the main-only production environment in GitHub Actions:"
echo "   - TOKEN_POOL_SECRET and IP_HASH_SECRET: match the respective Worker secrets"
echo "   - TOKEN_MANAGER_SECRET: (the API_SECRET you set above)"
echo ""
echo "4. Test the deployment:"
echo "   curl $WORKER_URL/health"
echo ""
echo "📖 See README.md for usage instructions and examples."

echo ""
echo "🎯 Deployment complete! Happy coding!"
