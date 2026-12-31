import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";

// Writes step outputs to the file that GITHUB_OUTPUT names. The random end
// marker keeps text from other places from adding outputs of its own.
export function writeOutputs(file, outputs) {
  const end = `end-${randomUUID()}`;
  appendFileSync(
    file,
    Object.entries(outputs)
      .map(([name, value]) => `${name}<<${end}\n${value}\n${end}\n`)
      .join(""),
  );
}
