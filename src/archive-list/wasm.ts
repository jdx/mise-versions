// The JavaScript side of archive-list/wasm: mise's archive reader compiled to
// WebAssembly with a plain C ABI. Inputs are copied into memory from `alloc`;
// calls that return text leave it at `result_ptr()` and return its length.

import type { FailureKind } from "./shared.js";

/** Where a body of unknown length starts; it doubles as bytes arrive. */
const INITIAL_UNKNOWN_BYTES = 1024 * 1024;

interface Exports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  grow(ptr: number, len: number, newLen: number): number;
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
    const { ptr, len, cap } = await this.#readBody(body, size, max);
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
      this.#exports.dealloc(ptr, cap);
    }
  }

  /**
   * Reads `body` into one Wasm allocation as chunks arrive, so the artifact is
   * held once: of `size` bytes when the Content-Length is known; otherwise
   * grown as bytes arrive, up to `max`, so small downloads stay small. `len`
   * bytes of the `cap` allocated are used.
   */
  async #readBody(
    body: ReadableStream<Uint8Array>,
    size: number | null,
    max: number,
  ): Promise<{ ptr: number; len: number; cap: number }> {
    if (size !== null && size > max) {
      await body.cancel().catch(() => {});
      throw new ArtifactTooLarge();
    }
    const reader = body.getReader();
    let cap = Math.max(size ?? Math.min(max, INITIAL_UNKNOWN_BYTES), 1);
    let ptr = this.#exports.alloc(cap);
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
        if (end > cap) {
          const grown = Math.min(max, Math.max(cap * 2, end));
          ptr = this.#exports.grow(ptr, cap, grown);
          cap = grown;
        }
        new Uint8Array(this.#exports.memory.buffer, ptr + offset).set(value);
        offset = end;
      }
      if (size !== null && offset !== size) {
        throw new Error(`body ended after ${offset} of ${size} bytes`);
      }
    } catch (error) {
      this.#exports.dealloc(ptr, cap);
      await reader.cancel().catch(() => {});
      throw error;
    }
    return { ptr, len: offset, cap };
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
