/**
 * Splits a long document into a small number of balanced audit sections so each
 * can be researched independently (then reassembled by research-assembly.ts).
 * Prefers splitting on markdown headings; falls back to char-balanced blocks.
 * No text is dropped, and a section over MAX_SECTION_CHARS is split again, so a
 * long document can give more sections than asked for.
 * Pure functions — no I/O.
 */

/** Must stay below what a prompt shows of one section (claimSurfaceExcerpt in research-batches.ts). */
export const MAX_SECTION_CHARS = 8000;

export type MarkdownAuditSection = {
  sectionId: string;
  sectionOrdinal: number;
  sectionCount: number;
  title: string;
  heading: string;
  markdown: string;
};

type SplitInput = {
  title: string;
  markdown: string;
  targetCount?: number;
};

function clampTargetCount(value: number | undefined): number {
  if (!Number.isFinite(value || NaN)) return 4;
  return Math.max(2, Math.min(6, Math.floor(Number(value))));
}

function cleanTitle(value: string, fallback: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 180) || fallback;
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "section"
  );
}

function headingBlocks(markdown: string): Array<{ heading: string; markdown: string }> {
  const lines = markdown.split(/\r?\n/);
  const blocks: Array<{ heading: string; markdown: string }> = [];
  let current: string[] = [];
  let heading = "";

  for (const line of lines) {
    const match = line.match(/^#{2,3}\s+(.+)$/);
    if (match && current.join("\n").trim()) {
      blocks.push({ heading, markdown: current.join("\n").trim() });
      current = [line];
      heading = match[1].trim();
      continue;
    }
    if (match && !heading) heading = match[1].trim();
    current.push(line);
  }

  if (current.join("\n").trim()) {
    blocks.push({ heading, markdown: current.join("\n").trim() });
  }

  // A short block joins its neighbour rather than being dropped.
  const joined: Array<{ heading: string; markdown: string }> = [];
  for (const block of blocks) {
    const previous = joined[joined.length - 1];
    if (previous && (block.markdown.length <= 300 || previous.markdown.length <= 300)) {
      previous.markdown += `\n\n${block.markdown}`;
      previous.heading = previous.heading || block.heading;
    } else {
      joined.push(block);
    }
  }
  return joined;
}

/** Cut text into pieces of at most MAX_SECTION_CHARS, at paragraphs, then at spaces. */
function splitLongBlock(block: { heading: string; markdown: string }): Array<{ heading: string; markdown: string }> {
  const pieces: string[] = [];
  let rest = block.markdown.trim();
  while (rest.length > MAX_SECTION_CHARS) {
    const window = rest.slice(0, MAX_SECTION_CHARS);
    const cut = [window.lastIndexOf("\n\n"), window.lastIndexOf(" "), MAX_SECTION_CHARS].find((at) => at > 0)!;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces.map((markdown, index) => ({
    heading: index && block.heading ? `${block.heading} (part ${index + 1})` : block.heading,
    markdown,
  }));
}

function balancedBlocks(markdown: string, count: number): Array<{ heading: string; markdown: string }> {
  const paragraphs = markdown
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  const totalChars = paragraphs.reduce((sum, paragraph) => sum + paragraph.length, 0);
  const targetChars = Math.max(1, Math.ceil(totalChars / count));
  const blocks: Array<{ heading: string; markdown: string }> = [];
  let current: string[] = [];
  let currentChars = 0;

  for (const paragraph of paragraphs) {
    if (current.length && currentChars >= targetChars && blocks.length < count - 1) {
      blocks.push({ heading: "", markdown: current.join("\n\n") });
      current = [];
      currentChars = 0;
    }
    current.push(paragraph);
    currentChars += paragraph.length;
  }
  if (current.length) blocks.push({ heading: "", markdown: current.join("\n\n") });
  return blocks;
}

function mergeToTarget(
  blocks: Array<{ heading: string; markdown: string }>,
  targetCount: number
): Array<{ heading: string; markdown: string }> {
  if (blocks.length <= targetCount) return blocks;
  const merged: Array<{ heading: string; markdown: string }> = Array.from(
    { length: targetCount },
    () => ({ heading: "", markdown: "" })
  );
  blocks.forEach((block, index) => {
    const bucket = Math.min(targetCount - 1, Math.floor((index * targetCount) / blocks.length));
    merged[bucket] = {
      heading: merged[bucket].heading || block.heading,
      markdown: [merged[bucket].markdown, block.markdown].filter(Boolean).join("\n\n"),
    };
  });
  return merged.filter((block) => block.markdown.trim());
}

export function splitMarkdownIntoAuditSections(input: SplitInput): MarkdownAuditSection[] {
  const targetCount = clampTargetCount(input.targetCount);
  const markdown = input.markdown.trim();
  const headingCandidates = headingBlocks(markdown);
  const usefulHeadingSplit =
    headingCandidates.length >= 2 && headingCandidates.length <= targetCount + 2;
  const blocks = (
    usefulHeadingSplit
      ? mergeToTarget(headingCandidates, targetCount)
      : balancedBlocks(markdown, targetCount)
  ).flatMap(splitLongBlock);
  const sectionCount = blocks.length;

  return blocks.map((block, index) => {
    const heading = cleanTitle(block.heading, `Section ${index + 1}`);
    const title = `${cleanTitle(input.title, "Document")} - ${heading}`;
    return {
      sectionId: `${String(index + 1).padStart(2, "0")}-${slugify(heading)}`,
      sectionOrdinal: index + 1,
      sectionCount,
      title,
      heading,
      markdown: block.markdown.trim(),
    };
  });
}
