// The JavaScript side of archive-list/wasm: mise's archive reader compiled to
// WebAssembly with a plain C ABI. Small inputs are copied into memory from
// `alloc`; an artifact goes into pages added to the end of memory;
// calls that return text leave it at `result_ptr()` and return its length.

import type { FailureKind } from "./shared.js";

/** The size of a WebAssembly memory page. */
const WASM_PAGE = 64 * 1024;

/** How much memory a body of unknown length takes at a time. */
const GROW_STEP = 1024 * 1024;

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
   * Content-Length when known; at most `max` bytes are read. The body's
   * memory is never given back, so this is called once per reader.
   */
  async list(
    body: ReadableStream<Uint8Array>,
    size: number | null,
    max: number,
    format: string,
    sha256: string,
  ): Promise<ListResult> {
    const { ptr, len } = await this.#readBody(body, size, max);
    return this.#withText(format, (formatPtr, formatLen) =>
      this.#withText(sha256, (shaPtr, shaLen) =>
        JSON.parse(
          this.#result(
            this.#exports.list(formatPtr, formatLen, ptr, len, shaPtr, shaLen),
          ),
        ),
      ),
    );
  }

  /**
   * Reads `body` into pages added to the end of Wasm memory as its chunks
   * arrive, so the artifact is held once and never copied, whether or not
   * its length is known. Growing through the allocator would copy the bytes
   * read so far each time and keep the old buffers. The allocator only uses
   * pages it adds itself, and nothing runs in the module while the body is
   * read, so these pages are one region it never hands out. They stay the
   * body's for the life of the instance.
   */
  async #readBody(
    body: ReadableStream<Uint8Array>,
    size: number | null,
    max: number,
  ): Promise<{ ptr: number; len: number }> {
    if (size !== null && size > max) {
      await body.cancel().catch(() => {});
      throw new ArtifactTooLarge();
    }
    const { memory } = this.#exports;
    const ptr = memory.buffer.byteLength;
    const reserve = (bytes: number) => {
      const missing = ptr + bytes - memory.buffer.byteLength;
      if (missing > 0) memory.grow(Math.ceil(missing / WASM_PAGE));
    };
    const reader = body.getReader();
    let offset = 0;
    try {
      if (size !== null) reserve(size);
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
        // Without a length, take 1 MiB more at a time, never past `max`.
        if (size === null && ptr + end > memory.buffer.byteLength) {
          reserve(Math.min(max, end + GROW_STEP));
        }
        new Uint8Array(memory.buffer, ptr + offset).set(value);
        offset = end;
      }
      if (size !== null && offset !== size) {
        throw new Error(`body ended after ${offset} of ${size} bytes`);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    }
    return { ptr, len: offset };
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
