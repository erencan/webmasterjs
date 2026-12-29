import assert from "node:assert/strict";
import { test } from "node:test";
import { diffLines } from "../src/studio/diff.ts";

const show = (a: string, b: string) => diffLines(a, b).map((l) => `${l.kind[0]}:${l.text}`);

test("shows changed lines with context and collapses the rest", () => {
  const lines = Array.from({ length: 12 }, (_, i) => `l${i}`);
  const before = `${lines.join("\n")}\n`;
  assert.deepEqual(show(before, before.replace("l6", "new")), [
    "g:3 unchanged lines", "s:l3", "s:l4", "s:l5", "r:l6", "a:new", "s:l7", "s:l8", "s:l9",
    "g:2 unchanged lines",
  ]);
});
test("handles new, removed and interleaved files", () => {
  assert.deepEqual(show("", "a\nb\n"), ["a:a", "a:b"]);
  assert.deepEqual(show("a\n", ""), ["r:a"]);
  assert.deepEqual(show("a\nb\nc\nd", "a\nx\nc\ny\nd"), ["s:a", "r:b", "a:x", "s:c", "a:y", "s:d"]);
});
