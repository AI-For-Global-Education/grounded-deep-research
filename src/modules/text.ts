/** Lower case words only, so punctuation, accents and mark-up do not affect a comparison. */
export function normalTitle(value: string | null | undefined): string {
  return String(value || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Share of the shorter title's words that are also in the other one. */
export function titleOverlap(a: string, b: string): number {
  const x = new Set(normalTitle(a).split(" ").filter(Boolean));
  const y = new Set(normalTitle(b).split(" ").filter(Boolean));
  if (!x.size || !y.size) return 0;
  const shared = [...x].filter((word) => y.has(word)).length;
  return shared / Math.min(x.size, y.size);
}

/** arXiv gives every paper a DOI made from its number. */
export function arxivDoi(url: string): string | null {
  const match = url.match(/^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})/i);
  return match ? `10.48550/arxiv.${match[1]}` : null;
}

export function doiIn(value: string | null | undefined): string | null {
  const match = decodeURIComponentSafe(String(value || "")).match(/10\.\d{4,9}\/[^\s"<>?#]+/);
  return match ? match[0].replace(/[).,;]+$/, "").replace(/\/(full|pdf|abstract|epdf)$/i, "").toLowerCase() : null;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
