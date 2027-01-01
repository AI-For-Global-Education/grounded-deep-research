import assert from "node:assert/strict";
import { test } from "node:test";
import { parseManifestItems } from "../src/research-batches";
import { MAX_SECTION_CHARS, splitMarkdownIntoAuditSections } from "../src/research-sectioning";

/** A chapter where every word is different, so a lost one is noticed. */
function chapter(words: number, headingsAt: number[], paragraphWords = 90): string {
  const blocks = ["# Chapter"];
  for (let i = 0; i < words; i += paragraphWords) {
    if (headingsAt.some((at) => at * words >= i && at * words < i + paragraphWords)) blocks.push(`## Heading ${i}`);
    blocks.push(Array.from({ length: Math.min(paragraphWords, words - i) }, (_, n) => `word${i + n}`).join(" "));
  }
  return blocks.join("\n\n");
}

const LAYOUTS: Record<string, number[]> = {
  "no headings": [],
  "even headings": [0, 0.2, 0.4, 0.6, 0.8],
  "one long section": [0, 0.08, 0.15, 0.7, 0.8],
  "short last section": [0, 0.5, 0.999],
  "many headings": Array.from({ length: 12 }, (_, i) => i / 12),
};

for (const [layout, headingsAt] of Object.entries(LAYOUTS)) {
  test(`every word of a chapter is checked once: ${layout}`, () => {
    for (const words of [50, 1000, 3000, 8000, 15000]) {
      for (const targetCount of [2, 4, 6]) {
        const markdown = chapter(words, headingsAt);
        const sections = splitMarkdownIntoAuditSections({ title: "Chapter", markdown, targetCount });
        const out = sections.map((section) => section.markdown).join("\n\n");
        assert.deepEqual(out.split(/\s+/), markdown.split(/\s+/), `${words} words, ${targetCount} sections`);
        for (const section of sections) assert.ok(section.markdown.length <= MAX_SECTION_CHARS);
        assert.equal(new Set(sections.map((section) => section.sectionId)).size, sections.length);
      }
    }
  });
}

test("one very long paragraph is split at a space", () => {
  const markdown = chapter(4000, [], 4000);
  const sections = splitMarkdownIntoAuditSections({ title: "Chapter", markdown });
  assert.deepEqual(sections.map((s) => s.markdown).join(" ").split(/\s+/), markdown.split(/\s+/));
  for (const section of sections) assert.ok(section.markdown.length <= MAX_SECTION_CHARS);
});

test("a list with one item can be JSONL or an array", () => {
  const item = { title: "Chapter 3", reportText: "Text" };
  assert.deepEqual(parseManifestItems(JSON.stringify(item)), [item]);
  assert.deepEqual(parseManifestItems(JSON.stringify([item])), [item]);
  assert.deepEqual(parseManifestItems(JSON.stringify({ items: [item] })), [item]);
  assert.deepEqual(parseManifestItems(`${JSON.stringify(item)}\n${JSON.stringify(item)}`), [item, item]);
});
