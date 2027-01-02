// SVG path for a small trend line. A null value (a day with incomplete data)
// breaks the line instead of dropping it to zero, and a day between two of them
// is drawn as a dot.
export function sparklinePath(
  data: Array<number | null>,
  width: number,
  height: number,
  padding = 2,
): string {
  const max = Math.max(...data.map((value) => value ?? 0), 1);
  let drawing = false;
  const commands: string[] = [];
  data.forEach((value, i) => {
    if (value === null) {
      drawing = false;
      return;
    }
    const x =
      padding + (i / Math.max(data.length - 1, 1)) * (width - padding * 2);
    const y = height - padding - (value / max) * (height - padding * 2);
    commands.push(`${drawing ? "L" : "M"} ${x} ${y}`);
    if (!drawing && (data[i + 1] ?? null) === null) commands.push("h 1");
    drawing = true;
  });
  return commands.join(" ");
}
