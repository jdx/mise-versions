// The JavaScript side of archive-list/wasm: mise's archive reader compiled to
// WebAssembly with a plain C ABI. Inputs are copied into memory from `alloc`;
// calls that return text leave it at `result_ptr()` and return its length.

import type { FailureKind } from "./shared.js";

interface Exports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  result_ptr(): number;
  list(
    format: number,
    formatLen: number,
    data: number,
    dataLen: number,
    sha256: number,
    sha256Len: number,
  ): number;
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
 * so an instance keeps the memory of the largest artifact it has read.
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
   * Reads `body` straight into Wasm memory, so the artifact is held once, and
   * lists it as `format` after checking its sha256. `size` is the
   * Content-Length when known; at most `max` bytes are read.
   */
  async list(
    body: ReadableStream<Uint8Array>,
    size: number | null,
    max: number,
    format: string,
    sha256: string,
  ): Promise<ListResult> {
    const { ptr, len } = await this.#readBody(body, size, max);
    try {
      return this.#withText(format, (formatPtr, formatLen) =>
        this.#withText(sha256, (shaPtr, shaLen) =>
          JSON.parse(
            this.#result(
              this.#exports.list(
                formatPtr,
                formatLen,
                ptr,
                len,
                shaPtr,
                shaLen,
              ),
            ),
          ),
        ),
      );
    } finally {
      this.#exports.dealloc(ptr, Math.max(len, 1));
    }
  }

  async #readBody(
    body: ReadableStream<Uint8Array>,
    size: number | null,
    max: number,
  ): Promise<{ ptr: number; len: number }> {
    if (size !== null && size > max) {
      await body.cancel().catch(() => {});
      throw new ArtifactTooLarge();
    }
    const reader = body.getReader();
    if (size !== null) {
      // The usual case: the size is known, so read into memory sized for it.
      const ptr = this.#exports.alloc(Math.max(size, 1));
      let offset = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (offset + value.length > size) throw new ArtifactTooLarge();
          new Uint8Array(this.#exports.memory.buffer, ptr + offset).set(value);
          offset += value.length;
        }
      } catch (error) {
        this.#exports.dealloc(ptr, Math.max(size, 1));
        await reader.cancel().catch(() => {});
        throw error;
      }
      if (offset !== size) {
        this.#exports.dealloc(ptr, Math.max(size, 1));
        throw new Error(`body ended after ${offset} of ${size} bytes`);
      }
      return { ptr, len: size };
    }
    // No Content-Length: collect up to `max`, then copy in chunk by chunk,
    // letting go of each chunk once it is copied.
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel().catch(() => {});
        throw new ArtifactTooLarge();
      }
      chunks.push(value);
    }
    const ptr = this.#exports.alloc(Math.max(total, 1));
    let offset = 0;
    while (chunks.length > 0) {
      const chunk = chunks.shift()!;
      new Uint8Array(this.#exports.memory.buffer, ptr + offset).set(chunk);
      offset += chunk.length;
    }
    return { ptr, len: total };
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
