export type Line = { kind: "same" | "added" | "removed"; text: string } | { kind: "gap"; text: string };

const CONTEXT = 3;

/** A line diff. Long unchanged stretches collapse to a gap. */
export function diffLines(before: string, after: string): Line[] {
  const a = before ? before.replace(/\n$/, "").split("\n") : [];
  const b = after ? after.replace(/\n$/, "").split("\n") : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  const left = a.slice(start, a.length - end);
  const right = b.slice(start, b.length - end);

  const middle: Line[] = [];
  if (left.length * right.length > 4_000_000) {
    middle.push(...left.map((text) => ({ kind: "removed" as const, text })));
    middle.push(...right.map((text) => ({ kind: "added" as const, text })));
  } else {
    // Longest common subsequence, filled from the end.
    const width = right.length + 1;
    const common = new Uint32Array((left.length + 1) * width);
    for (let i = left.length - 1; i >= 0; i--) {
      for (let j = right.length - 1; j >= 0; j--) {
        common[i * width + j] =
          left[i] === right[j]
            ? common[(i + 1) * width + j + 1]! + 1
            : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < left.length || j < right.length) {
      if (i < left.length && j < right.length && left[i] === right[j]) {
        middle.push({ kind: "same", text: left[i++]! });
        j++;
      } else if (j >= right.length || (i < left.length && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) {
        middle.push({ kind: "removed", text: left[i++]! });
      } else {
        middle.push({ kind: "added", text: right[j++]! });
      }
    }
  }
  const same = (text: string): Line => ({ kind: "same", text });
  const lines = [...a.slice(0, start).map(same), ...middle, ...(end ? a.slice(-end).map(same) : [])];

  const near = new Set<number>();
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let k = index - CONTEXT; k <= index + CONTEXT; k++) near.add(k);
  });
  const result: Line[] = [];
  for (let k = 0; k < lines.length; k++) {
    if (near.has(k)) {
      result.push(lines[k]!);
      continue;
    }
    let count = 0;
    while (k + count < lines.length && !near.has(k + count)) count++;
    result.push({ kind: "gap", text: `${count} unchanged ${count === 1 ? "line" : "lines"}` });
    k += count - 1;
  }
  return result;
}
