// The JavaScript side of archive-list/wasm: mise's archive reader compiled to
// WebAssembly with a plain C ABI. Inputs are copied into memory from `alloc`;
// an artifact is fed to the reader chunk by chunk as it downloads, and never
// held whole; calls that return text leave it at `result_ptr()` and return
// its length.

import type { FailureKind } from "./shared.js";

/** The most of a body chunk copied into Wasm memory at once. */
const FEED_CHUNK = 1024 * 1024;

interface Exports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  result_ptr(): number;
  start(
    format: number,
    formatLen: number,
    sha256: number,
    sha256Len: number,
    size: number,
  ): void;
  feed(data: number, len: number): void;
  finish(): number;
  hosts(yaml: number, yamlLen: number): number;
  allowed(url: number, urlLen: number, hosts: number, hostsLen: number): number;
}

/** The result of listing an artifact. `list` is the JSON mise reads. */
export type ListResult =
  | { ok: unknown }
  | { error: { kind: FailureKind; message: string } };

/** The artifact grew past the size it was allowed. */
export class ArtifactTooLarge extends Error {}

/**
 * One instance of the reader. Make one per artifact: Wasm memory only grows,
 * so an instance keeps the most memory one artifact took (its decoders'
 * state, and a zip, which is read whole).
 */
export class ArchiveReader {
  readonly #exports: Exports;

  constructor(module: WebAssembly.Module) {
    const instance = new WebAssembly.Instance(module, {});
    this.#exports = instance.exports as unknown as Exports;
  }

  /** `bytes` copied into fresh memory: its pointer. */
  #copyIn(bytes: Uint8Array): number {
    const ptr = this.#exports.alloc(bytes.length);
    new Uint8Array(this.#exports.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }

  #withText<T>(text: string, use: (ptr: number, len: number) => T): T {
    const bytes = new TextEncoder().encode(text);
    const ptr = this.#copyIn(bytes);
    try {
      return use(ptr, bytes.length);
    } finally {
      this.#exports.dealloc(ptr, bytes.length);
    }
  }

  #result(len: number): string {
    const ptr = this.#exports.result_ptr();
    // Copy out: the view is of memory the next call may reuse or grow.
    return new TextDecoder().decode(
      new Uint8Array(this.#exports.memory.buffer, ptr, len).slice(),
    );
  }

  /**
   * Lists `body` as `format` as it arrives, checking that its sha256 is
   * `sha256`: each chunk is hashed and decoded as it comes, so only the
   * decoders' state is held (and a zip, which is read whole). `size` is the
   * Content-Length when known; at most `max` bytes are read. A body that
   * fails to read as `format` is read to its end anyway, since a checksum
   * mismatch is reported first. Called once per reader.
   */
  async list(
    body: ReadableStream<Uint8Array>,
    size: number | null,
    max: number,
    format: string,
    sha256: string,
  ): Promise<ListResult> {
    if (size !== null && size > max) {
      await body.cancel().catch(() => {});
      throw new ArtifactTooLarge();
    }
    const exports = this.#exports;
    this.#withText(format, (formatPtr, formatLen) =>
      this.#withText(sha256, (shaPtr, shaLen) =>
        exports.start(formatPtr, formatLen, shaPtr, shaLen, size ?? -1),
      ),
    );
    // One buffer for every chunk, so feeding allocates nothing.
    const buffer = exports.alloc(FEED_CHUNK);
    const reader = body.getReader();
    let offset = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const end = offset + value.length;
        if (end > (size ?? max)) {
          // Past a declared length the response is broken, not too large.
          throw size === null
            ? new ArtifactTooLarge()
            : new Error(`body is longer than its Content-Length of ${size}`);
        }
        for (let at = 0; at < value.length; at += FEED_CHUNK) {
          const piece = value.subarray(at, at + FEED_CHUNK);
          // A fresh view each time: memory may have grown, detaching the
          // last one.
          new Uint8Array(exports.memory.buffer, buffer, piece.length).set(
            piece,
          );
          exports.feed(buffer, piece.length);
        }
        offset = end;
      }
      if (size !== null && offset !== size) {
        throw new Error(`body ended after ${offset} of ${size} bytes`);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      exports.dealloc(buffer, FEED_CHUNK);
    }
    return JSON.parse(this.#result(exports.finish()));
  }

  /** The bytes of Wasm memory this reader's instance holds. */
  get memoryBytes(): number {
    return this.#exports.memory.buffer.byteLength;
  }

  /** The download hosts of an aqua `registry.yml`, as mise reads them. */
  hosts(registryYaml: string): string[] {
    return this.#withText(registryYaml, (ptr, len) =>
      JSON.parse(this.#result(this.#exports.hosts(ptr, len))),
    );
  }

  /** mise's own answer to whether it would ask about `url`. */
  allowed(url: string, hosts: readonly string[]): boolean {
    return this.#withText(url, (urlPtr, urlLen) =>
      this.#withText(
        JSON.stringify(hosts),
        (hostsPtr, hostsLen) =>
          this.#exports.allowed(urlPtr, urlLen, hostsPtr, hostsLen) === 1,
      ),
    );
  }
}
