import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
import preact from "@astrojs/preact";

export default defineConfig({
  output: "server",
  // The site uses neither sessions nor Astro's image pipeline. Turning both off
  // keeps the adapter from adding SESSION (KV) and IMAGES bindings that
  // `cf deploy` would provision, and that web/cloudflare.config.ts does not list.
  session: false,
  adapter: cloudflare({ imageService: "passthrough" }),
  integrations: [preact({ compat: true })],
  vite: {
    ssr: {
      external: ["node:async_hooks"],
    },
  },
});
