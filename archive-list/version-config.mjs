// Only an operator running a full deploy should change queue subscriptions.
// Wrangler also looks up declared consumers before a version-only upload.
// Keep the generated config alongside the original so relative paths resolve.
import { experimental_readRawConfig } from "wrangler";
import { writeFileSync } from "node:fs";

const { rawConfig } = experimental_readRawConfig({
  config: "wrangler.archive-list.jsonc",
});
if (rawConfig.name !== "mise-archive-list")
  throw new Error("Unexpected Worker");
delete rawConfig.queues.consumers;
writeFileSync("wrangler.archive-version.json", JSON.stringify(rawConfig));
