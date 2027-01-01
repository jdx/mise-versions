// The unversioned tool-list URL does not identify the client's backend.
// Once a registry name has version bounds, the strict preferred-backend
// catalog is no longer safe to serve to every client that knows that name.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import semver from "semver";

export function updateVersionHostFallbacks(registryDir, previous) {
  if (
    !Array.isArray(previous) ||
    !previous.every((name) => typeof name === "string" && name.length > 0)
  ) {
    throw new Error("Invalid version-host fallback list");
  }
  const files = readdirSync(registryDir).filter((file) =>
    file.endsWith(".toml"),
  );
  if (!files.length) throw new Error("Empty mise registry");
  // Do not remove names when bounds disappear: clients with an older registry
  // may still be using a different backend. A backend-aware protocol can retire
  // this compatibility list in the future.
  const names = new Set(previous);
  for (const file of files) {
    const { backends, aliases = [] } = parse(
      readFileSync(join(registryDir, file), "utf8"),
    );
    const toolNames = [basename(file, ".toml"), ...aliases];
    const preferred = backends?.[0];
    // A cap on the preferred backend can be intentional (e.g. a renamed
    // project). Do not make legacy clients bypass that restriction.
    if (preferred?.max_version !== undefined) {
      for (const name of toolNames) names.delete(name);
      continue;
    }
    if (
      preferred?.min_version !== undefined &&
      backends
        .slice(1)
        .some(
          (backend) =>
            backend.min_version === undefined ||
            semver.lt(backend.min_version, preferred.min_version),
        )
    ) {
      for (const name of toolNames) names.add(name);
    }
  }
  return [...names].sort();
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [registryDir, output] = process.argv.slice(2);
  const previous = JSON.parse(readFileSync(output, "utf8"));
  const names = updateVersionHostFallbacks(registryDir, previous);
  writeFileSync(output, JSON.stringify(names, null, 2) + "\n");
}
