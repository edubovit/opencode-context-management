import { test } from "node:test"
import assert from "node:assert/strict"
import { chars, spills, spillPreview } from "../src/text.ts"

test("spill thresholds count LF-delimited lines, including a final empty line, and UTF-8 bytes", () => {
  const limits = { maxLines: 2, maxBytes: 8, headShare: 0.5 }
  assert.equal(spills("🌍éé", limits), false)
  assert.equal(spills("🌍éé!", limits), true)
  assert.equal(spills("\n", limits), false)
  assert.equal(spills("\n\n", limits), true)
  assert.equal(spills("\r\r\n\r", limits), false)
  assert.equal(spills("\u2028\u2028\n", limits), false)
})

test("spill previews keep exact Unicode ends, empty lines, notices and paths under both budgets", () => {
  for (const [value, maxLines, maxBytes, headShare, count, head, tail] of [
    ["A😀éé界好🧭B", 2, 10, 0.5, 8, "A😀", "🧭B"],
    ["x😊x🧭x", 2, 8, 0.5, 5, "x", "x"],
    ["\ud800A🌤中🌤B\udc00", 2, 8, 0.5, 7, "\ud800A", "B\udc00"],
    ["é😊e\u0301\r\n🧭\n\r", 4, 9, 0.25, 9, "é", "\n🧭\n\r"],
    ["a\r\n\nX\n📝\n", 4, 90, 0.5, 8, "a\r\n", "📝\n"],
    ["\nabc\ndef\n", 2, 90, 0.5, 9, "", ""],
    ["\nAB\nCD\n", 2, 8, 0, 7, "", "CD\n"],
    ["\nAB\nCD\n", 2, 8, 1, 7, "\nAB", ""],
    ["one\n2\n3\n4\n5", 3, 8, 0.33, 11, "", "3\n4\n5"],
  ] as const) {
    const notice = `[Context manager: middle omitted; full output has ${count} characters.]`
    assert.equal(chars(value), count)
    assert.equal(spillPreview(value, { maxLines, maxBytes, headShare }, "/full"),
      [head, notice, tail, "[Full output: /full]"].filter(Boolean).join("\n\n"))
  }
})
