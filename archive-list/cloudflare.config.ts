import { bindings, defineConfig, triggers } from "cf/config";

// The archive-list queue consumer (src/archive-list/worker.ts): downloads
// the artifacts the main Worker queues and lists them with mise's archive
// reader as WebAssembly. A Worker of its own, so its CPU limit and the Wasm
// module stay out of the main site.
//
// Build the module first (archive-list/build.sh), then:
//   aube --dir archive-list exec cf deploy
// CI publishes versions only. Use the full deploy above for queue changes.
export default defineConfig(({ mode }) => ({
  worker: {
    name: "mise-archive-list",
    entrypoint: "../src/archive-list/worker.ts",
    compatibilityDate: "2025-04-18",
    workersDev: false,
    // Off on the live Worker too; cf turns them on by default.
    previewUrls: false,
    // Reading a 256 MB artifact (sha256, decompression, hashing every entry)
    // takes seconds of CPU; the default 30 s leaves too little room for xz.
    limits: { cpuMs: 300000 },
    observability: { enabled: true },
    // CI builds with `--mode version`, which leaves the queue out: only an
    // operator running a full deploy should change queue subscriptions.
    triggers:
      mode === "version"
        ? []
        : [
            triggers.queue({
              name: "mise-archive-list",
              // One artifact per invocation, so each gets the whole memory
              // limit.
              maxBatchSize: 1,
              maxRetries: 3,
              maxConcurrency: 5,
            }),
          ],
    env: {
      // Its own bucket: R2 bindings reach a whole bucket, and this Worker,
      // which reads untrusted archives, needs nothing outside archive lists.
      ARCHIVE_LIST_BUCKET: bindings.r2({ name: "mise-archive-lists" }),
    },
  },
}));
