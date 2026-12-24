/**
 * `value` if it is an http(s) URL, else null. For links whose target comes
 * from package registries and release metadata, where a `javascript:` URL
 * would run on this site.
 */
export function webUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:" ? value : null;
  } catch {
    return null;
  }
}
