// The archive-list queue consumer: a Worker of its own
// (archive-list/cloudflare.config.ts), so its long CPU limit and the Wasm module
// stay out of the main site. consumer.ts does the work.

import wasmModule from "./mise_archive_list.wasm";
import {
  type ArchiveListConsumerEnv,
  type ConsumerDeps,
  processJob,
} from "./consumer.js";

export default {
  async queue(batch, env): Promise<void> {
    const deps: ConsumerDeps = {
      fetch: (input, init) => fetch(input, init),
      module: wasmModule,
      now: () => Date.now(),
    };
    for (const message of batch.messages) {
      const outcome = await processJob(
        message.body,
        message.attempts,
        env,
        deps,
      );
      console.info("archive_list_job", { outcome, attempt: message.attempts });
      if (outcome === "retry") message.retry({ delaySeconds: 60 });
      else message.ack();
    }
  },
} satisfies ExportedHandler<ArchiveListConsumerEnv, unknown>;
